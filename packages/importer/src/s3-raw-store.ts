// S3-backed RawStore for the export import (plan 10 step 7: the raw upload is deleted once the agent
// confirms, and at most 72 hours after upload, enforced by an S3 lifecycle rule).
// - The bucket is BUCKETS.exports; addressing is path style so a local S3-compatible server works.
// - A missing key reads as null and a missing key deletes as success (delete is idempotent), but any
//   other error is thrown: a failed delete must never look like a deleted file.
// - Keys, credentials and file content never appear in messages or logs; errors carry an SDK error
//   name / status only.
import { S3Client, CreateBucketCommand, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, PutBucketLifecycleConfigurationCommand } from '@aws-sdk/client-s3';
import { BUCKETS } from '@mr-agent/shared';
import type { RawStore } from './raw-store.ts';

/** Plan 10 step 7: the raw export lives at most 72 hours after upload. */
export const EXPORTS_EXPIRE_DAYS = 3;

/**
 * Explicit settings; the caller fills them from S3_ENDPOINT, S3_ACCESS_KEY and S3_SECRET_KEY.
 * Nothing is read from the environment here, so a test can point at a throwaway endpoint.
 */
export interface S3Config {
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
}

export interface S3RawStoreOptions extends S3Config {
  /** Override the bucket (default BUCKETS.exports). */
  bucket?: string;
  client?: S3Client;
}

/** Region default (single local / us-east-1 style bucket). */
export const S3_DEFAULT_REGION = 'us-east-1';

/** A no-op (null) or missing-object S3 error. */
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
export function s3Client(cfg: S3Config): S3Client {
  return new S3Client({
    region: cfg.region ?? S3_DEFAULT_REGION,
    forcePathStyle: true,
    ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
    ...(cfg.accessKeyId && cfg.secretAccessKey
      ? { credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } }
      : {}),
  });
}

/** RawStore over the exports bucket of an S3-compatible server. */
export function s3RawStore(opts: S3RawStoreOptions): RawStore {
  const client = opts.client ?? s3Client(opts);
  const bucket = opts.bucket ?? BUCKETS.exports;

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
        // S3 DeleteObject succeeds for a missing key, so a repeated delete stays idempotent.
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      } catch (err) {
        // No 404 tolerance here: a failed delete must not look deleted.
        throw safeError('delete', err);
      }
    },
  };
}

/** Creates a bucket; "already exists" is success, anything else is a safe error. */
async function createBucket(client: S3Client, bucket: string): Promise<void> {
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw safeError('create', err);
  }
}

/**
 * Creates the exports bucket if it does not exist and sets its lifecycle rule to expire objects
 * EXPORTS_EXPIRE_DAYS days (72 hours) after creation. Returns false if the server does not support
 * lifecycle configuration (the caller should then delete raw files by the database sweeper alone).
 */
export async function ensureExportsLifecycle(opts: S3RawStoreOptions): Promise<boolean> {
  const client = opts.client ?? s3Client(opts);
  const bucket = opts.bucket ?? BUCKETS.exports;
  try {
    // ListObjectsV2 rather than HeadBucket: minimal S3 servers answer bucket listing everywhere.
    await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
  } catch (err) {
    if (!isNotFound(err)) throw safeError('list', err);
    await createBucket(client, bucket);
  }
  try {
    await client.send(new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: {
        Rules: [{
          ID: 'exports-expire-72h',
          Status: 'Enabled',
          Filter: { Prefix: '' },
          Expiration: { Days: EXPORTS_EXPIRE_DAYS },
        }],
      },
    }));
    return true;
  } catch (err) {
    // Servers without lifecycle support reject the call; that is a false, not a crash.
    const name = (err as { name?: string })?.name ?? '';
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    if (/NotImplemented|Unsupported|InvalidRequest|AccessControl|MethodNotAllowed/i.test(name) || status === 501 || status === 405) {
      return false;
    }
    throw safeError('lifecycle', err);
  }
}

