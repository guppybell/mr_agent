// Tests for packages/library/src/s3-doc-store.ts (plan 9 / 10: library documents live in the S3
// `library` bucket, keys are ids only, removal is file-first). Real local S3 (S3_ENDPOINT, default
// http://localhost:9000) plus real Postgres via createTestDb/seedAccount, throwaway database.
// Random keys, always cleaned up; nothing about keys, credentials or content is printed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import { BUCKETS } from '@mr-agent/shared';
import {
  memoryDocStore,
  s3DocStore,
  ensureDocBucket,
  docKeyFor,
  uploadDocument,
  removeDocument,
  type DocStore,
} from '../src/s3-doc-store';

const cfg = {
  endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
  accessKeyId: process.env.S3_ACCESS_KEY ?? 'mr_agent',
  secretAccessKey: process.env.S3_SECRET_KEY ?? 'mr_agent_dev_secret',
  region: 'us-east-1',
};

let db: TestDb;
let pool: Pool;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
const store: DocStore = s3DocStore(cfg);
const cleanup: string[] = [];

function bytes(n = 32): Uint8Array {
  return new Uint8Array(randomBytes(n));
}

/** The library_docs row of a doc, read as that tenant (RLS applies). */
async function row(accountId: string, docId: string) {
  return withTenant(pool, accountId, async (tx) => {
    const r = await tx.query<{ id: string; status: string; s3_key: string | null; error: string | null; file_sha256: string }>(
      'SELECT id, status, s3_key, error, file_sha256 FROM library_docs WHERE id = $1::uuid', [docId]);
    return r.rows[0] ?? null;
  });
}

beforeAll(async () => {
  await ensureDocBucket(cfg);
  db = await createTestDb();
  pool = db.app;
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 60_000);

afterAll(async () => {
  for (const key of cleanup) await store.delete(key).catch(() => {});
  if (db) await db.drop();
}, 60_000);

describe('memoryDocStore', () => {
  it('put/get/delete round trip, missing key reads null', async () => {
    const m = memoryDocStore();
    const b = bytes();
    await m.put('k1', b);
    expect(await m.get('k1')).toEqual(b);
    await m.delete('k1');
    expect(await m.get('k1')).toBeNull();
    await expect(m.delete('k1')).resolves.toBeUndefined();
    b[0] = b[0] ^ 0xff;
    const expected = new Uint8Array(b);      // what was stored
    await m.put('k2', b);
    b[0] = b[0] ^ 0xff;                      // caller mutates its buffer afterwards
    expect(await m.get('k2')).toEqual(expected); // the store kept a copy
    const again = await m.get('k2');
    again![1] = 0;                           // caller mutates the returned buffer
    expect((await m.get('k2'))![1]).toBe(expected[1]);
  });
});

describe('s3DocStore', () => {
  it('put/get/delete round trip on the real library bucket', async () => {
    const key = `library/test/${randomBytes(8).toString('hex')}`;
    cleanup.push(key);
    const b = bytes(100);
    await store.put(key, b);
    expect(await store.get(key)).toEqual(b);
    await store.delete(key);
    expect(await store.get(key)).toBeNull();
    await expect(store.delete(key)).resolves.toBeUndefined(); // missing key delete succeeds
  });

  it('get returns null for a missing key', async () => {
    expect(await store.get(`library/test/${randomBytes(8).toString('hex')}`)).toBeNull();
  });
});

describe('docKeyFor', () => {
  it('is built from ids only, never a file name', () => {
    const accountId = randomUUID();
    const docId = randomUUID();
    const key = docKeyFor(accountId, docId);
    expect(key).toBe(`${BUCKETS.library}/${accountId}/${docId}`);
    expect(key).not.toContain('.pdf');
    expect(key).not.toContain('brochure');
  });

  it('rejects invalid uuids', () => {
    expect(() => docKeyFor('not-a-uuid', randomUUID())).toThrow(TypeError);
    expect(() => docKeyFor(randomUUID(), 'brochure.pdf')).toThrow(TypeError);
  });
});

describe('uploadDocument', () => {
  it('stores the file under the id key and records s3_key', async () => {
    const b = bytes();
    const r = await uploadDocument(pool, store, A.accountId, {
      bytes: b, title: 'Marina Gate brochure', fileName: 'brochure.pdf', mime: 'application/pdf',
    });
    expect(r.duplicate).toBe(false);
    expect(r.key).toBe(docKeyFor(A.accountId, r.docId));
    expect(r.key).not.toContain('brochure');
    expect(await store.get(r.key)).toEqual(b);
    const got = await row(A.accountId, r.docId);
    expect(got?.s3_key).toBe(r.key);
    expect(got?.file_sha256).toHaveLength(64);
    expect(await removeDocument(pool, store, A.accountId, r.docId)).toBe(true);
    expect(await row(A.accountId, r.docId)).toBeNull();
    expect(await store.get(r.key)).toBeNull();
  });

  it('a duplicate re-uploads nothing', async () => {
    const b = bytes();
    const first = await uploadDocument(pool, store, A.accountId, { bytes: b, title: 'Dup one' });
    let puts = 0;
    const counting: DocStore = {
      put: async (k, v) => { puts++; return store.put(k, v); },
      get: (k) => store.get(k),
      delete: (k) => store.delete(k),
    };
    const second = await uploadDocument(pool, counting, A.accountId, { bytes: b, title: 'Dup two' });
    expect(second.duplicate).toBe(true);
    expect(second.docId).toBe(first.docId);
    expect(puts).toBe(0);
    expect(await removeDocument(pool, store, A.accountId, first.docId)).toBe(true);
  });

  it('a duplicate whose stored row has no s3_key gets the file uploaded', async () => {
    const b = bytes();
    const first = await uploadDocument(pool, store, A.accountId, { bytes: b, title: 'Lost file' });
    const key = docKeyFor(A.accountId, first.docId);
    // Simulate a row whose file was never stored (e.g. an upload that failed before S3 had it).
    await withTenant(pool, A.accountId, (tx) => tx.query('UPDATE library_docs SET s3_key = NULL WHERE id = $1::uuid', [first.docId]));
    const second = await uploadDocument(pool, store, A.accountId, { bytes: b, title: 'Lost file' });
    expect(second.duplicate).toBe(true);
    expect(second.docId).toBe(first.docId);
    expect(await store.get(key)).toEqual(b);
    expect((await row(A.accountId, first.docId))?.s3_key).toBe(key);
    expect(await removeDocument(pool, store, A.accountId, first.docId)).toBe(true);
  });

  it('a failed put marks the doc failed and throws', async () => {
    const b = bytes();
    const failing: DocStore = {
      put: async () => { throw new Error('storage down'); },
      get: async () => null,
      delete: async () => {},
    };
    let err: Error | null = null;
    try {
      await uploadDocument(pool, failing, A.accountId, { bytes: b, title: 'Will fail' });
    } catch (e) { err = e as Error; }
    expect(err).not.toBeNull();
    expect(err!.message).toBe('storage down');
    const found = await withTenant(pool, A.accountId, (tx) =>
      tx.query<{ id: string; status: string; s3_key: string | null }>(
        "SELECT id, status, s3_key FROM library_docs WHERE file_sha256 = encode(sha256($1::bytea), 'hex')",
        [Buffer.from(b)]));
    expect(found.rows.length).toBe(1);
    expect(found.rows[0].status).toBe('failed');
    expect(found.rows[0].s3_key).toBeNull();
  });

  it('honours maxBytes', async () => {
    await expect(uploadDocument(pool, store, A.accountId, { bytes: bytes(64), title: 'Too big', maxBytes: 10 }))
      .rejects.toThrow(RangeError);
  });
});

describe('removeDocument', () => {
  it('deletes the file first, then the doc', async () => {
    const r = await uploadDocument(pool, store, A.accountId, { bytes: bytes(), title: 'Order' });
    const order: string[] = [];
    const traced: DocStore = {
      put: (k, v) => store.put(k, v),
      get: (k) => store.get(k),
      delete: async (k) => { order.push('file'); return store.delete(k); },
    };
    expect(await removeDocument(pool, traced, A.accountId, r.docId)).toBe(true);
    expect(order).toEqual(['file']);
    expect(await row(A.accountId, r.docId)).toBeNull();
  });

  it('a failed file delete throws and keeps the doc', async () => {
    const r = await uploadDocument(pool, store, A.accountId, { bytes: bytes(), title: 'Keep' });
    const failing: DocStore = {
      put: (k, v) => store.put(k, v),
      get: (k) => store.get(k),
      delete: async () => { throw new Error('delete denied'); },
    };
    await expect(removeDocument(pool, failing, A.accountId, r.docId)).rejects.toThrow('delete denied');
    expect(await row(A.accountId, r.docId)).not.toBeNull();
    expect(await store.get(r.key)).not.toBeNull();
    expect(await removeDocument(pool, store, A.accountId, r.docId)).toBe(true);
  });

  it('account B cannot remove account A\'s document', async () => {
    const r = await uploadDocument(pool, store, A.accountId, { bytes: bytes(), title: 'Mine only' });
    expect(await removeDocument(pool, store, B.accountId, r.docId)).toBe(false);
    expect(await row(A.accountId, r.docId)).not.toBeNull();
    expect(await store.get(r.key)).not.toBeNull();
    expect(await removeDocument(pool, store, A.accountId, r.docId)).toBe(true);
  });

  it('removes a doc whose row has no s3_key, deleting the docKeyFor fallback key', async () => {
    // createDoc only: a row with no stored file (failed upload or doc made without bytes).
    let docId = '';
    await withTenant(pool, A.accountId, async (tx) => {
      const r = await tx.query<{ id: string }>(
        "INSERT INTO library_docs (account_id, title) VALUES ($1::uuid, 'No file') RETURNING id", [A.accountId]);
      docId = r.rows[0].id;
    });
    const key = docKeyFor(A.accountId, docId);
    await store.put(key, bytes());
    cleanup.push(key);
    const got = await row(A.accountId, docId);
    expect(got?.s3_key).toBeNull();
    expect(await store.get(key)).not.toBeNull();
    expect(await removeDocument(pool, store, A.accountId, docId)).toBe(true);
    expect(await row(A.accountId, docId)).toBeNull();
    expect(await store.get(key)).toBeNull();
  });

  it('a doc without s3_key in another account is not removed', async () => {
    let docId = '';
    await withTenant(pool, A.accountId, async (tx) => {
      const r = await tx.query<{ id: string }>(
        "INSERT INTO library_docs (account_id, title) VALUES ($1::uuid, 'No file B') RETURNING id", [A.accountId]);
      docId = r.rows[0].id;
    });
    expect(await removeDocument(pool, store, B.accountId, docId)).toBe(false);
    expect(await row(A.accountId, docId)).not.toBeNull();
    expect(await removeDocument(pool, store, A.accountId, docId)).toBe(true);
  });

  it('unknown or invalid ids remove nothing and return false', async () => {
    expect(await removeDocument(pool, store, A.accountId, randomUUID())).toBe(false);
    expect(await removeDocument(pool, store, A.accountId, 'nope')).toBe(false);
  });
});
