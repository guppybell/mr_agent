// Quarantine storage (plan 4.5, 8.2 step 6): ONE encrypted batch object in the S3 bucket
// BUCKETS.quarantine, plus its index row in quarantine_batches (chat ids and names only, never message
// text). The privacy picker reads the index, and release/delete reads the objects back.
//
// - The batch number is unique per session under concurrent writers: writers of one session are
//   serialised on its wa_sessions row (FOR UPDATE) and the number is max(batch)+1 under that lock, so
//   two concurrent puts can never pick the same number.
// - The S3 object key is bound to account and session, so two tenants never share an object.
// - Delete is idempotent: the index row and the object are both removed; a missing row or object is not
//   an error (a crash between the two steps leaves at most an orphan object, removed by the 72-hour
//   S3 lifecycle rule).
// - Every function takes a PoolClient already inside withTenant(pool, accountId) (RLS applies).
// Never log message text, phone numbers, invite codes, tokens or keys.
import type { PoolClient } from 'pg';
import { encryptQuarantineBatch, decryptQuarantineBatch } from './quarantine-crypto';
import type { QuarantineKind } from './quarantine-crypto';
import type { DataKeys, KeyContext } from '@mr-agent/wa-engine';
import type { NormalizedMessage } from '@mr-agent/core';
import { BUCKETS } from '@mr-agent/shared';
import { S3Client } from '@aws-sdk/client-s3';
import { createMediaStore } from './media';
import type { MediaStore } from './media';

/** One entry of quarantine_batches.chats: ids and names only, no message text. */
export interface QuarantineChat {
  jid: string;
  name: string | null;
  kind: 'dm' | 'group';
  lastTs: number;
}

export interface QuarantineS3Options {
  client?: S3Client;
  endpoint?: string;
  region?: string;
  /** Test prefix so parallel test runs never share keys; production leaves it ''. */
  prefix?: string;
  /** Defaults to BUCKETS.quarantine. */
  bucket?: string;
  /** Overrides 'now' for received_at / delete_after so tests need no real waits (default: the database clock). */
  now?: () => Date;
}

export interface QuarantineS3 {
  bucket: string;
  store: MediaStore;
  /** Object key for one batch; account and session scoped. */
  keyFor(accountId: string, sessionId: string, batch: number): string;
  put(db: PoolClient, keys: DataKeys, ctx: KeyContext, kind: QuarantineKind, messages: NormalizedMessage[]): Promise<{ batch: number }>;
  get(db: PoolClient, keys: DataKeys, ctx: KeyContext, batch: number): Promise<{
    kind: QuarantineKind; messages: NormalizedMessage[]; chats: QuarantineChat[]; msgCount: number;
  }>;
  delete(db: PoolClient, ctx: KeyContext, batch: number): Promise<boolean>;
  /** Closes the injected S3 client (tests); the default client is left to the process. */
  close(): void;
}

/** The chat index of one batch: ids and names only, deduplicated per jid, most recent first. */
export function chatIndex(messages: NormalizedMessage[]): QuarantineChat[] {
  const byJid = new Map<string, QuarantineChat>();
  for (const m of messages) {
    const prev = byJid.get(m.chatJid);
    if (!prev) byJid.set(m.chatJid, { jid: m.chatJid, name: m.pushName, kind: m.isGroup ? 'group' : 'dm', lastTs: m.tsSec });
    else prev.lastTs = Math.max(prev.lastTs, m.tsSec);
  }
  return [...byJid.values()].sort((a, b) => b.lastTs - a.lastTs);
}

export function createQuarantineS3(opts: QuarantineS3Options = {}): QuarantineS3 {
  const bucket = opts.bucket ?? BUCKETS.quarantine;
  const now = opts.now ?? (() => new Date());
  // The bucket's object storage is the same S3 as media; reuse that store (bucket, prefix, creds).
  const store = createMediaStore({ client: opts.client, endpoint: opts.endpoint, region: opts.region, prefix: opts.prefix, bucket });
  const keyFor = (accountId: string, sessionId: string, batch: number): string =>
    `${accountId}/${sessionId}/${batch}.bin`;

  // Batch numbers are unique per session under concurrent writers without DDL (app_user cannot create a
  // sequence): the session's own wa_sessions row is locked first, which serialises every writer of this
  // session in its own withTenant transaction, and the new number is max(batch)+1 under that lock.
  const nextBatch = async (db: PoolClient, ctx: KeyContext): Promise<number> => {
    const locked = await db.query('SELECT id FROM wa_sessions WHERE id = $1 FOR UPDATE', [ctx.sessionId]);
    if (!locked.rowCount) throw new Error('quarantine: session not found');
    const r = await db.query<{ n: number }>(
      'SELECT coalesce(max(batch), 0)::int + 1 AS n FROM quarantine_batches WHERE session_id = $1', [ctx.sessionId]);
    return Number(r.rows[0].n);
  };

  return {
    bucket,
    store,
    keyFor,
    async put(db, keys, ctx, kind, messages) {
      const batch = await nextBatch(db, ctx);
      // Encrypted first: nothing is written anywhere if sealing fails.
      const enc = await encryptQuarantineBatch(db, keys, ctx, batch, kind, messages);
      const s3Key = keyFor(ctx.accountId, ctx.sessionId, batch);
      await store.put(s3Key, enc.ciphertext, 'application/octet-stream');
      // delete_after stays the table default (now() + 72 hours) unless an injected clock says otherwise.
      const at = opts.now ? now() : null;
      try {
        await db.query(
          `INSERT INTO quarantine_batches
             (account_id, session_id, batch, kind, s3_key, dek_version, chats, msg_count, received_at, delete_after)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, coalesce($9::timestamptz, now()),
                   coalesce($9::timestamptz, now()) + interval '72 hours')`,
          [ctx.accountId, ctx.sessionId, batch, kind, s3Key, enc.keyVersion,
            JSON.stringify(chatIndex(messages)), messages.length, at]);
      } catch (err) {
        await store.delete(s3Key).catch(() => {});   // no orphan when the index row cannot be written
        throw err;
      }
      return { batch };
    },

    async get(db, keys, ctx, batch) {
      const r = await db.query<{ kind: QuarantineKind; s3_key: string; dek_version: number; chats: QuarantineChat[]; msg_count: number }>(
        'SELECT kind, s3_key, dek_version, chats, msg_count FROM quarantine_batches WHERE session_id = $1 AND batch = $2',
        [ctx.sessionId, batch]);
      const row = r.rows[0];
      if (!row) throw new Error('quarantine: batch not found');
      const ciphertext = await store.get(row.s3_key);
      const messages = await decryptQuarantineBatch(db, keys, ctx, batch, row.kind, ciphertext, row.dek_version);
      return { kind: row.kind, messages, chats: Array.isArray(row.chats) ? row.chats : [], msgCount: Number(row.msg_count) };
    },

    async delete(db, ctx, batch) {
      const r = await db.query<{ s3_key: string }>(
        'DELETE FROM quarantine_batches WHERE session_id = $1 AND batch = $2 RETURNING s3_key',
        [ctx.sessionId, batch]);
      const row = r.rows[0];
      if (!row) return false;
      await store.delete(row.s3_key);
      return true;
    },

    close() { (store as Partial<MediaStore>).close?.(); },
  };
}
