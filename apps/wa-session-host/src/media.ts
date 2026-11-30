// Media (plan 4.8): bytes go to the S3 bucket 'media' under a content-addressed key per account
// (`<accountId>/<sha256>.<ext>`), Postgres keeps only a pointer in media_objects.
// - one-to-one (dm) messages on a non-history source: downloaded at once;
// - groups and history: only on demand (downloadMedia for that message id);
// - view-once: never stored, never downloaded.
// Content addressing means a crash between upload and commit leaves at most an orphan object.
// Every function takes a PoolClient already inside withTenant(pool, accountId) (RLS applies).
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { NormalizedMessage } from '@mr-agent/core';
import { BUCKETS } from '@mr-agent/shared';
import {
  S3Client, CreateBucketCommand, HeadBucketCommand, PutObjectCommand, DeleteObjectCommand, GetObjectCommand,
} from '@aws-sdk/client-s3';

export interface MediaS3Options {
  client?: S3Client;
  endpoint?: string;
  region?: string;
  /** Test prefix so parallel test runs never share keys; production leaves it ''. */
  prefix?: string;
  bucket?: string;
}

export interface MediaStore {
  bucket: string;
  /** Creates the bucket when it is missing. */
  ensureBucket(): Promise<void>;
  put(key: string, body: Buffer, mimetype: string | null): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /** Closes an injected client (tests); the default client is left to the process. */
  close?(): void;
}

const DEFAULT_ENDPOINT = 'http://localhost:9000';
const DEFAULT_BUCKET = BUCKETS.media;

/** S3 media store. Credentials come from the environment (S3_ACCESS_KEY / S3_SECRET_KEY), never logged. */
export function createMediaStore(opts: MediaS3Options = {}): MediaStore {
  const bucket = opts.bucket ?? DEFAULT_BUCKET;
  const prefix = opts.prefix ?? '';
  const client = opts.client ?? new S3Client({
    region: opts.region ?? process.env.S3_REGION ?? 'me-central-1',
    endpoint: opts.endpoint ?? process.env.S3_ENDPOINT ?? DEFAULT_ENDPOINT,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? '',
      secretAccessKey: process.env.S3_SECRET_KEY ?? '',
    },
  });
  const withPrefix = (key: string): string => (prefix ? `${prefix}/${key}` : key);
  const notFound = (err: unknown): boolean => {
    const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
    return e?.name === 'NotFound' || e?.name === 'NoSuchBucket' || e?.Code === 'NoSuchBucket' || e?.$metadata?.httpStatusCode === 404;
  };
  return {
    bucket,
    async ensureBucket() {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
      } catch (err) {
        if (!notFound(err)) throw err;
        try {
          await client.send(new CreateBucketCommand({ Bucket: bucket }));
        } catch (createErr) {
          // A concurrent test run may have created it between the HEAD and the CREATE.
          if (!notFound(createErr)) throw createErr;
        }
      }
    },
    async put(key, body, mimetype) {
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key: withPrefix(key), Body: body, ...(mimetype ? { ContentType: mimetype } : {}),
      }));
    },
    async get(key) {
      const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: withPrefix(key) }));
      const bytes = await r.Body?.transformToByteArray();
      return Buffer.from(bytes ?? new Uint8Array());
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: withPrefix(key) }));
    },
    close() { if (opts.client) client.destroy(); },
  };
}

/** The download seam: BaileysEngine.downloadMedia in the host, FakeEngine.downloadMedia in tests. */
export type MediaDownloader = (raw: unknown) => Promise<Buffer>;

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr',
  'application/pdf': 'pdf',
};

const extFor = (mimetype: string | null): string => (mimetype ? EXT[mimetype.toLowerCase()] ?? 'bin' : 'bin');

export const sha256Hex = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** Content-addressed key: per account, by fingerprint, so the same file is stored once (plan 4.8). */
export const mediaKey = (accountId: string, sha: string, mimetype: string | null): string =>
  `${accountId}/${sha}.${extFor(mimetype)}`;

/** Decides at arrival whether this message's media is fetched now (plan 4.8). */
export function shouldDownloadNow(kind: 'dm' | 'group', source: 'live' | 'history', m: Pick<NormalizedMessage, 'viewOnce' | 'media'>): boolean {
  if (m.viewOnce) return false;          // view-once is never stored
  if (!m.media) return false;
  return kind === 'dm' && source === 'live';  // groups and history only on demand
}

export interface StoredMedia { s3Key: string; sha256: string }

/**
 * Stores the bytes (content-addressed) and upserts the pointer for the message. Returns the key and
 * fingerprint. The caller decides when to call it (shouldDownloadNow or an explicit open).
 */
export async function saveMedia(
  db: PoolClient,
  accountId: string,
  sessionId: string,
  messageId: string,
  bytes: Buffer,
  mimetype: string | null,
  store: Pick<MediaStore, 'put'>,
): Promise<StoredMedia> {
  const sha = sha256Hex(bytes);
  const key = mediaKey(accountId, sha, mimetype);
  await store.put(key, bytes, mimetype);
  await db.query(
    `INSERT INTO media_objects (account_id, session_id, message_id, s3_key, sha256, mimetype, size_bytes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (message_id) DO UPDATE SET s3_key = EXCLUDED.s3_key, sha256 = EXCLUDED.sha256,
       mimetype = EXCLUDED.mimetype, size_bytes = EXCLUDED.size_bytes`,
    [accountId, sessionId, messageId, key, sha, mimetype, bytes.length]);
  return { s3Key: key, sha256: sha };
}

/** The pointer stored for a message, or null. */
export async function mediaFor(
  db: PoolClient,
  sessionId: string,
  messageId: string,
): Promise<StoredMedia & { mimetype: string | null; sizeBytes: number | null } | null> {
  const r = await db.query<{ s3_key: string; sha256: string; mimetype: string | null; size_bytes: string | null }>(
    'SELECT s3_key, sha256, mimetype, size_bytes FROM media_objects WHERE session_id = $1 AND message_id = $2',
    [sessionId, messageId]);
  const row = r.rows[0];
  if (!row) return null;
  return { s3Key: row.s3_key, sha256: row.sha256, mimetype: row.mimetype, sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes) };
}

/** Removes the pointer and the object (revoke / expiry, plan 4.16). Never throws for a missing row. */
export async function deleteMedia(
  db: PoolClient,
  sessionId: string,
  messageId: string,
  store: Pick<MediaStore, 'delete'>,
): Promise<boolean> {
  const r = await db.query<{ s3_key: string }>(
    'DELETE FROM media_objects WHERE session_id = $1 AND message_id = $2 RETURNING s3_key',
    [sessionId, messageId]);
  const row = r.rows[0];
  if (!row) return false;
  await store.delete(row.s3_key);
  return true;
}

/**
 * On-demand download (groups and history, plan 4.8): the raw WAMessage stored for the message is handed
 * to the engine's downloadMedia, the bytes are stored and the pointer returned. View-once is refused
 * before any download.
 */
export async function downloadOnDemand(
  db: PoolClient,
  accountId: string,
  sessionId: string,
  messageId: string,
  raw: unknown,
  mimetype: string | null,
  download: MediaDownloader,
  store: Pick<MediaStore, 'put'>,
  viewOnce: boolean,
): Promise<StoredMedia | null> {
  if (viewOnce) return null;
  const bytes = await download(raw);
  return await saveMedia(db, accountId, sessionId, messageId, bytes, mimetype, store);
}
