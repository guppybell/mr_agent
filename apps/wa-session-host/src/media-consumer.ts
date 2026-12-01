// The session host's 'media' queue consumer (wave 2.1; plan 4.8, 8.2 step 7). BullMQ-independent:
// handleMediaJob(job, deps) is called by the queue wiring with the job's payload, and by tests with
// a fake. One job downloads one message's media.
//
// One job, inside withTenant (RLS; the same shape as Inbound's on-demand downloadMedia):
//   1. the message row for (job.messageId, job.sessionId) — ids and chat kind only, never the text;
//   2. group media is downloaded only when the job says the agent opened the chat (opened: true,
//      plan 4.8 "Group media is downloaded only when opened"); one-to-one needs no flag;
//   3. the stored raw copy (wa_raw_messages, plan 4.3) is opened with the session's data key
//      (plan 4.4). View-once has no raw copy, so it is never downloaded (4.8, 4.16);
//   4. the engine's downloadMedia(raw) returns the bytes (BaileysEngine; FakeEngine in tests);
//   5. the bytes go to the 'media' bucket under the deterministic key <accountId>/<messageId> and
//      the pointer is upserted into media_objects (migration 100_connector.sql).
// A retry is idempotent (the queue is at-least-once): the same S3 key is overwritten and the pointer
// row is upserted on its UNIQUE message_id, so a crash between the put and the commit is repaired by
// the next attempt. Nothing to download (unknown id, no stored raw, group not opened) resolves null
// and the job completes: redelivery cannot change that, so it must not burn attempts. A failing
// download propagates: WhatsApp losing the media is transient and the queue retries it (JOB_DEFAULTS).
// Never logs anything: message text, phone numbers and keys never reach a log line (CONTRACTS rule 7).
// The mimetype is not known here (the job and the stored row carry none), so media_objects.mimetype
// stays null; Inbound's at-once path records it from the normalized message.
import type { Pool, PoolClient } from 'pg';
import { aad, open } from '@mr-agent/wa-engine';
import type { DataKeys } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import type { MediaJob } from '@mr-agent/shared';
import { sha256Hex } from './media';
import type { MediaStore } from './media';

/** The engine seam this consumer needs: BaileysEngine and FakeEngine both have downloadMedia. */
export interface MediaEngine {
  downloadMedia(raw: unknown): Promise<Buffer>;
}

/** The blob store seam: the 'media' bucket store (createMediaStore's default bucket, BUCKETS.media). */
export type MediaBlobs = Pick<MediaStore, 'put'>;

export interface MediaConsumerDeps {
  /** App-role pool: every query runs inside withTenant (RLS applies). */
  pool: Pool;
  /** The engine of the session that stored the message (BaileysEngine; FakeEngine in tests). */
  engine: MediaEngine;
  /** The 'media' bucket store (main wiring passes createMediaStore; tests inject a fake). */
  blobs: MediaBlobs;
  /** The session's envelope-encryption keys: the stored raw copy is sealed per session (plan 4.4). */
  keys: DataKeys;
}

/**
 * The job's payload: the contract MediaJob (packages/shared/src/queues.ts: accountId, sessionId,
 * messageId) plus the on-demand marker. `opened: true` says the agent opened the chat, which is the
 * only way group media is ever downloaded (plan 4.8). The claim loop's one-to-one media jobs carry
 * no flag and are always downloaded.
 */
export type MediaJobData = MediaJob & { opened?: boolean };

/** What one job stored: the S3 key, the fingerprint and the byte count (ids and numbers only). */
export interface MediaJobResult { s3Key: string; sha256: string; sizeBytes: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Downloads one message's media and records it. Resolves null when there is nothing to download (no
 * such message in this session, a group chat the job does not say was opened, or no stored raw copy);
 * throws when the download itself fails, so the queue's retries apply.
 */
export async function handleMediaJob(job: MediaJobData, deps: MediaConsumerDeps): Promise<MediaJobResult | null> {
  // A malformed id is a permanent fault in the payload, not a transient failure: nothing can ever
  // match it, so the job completes instead of burning the queue's attempts on a retry.
  if (!UUID.test(job.accountId) || !UUID.test(job.sessionId) || !UUID.test(job.messageId)) return null;
  return await withTenant(deps.pool, job.accountId, db => runJob(db, job, deps));
}

/** One job inside the tenant transaction (the same shape as Inbound's downloadMedia). */
async function runJob(db: PoolClient, job: MediaJobData, deps: MediaConsumerDeps): Promise<MediaJobResult | null> {
  // The message and its chat kind: ids and flags only, never the text.
  const m = await db.query<{ wa_message_id: string | null; kind: 'dm' | 'group' }>(
    `SELECT m.wa_message_id, c.kind
       FROM messages m
       JOIN chats c ON c.id = m.chat_id
      WHERE m.id = $1 AND m.session_id = $2`,
    [job.messageId, job.sessionId],
  );
  const row = m.rows[0];
  if (!row) return null;   // unknown id, revoked or expired message, or another session's message
  // Plan 4.8: group media is downloaded only when the agent opened it — the job must say so.
  if (row.kind === 'group' && job.opened !== true) return null;
  if (!row.wa_message_id) return null;   // a queued send before its first ack has no stored raw

  const raw = await loadRaw(db, job, row.wa_message_id, deps);
  if (raw === undefined) return null;    // no raw copy: view-once is never stored (4.8, 4.16)

  const bytes = await deps.engine.downloadMedia(raw);
  const key = `${job.accountId}/${job.messageId}`;
  const sha = sha256Hex(bytes);
  await deps.blobs.put(key, bytes, null);
  // The pointer (migration 100_connector.sql): upsert on UNIQUE (message_id), so a retried job is
  // still one row.
  await db.query(
    `INSERT INTO media_objects (account_id, session_id, message_id, s3_key, sha256, mimetype, size_bytes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (message_id) DO UPDATE SET s3_key = EXCLUDED.s3_key, sha256 = EXCLUDED.sha256,
       mimetype = EXCLUDED.mimetype, size_bytes = EXCLUDED.size_bytes`,
    [job.accountId, job.sessionId, job.messageId, key, sha, null, bytes.length],
  );
  return { s3Key: key, sha256: sha, sizeBytes: bytes.length };
}

/**
 * Opens the stored raw copy (plan 4.3) with the session's data key: the same sealed layout Inbound
 * writes — AES-256-GCM, AAD ('raw', account, session, WhatsApp message id), JSON-safe encoded.
 */
async function loadRaw(db: PoolClient, job: MediaJob, waMessageId: string, deps: MediaConsumerDeps): Promise<unknown> {
  const r = await db.query<{ ciphertext: Buffer; dek_version: number }>(
    'SELECT ciphertext, dek_version FROM wa_raw_messages WHERE session_id = $1 AND wa_message_id = $2',
    [job.sessionId, waMessageId],
  );
  const row = r.rows[0];
  if (!row) return undefined;
  const dek = await deps.keys.get(db, { accountId: job.accountId, sessionId: job.sessionId }, row.dek_version);
  return decodeRaw(open(dek, row.ciphertext, aad('raw', job.accountId, job.sessionId, waMessageId)).toString('utf8'));
}

// JSON-safe decoding for the raw copy: the read side of Inbound's encodeRaw (Baileys' BufferJSON
// convention, a Buffer becomes { type: 'Buffer', data: [...] }). Written out here, not imported from
// inbound.ts, so the consumer stays independent of the inbound pipeline.
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function decodeValue(v: Json): unknown {
  if (Array.isArray(v)) return v.map(decodeValue);
  if (v && typeof v === 'object') {
    const obj = v as { [k: string]: Json };
    if (obj.type === 'Buffer' && Array.isArray(obj.data)) return Buffer.from(obj.data as number[]);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(obj)) out[k] = decodeValue(x);
    return out;
  }
  return v;
}

function decodeRaw(s: string): unknown {
  return decodeValue(JSON.parse(s) as Json);
}
