// S3 file storage for library documents (plan 9 / 10 step 1): DocStore seam + memory and S3 stores,
// the key scheme, and the upload / remove use cases over library_docs (migration 400).
//
// Rules encoded here:
// - keys are ids only: `library/<accountId>/<docId>`, never a file name (file names can carry
//   personal data), and invalid uuids are rejected before any object is touched;
// - the bucket is BUCKETS.library, path-style addressing, region us-east-1 by default;
// - credentials, keys, file names and content never reach an error or a log (S3 errors are reduced
//   to the SDK error name and HTTP status);
// - a duplicate upload stores nothing new unless the existing row has no s3_key, in which case the
//   file is saved under that row's key and recorded through withTenant;
// - a failed put marks the document failed and the error is thrown;
// - removal deletes the file first and the document after, only for a document of that account.
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { BUCKETS } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import {
  S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { createDoc, deleteDoc, markDocFailed, type PrivacyLevel } from './store.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Same explicit settings as the importer's S3 store; callers fill them from S3_ENDPOINT etc. */
export interface S3Config {
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
}

export interface S3DocStoreOptions extends S3Config {
  /** Override the bucket (default BUCKETS.library). */
  bucket?: string;
  client?: S3Client;
}

/** Region default (single local / us-east-1 style bucket). */
export const S3_DEFAULT_REGION = 'us-east-1';

/** The only way bytes reach storage; memoryDocStore is for tests and local runs. */
export interface DocStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** In-memory DocStore for tests and local runs. Copies on put, so callers cannot alias bytes. */
export function memoryDocStore(): DocStore {
  const files = new Map<string, Uint8Array>();
  return {
    async put(key, bytes) {
      files.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      const f = files.get(key);
      return f === undefined ? null : new Uint8Array(f);
    },
    async delete(key) {
      files.delete(key);
    },
  };
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.Code === 'NoSuchKey')
    || e?.$metadata?.httpStatusCode === 404;
}

/** Error text without the key, the credentials or the object body: SDK name and status only. */
function safeError(what: string, err: unknown): Error {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  const name = typeof e?.name === 'string' ? e.name : 'unknown error';
  const status = e?.$metadata?.httpStatusCode;
  return new Error(`s3 ${what} failed: ${name}${status ? ` (${status})` : ''}`);
}

/** Builds the client from explicit settings (path style, so any S3-compatible endpoint works). */
function s3Client(cfg: S3Config): S3Client {
  return new S3Client({
    region: cfg.region ?? S3_DEFAULT_REGION,
    forcePathStyle: true,
    ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
    ...(cfg.accessKeyId && cfg.secretAccessKey
      ? { credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } }
      : {}),
  });
}

/** DocStore over the library bucket of an S3-compatible server. */
export function s3DocStore(opts: S3DocStoreOptions = {}): DocStore {
  const client = opts.client ?? s3Client(opts);
  const bucket = opts.bucket ?? BUCKETS.library;

  return {
    async put(key, bytes) {
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes }));
      } catch (err) {
        throw safeError('put', err);
      }
    },
    async get(key) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!r.Body) return null;
        return await r.Body.transformToByteArray();
      } catch (err) {
        if (isNotFound(err)) return null;
        throw safeError('get', err);
      }
    },
    async delete(key) {
      try {
        // DeleteObject succeeds for a missing key, so a repeated delete stays idempotent.
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      } catch (err) {
        // No 404 tolerance: a failed delete must not look deleted.
        throw safeError('delete', err);
      }
    },
  };
}

/** Creates the store's bucket if it does not exist (used by setup and by the ops runbook). */
export async function ensureDocBucket(opts: S3DocStoreOptions = {}): Promise<void> {
  const client = opts.client ?? s3Client(opts);
  const bucket = opts.bucket ?? BUCKETS.library;
  try {
    // ListObjectsV2 rather than HeadBucket: minimal S3 servers answer bucket listing everywhere.
    await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
  } catch (err) {
    if (!isNotFound(err)) throw safeError('list', err);
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch (err2) {
      const name = (err2 as { name?: string })?.name;
      if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw safeError('create', err2);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Keys

/** `library/<accountId>/<docId>`; ids only, both must be uuids. A file name never enters a key. */
export function docKeyFor(accountId: string, docId: string): string {
  if (typeof accountId !== 'string' || !UUID.test(accountId)) throw new TypeError('docKeyFor: accountId must be a uuid');
  if (typeof docId !== 'string' || !UUID.test(docId)) throw new TypeError('docKeyFor: docId must be a uuid');
  return `${BUCKETS.library}/${accountId.toLowerCase()}/${docId.toLowerCase()}`;
}

// ---------------------------------------------------------------------------------------------
// Upload

export interface UploadDocInput {
  bytes: Uint8Array;
  title: string;
  fileName?: string | null;
  mime?: string | null;
  asOf?: string | null;
  validUntil?: string | null;
  privacyLevel?: PrivacyLevel;
  maxBytes?: number;
}

export interface UploadDocResult {
  docId: string;
  duplicate: boolean;
  key: string;
}

/** Stored s3_key of a document row in this account (null when there is none). */
async function storedKey(pool: Pool, accountId: string, docId: string): Promise<string | null> {
  const found = await docRowKey(pool, accountId, docId);
  return found === null ? null : found.s3Key;
}

/**
 * The row of a document in this account: `null` when no such row exists (unknown id or another
 * account), otherwise its s3_key, which may itself be null when no file was ever stored.
 */
async function docRowKey(
  pool: Pool, accountId: string, docId: string,
): Promise<{ s3Key: string | null } | null> {
  return withTenant(pool, accountId, async (db) => {
    const r = await db.query<{ s3_key: string | null }>(
      'SELECT s3_key FROM library_docs WHERE id = $1::uuid', [docId]);
    return r.rows.length === 0 ? null : { s3Key: r.rows[0].s3_key };
  });
}

/** Records the object key on the row (and clears a previous upload failure). */
async function recordKey(pool: Pool, accountId: string, docId: string, key: string): Promise<void> {
  await withTenant(pool, accountId, async (db) => {
    await db.query(
      "UPDATE library_docs SET s3_key = $1, status = CASE WHEN status = 'failed' THEN 'uploaded' ELSE status END, error = NULL WHERE id = $2::uuid",
      [key, docId]);
  });
}

/**
 * Uploads one document: hashes the bytes, creates (or finds) the row via createDoc, saves the file
 * under docKeyFor(accountId, docId) and records the key. A duplicate re-uploads nothing.
 */
export async function uploadDocument(
  pool: Pool, store: DocStore, accountId: string, input: UploadDocInput,
): Promise<UploadDocResult> {
  if (!input || !(input.bytes instanceof Uint8Array)) throw new TypeError('uploadDocument: bytes are required');
  if (typeof input.title !== 'string' || input.title.trim() === '') throw new TypeError('uploadDocument: title is required');
  if (input.maxBytes !== undefined && input.bytes.byteLength > input.maxBytes) {
    throw new RangeError(`uploadDocument: file is ${input.bytes.byteLength} bytes, limit is ${input.maxBytes}`);
  }
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');

  const { docId, duplicate } = await createDoc(pool, accountId, {
    title: input.title,
    fileName: input.fileName ?? null,
    mime: input.mime ?? null,
    fileSha256: sha256,
    asOf: input.asOf ?? null,
    validUntil: input.validUntil ?? null,
    privacyLevel: input.privacyLevel,
  });
  const key = docKeyFor(accountId, docId);

  if (duplicate && (await storedKey(pool, accountId, docId)) !== null) {
    return { docId, duplicate: true, key };
  }

  try {
    await store.put(key, input.bytes);
  } catch (err) {
    // The row must not claim an upload that failed; the reason is the SDK name/status only.
    const reason = err instanceof Error ? err.message : 'upload failed';
    await markDocFailed(pool, accountId, docId, reason).catch(() => {});
    throw err;
  }
  await recordKey(pool, accountId, docId, key);
  return { docId, duplicate, key };
}

// ---------------------------------------------------------------------------------------------
// Remove

/**
 * Deletes a document of this account: its file first (so a failed delete leaves the row and the
 * file consistent), then the row with every chunk and fact. Returns false only when no such row
 * exists in this account (unknown id or another account); a row without an s3_key (failed upload,
 * or a doc made by createDoc only) still gets its file, under the docKeyFor fallback, and the row
 * removed. Deleting a missing file is not an error.
 */
export async function removeDocument(pool: Pool, store: DocStore, accountId: string, docId: string): Promise<boolean> {
  if (typeof docId !== 'string' || !UUID.test(docId)) return false;
  const key = docKeyFor(accountId, docId);
  const found = await docRowKey(pool, accountId, docId);
  if (found === null) return false;
  await store.delete(found.s3Key || key);
  await deleteDoc(pool, accountId, docId);
  return true;
}
