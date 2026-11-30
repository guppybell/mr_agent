// Quarantine encryption (plan 4.5, 8.2). A history batch, or live messages that arrive before the privacy
// picker is finished, is written encrypted to the S3 bucket 'quarantine'; Postgres keeps only an index row.
// This module encrypts and decrypts exactly one batch; the S3 object itself is written by the caller.
//
// No new crypto: it reuses the encrypted login store's envelope encryption from @mr-agent/wa-engine
// (seal / open with the session's data key from tenant_keys). The AAD binds the ciphertext to the account,
// the session, the literal 'quarantine' and the batch number (plus the kind), so a batch copied into another
// tenant's, session's, kind's or number's slot fails to open instead of decrypting.
// Caller passes a PoolClient already inside withTenant(pool, accountId) (RLS applies to tenant_keys).
// Never log message text, phone numbers, tokens or keys.
import type { PoolClient } from 'pg';
import type { NormalizedMessage } from '@mr-agent/core';
import { aad, seal, open } from '@mr-agent/wa-engine';
import type { DataKeys, KeyContext } from '@mr-agent/wa-engine';

/** The two kinds held in quarantine (quarantine_batches.kind). */
export type QuarantineKind = 'history' | 'live';

/** One quarantine batch: a list of normalised messages plus its kind. */
export interface QuarantineBatch {
  kind: QuarantineKind;
  messages: NormalizedMessage[];
}

export interface EncryptedQuarantineBatch {
  ciphertext: Buffer;
  /** The data-key version used; store it (quarantine_batches.dek_version) so the batch stays readable after a rotation. */
  keyVersion: number;
}

// JSON-safe encoding for the batch: the same convention as Baileys' BufferJSON (a Buffer becomes
// { type: 'Buffer', data: [...] }), plus { type: 'Date', data: ISO } for Dates. The host package never
// imports 'baileys' directly (see inbound.ts); both kinds survive the round trip.
type Json = null | boolean | number | string | Date | Buffer | Json[] | { [k: string]: Json };

function encodeValue(v: unknown): Json {
  if (Buffer.isBuffer(v)) return { type: 'Buffer', data: [...v] };
  if (v instanceof Date) return { type: 'Date', data: v.toISOString() };
  if (Array.isArray(v)) return v.map(encodeValue);
  if (v && typeof v === 'object' && v.constructor === Object) {
    const out: { [k: string]: Json } = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined) out[k] = encodeValue(x);
    return out;
  }
  if (v === undefined) return null;
  if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return v;
  return String(v);
}

function decodeValue(v: Json): unknown {
  if (Array.isArray(v)) return v.map(decodeValue);
  if (v && typeof v === 'object') {
    const obj = v as { [k: string]: Json };
    if (obj.type === 'Buffer' && Array.isArray(obj.data)) return Buffer.from(obj.data as number[]);
    if (obj.type === 'Date' && typeof obj.data === 'string') return new Date(obj.data);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(obj)) out[k] = decodeValue(x);
    return out;
  }
  return v;
}

/** AAD for one batch: account, session, 'quarantine', batch number and kind. */
const bind = (ctx: KeyContext, batch: number, kind: QuarantineKind): Buffer =>
  aad('quarantine', ctx.accountId, ctx.sessionId, `${batch}:${kind}`);

function check(o: { batch: number; kind: QuarantineKind }): void {
  if (o.kind !== 'history' && o.kind !== 'live') throw new Error('quarantine: kind must be history or live');
  if (!Number.isInteger(o.batch) || o.batch < 1) throw new Error('quarantine: batch must be a positive integer');
}

/**
 * Encrypts one batch with the session's current data key. Dates and Buffers survive the round trip.
 * `batch` is the quarantine_batches.batch number (unique per session).
 */
export async function encryptQuarantineBatch<T = NormalizedMessage[]>(
  db: PoolClient,
  keys: DataKeys,
  ctx: KeyContext,
  batch: number,
  kind: QuarantineKind,
  messages: T,
): Promise<EncryptedQuarantineBatch> {
  check({ batch, kind });
  const { dek, version } = await keys.current(db, ctx);
  const plaintext = Buffer.from(JSON.stringify(encodeValue({ kind, messages })), 'utf8');
  return { ciphertext: seal(dek, plaintext, bind(ctx, batch, kind)), keyVersion: version };
}

/**
 * Decrypts one batch with the data-key version it was sealed with. Throws (without plaintext or key
 * material in the message) when the ciphertext, its AAD or the kind does not match.
 */
export async function decryptQuarantineBatch<T = NormalizedMessage[]>(
  db: PoolClient,
  keys: DataKeys,
  ctx: KeyContext,
  batch: number,
  kind: QuarantineKind,
  ciphertext: Buffer,
  keyVersion: number,
): Promise<T> {
  check({ batch, kind });
  if (!Number.isInteger(keyVersion) || keyVersion < 1) throw new Error('quarantine: bad key version');
  const dek = await keys.get(db, ctx, keyVersion);
  const raw = open(dek, ciphertext, bind(ctx, batch, kind));
  const parsed = decodeValue(JSON.parse(raw.toString('utf8')) as Json) as QuarantineBatch;
  if (!parsed || parsed.kind !== kind || !Array.isArray(parsed.messages)) throw new Error('quarantine: bad batch shape');
  return parsed.messages as T;
}
