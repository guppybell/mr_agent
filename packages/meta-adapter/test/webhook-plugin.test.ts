// Tests for src/webhook-plugin.ts and src/processor.ts (plan 5; CONTRACTS 5, sections 1, 3 and 5).
//
// webhook-plugin.ts exports `metaWebhookPlugin` (plain Fastify plugin, no fastify-plugin) and
//   `WEBHOOK_BODY_LIMIT`. Options: { pool, appSecret, verifyToken, onStored?: ({accountId, eventId}) =>
//   void | Promise<void> }.
// POST: raw Buffer kept by the content parser; X-Hub-Signature-256 checked BEFORE JSON parsing;
//   splitWebhook -> ownersOfChange -> storeChange; onStored only for new events; unknown number skipped
//   (still 200); storage error -> 500; body limit 5 MB. Nothing stored on a bad or missing signature.
// GET: hub.mode=subscribe + matching non-empty verifyToken (constant-time) -> 200 text = hub.challenge,
//   else 403.
// processor.ts exports `processEvent(pool, accountId, eventId, handler)`.
//
// Everything runs offline: a throwaway migrated Postgres database, Fastify inject, signed fixtures.
import { readdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { signBody } from '../src/signature';
import { metaWebhookPlugin, WEBHOOK_BODY_LIMIT } from '../src/webhook-plugin';
import { processEvent } from '../src/processor';
import type { CloudEvent, WebhookChange } from '../src/types';

const APP_SECRET = 'test-app-secret';
const VERIFY_TOKEN = 'test-verify-token';
const PREFIX = '/v1/webhooks/meta';

const fixture = (name: string): Buffer => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const inbound = fixture('inbound-text.json');
const multiEntry = fixture('multi-entry.json');
const offboarded = fixture('account-update-offboarded.json');

type Tenant = { accountId: string; sessionId: string };
interface Stored { accountId: string; eventId: string }

let db: TestDb;
let A: Tenant;
let B: Tenant;
let A2: Tenant;   // a second session of A (one cloud number per session)
const apps: FastifyInstance[] = [];
const stored: Stored[] = [];

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'Agent A');
  B = await seedAccount(db, 'Agent B');
  A2 = { accountId: A.accountId, sessionId: await addSession(A.accountId) };
  // A owns both numbers of the multi-entry fixture; B owns nothing.
  await addNumber(A, 'WABA1', 'PNID1');
  await addNumber(A2, 'WABA2', 'PNID2');
}, 60_000);

afterAll(async () => {
  for (const a of apps) await a.close();
  await db.drop();
});

/** Another session for an account (cloud_numbers allows one number per session). */
async function addSession(accountId: string): Promise<string> {
  return withTenant(db.app, accountId, async c =>
    (await c.query<{ id: string }>(
      "INSERT INTO wa_sessions (account_id, phone, state, privacy_done, linked_at) VALUES ($1, '971500000001', 'connected', true, now()) RETURNING id",
      [accountId])).rows[0].id);
}

async function addNumber(t: Tenant, wabaId: string, phoneNumberId: string): Promise<void> {
  await withTenant(db.app, t.accountId, c => c.query(
    "INSERT INTO cloud_numbers (account_id, session_id, waba_id, phone_number_id, switch_state) VALUES ($1, $2, $3, $4, '{}'::jsonb)",
    [t.accountId, t.sessionId, wabaId, phoneNumberId]));
}

async function eventCount(accountId: string): Promise<number> {
  return withTenant(db.app, accountId, async c =>
    (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM cloud_webhook_events')).rows[0].n);
}

interface BuildOptions {
  onStored?: (e: Stored) => void | Promise<void>;
  verifyToken?: string;
  appSecret?: string;
  pool?: unknown;
}

/**
 * A fresh Fastify app with the plugin mounted at the real prefix, plus /echo and /ping routes OUTSIDE
 * the plugin, so route scoping can be proven (those routes must keep the normal JSON parser).
 * `onStored` fires after the reply is sent, so tests read the shared `stored` list, never a late array.
 */
async function makeApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const f = Fastify({ logger: false });
  await f.register(metaWebhookPlugin, {
    prefix: PREFIX,
    pool: (options.pool ?? db.app) as never,
    appSecret: options.appSecret ?? APP_SECRET,
    verifyToken: options.verifyToken ?? VERIFY_TOKEN,
    onStored: options.onStored ?? ((e: Stored) => { stored.push(e); }),
  });
  f.post('/echo', async req => ({ parsed: req.body }));
  f.get('/ping', async () => ({ ok: true }));
  apps.push(f);
  return f;
}

/** Waits until the account has more than `seenBefore` onStored records (the callback runs after the 200). */
async function waitForStored(accountId: string, seenBefore: number): Promise<Stored> {
  for (let i = 0; i < 200; i += 1) {
    const mine = stored.filter(s => s.accountId === accountId);
    if (mine.length > seenBefore) return mine[mine.length - 1];
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`onStored was not called for account ${accountId}`);
}

const storedFor = (accountId: string): number => stored.filter(s => s.accountId === accountId).length;

const post = (f: FastifyInstance, body: Buffer, signature?: string | null) =>
  f.inject({
    method: 'POST',
    url: `${PREFIX}/`,
    headers: {
      'content-type': 'application/json',
      ...(signature === undefined || signature === null ? {} : { 'x-hub-signature-256': signature }),
    },
    payload: body,
  });

const signedPost = (f: FastifyInstance, body: Buffer, secret = APP_SECRET) => post(f, body, signBody(body, secret));

/** Rows for one tenant, newest payload field included (all queries go through withTenant). */
async function rows(accountId: string): Promise<{ id: string; field: string; processed_at: Date | null; attempts: number; last_error: string | null }[]> {
  return withTenant(db.app, accountId, async c =>
    (await c.query('SELECT id::text AS id, field, processed_at, attempts, last_error FROM cloud_webhook_events ORDER BY id')).rows);
}

// ---------------------------------------------------------------- GET handshake

describe('GET subscription handshake', () => {
  it('answers 200 with the challenge for the configured token', async () => {
    const f = await makeApp();
    const res = await f.inject({
      method: 'GET',
      url: `${PREFIX}/?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=ch-12345`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('ch-12345');
    expect(res.headers['content-type']).toContain('text/plain');
  });

  it('answers 403 for a wrong token, a missing token, another mode, or no challenge', async () => {
    const f = await makeApp();
    for (const q of [
      `hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x`,
      `hub.mode=subscribe&hub.challenge=x`,
      `hub.mode=unsubscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=x`,
      `hub.verify_token=${VERIFY_TOKEN}`,
    ]) {
      const res = await f.inject({ method: 'GET', url: `${PREFIX}/?${q}` });
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain(VERIFY_TOKEN);
    }
  });

  it('fails closed when verifyToken is empty (a missing config never matches)', async () => {
    const f = await makeApp({ verifyToken: '' });
    const res = await f.inject({ method: 'GET', url: `${PREFIX}/?hub.mode=subscribe&hub.verify_token=&hub.challenge=x` });
    expect(res.statusCode).toBe(403);
  });
});

// ---------------------------------------------------------------- signature

describe('POST signature', () => {
  it('a forged or missing signature answers 401 and stores nothing', async () => {
    const f = await makeApp();
    const before = await eventCount(A.accountId);
    const wrongSecret = signBody(inbound, 'not-the-secret');
    const tampered = Buffer.from(inbound.toString('utf8').replace('Is the Marina flat still free?', 'Is the Marina flat sold?'));

    const results = [
      await post(f, inbound, undefined),           // no header
      await post(f, inbound, null),
      await post(f, inbound, ''),                  // empty header
      await post(f, inbound, wrongSecret),         // wrong key
      await post(f, inbound, signBody(tampered, APP_SECRET)), // signature of other bytes
      await post(f, inbound, 'sha256=' + 'a'.repeat(64)),
    ];
    for (const res of results) {
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('971501111111');
    }
    expect(await eventCount(A.accountId)).toBe(before);
    expect(stored.filter(s => s.accountId === A.accountId).length).toBe(0);
  });

  it('fails closed when appSecret is empty', async () => {
    const f = await makeApp({ appSecret: '' });
    const before = await eventCount(A.accountId);
    // Even a body signed with the empty key must not pass.
    const res = await post(f, inbound, signBody(inbound, ''));
    expect(res.statusCode).toBe(401);
    expect(await eventCount(A.accountId)).toBe(before);
  });

  it('rejects a body beyond the 5 MB limit', async () => {
    expect(WEBHOOK_BODY_LIMIT).toBe(5 * 1024 * 1024);
    const f = await makeApp();
    const pad = 'x'.repeat(WEBHOOK_BODY_LIMIT + 1024);
    const big = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [], pad }));
    const res = await post(f, big, signBody(big, APP_SECRET));
    expect(res.statusCode).toBe(413);
  });
});

// ---------------------------------------------------------------- storing

describe('POST storing', () => {
  it('stores a correctly signed delivery once and calls onStored for the new event', async () => {
    const f = await makeApp();
    const before = await eventCount(A.accountId);
    const seenBefore = storedFor(A.accountId);
    const res = await signedPost(f, inbound);
    expect(res.statusCode).toBe(200);
    expect(await eventCount(A.accountId)).toBe(before + 1);
    await waitForStored(A.accountId, seenBefore);
    expect(storedFor(A.accountId)).toBe(seenBefore + 1);
    const e = await waitForStored(A.accountId, seenBefore);
    expect(e.accountId).toBe(A.accountId);
    const all = await rows(A.accountId);
    expect(all.some(r => r.id === e.eventId && r.processed_at === null)).toBe(true);
  });

  it('is idempotent: the same bytes twice store one row and call onStored once', async () => {
    const f = await makeApp();
    const before = await eventCount(A.accountId);
    const seenBefore = storedFor(A.accountId);
    expect((await signedPost(f, offboarded)).statusCode).toBe(200);
    const second = await signedPost(f, offboarded);
    expect(second.statusCode).toBe(200);
    expect(await eventCount(A.accountId)).toBe(before + 1);
    await waitForStored(A.accountId, seenBefore);
    // Give a wrongly repeated callback time to show up, then assert it did not happen.
    await new Promise(r => setTimeout(r, 100));
    expect(storedFor(A.accountId)).toBe(seenBefore + 1);
  });

  it('never blocks or fails the 200 when onStored throws or hangs', async () => {
    const variant = (tag: string) => Buffer.from(multiEntry.toString('utf8').replace('one', `one-${tag}`).replace('two', `two-${tag}`));
    const hang = await makeApp({ onStored: () => new Promise<void>(() => { /* never settles */ }) });
    const res1 = await signedPost(hang, variant('hang'));
    expect(res1.statusCode).toBe(200);

    const boom = await makeApp({ onStored: () => { throw new Error('boom'); } });
    const res2 = await signedPost(boom, variant('boom'));
    expect(res2.statusCode).toBe(200);

    const reject = await makeApp({ onStored: async () => { throw new Error('async boom'); } });
    const res3 = await signedPost(reject, variant('reject'));
    expect(res3.statusCode).toBe(200);
  });

  it('skips a number that belongs to no tenant and still answers 200', async () => {
    const f = await makeApp();
    const unknown = Buffer.from(JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'OTHER-WABA', changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'NOT-OURS' }, messages: [] } }] }],
    }));
    const beforeA = await eventCount(A.accountId);
    const beforeB = await eventCount(B.accountId);
    const seenBefore = stored.length;
    const res = await signedPost(f, unknown);
    expect(res.statusCode).toBe(200);
    expect(await eventCount(A.accountId)).toBe(beforeA);
    expect(await eventCount(B.accountId)).toBe(beforeB);
    await new Promise(r => setTimeout(r, 50));
    expect(stored.length).toBe(seenBefore);
  });

  it('answers 500 on a storage failure so Meta retries', async () => {
    // A pool whose app_user queries fail: the owner lookup answers, the insert path throws.
    const broken = {
      query: async () => ({ rows: [{ account_id: A.accountId, session_id: A.sessionId }] }),
      connect: async () => { throw new Error('storage down'); },
    };
    const f = await makeApp({ pool: broken });
    const res = await signedPost(f, inbound);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('Is the Marina');
    expect(res.body).not.toContain('971501111111');
  });
});

// ---------------------------------------------------------------- tenant isolation

describe('tenant isolation', () => {
  it('a tenant only ever sees its own stored events', async () => {
    const f = await makeApp();
    expect((await signedPost(f, inbound)).statusCode).toBe(200);
    const aRows = await rows(A.accountId);
    const bRows = await rows(B.accountId);
    expect(aRows.length).toBeGreaterThan(0);
    expect(bRows.length).toBe(0);
    // The signed payload is stored for A under WABA1/PNID1 and nowhere else.
    expect(aRows.some(r => r.field === 'messages')).toBe(true);
  });
});

// ---------------------------------------------------------------- route scoping

describe('route scoping', () => {
  it('the webhook prefix exists and the routes outside the plugin still behave normally', async () => {
    const f = await makeApp();
    const ping = await f.inject({ method: 'GET', url: '/ping' });
    expect(ping.statusCode).toBe(200);

    // /echo is outside the plugin: normal JSON parsing (an object, not a Buffer).
    const echo = await f.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: { a: 1 } });
    expect(echo.statusCode).toBe(200);
    expect(echo.json()).toEqual({ parsed: { a: 1 } });

    // Same parser scope check: an unknown url under the prefix is 404, not handled by /echo.
    const outside = await f.inject({ method: 'POST', url: '/v1/webhooks/meta/nope', headers: { 'content-type': 'application/json' }, payload: '{}' });
    expect(outside.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------- processor

describe('processEvent', () => {
  it('runs the handler with the change and its mapped events, then marks the event processed', async () => {
    const g = await makeApp();
    // A copy the earlier tests did not post (the event key is over the change, so repeats are skipped).
    const body = Buffer.from(inbound.toString('utf8').replace('Is the Marina flat still free?', 'Is the office free?'));
    const seenBefore = storedFor(A.accountId);
    expect((await signedPost(g, body)).statusCode).toBe(200);
    const id = (await waitForStored(A.accountId, seenBefore)).eventId;

    const calls: { change: WebhookChange; events: CloudEvent[] }[] = [];
    const res = await processEvent(db.app, A.accountId, id, (change, events) => { calls.push({ change, events }); });
    expect(res.ran).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0].change.field).toBe('messages');
    expect(calls[0].events.length).toBeGreaterThan(0);
    expect(calls[0].events[0].type).toBe('message');

    const row = (await rows(A.accountId)).find(r => r.id === id)!;
    expect(row.processed_at).not.toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBeNull();
  });

  it('skips an event that was processed already (handler not called again)', async () => {
    const g = await makeApp();
    // A fresh copy: the row may exist already (earlier tests post multiEntry), so send other bytes.
    const body = Buffer.from(multiEntry.toString('utf8').replace('one', 'uno').replace('two', 'dos'));
    const seenBefore = storedFor(A.accountId);
    expect((await signedPost(g, body)).statusCode).toBe(200);
    const id = (await waitForStored(A.accountId, seenBefore)).eventId;
    expect((await processEvent(db.app, A.accountId, id, () => undefined)).ran).toBe(true);

    let called = 0;
    const res = await processEvent(db.app, A.accountId, id, () => { called += 1; });
    expect(res.ran).toBe(false);
    expect(called).toBe(0);
  });

  it('an error marks the event failed with the error name only and rethrows', async () => {
    const g = await makeApp();
    const body = Buffer.from(inbound.toString('utf8').replace('Is the Marina flat still free?', 'A different question'));
    const seenBefore = storedFor(A.accountId);
    expect((await signedPost(g, body)).statusCode).toBe(200);
    const id = (await waitForStored(A.accountId, seenBefore)).eventId;

    // Set the name explicitly: esbuild renames classes, so `err.name` would read 'Error'.
    const handlerBoom = Object.assign(new Error('boom'), { name: 'HandlerBoom' });
    await expect(processEvent(db.app, A.accountId, id, () => { throw handlerBoom; }))
      .rejects.toThrow(handlerBoom);

    const row = (await rows(A.accountId)).find(r => r.id === id)!;
    expect(row.processed_at).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBe('HandlerBoom');
    expect(row.last_error).not.toContain('971501111111');
    expect(row.last_error).not.toContain('secret');
  });

  it('another tenant cannot load or process this event', async () => {
    const g = await makeApp();
    const body = Buffer.from(inbound.toString('utf8').replace('Is the Marina flat still free?', 'One more'));
    const seenBefore = storedFor(A.accountId);
    expect((await signedPost(g, body)).statusCode).toBe(200);
    const id = (await waitForStored(A.accountId, seenBefore)).eventId;

    let called = 0;
    const res = await processEvent(db.app, B.accountId, id, () => { called += 1; });
    expect(res.ran).toBe(false);
    expect(called).toBe(0);
    const row = (await rows(A.accountId)).find(r => r.id === id)!;
    expect(row.processed_at).toBeNull();
  });

  it('an unknown event id is skipped', async () => {
    let called = 0;
    const res = await processEvent(db.app, A.accountId, '999999999', () => { called += 1; });
    expect(res.ran).toBe(false);
    expect(called).toBe(0);
  });
});

// Keep the fixture folder referenced (guards against a missing fixtures directory in CI copies).
it('fixtures are present', () => {
  expect(readdirSync(new URL('./fixtures/', import.meta.url)).length).toBeGreaterThan(0);
  expect(stored.length).toBeGreaterThanOrEqual(0);
});
