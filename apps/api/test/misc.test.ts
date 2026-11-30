// misc routes: events catch-up, push subscriptions, library/export uploads. Two tenants everywhere.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';
import { appendUiEvent } from '../../../packages/db/src/ui-events';

let h: Harness;
let a: Tenant;
let b: Tenant;
const missing = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  h = await createHarness({ uploadMaxBytes: 4096 });
  a = await h.tenant('Alpha');
  b = await h.tenant('Beta');
}, 60_000);
afterAll(async () => { await h?.close(); });

const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);
const CSV = Buffer.from('name,phone\nAda,971500000001\n');

function multipart(filename: string, body: Buffer, type = 'application/octet-stream') {
  const boundary = '----mrAgentTest' + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    body,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const upload = (t: Tenant, url: string, filename: string, body: Buffer) => {
  const m = multipart(filename, body);
  return h.app.inject({ method: 'POST', url, payload: m.payload, headers: { ...t.h, ...m.headers } });
};

const push = (t: Tenant, body: object) => h.app.inject({ method: 'POST', url: '/v1/push/subscribe', payload: body, headers: t.h });
const events = (t: Tenant, qs: string) => h.app.inject({ method: 'GET', url: `/v1/events${qs}`, headers: t.h });

describe('GET /v1/events', () => {
  it('returns the session envelopes after since, oldest first, ids only', async () => {
    const s1 = await withTenant(h.db.app, a.accountId, async db =>
      appendUiEvent(db, a.accountId, a.sessionId, { type: 'chat.updated', chatId: missing }));
    const s2 = await withTenant(h.db.app, a.accountId, async db =>
      appendUiEvent(db, a.accountId, a.sessionId, { type: 'session.state', sessionId: a.sessionId, state: 'connected', restriction: 'none' }));
    const all = await events(a, `?sessionId=${a.sessionId}`);
    expect(all.statusCode).toBe(200);
    const list = all.json();
    expect(list.map((e: { seq: number }) => e.seq)).toEqual([s1, s2]);
    expect(list[1]).toMatchObject({ sessionId: a.sessionId, event: { type: 'session.state', state: 'connected' } });
    expect(typeof list[0].at).toBe('string');
    const after = (await events(a, `?sessionId=${a.sessionId}&since=${s1}`)).json();
    expect(after.map((e: { seq: number }) => e.seq)).toEqual([s2]);
    expect((await events(a, `?sessionId=${a.sessionId}&since=999999`)).json()).toEqual([]);
    // default since is 0
    expect((await events(a, `?sessionId=${a.sessionId}`)).json().length).toBe(2);
  });
  it('validates the query and answers 400 for a bad since', async () => {
    expect((await events(a, '')).statusCode).toBe(400);
    expect((await events(a, `?sessionId=${a.sessionId}&since=-1`)).statusCode).toBe(400);
    expect((await events(a, `?sessionId=${a.sessionId}&since=abc`)).statusCode).toBe(400);
  });
  it('another tenant or unknown session answers 404, a non-uuid answers 404', async () => {
    expect((await events(b, `?sessionId=${a.sessionId}`)).statusCode).toBe(404);
    expect((await events(b, `?sessionId=${a.sessionId}&since=0`)).json().error.code).toBe('not_found');
    expect((await events(a, `?sessionId=${missing}`)).statusCode).toBe(404);
    expect((await events(a, '?sessionId=not-a-uuid')).statusCode).toBe(404);
    expect((await events(b, `?sessionId=${b.sessionId}`)).statusCode).toBe(200);
  });
  it('requires a bearer token', async () => {
    expect((await h.app.inject({ method: 'GET', url: `/v1/events?sessionId=${a.sessionId}` })).statusCode).toBe(401);
  });
});

describe('POST /v1/push/subscribe', () => {
  const keys = { p256dh: 'BPabc_-123', auth: 'auth-123' };
  const devices = async (t: Tenant) =>
    (await h.db.owner.query('SELECT platform, endpoint, p256dh, auth, user_id, account_id FROM push_devices WHERE account_id = $1 ORDER BY endpoint', [t.accountId])).rows;

  it('stores a web subscription for the signed-in user and replaces it on re-subscribe', async () => {
    const r = await push(a, { endpoint: 'https://push.example.com/send/abc', keys });
    expect(r.statusCode).toBe(200);
    const again = await push(a, { platform: 'web', endpoint: 'https://push.example.com/send/abc', keys: { p256dh: 'BPnew', auth: 'auth-new' } });
    expect(again.statusCode).toBe(200);
    const rows = await devices(a);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ platform: 'web', endpoint: 'https://push.example.com/send/abc', p256dh: 'BPnew', user_id: a.userId });
  });
  it('defaults to web and refuses a web subscription without both keys', async () => {
    expect((await push(a, { endpoint: 'https://push.example.com/send/nokeys' })).statusCode).toBe(400);
    expect((await push(a, { endpoint: 'https://push.example.com/send/onekey', keys: { p256dh: 'x' } })).statusCode).toBe(400);
  });
  it('refuses localhost, bare IPs, .local, .internal and non-https endpoints', async () => {
    for (const endpoint of [
      'https://localhost/push', 'https://127.0.0.1/push', 'http://159.203.10.1/push', 'https://10.0.0.5/push',
      'https://[::1]/push', 'https://printer.local/push', 'https://svc.internal/push', 'http://push.example.com/push',
      'not a url',
    ]) {
      expect((await push(a, { endpoint, keys })).statusCode, endpoint).toBe(400);
    }
  });
  it('accepts an expo token without keys', async () => {
    const r = await push(b, { platform: 'expo', endpoint: 'ExponentPushToken[abcDEF123]' });
    expect(r.statusCode).toBe(200);
    expect(await devices(b)).toMatchObject([{ platform: 'expo', p256dh: null, auth: null }]);
  });
  it('is tenant scoped: each account only sees and writes its own devices', async () => {
    const before = (await devices(a)).length;
    expect((await push(b, { endpoint: 'https://push.example.com/send/b1', keys })).statusCode).toBe(200);
    expect((await devices(a)).length).toBe(before);
    expect((await devices(b)).every(d => d.account_id === b.accountId)).toBe(true);
    const leaked = await withTenant(h.db.app, b.accountId, db => db.query('SELECT endpoint FROM push_devices WHERE endpoint = $1', ['https://push.example.com/send/abc']));
    expect(leaked.rowCount).toBe(0);
  });
  it('rejects a bad platform, an oversized endpoint and a missing token', async () => {
    expect((await push(a, { platform: 'ios', endpoint: 'https://push.example.com/x', keys })).statusCode).toBe(400);
    expect((await push(a, { endpoint: 'https://push.example.com/' + 'x'.repeat(2000), keys })).statusCode).toBe(400);
    const noAuth = await h.app.inject({ method: 'POST', url: '/v1/push/subscribe', payload: { endpoint: 'https://push.example.com/x', keys } });
    expect(noAuth.statusCode).toBe(401);
  });
});

describe('POST /v1/library/docs', () => {
  it('stores a pdf under <accountId>/<id> and queues the parse job', async () => {
    const r = await upload(a, '/v1/library/docs', 'My Statement.pdf', PDF);
    expect(r.statusCode).toBe(200);
    const { docId } = r.json();
    expect(docId).toMatch(/^[0-9a-f-]{36}$/);
    const obj = h.blobs.objects.get(`library/${a.accountId}/${docId}`);
    expect(obj?.contentType).toBe('application/pdf');
    expect(obj?.body.equals(PDF)).toBe(true);
    expect([...h.blobs.objects.keys()].some(k => k.includes('Statement'))).toBe(false);
    const job = h.queues.jobs.find(j => j.jobId === `doc-${docId}`);
    expect(job).toEqual({ queue: 'library-parse', data: { accountId: a.accountId, docId }, jobId: `doc-${docId}` });
  });
  it('accepts csv, txt, xlsx and docx', async () => {
    expect((await upload(a, '/v1/library/docs', 'rows.csv', CSV)).statusCode).toBe(200);
    expect((await upload(a, '/v1/library/docs', 'notes.txt', Buffer.from('hello'))).statusCode).toBe(200);
    expect((await upload(a, '/v1/library/docs', 'sheet.XLSX', ZIP)).statusCode).toBe(200);
    expect((await upload(a, '/v1/library/docs', 'letter.docx', ZIP)).statusCode).toBe(200);
  });
  it('refuses wrong extensions, wrong magic bytes and non-multipart bodies with 400 invalid_file', async () => {
    expect((await upload(a, '/v1/library/docs', 'photo.png', PDF)).json().error.code).toBe('invalid_file');
    expect((await upload(a, '/v1/library/docs', 'fake.pdf', Buffer.from('just text'))).json().error.code).toBe('invalid_file');
    expect((await upload(a, '/v1/library/docs', 'noext', PDF)).json().error.code).toBe('invalid_file');
    const notMulti = await h.app.inject({ method: 'POST', url: '/v1/library/docs', payload: { file: 'x' }, headers: a.h });
    expect(notMulti.statusCode).toBe(400);
    expect(notMulti.json().error.code).toBe('invalid_file');
    const empty = await h.app.inject({ method: 'POST', url: '/v1/library/docs', headers: a.h });
    expect(empty.statusCode).toBe(400);
  });
  it('answers 413 too_large and stores nothing when above the limit', async () => {
    // A fresh account: the 10-a-minute upload budget above is already spent for `a`.
    const x = await h.tenant('Gamma');
    const before = h.blobs.objects.size;
    for (const [name, head] of [['big.pdf', PDF], ['big.csv', CSV]] as const) {
      const r = await upload(x, '/v1/library/docs', name, Buffer.concat([head, Buffer.alloc(5000, 0x41)]));
      expect(r.statusCode).toBe(413);
      expect(r.json().error.code).toBe('too_large');
    }
    expect(h.blobs.objects.size).toBe(before);
  });
  it('allows 10 uploads a minute per account', async () => {
    const small = await createHarness({ uploadMaxBytes: 4096 });
    try {
      const x = await small.tenant();
      const codes: number[] = [];
      for (let i = 0; i < 11; i++) codes.push((await (async () => {
        const m = multipart('a.txt', Buffer.from('x'));
        return small.app.inject({ method: 'POST', url: '/v1/library/docs', payload: m.payload, headers: { ...x.h, ...m.headers } });
      })()).statusCode);
      expect(codes.slice(0, 10)).toEqual(Array(10).fill(200));
      expect(codes[10]).toBe(429);
    } finally { await small.close(); }
  }, 30_000);
  it('needs a bearer token', async () => {
    expect((await h.app.inject({ method: 'POST', url: '/v1/library/docs', payload: {} })).statusCode).toBe(401);
  });
});

describe('POST /v1/exports', () => {
  it('stores a zip under the exports bucket and queues the import job', async () => {
    const r = await upload(b, '/v1/exports', 'chat.zip', ZIP);
    expect(r.statusCode).toBe(200);
    const { exportId } = r.json();
    expect(h.blobs.objects.get(`exports/${b.accountId}/${exportId}`)?.body.equals(ZIP)).toBe(true);
    const job = h.queues.jobs.find(j => j.jobId === `export-${exportId}`);
    expect(job).toEqual({ queue: 'export-import', data: { accountId: b.accountId, exportId }, jobId: `export-${exportId}` });
    // exports stay in the exports bucket, not the library one
    expect(h.blobs.objects.has(`library/${b.accountId}/${exportId}`)).toBe(false);
  });
  it('accepts .txt and refuses .pdf / .csv / wrong magic bytes', async () => {
    expect((await upload(b, '/v1/exports', 'Chat with Sam.txt', CSV)).statusCode).toBe(200);
    expect((await upload(b, '/v1/exports', 'x.pdf', PDF)).json().error.code).toBe('invalid_file');
    expect((await upload(b, '/v1/exports', 'x.csv', CSV)).json().error.code).toBe('invalid_file');
    expect((await upload(b, '/v1/exports', 'x.zip', Buffer.from('not a zip'))).json().error.code).toBe('invalid_file');
  });
  it('is tenant scoped: account A never sees B blobs (each key starts with the own accountId)', async () => {
    const r = await upload(a, '/v1/exports', 'mine.txt', CSV);
    const id = r.json().exportId;
    expect(h.blobs.objects.has(`exports/${a.accountId}/${id}`)).toBe(true);
    expect(h.blobs.objects.has(`exports/${b.accountId}/${id}`)).toBe(false);
  });
});
