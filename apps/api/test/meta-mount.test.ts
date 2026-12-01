// Tests for the Meta webhook mounted in apps/api (job: api serves the Meta webhook; plan 5, CONTRACTS 5).
//
// buildApp mounts `metaWebhookPlugin` from @mr-agent/meta-adapter at /v1/webhooks/meta, configured from
// ApiDeps.meta = { appSecret (META_APP_SECRET), verifyToken (META_VERIFY_TOKEN) }:
//   - GET: hub.mode=subscribe + the configured token -> 200 with hub.challenge; anything else -> 403;
//   - POST: a correctly signed body is stored in cloud_webhook_events and its eventId is enqueued on the
//     `meta-webhook` queue (QUEUES.metaWebhook when defined), jobId meta-<eventId>;
//   - POST: a bad or missing signature -> 401 and nothing stored, nothing queued;
//   - other routes keep the normal JSON body parser (the raw-body parser stays scoped to that route);
//   - without a config the route does not exist (fail closed).
//
// Offline: a throwaway migrated Postgres database and fakes for every other outside world.
// Nothing here prints message text, phone numbers or tokens (CONTRACTS rule 1.7).
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '@mr-agent/db';
import { QUEUES } from '@mr-agent/shared';
import { signBody } from '@mr-agent/meta-adapter';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { buildApp, HttpError, META_WEBHOOK_QUEUE } from '../src/app';
import { MemoryKv } from '../src/kv';
import { AuthService } from '../src/auth/service';
import { jwtKey } from '../src/auth/tokens';
import { SqlDraftStore } from '../src/drafts';
import type { ApiDeps, BlobStore, InternalClient, JobQueue } from '../src/deps';

const APP_SECRET = 'test-app-secret';
const VERIFY_TOKEN = 'test-verify-token';
const PREFIX = '/v1/webhooks/meta';

const fixture = (name: string): Buffer => readFileSync(new URL(`../../../packages/meta-adapter/test/fixtures/${name}`, import.meta.url));
const inbound = fixture('inbound-text.json');

/** Records jobs exactly like apps/api's BullQueue producer, so assertions check real queue data. */
class RecordingQueue implements JobQueue {
  jobs: { queue: string; data: Record<string, unknown>; jobId: string }[] = [];
  async add(queue: string, data: object, jobId: string) {
    this.jobs.push({ queue, data: data as Record<string, unknown>, jobId });
  }
}

const blobs: BlobStore = { async put() { /* unused */ } };
const internal: InternalClient = {
  async deleteForEveryone() { /* unused */ },
  async startLink() { /* unused */ },
};

let db: TestDb;
let accountId: string;
let app: FastifyInstance;
let queues: RecordingQueue;
const apps: FastifyInstance[] = [];

/** An app whose deps are the real ones except the queue, which records its jobs. */
async function makeApp(meta: ApiDeps['meta'], queue = new RecordingQueue()): Promise<FastifyInstance> {
  const key = jwtKey('test-jwt-secret-that-is-at-least-32-bytes-long');
  const deps: ApiDeps = {
    pool: db.app,
    kv: new MemoryKv(),
    auth: new AuthService(db.app, new MemoryKv(), {
      key, accessTtlSec: 900, refreshTtlDays: 30, masterKey: Buffer.alloc(32), rpId: 'localhost', rpName: 'Mr. Agent',
      origins: ['http://localhost:3000'],
    }),
    jwtKey: key,
    queues: queue,
    blobs,
    internal,
    drafts: new SqlDraftStore(),
    limits: {},
    ...(meta ? { meta } : {}),
  };
  const a = await buildApp(deps);
  apps.push(a);
  return a;
}

beforeAll(async () => {
  db = await createTestDb();
  const A = await seedAccount(db, 'Agent A');
  accountId = A.accountId;
  // The incoming number belongs to account A (the plugin looks the tenant up by phone_number_id).
  await withTenant(db.app, A.accountId, c => c.query(
    "INSERT INTO cloud_numbers (account_id, session_id, waba_id, phone_number_id, switch_state) VALUES ($1, $2, 'WABA1', 'PNID1', '{}'::jsonb)",
    [A.accountId, A.sessionId]));
  queues = new RecordingQueue();
  app = await makeApp({ appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN }, queues);
}, 60_000);

afterAll(async () => {
  for (const a of apps) await a.close();
  await db.drop();
});

const post = (f: FastifyInstance, body: Buffer, signature?: string) =>
  f.inject({
    method: 'POST',
    url: `${PREFIX}/`,
    headers: { 'content-type': 'application/json', ...(signature === undefined ? {} : { 'x-hub-signature-256': signature }) },
    payload: body,
  });

const verify = (f: FastifyInstance, query: string) => f.inject({ method: 'GET', url: `${PREFIX}/?${query}` });

async function eventCount(): Promise<number> {
  return withTenant(db.app, accountId, async c =>
    (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM cloud_webhook_events')).rows[0].n);
}

/** onStored runs after the reply is sent, so wait for the job it adds. */
async function waitForJob(jobId: string, count: number): Promise<{ queue: string; data: Record<string, unknown>; jobId: string }> {
  for (let i = 0; i < 200; i += 1) {
    const mine = queues.jobs.filter(j => j.jobId === jobId);
    if (mine.length > count) return mine[mine.length - 1];
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`job ${jobId} was not enqueued`);
}

// ---------------------------------------------------------------- GET handshake

describe('GET /v1/webhooks/meta (subscription handshake)', () => {
  it('answers 200 with hub.challenge for the configured verify token', async () => {
    const res = await verify(app, `hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=ch-12345`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('ch-12345');
    expect(res.headers['content-type']).toContain('text/plain');
  });

  it('answers 403 for a wrong token or a wrong mode', async () => {
    for (const q of [
      'hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x',
      'hub.mode=subscribe&hub.challenge=x',
      `hub.mode=unsubscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=x`,
    ]) {
      const res = await verify(app, q);
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain(VERIFY_TOKEN);
    }
  });

  it('is public: no signed-in session is needed', async () => {
    const res = await app.inject({ method: 'GET', url: `${PREFIX}/?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=c1` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('c1');
  });
});

// ---------------------------------------------------------------- signed POST

describe('POST /v1/webhooks/meta (signed delivery)', () => {
  it('stores a correctly signed event and enqueues the meta-webhook job', async () => {
    const before = await eventCount();
    const res = await post(app, inbound, signBody(inbound, APP_SECRET));
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('OK');
    expect(await eventCount()).toBe(before + 1);

    const stored = await withTenant(db.app, accountId, async c =>
      (await c.query<{ id: string; field: string }>('SELECT id::text AS id, field FROM cloud_webhook_events ORDER BY id DESC LIMIT 1')).rows[0]);
    expect(stored.field).toBe('messages');

    const job = await waitForJob(`meta-${stored.id}`, 0);
    // QUEUES.metaWebhook when shared/queues.ts defines it, else the literal 'meta-webhook'.
    const expectedQueue = (QUEUES as Record<string, string | undefined>).metaWebhook ?? 'meta-webhook';
    expect(expectedQueue).toBe('meta-webhook');
    expect(META_WEBHOOK_QUEUE).toBe(expectedQueue);
    expect(job.queue).toBe(expectedQueue);
    expect(job.data).toEqual({ accountId, eventId: stored.id });
  });

  it('a Meta retry of the same bytes stores nothing new and enqueues nothing', async () => {
    const before = await eventCount();
    const jobsBefore = queues.jobs.length;
    const res = await post(app, inbound, signBody(inbound, APP_SECRET));
    expect(res.statusCode).toBe(200);
    await new Promise(r => setTimeout(r, 50));   // give a (wrong) callback time to fire
    expect(await eventCount()).toBe(before);
    expect(queues.jobs.length).toBe(jobsBefore);
  });

  it('a bad, tampered or missing signature answers 401 and stores nothing', async () => {
    const before = await eventCount();
    const jobsBefore = queues.jobs.length;
    const tampered = Buffer.from(inbound.toString('utf8').replace('Is the Marina flat still free?', 'Is the Marina flat sold?'));
    for (const res of [
      await post(app, inbound),                                  // no header
      await post(app, inbound, ''),                              // empty header
      await post(app, inbound, signBody(inbound, 'not-the-secret')),
      await post(app, inbound, signBody(tampered, APP_SECRET)),  // signature of other bytes
      await post(app, inbound, 'sha256=' + 'a'.repeat(64)),
    ]) {
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('971501111111');
    }
    await new Promise(r => setTimeout(r, 50));
    expect(await eventCount()).toBe(before);
    expect(queues.jobs.length).toBe(jobsBefore);
  });

  it('fails closed with an empty app secret', async () => {
    const f = await makeApp({ appSecret: '', verifyToken: VERIFY_TOKEN });
    const res = await post(f, inbound, signBody(inbound, ''));
    expect(res.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------- route scoping

describe('the raw-body parser stays scoped to the webhook route', () => {
  it('other routes still parse JSON normally', async () => {
    // A JSON body reaches the auth route as a parsed object: a valid-shape request with an unknown code
    // fails authentication (401 from the auth service), never a body-parser error (415/400 invalid JSON).
    const res = await app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ email: 'nobody@example.com', code: '000000' }) });
    expect([400, 401, 404, 429]).toContain(res.statusCode);
    expect(res.json()).toHaveProperty('error');
    expect(JSON.stringify(res.json())).not.toMatch(/invalid json|FST_ERR_CTP/);
  });

  it('the health route and error handler are unaffected', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    // A JSON body on a signed-in route without auth still gets the auth error, not a parser error.
    const signed = await app.inject({ method: 'POST', url: '/v1/chats/00000000-0000-4000-8000-000000000000/messages', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ text: 'hi' }) });
    expect(signed.statusCode).toBe(401);
  });

  it('a JSON body sent to the webhook route is not parsed as JSON (raw bytes reach the signature check)', async () => {
    // Unsigned JSON to the webhook is refused, never accepted as an already-parsed object.
    const res = await app.inject({ method: 'POST', url: `${PREFIX}/`, headers: { 'content-type': 'application/json' }, payload: inbound.toString('utf8') });
    expect(res.statusCode).toBe(401);
  });

  it('HttpError still maps to its JSON error shape', () => {
    expect(new HttpError(409, 'conflict', 'conflict')).toMatchObject({ status: 409, code: 'conflict' });
  });
});

// ---------------------------------------------------------------- fail closed

describe('without Meta configuration', () => {
  it('does not mount the webhook route at all', async () => {
    const f = await makeApp(undefined);
    const get = await verify(f, `hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=x`);
    expect(get.statusCode).toBe(404);
    const p = await post(f, inbound, signBody(inbound, APP_SECRET));
    expect(p.statusCode).toBe(404);
  });
});
