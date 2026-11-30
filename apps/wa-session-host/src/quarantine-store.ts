// The privacy picker's side of quarantine (plan 4.5, 4.2 steps 5-7).
//
// - History batches, and live messages that arrive while wa_sessions.privacy_done is false, are held by
//   quarantine-s3 (encrypted in S3, ids and names only in quarantine_batches) and never reach the inbox
//   or the AI. `storeLive` is the one write path for live messages during onboarding.
// - `list` merges the chat index of every held batch, so the picker shows one chat once, most recent first.
// - `release(privateJids, aiOffJids)` runs once the agent has finished the picker:
//     1. every chosen jid is given its chosen privacy (private / ai_off) in chats, a chats row being
//        created when missing (a private chat usually has none during onboarding), and the cached private
//        list is invalidated (PrivateChatList.invalidateIn), so live messages are gated from now on;
//     2. private chats' stored messages are dropped, under both ids of the person (LID or phone), because
//        the privacy gate counts a person's other id (8.2 step 1);
//     3. a message is private when the agent chose its chat id, its sender alt id, its one-to-one sender,
//        or a linked id of that person (person_identities) -- read from the chosen list itself, never from
//        the chats rows alone, since a chosen person's chat row may not exist yet before the ingest;
//     4. retention: one-to-one chats keep 12 months, groups 3 months (4.5);
//     5. everything else is ingested oldest-first as source 'history' through the PipelineFns, inside ONE
//        tenant transaction that is left to commit;
//     6. only after that commit are the S3 object and index row deleted (their own tenant transaction), so
//        a crash in between just re-runs the ingest, which dedupes on message_keys;
//     7. finally privacy_done is set.
//   A crash or a failed batch leaves privacy_done false and every batch still in quarantine, and because
//   ingestMessage claims message_keys first, re-running never writes a duplicate.
// - `purgeExpired` deletes only: batches past their 72-hour expiry (delete_after) are removed. It NEVER
//   sets privacy_done; only a completed release() with the agent's choices may.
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

  /** Live messages during onboarding: encrypted to quarantine while privacy_done is false. Fails closed:
   *  a session row that cannot be read throws (nothing is filed), never returns "not held". */
  const storeLive = async (db: PoolClient, ctx: KeyContext, messages: NormalizedMessage[]): Promise<boolean> => {
    if (!messages.length) return false;
    const s = await db.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [ctx.sessionId]);
    const row = s.rows[0];
    if (!row) throw new Error('quarantine: session not found');
    if (row.done !== false) return false;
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

  /** Writes the chosen privacy on every given jid of the session, creating the chats row when missing (a
   *  private chat usually has none during onboarding), so later live messages are gated too. Returns how
   *  many rows changed. */
  const setPrivacy = async (db: PoolClient, ctx: KeyContext, jids: string[], privacy: 'private' | 'ai_off' | 'normal'): Promise<number> => {
    if (!jids.length) return 0;
    const r = await db.query(
      `INSERT INTO chats (account_id, session_id, jid, kind, privacy)
       SELECT $3::uuid, $2::uuid, j.jid, CASE WHEN j.jid LIKE '%@g.us' THEN 'group' ELSE 'dm' END, $1::text
         FROM unnest($4::text[]) AS j(jid)
       ON CONFLICT (session_id, jid) DO UPDATE SET privacy = EXCLUDED.privacy WHERE chats.privacy <> EXCLUDED.privacy`,
      [privacy, ctx.sessionId, ctx.accountId, jids]);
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

  /** Whether a held message belongs to a chat the agent chose private (8.2 step 1), decided from the
   *  chosen list itself BEFORE any ingest: its chat id, its sender alt id, its one-to-one sender, or a
   *  linked id of that person (person_identities links one person's LID and phone). The chats rows are not
   *  enough: during onboarding a chosen private chat usually has no row yet. */
  const isPrivateChosen = async (db: PoolClient, ctx: KeyContext, m: NormalizedMessage, priv: Set<string>): Promise<boolean> => {
    if (!priv.size) return false;
    if (priv.has(m.chatJid)) return true;
    if (m.senderAltJid && priv.has(m.senderAltJid)) return true;
    // A one-to-one chat's sender is that person; a group's sender is a member, not the chat.
    if (!isGroup(m) && m.senderJid && priv.has(m.senderJid)) return true;
    const jids = [m.chatJid, m.senderAltJid, isGroup(m) ? null : m.senderJid]
      .filter((j): j is string => !!j);
    const r = await db.query(
      `SELECT 1 FROM person_identities pi
          JOIN person_identities pi2 ON pi2.session_id = pi.session_id AND pi2.person_id = pi.person_id
         WHERE pi.session_id = $1 AND pi.jid = ANY($2::text[]) AND pi2.jid = ANY($3::text[])
         LIMIT 1`,
      [ctx.sessionId, jids, [...priv]]);
    return (r.rowCount ?? 0) > 0;
  };

  /** Ingest stage of one batch, inside the caller's tenant transaction (which is left to commit): every
   *  message oldest first, private ones by the agent's chosen list, retention applied. Writes nothing for
   *  a private chat. */
  const ingestBatch = async (
    db: PoolClient, ctx: KeyContext, b: number, ts: Date, priv: Set<string>, aiOff: Set<string>,
  ): Promise<ReleaseResult> => {
    const result: ReleaseResult = { batches: 0, inserted: 0, skipped: 0, failed: 0 };
    const { messages } = await s3.get(db, keys, ctx, b);
    const ordered = [...messages].sort((x, y) => x.tsSec - y.tsSec);
    for (const m of ordered) {
      // Private is decided from the chosen ids before anything is written (chat id, alt id, one-to-one
      // sender, the person's linked id); retention drops the rest by the chat's own window.
      const tooOld = ts.getTime() - m.tsSec * 1000 > retentionMs([m.chatJid]);
      if (tooOld || await isPrivateChosen(db, ctx, m, priv)) { result.skipped++; continue; }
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
      for (const j of [m.chatJid, m.senderAltJid]) {
        if (j && (priv.has(j) || aiOff.has(j))) await setPrivacy(db, ctx, [j], priv.has(j) ? 'private' : 'ai_off');
      }
    }
    result.batches = 1;
    return result;
  };

  /** Deletes one batch: its object and its index row, in their own tenant transaction. Idempotent (a
   *  missing row or object is not an error), so a crash before this is safe to re-run: the ingest above
   *  already committed and dedupes on message_keys. */
  const deleteBatch = async (deleteTx: TenantRun, ctx: KeyContext, b: number, ts: Date): Promise<void> => {
    await deleteTx(async c => {
      const r = await c.query<{ s3_key: string }>(
        'SELECT s3_key FROM quarantine_batches WHERE session_id = $1 AND batch = $2', [ctx.sessionId, b]);
      if (!r.rows[0]) return;
      await s3.store.delete(r.rows[0].s3_key);
      await c.query(
        'UPDATE quarantine_batches SET released_at = $3 WHERE session_id = $1 AND batch = $2',
        [ctx.sessionId, b, ts.toISOString()]);
      await c.query('DELETE FROM quarantine_batches WHERE session_id = $1 AND batch = $2', [ctx.sessionId, b]);
    });
  };

  const release = async (
    tx: TenantRun, ctx: KeyContext, privateJids: string[], aiOffJids: string[],
  ): Promise<ReleaseResult> => {
    // Each step is its own transaction on the pool, so a committed step is always visible to the next.
    const step = tx;
    const privList = [...new Set(privateJids)];
    const aiOff = [...new Set(aiOffJids)].filter(j => !privList.includes(j));
    const priv = new Set(privList);
    const off = new Set(aiOff);

    // 1. The agent's choices, on every chosen jid (row created when missing), then the gate re-reads them.
    await step(c => setPrivacy(c, ctx, privList, 'private'));
    await step(c => setPrivacy(c, ctx, aiOff, 'ai_off'));
    await PrivateChatList.invalidateIn(redis, ctx.sessionId, prefix);

    // 2. Nothing stays stored for a private chat (its row may have been created in step 1).
    await step(c => dropPrivateMessages(c, ctx, privList));

    // 3-4. Ingest each batch in one tenant transaction and LET IT COMMIT; a failed batch stays in
    // quarantine and the next run re-ingests it (dedupe on message_keys), without duplicates.
    const result: ReleaseResult = { batches: 0, inserted: 0, skipped: 0, failed: 0 };
    const released: { batch: number; ts: Date }[] = [];
    for (const b of await step(c => batchNos(c, ctx))) {
      const ts = now();
      try {
        const one = await step(c => ingestBatch(c, ctx, b, ts, priv, off));
        result.batches += one.batches;
        result.inserted += one.inserted;
        result.skipped += one.skipped;
        released.push({ batch: b, ts });
      } catch {
        result.failed += 1;   // stays in quarantine; the next run releases it (ingest dedupes)
      }
    }

    // 5. Only after the ingest committed: delete the objects and rows. A failure here leaves the batch for
    // the next run, whose ingest finds every message a duplicate and writes nothing.
    for (let i = 0; i < released.length; i++) {
      try {
        await deleteBatch(step, ctx, released[i].batch, released[i].ts);
      } catch {
        result.batches = Math.max(0, result.batches - 1);
        result.failed += 1;
      }
    }
    await step(c => applyRetention(c, ctx, now()));

    // Every batch is gone: the agent finished the picker and live messages are filed normally from now on.
    if (result.failed === 0) {
      await step(c => c.query('UPDATE wa_sessions SET privacy_done = true WHERE id = $1', [ctx.sessionId]));
    }
    return result;
  };

  /** Deletes batches past their expiry (72 hours). Deletes only: privacy_done is NEVER set here, because
   *  only a completed release() with the agent's choices may finish the picker. */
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
    return { deleted, failed };
  };

  return { storeLive, list, release, purgeExpired };
}

export type QuarantineStore = ReturnType<typeof createQuarantineStore>;
