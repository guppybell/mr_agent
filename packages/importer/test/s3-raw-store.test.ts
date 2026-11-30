// Tests for packages/importer/src/s3-raw-store.ts (plan 10 step 7: the raw export lives at most
// 72 hours and is enforced by an S3 lifecycle rule). Runs against the real local S3
// (S3_ENDPOINT, default http://localhost:9000) with the dev credentials from .env.example.
// Random keys per test, always cleaned up. No key, secret or content is ever printed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  S3Client, HeadObjectCommand, GetBucketLifecycleConfigurationCommand, CreateBucketCommand,
  PutObjectCommand, ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { BUCKETS } from '@mr-agent/shared';
import { s3RawStore, ensureExportsLifecycle, EXPORTS_EXPIRE_DAYS, type S3Config } from '../src/s3-raw-store';

const cfg: S3Config = {
  endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
  accessKeyId: process.env.S3_ACCESS_KEY ?? 'mr_agent',
  secretAccessKey: process.env.S3_SECRET_KEY ?? 'mr_agent_dev_secret',
  region: 'us-east-1',
};

const admin = new S3Client({
  region: 'us-east-1',
  forcePathStyle: true,
  endpoint: cfg.endpoint,
  credentials: { accessKeyId: cfg.accessKeyId!, secretAccessKey: cfg.secretAccessKey! },
});

/** A random key in the exports bucket (never a real file name). */
function randKey(): string {
  return `test/${randomBytes(8).toString('hex')}/export.txt`;
}

const store = s3RawStore(cfg);
const created: string[] = [];

beforeAll(async () => {
  try {
    await admin.send(new CreateBucketCommand({ Bucket: BUCKETS.exports }));
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw e;
  }
});

afterAll(async () => {
  for (const key of created) await store.delete(key).catch(() => {});
  await admin.send(new ListObjectsV2Command({ Bucket: BUCKETS.exports, Prefix: 'test/' })).then(async (r) => {
    for (const o of r.Contents ?? []) if (o.Key) await store.delete(o.Key).catch(() => {});
  }).catch(() => {});
});

describe('s3RawStore', () => {
  it('puts and gets bytes round trip', async () => {
    const key = randKey(); created.push(key);
    const bytes = new Uint8Array(randomBytes(64));
    await store.put(key, bytes);
    const back = await store.get(key);
    expect(back).not.toBeNull();
    expect(Buffer.from(back!).equals(Buffer.from(bytes))).toBe(true);
  });

  it('get returns null for a missing key', async () => {
    expect(await store.get(randKey())).toBeNull();
  });

  it('delete of a missing key succeeds', async () => {
    await expect(store.delete(randKey())).resolves.toBeUndefined();
  });

  it('delete of an existing key removes it', async () => {
    const key = randKey(); created.push(key);
    await store.put(key, new Uint8Array([1, 2, 3]));
    await store.delete(key);
    expect(await store.get(key)).toBeNull();
    await expect(admin.send(new HeadObjectCommand({ Bucket: BUCKETS.exports, Key: key }))).rejects.toBeTruthy();
    // A second delete stays idempotent.
    await expect(store.delete(key)).resolves.toBeUndefined();
  });

  it('throws (does not swallow) other errors: unreachable endpoint', async () => {
    // Port 1 refuses the connection: a transport error, never a "missing object".
    const offline = s3RawStore({ ...cfg, endpoint: 'http://127.0.0.1:1' });
    await expect(offline.get('a.txt')).rejects.toBeTruthy();
    await expect(offline.put('a.txt', new Uint8Array([1]))).rejects.toBeTruthy();
    await expect(offline.delete('a.txt')).rejects.toBeTruthy();
  });

  it('a failing delete is thrown and the file stays (never looks deleted)', async () => {
    const key = randKey(); created.push(key);
    await store.put(key, new Uint8Array([9]));

    let calls = 0;
    const faulty = {
      send: async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name !== 'DeleteObjectCommand') throw new Error('unexpected command');
        calls++;
        const err = new Error('delete denied');
        err.name = 'AccessDenied';
        throw err;
      },
    } as unknown as S3Client;
    const broken = s3RawStore({ ...cfg, client: faulty });
    await expect(broken.delete(key)).rejects.toBeTruthy();
    expect(calls).toBe(1);
    // The object is still there after the failed delete.
    expect(await store.get(key)).toEqual(new Uint8Array([9]));
  });

  it('get rethrows non-404 errors', async () => {
    const faulty = {
      send: async () => {
        const err = new Error('denied');
        err.name = 'AccessDenied';
        (err as unknown as { $metadata: { httpStatusCode: number } }).$metadata = { httpStatusCode: 403 };
        throw err;
      },
    } as unknown as S3Client;
    const broken = s3RawStore({ ...cfg, client: faulty });
    await expect(broken.get('x.txt')).rejects.toThrow(/AccessDenied/);
  });

  it('round trip stays consistent after an error (store is reusable)', async () => {
    const missing = `no-such-bucket-${randomBytes(6).toString('hex')}`;
    const bad = s3RawStore({ ...cfg, bucket: missing });
    // Whether this server errors or auto-creates the bucket, the real store keeps working after.
    await bad.put('a.txt', new Uint8Array([1])).catch(() => {});
    const key = randKey(); created.push(key);
    await store.put(key, new Uint8Array([7]));
    expect(await store.get(key)).toEqual(new Uint8Array([7]));
  });

  it('errors carry no key, credential or content', async () => {
    const missing = `no-such-bucket-${randomBytes(6).toString('hex')}`;
    const secretKey = `leak-check-${randomBytes(8).toString('hex')}.txt`;
    const bad = s3RawStore({ ...cfg, bucket: missing });
    let msg = '';
    try { await bad.delete(secretKey); } catch (e) { msg = (e as Error).message; }
    expect(msg).not.toBe('');
    expect(msg).not.toContain(secretKey);
    expect(msg).not.toContain(cfg.secretAccessKey!);
    expect(msg).not.toContain(cfg.accessKeyId!);
    expect(msg).not.toContain(missing);
  });
});

describe('ensureExportsLifecycle', () => {
  it('sets an exports rule that expires objects after 72 hours (3 days)', async () => {
    const ok = await ensureExportsLifecycle(cfg);
    expect(typeof ok).toBe('boolean');
    expect(EXPORTS_EXPIRE_DAYS).toBe(3);
    if (!ok) return; // server without lifecycle support: allowed, reported as false
    const r = await admin.send(new GetBucketLifecycleConfigurationCommand({ Bucket: BUCKETS.exports }));
    const rules = r.Rules ?? [];
    expect(rules.length).toBeGreaterThan(0);
    const expiring = rules.filter((x) => x.Status === 'Enabled' && x.Expiration?.Days !== undefined);
    expect(expiring.length).toBeGreaterThan(0);
    expect(expiring.some((x) => x.Expiration!.Days === 3)).toBe(true);
  });

  it('returns false when the server does not support lifecycle', async () => {
    // A fake client that rejects lifecycle configuration the way a minimal S3 server can.
    const fake = {
      send: async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'PutBucketLifecycleConfigurationCommand') {
          const err = new Error('not implemented');
          err.name = 'NotImplemented';
          throw err;
        }
        return {};
      },
    } as unknown as S3Client;
    await expect(ensureExportsLifecycle({ ...cfg, client: fake })).resolves.toBe(false);
  });

  it('creates the bucket when it is missing', async () => {
    const bucket = `test-bucket-${randomBytes(6).toString('hex')}`;
    const ok = await ensureExportsLifecycle({ ...cfg, bucket });
    expect(typeof ok).toBe('boolean');
    // The bucket now exists, so a put succeeds.
    await admin.send(new PutObjectCommand({ Bucket: bucket, Key: 'x.txt', Body: 'x' }));
  });
});
