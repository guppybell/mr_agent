// Sender: the session host's outbound loop (plan 4.10 step 3-5, 4.13 anti-ban).
//
// One call of drainOnce() claims at most one outbox row for this session, through PipelineFns:
//   1. Only while the caller's lease is held (4.3: one session host per number).
//   2. Claim the oldest due row, then re-run core checkSendGuard at the moment of sending (4.10:
//      "its check is the one that counts").
//   3. "Human wins" (4.10): the agent wrote in the chat themselves since the reply was queued ->
//      cancel with 'human_wins'.
//   4. Guard not ok: cancel with 'guard' when it can never pass soon (no recent inbound, kill switch,
//      restriction, autopilot blocked in a group...); a limitation that clears by itself (pacing,
//      quiet hours, limits, warm-up) is rescheduled with notBefore = now + waitMs and tried later.
//      The guard's waitMs is zero for every reason but quiet hours, so the limits get a fixed retry.
//      Rescheduling uses enqueueSend with the same idempotency key (it returns the existing row) and
//      the not_before is moved by SQL: no timer, no loop.
//   5. Send: "typing..." presence only when the agent opted in (typingMs), then engine.sendText.
//   6. markSent in one transaction. markSent writes message_keys, so the echo dedupes and a crash
//      between sendText and markSent leaves a 'sending' row that is never claimed again: one outbox
//      row is never sent twice.
//   7. A failed send is markSendFailed (retry / failed after 3 attempts). A restriction error (463 /
//      475 / 479 via sendErrorRestriction) becomes the failure plus wa_sessions.restriction_state,
//      and stops sending: no further claim this call, no further rows.
//
// Database access only via the caller's withTenant transaction (RLS). Ids only in errors and events.
import type { Pool } from 'pg';
import type { ChannelAdapter } from '@mr-agent/shared';
import type { Restriction } from '@mr-agent/core';
import { sendErrorRestriction } from '@mr-agent/wa-engine';
import type { PipelineFns } from './pipeline-port';
import { checkChatSendGuard, humanReplied } from './send-state';

const RETRY_MS = 60_000; // guard limitations with no waitMs value

/** Guard reasons that clear by themselves; everything else means the reply can never go out. */
const CLEARS_BY_ITSELF = new Set(['quiet_hours', 'daily_limit', 'hourly_limit', 'contact_limit', 'warmup']);

export interface SenderOptions {
  pool: Pool;
  accountId: string;
  sessionId: string;
  pipeline: PipelineFns;
  engine: ChannelAdapter;
  /** Injected clock (real instant). */
  now: () => Date;
  /** Injected sleep, used for the typing indicator and the retry backoff. */
  sleep: (ms: number) => Promise<void>;
  /** The Redis lease: true while this host owns the session (4.3). */
  leaseHeld: () => boolean;
  /** 1-3 s per 100 characters, min 2, max 20 s (plan 4.10 step 4). */
  typingMs: (chars: number) => number;
  /** The agent switched "show typing" on; off by default (r01, r08). */
  typingEnabled?: boolean;
  /** Sends allowed outside 08:00-22:00 Dubai time (no column stores this). */
  nightAllowed: boolean;
  /** The number's own pattern from history sync (plan 4.5); null = unknown. */
  baseline: { perHour: number; perDay: number } | null;
  /** A PoolClient already inside withTenant(pool, accountId, ...). */
  tenant: <T>(fn: (db: import('pg').PoolClient) => Promise<T>) => Promise<T>;
  /** What to do once a restriction was stored: the session stops sending (4.13). */
  onRestriction?: (restriction: Restriction) => Promise<void>;
}

export type DrainResult =
  | { status: 'idle' }        // lease lost, or nothing due
  | { status: 'sent'; messageId: string }
  | { status: 'cancelled'; messageId: string; reason: 'guard' | 'human_wins' }
  | { status: 'deferred'; messageId: string; notBefore: Date }
  | { status: 'failed'; messageId: string; outcome: 'retry' | 'failed' }
  | { status: 'restricted'; messageId: string; restriction: Restriction };

export class Sender {
  #o: SenderOptions;
  /** Set by a restriction error: nothing else is claimed (4.13: stop all sends). */
  #stopped = false;

  constructor(o: SenderOptions) {
    this.#o = o;
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  async drainOnce(): Promise<DrainResult> {
    const o = this.#o;
    if (this.#stopped || !o.leaseHeld()) return { status: 'idle' };

    const item = await o.tenant(db => o.pipeline.claimOutbox(db, o.sessionId, o.now()));
    if (!item) return { status: 'idle' };
    const id = item.messageId;

    // The claimed row stays 'sending' while we check: a lost send is never retried automatically.
    const guard = await o.tenant(db => checkChatSendGuard({
      db, chatId: item.chatId, now: o.now(), nightAllowed: o.nightAllowed, baseline: o.baseline, by: item.by,
    }));

    const human = await o.tenant(db => humanReplied(db, item.chatId, o.now()));
    if (human) {
      await o.tenant(db => o.pipeline.cancelSend(db, id, 'human_wins'));
      return { status: 'cancelled', messageId: id, reason: 'human_wins' };
    }

    if (!guard.ok) {
      const now = o.now();
      // waitMs > 0 only for quiet hours (core guard); limits and warm-up clear by themselves, so they
      // get a fixed retry.
      const waitMs = guard.waitMs > 0 ? guard.waitMs
        : guard.reasons.every(r => CLEARS_BY_ITSELF.has(r)) ? RETRY_MS : 0;
      if (waitMs === 0) {
        await o.tenant(db => o.pipeline.cancelSend(db, id, 'guard'));
        return { status: 'cancelled', messageId: id, reason: 'guard' };
      }
      await o.tenant(async db => {
        // The same idempotency key returns this row (nothing new is queued); then it is moved to later.
        await o.pipeline.enqueueSend(db, o.accountId, {
          chatId: item.chatId, text: item.text, idempotencyKey: id, by: item.by, notBefore: new Date(now.getTime() + waitMs),
        });
        await db.query(
          `UPDATE outbox SET status = 'pending', not_before = to_timestamp($2::double precision / 1000)
            WHERE message_id = $1 AND status = 'sending'`,
          [id, now.getTime() + waitMs],
        );
      });
      return { status: 'deferred', messageId: id, notBefore: new Date(now.getTime() + waitMs) };
    }

    if (guard.waitMs > 0) await o.sleep(guard.waitMs);

    // Typing only on opt-in; refreshed once, because presence expires after about 10 s (r01).
    if (o.typingEnabled) {
      await o.engine.sendPresence(item.chatJid, 'composing');
      try {
        const typing = o.typingMs(item.text.length);
        await o.sleep(typing);
        if (typing > 10_000) {
          await o.engine.sendPresence(item.chatJid, 'composing');
          await o.sleep(typing - 10_000);
        }
        await o.engine.sendPresence(item.chatJid, 'paused');
      } catch {
        // Presence is cosmetic: a failure never stops the send.
      }
    }

    let waMessageId: string;
    try {
      ({ waMessageId } = await o.engine.sendText(
        item.chatJid, item.text, item.quotedId ? { quotedId: item.quotedId } : undefined,
      ));
    } catch (err) {
      return await this.#sendFailed(id, err);
    }

    try {
      await o.tenant(db => o.pipeline.markSent(db, id, waMessageId));
    } catch {
      // Sent but unrecorded: the row stays 'sending', so it is never claimed (and sent) again.
      return { status: 'failed', messageId: id, outcome: 'failed' };
    }
    return { status: 'sent', messageId: id };
  }

  /** Records the failure; a restriction error also lowers the session's restriction state. */
  async #sendFailed(messageId: string, err: unknown): Promise<DrainResult> {
    const o = this.#o;
    // The error column carries ids and codes only, never message text or jids.
    const label = `send_failed:${String((err as Error)?.name ?? 'error')}`.slice(0, 200);
    const outcome = await o.tenant(db => o.pipeline.markSendFailed(db, messageId, label, o.now()));

    const restriction = sendErrorRestriction(err);
    if (!restriction) return { status: 'failed', messageId, outcome };

    // 4.13: SECOND_WARNING / 475 / 463 stop sending from Mr. Agent for this number at once.
    this.#stopped = true;
    await o.tenant(async db => {
      await db.query('UPDATE wa_sessions SET restriction_state = $2 WHERE id = $1', [o.sessionId, restriction]);
      await o.pipeline.appendUiEvent(db, o.accountId, o.sessionId, {
        type: 'session.state', sessionId: o.sessionId, state: 'restricted', restriction,
      });
    });
    await o.onRestriction?.(restriction);
    return { status: 'restricted', messageId, restriction };
  }
}
