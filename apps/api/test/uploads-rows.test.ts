// Upload routes create rows, store the file and queue the job (BACKEND-REMAINING 0.9 + 2.2).
// Covering: POST /v1/library/docs and POST /v1/exports insert the library_docs / exports row inside
// withTenant (visible only to the owning account), store the file under '<accountId>/<id>' in
// BUCKETS.library / BUCKETS.exports, and enqueue 'library-parse' / 'export-import' with the
// deterministic job id 'doc-<id>' / 'export-<id>'. The job is queued only AFTER the transaction
// committed: the upload may not report an id that was rolled back, and nothing may be queued then.
//
// The blob store and the queue are fakes. The fake blob store records the key it was given in an
// owner-written table (no rows, no message text), so the exact key and bucket can be checked; the
// fake queue remembers whether a tenant transaction was still open when a job arrived.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PoolClient, QueryResultRow } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';
import type { BlobStore, JobQueue } from '../src/deps';

let h: Harness;
let a: Tenant;
let b: Tenant;

/** Keys the fake blob store was asked to store: '<bucket>/<key>'. */
const puts: string[] = [];
/** Pool clients currently checked out by a withTenant transaction (see trackClients). */
let clientsOut = 0;
/** Job (if any) that was queued while a tenant transaction was still open. */
let jobDuringTx: string | null = null;

/**
 * Wraps the pool's connect + release so every checked-out client is counted: a job that arrives
 * while the count is above zero was queued before the database commit (the bug of item 0.9/2.2).
 */
function trackClients(pool: Harness['db']['app']): void {
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => Promise<PoolClient>;
  pool.connect = (async (...args: unknown[]) => {
    const client = await connect(...args);
    clientsOut++;
    const release = client.release.bind(client) as (...a: unknown[]) => void;
    let released = false;
    client.release = ((...a: unknown[]) => {
      if (!released) { released = true; clientsOut--; }
      return release(...a);
    }) as PoolClient['release'];
    return client;
  }) as typeof pool.connect;
}

/** Fake blob store: records the key (never the bytes or the file name). */
function fakeBlobs(): BlobStore {
  return {
    async put(bucket: string, key: string, body: Buffer, contentType: string) {
      puts.push(`${bucket}/${key}`);
      await h.db.owner.query(
        'INSERT INTO upload_audit (s3_key, bucket, bytes, content_type) VALUES ($1, $2, $3, $4)',
        [key, bucket, body.length, contentType]);
    },
  };
}

/** Fake queue: notes any job that arrives while a tenant transaction is still open. */
function fakeQueue(): JobQueue {
  return {
    async add(queue: string, data: object, jobId: string) {
      if (clientsOut > 0 && jobDuringTx === null) jobDuringTx = jobId;
      await h.queues.add(queue, data, jobId);
    },
  };
}

beforeAll(async () => {
  // The SDK's default credential chain probes EC2 metadata when no credentials exist, which stalls
  // every request for seconds. Tests never reach S3 or the network, so harmless values are enough.
  process.env.AWS_ACCESS_KEY_ID ??= 'test';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
  process.env.AWS_REGION ??= 'us-east-1';
  h = await createHarness({ uploadMaxBytes: 4096 });
  // Owner-written audit table (a prefix column): the fake store records every object it stored.
  await h.db.owner.query(`CREATE TABLE upload_audit (
    id bigserial PRIMARY KEY, s3_key text NOT NULL, bucket text NOT NULL,
    bytes int NOT NULL, content_type text NOT NULL, at timestamptz NOT NULL DEFAULT now())`);
  await h.db.owner.query('GRANT SELECT, INSERT ON upload_audit TO app_user');
  await h.db.owner.query('GRANT USAGE, SELECT ON SEQUENCE upload_audit_id_seq TO app_user');
  h.deps.blobs = fakeBlobs();
  h.deps.queues = fakeQueue();
  trackClients(h.db.app);
  a = await h.tenant('Alpha');
  b = await h.tenant('Beta');
}, 60_000);
afterAll(async () => { await h?.close(); });

const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);
const TXT = Buffer.from('12/05/2025, 10:00 - Ada: hello\n');

function multipart(filename: string, body: Buffer, type = 'application/octet-stream') {
  const boundary = '----mrAgentUpload' + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    body,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function upload(t: Tenant, url: string, filename: string, body: Buffer) {
  const m = multipart(filename, body);
  return h.app.inject({ method: 'POST', url, payload: m.payload, headers: { ...t.h, ...m.headers } });
}

/** The row the upload created, read back through the owning tenant (RLS applies). */
const own = <T extends QueryResultRow>(t: Tenant, sql: string, params: unknown[]) =>
  withTenant(h.db.app, t.accountId, async db => (await db.query<T>(sql, params)).rows);
/** The stored objects, by key (owner role: the exact '<accountId>/<id>' string). */
const stored = async (key: string) =>
  (await h.db.owner.query('SELECT bucket, bytes, content_type FROM upload_audit WHERE s3_key = $1', [key])).rows;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('POST /v1/library/docs', () => {
  it('creates the library_docs row, stores <accountId>/<id> and queues doc-<id>', async () => {
    const r = await upload(a, '/v1/library/docs', 'My Statement.pdf', PDF);
    expect(r.statusCode).toBe(200);
    const { docId } = r.json();
    expect(docId).toMatch(UUID);

    const rows = await own<{ id: string; title: string; file_name: string; mime: string; s3_key: string; status: string; account_id: string }>(
      a, 'SELECT id, title, file_name, mime, s3_key, status, account_id FROM library_docs WHERE id = $1', [docId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: docId, title: 'My Statement', file_name: 'My Statement.pdf', mime: 'application/pdf',
      s3_key: `${a.accountId}/${docId}`, status: 'uploaded', account_id: a.accountId,
    });

    // The object went to the library bucket under ids only, with the row's content type.
    expect(await stored(`${a.accountId}/${docId}`)).toEqual([{ bucket: 'library', bytes: PDF.length, content_type: 'application/pdf' }]);
    expect(puts.some(k => k.includes('Statement'))).toBe(false);

    // The job carries the fields of shared/queues.ts and was queued after the transaction.
    expect(h.queues.jobs.find(j => j.jobId === `doc-${docId}`))
      .toEqual({ queue: 'library-parse', data: { accountId: a.accountId, docId }, jobId: `doc-${docId}` });
    expect(jobDuringTx).toBe(null);
  });

  it('is tenant scoped: account B cannot see the row and the key carries the uploading account', async () => {
    const { docId } = (await upload(b, '/v1/library/docs', 'b.pdf', PDF)).json();
    expect(await own(b, 'SELECT id FROM library_docs WHERE id = $1', [docId])).toHaveLength(1);
    expect(await own(a, 'SELECT id FROM library_docs WHERE id = $1', [docId])).toHaveLength(0);
    expect(puts).toContain(`library/${b.accountId}/${docId}`);
  });

  it('a refused upload leaves no row, no object and no job', async () => {
    const before = { objects: puts.length, jobs: h.queues.jobs.length, rows: (await own<{ n: number }>(a, 'SELECT count(*)::int n FROM library_docs', []))[0].n };
    expect((await upload(a, '/v1/library/docs', 'photo.png', PDF)).statusCode).toBe(400);
    expect((await upload(a, '/v1/library/docs', 'fake.pdf', Buffer.from('just text'))).statusCode).toBe(400);
    expect((await upload(a, '/v1/library/docs', 'fake.jpg', Buffer.from('not a pdf at all'))).statusCode).toBe(400);
    expect((await upload(a, '/v1/library/docs', 'big.pdf', Buffer.concat([PDF, Buffer.alloc(5000, 0x41)]))).statusCode).toBe(413);
    const after = { objects: puts.length, jobs: h.queues.jobs.length, rows: (await own<{ n: number }>(a, 'SELECT count(*)::int n FROM library_docs', []))[0].n };
    expect(after).toEqual(before);
  });
});

describe('POST /v1/exports', () => {
  it('creates the exports row of the account session, stores <accountId>/<id> and queues export-<id>', async () => {
    const r = await upload(b, '/v1/exports', 'Chat with Sam.zip', ZIP);
    expect(r.statusCode).toBe(200);
    const { exportId } = r.json();
    expect(exportId).toMatch(UUID);

    const rows = await own<{ id: string; session_id: string; file_name: string; raw_key: string; status: string; account_id: string }>(
      b, 'SELECT id, session_id, file_name, raw_key, status, account_id FROM exports WHERE id = $1', [exportId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: exportId, session_id: b.sessionId, file_name: 'Chat with Sam.zip',
      raw_key: `${b.accountId}/${exportId}`, status: 'uploaded', account_id: b.accountId,
    });
    // raw_key is the ids-only key where the file actually sits, in the exports bucket.
    expect(await stored(rows[0].raw_key)).toEqual([{ bucket: 'exports', bytes: ZIP.length, content_type: 'application/zip' }]);
    expect(puts).not.toContain(`library/${b.accountId}/${exportId}`);

    expect(h.queues.jobs.find(j => j.jobId === `export-${exportId}`))
      .toEqual({ queue: 'export-import', data: { accountId: b.accountId, exportId }, jobId: `export-${exportId}` });
    expect(jobDuringTx).toBe(null);
  });

  it('takes a .txt transcript the same way', async () => {
    const r = await upload(b, '/v1/exports', 'Chat with Ada.txt', TXT);
    expect(r.statusCode).toBe(200);
    const { exportId } = r.json();
    const rows = await own<{ raw_key: string; session_id: string }>(b, 'SELECT raw_key, session_id FROM exports WHERE id = $1', [exportId]);
    expect(rows[0]).toEqual({ raw_key: `${b.accountId}/${exportId}`, session_id: b.sessionId });
    expect(await stored(`${b.accountId}/${exportId}`)).toEqual([{ bucket: 'exports', bytes: TXT.length, content_type: 'text/plain' }]);
  });

  it('is tenant scoped: account A never sees B exports, and a refused upload stores nothing', async () => {
    const { exportId } = (await upload(b, '/v1/exports', 'mine.txt', Buffer.from('a: b\n'))).json();
    expect(await own(a, 'SELECT id FROM exports WHERE id = $1', [exportId])).toHaveLength(0);
    const before = puts.length;
    expect((await upload(a, '/v1/exports', 'x.pdf', PDF)).statusCode).toBe(400);
    expect((await upload(a, '/v1/exports', 'x.csv', Buffer.from('a,b\n'))).statusCode).toBe(400);
    expect(puts.length).toBe(before);
  });
});

describe('upload order: row and object first, job only after the commit', () => {
  it('no row and no job when the transaction fails after the object was stored', async () => {
    // Make the fake store's audit insert fail for one upload: the put runs inside the upload's
    // transaction and throws, so nothing commits and nothing may be queued or left behind.
    await h.db.owner.query('ALTER TABLE upload_audit RENAME TO upload_audit_hold');
    await h.db.owner.query(`CREATE TABLE upload_audit (
      id bigserial PRIMARY KEY, s3_key text NOT NULL, bucket text NOT NULL,
      bytes int NOT NULL, content_type text NOT NULL, CHECK (bytes < 0))`);
    const putsBefore = puts.length;
    const jobsBefore = h.queues.jobs.length;
    try {
      const r = await upload(a, '/v1/library/docs', 'rollback.txt', Buffer.from('rollback me'));
      expect(r.statusCode).toBe(500);
    } finally {
      await h.db.owner.query('DROP TABLE upload_audit');
      await h.db.owner.query('ALTER TABLE upload_audit_hold RENAME TO upload_audit');
    }
    expect(puts.length).toBe(putsBefore + 1);                  // the put did run
    expect(h.queues.jobs.length).toBe(jobsBefore);             // the job never was queued
    const rows = await own<{ n: number }>(a, "SELECT count(*)::int n FROM library_docs WHERE file_name = 'rollback.txt'", []);
    expect(rows[0].n).toBe(0);                                 // and the row rolled back
  }, 30_000);
});
