// The privacy picker's side of quarantine (plan 4.5, 4.2 steps 5-7).
//
// - History batches, and live messages that arrive while wa_sessions.privacy_done is false, are held by
//   quarantine-s3 (encrypted in S3, ids and names only in quarantine_batches) and never reach the inbox
//   or the AI. `storeLive` is the one write path for live messages during onboarding.
// - `list` merges the chat index of every held batch, so the picker shows one chat once, most recent first.
// - `release(privateJids, aiOffJids)` runs once the agent has finished the picker:
//     1. every stored chat is given its chosen privacy (private / ai_off / normal) and the cached private
//        list is invalidated (PrivateChatList.invalidateIn);
//     2. private chats' stored messages are dropped, under both ids of the person (LID or phone), because
//        the privacy gate counts a person's other id (8.2 step 1);
//     3. retention: one-to-one chats keep 12 months, groups 3 months (4.5);
//     4. everything else is ingested oldest-first as source 'history' through the PipelineFns;
//     5. only after all of that succeeded are the S3 objects and index rows deleted (one transaction per
//        batch, with its ingest), and finally privacy_done is set.
//   A crash or a failed batch leaves privacy_done false and every batch still in quarantine, and because
//   ingestMessage claims message_keys first, re-running never writes a duplicate.
// - `purgeExpired` deletes batches past their 72-hour expiry (delete_after) and sets privacy_done, so the
//   live path stops holding messages the agent can no longer approve.
// Callers hand over the tenant transaction runner (see tenantRunner in pipeline-port) and a KeyContext.
// release() and purgeExpired() are longer-running than a caller's transaction, so each of their steps is
// its own withTenant(pool, accountId) transaction on the pool; storeLive() uses the caller's client.
// Never log message text, phone numbers, invite codes, tokens or keys: this module logs nothing.
import type { PoolClient } from 'pg';
import type { NormalizedMessage } from '@mr-agent/core';
import type { DataKeys, KeyContext } from '@mr-agent/wa-engine';
import type { QuarantineChat, QuarantineS3 } from './quarantine-s3';
import type { PipelineFns } from './pipeline-port';
import { PrivateChatList } from './private-list';
import type { RedisClient } from './private-list';

/** Retention from plan 4.5: 12 months of one-to-one history, 3 months of groups. */
export const RETENTION_DM_MS = 365 * 24 * 3600 * 1000;
export const RETENTION_GROUP_MS = 90 * 24 * 3600 * 1000;

export interface QuarantineStoreOptions {
  redis: RedisClient;
  keys: DataKeys;
  /** The batch store; its prefix also isolates test runs. */
  s3: QuarantineS3;
  pipeline: PipelineFns;
  /** Injected clock for expiry and retention (tests); default: the real clock. */
  now?: () => Date;
  /** Prefix of the private-list Redis key ('' in production). */
  cachePrefix?: string;
}

/** Runs one function inside a tenant transaction (tenantRunner(pool, accountId) from pipeline-port). */
export type TenantRun = <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>;

export interface ReleaseResult {
  /** Batches released (index row and object deleted). */
  batches: number;
  /** Messages ingested as history. */
  inserted: number;
  /** Messages dropped: already stored, private chat, or older than retention. */
  skipped: number;
  /** Batches that failed and stay in quarantine for the next run. */
  failed: number;
}

/** One held chat of the session, merged across batches. */
export interface PickerChat extends QuarantineChat {
  /** Batches the chat appears in, oldest first. */
  batches: number[];
}

const isGroup = (m: NormalizedMessage): boolean => m.isGroup || m.chatJid.endsWith('@g.us');

const retentionMs = (jids: string[]): number =>
  jids.some(j => j.endsWith('@g.us')) ? RETENTION_GROUP_MS : RETENTION_DM_MS;

export function createQuarantineStore(opts: QuarantineStoreOptions) {
  const { redis, keys, s3, pipeline } = opts;
  const now = opts.now ?? (() => new Date());
  const prefix = opts.cachePrefix ?? '';
  // Nothing here re-reads the gate; PrivateChatList.invalidateIn below is what the gate obeys.

  /** Live messages during onboarding: encrypted to quarantine while privacy_done is false. */
  const storeLive = async (db: PoolClient, ctx: KeyContext, messages: NormalizedMessage[]): Promise<boolean> => {
    if (!messages.length) return false;
    const s = await db.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [ctx.sessionId]);
    if (s.rows[0]?.done !== false) return false;
    await s3.put(db, keys, ctx, 'live', messages);
    return true;
  };

  /** Batch numbers held for the session, oldest first. Unique per session (quarantine-s3), so this list
   *  is stable while release() deletes rows one transaction at a time. */
  const batchNos = async (db: PoolClient, ctx: KeyContext): Promise<number[]> =>
    (await db.query<{ batch: number }>(
      'SELECT batch FROM quarantine_batches WHERE session_id = $1 ORDER BY batch', [ctx.sessionId]))
      .rows.map(x => Number(x.batch));

  /** The picker's chat list: one entry per chat, merged across every held batch, most recent first. */
  const list = async (tx: TenantRun, ctx: KeyContext): Promise<PickerChat[]> => {
    // Reads the index in its own transaction on the pool (a caller may not hold one), so the read is
    // complete before it returns and never outlives a caller's transaction.
    return await tx(async (c): Promise<PickerChat[]> => {
      const byJid = new Map<string, PickerChat>();
      for (const b of await batchNos(c, ctx)) {
        const r = await c.query<{ chats: QuarantineChat[] }>(
          'SELECT chats FROM quarantine_batches WHERE session_id = $1 AND batch = $2', [ctx.sessionId, b]);
        for (const chat of r.rows[0]?.chats ?? []) {
          const prev = byJid.get(chat.jid);
          if (!prev) byJid.set(chat.jid, { ...chat, batches: [b] });
          else {
            prev.batches.push(b);
            if (chat.lastTs > prev.lastTs) { prev.lastTs = chat.lastTs; prev.name = chat.name; }
          }
        }
      }
      return [...byJid.values()].sort((a, b) => b.lastTs - a.lastTs);
    });
  };

  /** Writes the chosen privacy on every stored chat of the given jids; returns how many rows changed. */
  const setPrivacy = async (db: PoolClient, ctx: KeyContext, jids: string[], privacy: 'private' | 'ai_off' | 'normal'): Promise<number> => {
    if (!jids.length) return 0;
    const r = await db.query(
      'UPDATE chats SET privacy = $1 WHERE session_id = $2 AND jid = ANY($3::text[]) AND privacy <> $1',
      [privacy, ctx.sessionId, jids]);
    return r.rowCount ?? 0;
  };

  /** Drops stored messages of private chats, under a jid or any of the person's other ids. */
  const dropPrivateMessages = async (db: PoolClient, ctx: KeyContext, privateJids: string[]): Promise<void> => {
    if (!privateJids.length) return;
    await db.query(
      `WITH ch AS (
         SELECT c.id FROM chats c
          WHERE c.session_id = $1
            AND (c.jid = ANY($2::text[]) OR c.jid IN (
                  SELECT pi2.jid FROM person_identities pi
                    JOIN person_identities pi2 ON pi2.session_id = pi.session_id AND pi2.person_id = pi.person_id
                   WHERE pi.session_id = $1 AND pi.jid = ANY($2::text[])))
       )
       DELETE FROM messages m USING ch WHERE m.chat_id = ch.id`,
      [ctx.sessionId, privateJids]);
  };

  /** Deletes history rows older than the chat's retention window (4.5), per chat kind. */
  const applyRetention = async (db: PoolClient, ctx: KeyContext, ts: Date): Promise<void> => {
    const dmCut = new Date(ts.getTime() - RETENTION_DM_MS).toISOString();
    const groupCut = new Date(ts.getTime() - RETENTION_GROUP_MS).toISOString();
    await db.query(
      `DELETE FROM messages m USING chats c
        WHERE m.chat_id = c.id AND c.session_id = $1 AND m.source = 'history'
          AND m.wa_ts < (CASE WHEN c.kind = 'group' THEN $3::timestamptz ELSE $2::timestamptz END)`,
      [ctx.sessionId, dmCut, groupCut]);
  };

  /** Whether the person behind a message's chat or alt ids has a stored private chat (8.2 step 1): by the
   *  chats rows of those ids, and by the person rows that link them (LID and phone of one person). */
  const privateByAlt = async (db: PoolClient, ctx: KeyContext, chatJid: string, altJids: string[]): Promise<boolean> => {
    const jids = [chatJid, ...altJids];
    const r = await db.query(
      `SELECT 1 FROM chats WHERE session_id = $1 AND privacy = 'private'
          AND (jid = ANY($2::text[]) OR jid IN (
                SELECT pi2.jid FROM person_identities pi
                  JOIN person_identities pi2 ON pi2.session_id = pi.session_id AND pi2.person_id = pi.person_id
                 WHERE pi.session_id = $1 AND pi.jid = ANY($2::text[])))
        LIMIT 1`,
      [ctx.sessionId, jids]);
    return (r.rowCount ?? 0) > 0;
  };

  const releaseBatch = async (
    db: PoolClient, ctx: KeyContext, b: number, ts: Date, priv: string[], aiOff: string[],
  ): Promise<ReleaseResult> => {
    const result: ReleaseResult = { batches: 0, inserted: 0, skipped: 0, failed: 0 };
    try {
      await db.query('BEGIN');
      const { messages } = await s3.get(db, keys, ctx, b);
      const ordered = [...messages].sort((x, y) => x.tsSec - y.tsSec);
      for (const m of ordered) {
        // Private goes by the chat id and the person's other id, as the gate decides it (8.2 step 1):
        // a one-to-one chat's sender is that person; the sender's alt id too.
        const altJids = [m.senderAltJid, m.chatJid.endsWith('@g.us') ? null : m.senderJid]
          .filter((j): j is string => !!j && j !== m.chatJid);
        const tooOld = ts.getTime() - m.tsSec * 1000 > retentionMs([m.chatJid]);
        if (tooOld || await privateByAlt(db, ctx, m.chatJid, altJids)) { result.skipped++; continue; }
        const r = await pipeline.ingestMessage(db, ctx.accountId, {
          sessionId: ctx.sessionId,
          chatJid: m.chatJid,
          chatKind: isGroup(m) ? 'group' : 'dm',
          waMessageId: m.waId,
          fromMe: m.fromMe,
          senderJid: m.senderJid,
          type: m.type,
          text: m.text,
          waTs: new Date(m.tsSec * 1000),
          source: 'history',
        });
        if (r.status === 'inserted') result.inserted++;
        else result.skipped++;   // duplicate: a crash re-run, or filed live already
        // A chat the pipeline created just now takes the agent's chosen privacy, not the table default.
        const chosen = [m.chatJid, ...altJids].find(j => priv.includes(j) || aiOff.includes(j));
        if (chosen) await setPrivacy(db, ctx, [chosen], priv.includes(chosen) ? 'private' : 'ai_off');
      }
      // Only after a successful ingest: the object, then the row, in the same transaction.
      await s3.store.delete(s3.keyFor(ctx.accountId, ctx.sessionId, b));
      await db.query(
        'UPDATE quarantine_batches SET released_at = $3 WHERE session_id = $1 AND batch = $2',
        [ctx.sessionId, b, ts.toISOString()]);
      await db.query('DELETE FROM quarantine_batches WHERE session_id = $1 AND batch = $2', [ctx.sessionId, b]);
      await db.query('COMMIT');
      result.batches = 1;
    } catch {
      await db.query('ROLLBACK').catch(() => {});
      result.failed = 1;   // stays in quarantine; the next run releases it (ingest dedupes)
    }
    return result;
  };

  const release = async (
    tx: TenantRun, ctx: KeyContext, privateJids: string[], aiOffJids: string[],
  ): Promise<ReleaseResult> => {
    // Each step is its own transaction on the pool, so a committed batch is always visible to the next.
    const step = tx;
    const priv = [...new Set(privateJids)];
    const aiOff = [...new Set(aiOffJids)].filter(j => !priv.includes(j));

    // 1. The agent's choices, then the gate re-reads them from Postgres.
    await step(c => setPrivacy(c, ctx, priv, 'private'));
    await step(c => setPrivacy(c, ctx, aiOff, 'ai_off'));
    await PrivateChatList.invalidateIn(redis, ctx.sessionId, prefix);

    // 2. Nothing stays stored for a private chat.
    await step(c => dropPrivateMessages(c, ctx, priv));

    // 3-5. Oldest batch first, one transaction per batch: ingest, then delete object and row.
    const result: ReleaseResult = { batches: 0, inserted: 0, skipped: 0, failed: 0 };
    const ts = now();
    for (const b of await step(c => batchNos(c, ctx))) {
      const one = await step(c => releaseBatch(c, ctx, b, ts, priv, aiOff));
      result.batches += one.batches;
      result.inserted += one.inserted;
      result.skipped += one.skipped;
      result.failed += one.failed;
    }
    await step(c => applyRetention(c, ctx, ts));

    // Every batch is gone: the picker is finished and live messages are filed normally from now on.
    if (result.failed === 0) {
      await step(c => c.query('UPDATE wa_sessions SET privacy_done = true WHERE id = $1', [ctx.sessionId]));
    }
    return result;
  };

  /** Deletes batches past their expiry (72 hours); any left means the picker is over: privacy_done. */
  const purgeExpired = async (tx: TenantRun, ctx: KeyContext): Promise<{ deleted: number; failed: number }> => {
    const step = tx;
    const r = await step(c => c.query<{ batch: number }>(
      'SELECT batch FROM quarantine_batches WHERE session_id = $1 AND delete_after <= $2 ORDER BY batch',
      [ctx.sessionId, now().toISOString()]));
    let deleted = 0;
    let failed = 0;
    for (const row of r.rows.map(x => Number(x.batch))) {
      try {
        const ok = await step(c => s3.delete(c, ctx, row));
        if (ok) deleted++;
      } catch {
        failed++;
      }
    }
    const left = await step(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1 LIMIT 1', [ctx.sessionId]));
    if (!left.rowCount) await step(c => c.query('UPDATE wa_sessions SET privacy_done = true WHERE id = $1', [ctx.sessionId]));
    return { deleted, failed };
  };

  return { storeLive, list, release, purgeExpired };
}

export type QuarantineStore = ReturnType<typeof createQuarantineStore>;
