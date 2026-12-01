// Real-API integration test for apps/web (runs from apps/web): builds apps/api in-process the way
// apps/api's own tests do (harness.ts: createTestDb + fake queues/blob store/internal client), seeds
// an account with a TOTP secret, a session, a chat with messages and a pending draft, then drives the
// WEB APP'S OWN CLIENT (src/lib/api.ts, the same functions the screens call) against the real routes:
// sign in with a TOTP code, list chats, open messages, read drafts, approve a draft, switch a chat to
// autopilot and read the autopilot activity.
//
// CONTRACT MISMATCHES found and fixed in apps/web/src/lib (the API and packages/shared/src/api.ts are
// the contract; nothing in apps/api was adapted):
// - POST /v1/auth/login answers WebAuthn request options under `passkey` (rp.id, excludeCredentials),
//   while the web (mock) shape is `passkeyOptions` { challenge, rpId, allowCredentials } (extras.ts
//   contract request) -> api.login() adapts both.
// - GET /v1/me does not send `role` (contract request) -> api.me() defaults the account owner to 'agent'.
// - PATCH /v1/chats/:id and POST /v1/sessions/:id/kill-switch answer only what changed, not the full
//   SessionView / ChatSummary the screens set after an update -> both answers are merged in the client.
// - PATCH chat to autopilot on a large group answers 422 code `large_group_confirmation_required`
//   (mock: 409 `large_group_confirm_required`) -> normalized in the client to the web constant.
// - POST /v1/messages/:id/delete-for-everyone answers 409 `too_old` for messages outside WhatsApp's
//   48-hour window (mock: `too_late`) -> normalized to the web constant `too_late`.
// - GET /v1/autopilot/activity sends `draftId: null` for held rows, while packages/shared/src/api.ts
//   declares Page<MessageView & { draftId }> (a string) -> the API violates the shared contract here;
//   the web type (AutopilotEntry) accepts both.
// - GET /v1/health answers { ok } only (mock adds time/version) -> the client stamps the check time.
// - EXTRA_ROUTES (GET/PATCH /v1/settings, POST /v1/messages/:id/cancel) are contract requests the real
//   API does not serve yet (the mock does); they stay declared in extras.ts for the screens/mock.
//
// Requires the local docker services (packages/db/test/helpers.ts TEST_ADMIN_URL). No log files.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createTestDb, type TestDb } from '../../../packages/db/test/helpers';
import { buildApp } from '../../../apps/api/src/app';
import { MemoryKv } from '../../../apps/api/src/kv';
import { AuthService, createAccountWithUser } from '../../../apps/api/src/auth/service';
import { jwtKey } from '../../../apps/api/src/auth/tokens';
import { totpAt } from '../../../apps/api/src/auth/totp';
import { SqlDraftStore } from '../../../apps/api/src/drafts';
import { DRAFTS_FIXTURE } from '../../../apps/api/test/harness';
import { ApiDeps } from '../../../apps/api/src/deps';
import { Api, memoryTokenStore } from '../src/lib/api';

// ---- the API harness: same fakes as apps/api/test/harness.ts, with the DRAFTS_FIXTURE imported from it ----

class FakeQueue {
  jobs: { queue: string; data: Record<string, unknown>; jobId: string }[] = [];
  async add(queue: string, data: object, jobId: string) {
    if (!this.jobs.some(j => j.jobId === jobId)) this.jobs.push({ queue, data: data as Record<string, unknown>, jobId });
  }
}
class FakeBlobs {
  objects = new Map<string, { body: Buffer; contentType: string }>();
  async put(bucket: string, key: string, body: Buffer, contentType: string) { this.objects.set(`${bucket}/${key}`, { body, contentType }); }
}
class FakeInternal {
  deletes: { sessionId: string; chatJid: string; waMessageId: string }[] = [];
  links: { sessionId: string; phone: string; method: string }[] = [];
  async deleteForEveryone(sessionId: string, chatJid: string, waMessageId: string) { this.deletes.push({ sessionId, chatJid, waMessageId }); }
  async startLink(sessionId: string, phone: string, method: 'code' | 'qr') { this.links.push({ sessionId, phone, method }); }
}

// S3's drafts table (300_brain.sql), imported from apps/api/test/harness.ts: the same fixture the
// API's own tests install, so the drafts table exists with the columns SqlDraftStore reads.
const JWT_SECRET = 'test-jwt-secret-that-is-at-least-32-bytes-long';
const LIMITS = { sendsPerMinute: 30 };  // same knob apps/api's chat tests use

interface Seed {
  accountId: string; userId: string; sessionId: string; email: string; totpSecret: Buffer;
}

/** The database and the in-process API, built the way apps/api's own tests do. */
async function makeApi(): Promise<{
  db: TestDb; app: Awaited<ReturnType<typeof buildApp>>; deps: ApiDeps;
  seed(): Promise<Seed>;
  close(): Promise<void>;
}> {
  const db = await createTestDb();
  await db.owner.query(DRAFTS_FIXTURE);
  const masterKey = Buffer.alloc(32, 7);
  const kv = new MemoryKv();
  const key = jwtKey(JWT_SECRET);
  const auth = new AuthService(db.app, kv, {
    key, accessTtlSec: 900, refreshTtlDays: 30, masterKey, rpId: 'localhost', rpName: 'Mr. Agent', origins: ['http://localhost:3000'],
  });
  const deps: ApiDeps = { pool: db.app, kv, auth, jwtKey: key, queues: new FakeQueue(), blobs: new FakeBlobs(), internal: new FakeInternal(), drafts: new SqlDraftStore(), limits: LIMITS };
  const app = await buildApp(deps);
  let n = 0;
  return {
    db, app, deps,
    async seed(): Promise<Seed> {
      const email = `agent${++n}-${Math.random().toString(16).slice(2, 8)}@example.com`;
      const acc = await createAccountWithUser(db.app, masterKey, { accountName: 'Agent', email });
      const sessionId = await withTenant(db.app, acc.accountId, async c => (await c.query<{ id: string }>(
        "INSERT INTO wa_sessions (account_id, phone, state, restriction_state, privacy_done, linked_at) VALUES ($1, '971500000000', 'connected', 'none', true, now() - interval '60 days') RETURNING id",
        [acc.accountId])).rows[0].id);
      return { accountId: acc.accountId, userId: acc.userId, sessionId, email, totpSecret: acc.totpSecret };
    },
    async close() { await app.close(); await db.drop(); },
  };
}

/** Runs fn inside withTenant for the account (setup, or reading back what the route wrote). */
const SQL = <T,>(db: TestDb, accountId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withTenant(db.app, accountId, fn);

/** Inserts a dm chat with one inbound message (the send guard needs recent inbound). */
function chat(db: TestDb, s: Seed, jid: string): Promise<string> {
  return SQL(db, s.accountId, async c => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind, privacy, last_inbound_at) VALUES ($1, $2, $3, 'dm', 'normal', now()) RETURNING id`,
      [s.accountId, s.sessionId, jid])).rows[0].id;
    await c.query(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', 'hello')`,
      [s.accountId, s.sessionId, id]);
    return id;
  });
}

/** An inbound message plus its pending draft (what the brain would have written). */
async function draft(db: TestDb, s: Seed, chatId: string, text = 'Yes, the viewing works. Confirming the details now.'): Promise<string> {
  return SQL(db, s.accountId, async c => {
    const incoming = (await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', 'question') RETURNING id`,
      [s.accountId, s.sessionId, chatId])).rows[0].id;
    return (await c.query<{ id: string }>(
      `INSERT INTO drafts (account_id, chat_id, message_id, needed, text, model, latency_ms, gate_passed, gate_result, verdict)
       VALUES ($1, $2, $3, true, $4, 'test', 5, true, '{"passed":true,"reasons":[]}'::jsonb, 'pending') RETURNING id`,
      [s.accountId, chatId, incoming, text])).rows[0].id;
  });
}

/** A signed-in Api client aimed at the in-process app, speaking through fetch (the web's own path). */
async function signedInApi(app: Awaited<ReturnType<typeof buildApp>>, s: Seed): Promise<Api> {
  const tokens = memoryTokenStore();
  const api = new Api({
    baseUrl: 'http://real-api.test',
    tokens,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const text = typeof init?.body === 'string' ? init.body : undefined;
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'DELETE',
        url: url.pathname + url.search,
        ...(text !== undefined ? { payload: text } : {}),
        headers: { ...(init?.headers as Record<string, string> | undefined), ...(text !== undefined ? { 'content-type': 'application/json' } : {}) },
      });
      // A real Response object (the previous attempt's stub lacked .text()).
      return new Response(res.payload, { status: res.statusCode, headers: { 'content-type': res.headers['content-type'] ?? 'application/json' } });
    }) as typeof fetch,
  });
  await api.login(s.email);
  await api.verify({ email: s.email, code: totpAt(s.totpSecret, new Date()) });
  return api;
}

let h: Awaited<ReturnType<typeof makeApi>>;

beforeAll(async () => { h = await makeApi(); }, 120_000);
afterAll(async () => { await h?.close(); });

describe('the web client against the real API', () => {
  it('signs in with a TOTP code and reads /v1/me', async () => {
    const s = await h.seed();
    const api = await signedInApi(h.app, s);
    expect(api.isSignedIn()).toBe(true);
    const me = await api.me();
    expect(me.userId).toBe(s.userId);
    expect(me.accountId).toBe(s.accountId);
    expect(me.email).toBe(s.email);
    expect(me.role).toBe('agent'); // lib/api.ts fills the role the real API does not send yet
  });

  it('lists chats and opens their messages', async () => {
    const s = await h.seed();
    const c = await chat(h.db, s, '97160001@s.whatsapp.net');
    const api = await signedInApi(h.app, s);
    const page = await api.chats();
    expect(page.items.map(x => x.id)).toEqual([c]);
    const summary = page.items[0];
    expect(summary).toMatchObject({ kind: 'dm', replyMode: 'approve', privacy: 'normal', unread: 0, lastMessagePreview: 'hello' });
    const messages = await api.messages(c);
    expect(messages.items.map(m => m.text)).toEqual(['hello']);
    expect(messages.items[0]).toMatchObject({ chatId: c, fromMe: false, by: 'contact', status: 'received' });
    expect(messages.next).toBeNull();
  });

  it('reads drafts and approves one (send)', async () => {
    const s = await h.seed();
    const c = await chat(h.db, s, '97160002@s.whatsapp.net');
    const d = await draft(h.db, s, c);
    const api = await signedInApi(h.app, s);
    const drafts = await api.drafts(c);
    expect(drafts.map(x => x.id)).toEqual([d]);
    expect(drafts[0]).toMatchObject({ chatId: c, verdict: 'pending', gate: { passed: true, reasons: [] } });
    const { messageId } = await api.draftSend(d, { idempotencyKey: `k-${d}` });
    expect(typeof messageId).toBe('string');
    const row = await SQL(h.db, s.accountId, async q => (await q.query<{ text: string | null; status: string; verdict: string }>(
      `SELECT m.text, m.status, (SELECT verdict FROM drafts WHERE id = $2) AS verdict
         FROM messages m WHERE m.id = $1`, [messageId, d])).rows[0]);
    expect(row).toMatchObject({ text: 'Yes, the viewing works. Confirming the details now.', status: 'queued', verdict: 'approved' });
    const refreshed = await api.drafts(c);
    expect(refreshed).toEqual([]); // the approved draft no longer waits
  });

  it('switches a chat to autopilot and reads the autopilot activity', async () => {
    const s = await h.seed();
    const c = await chat(h.db, s, '97160003@s.whatsapp.net');
    const api = await signedInApi(h.app, s);
    const updated = await api.updateChat(c, { replyMode: 'autopilot' });
    expect(updated.replyMode).toBe('autopilot');
    expect(updated.kind).toBe('dm'); // merged with the list read: the PATCH answers only what changed
    const log = await api.autopilotLog();
    expect(log.items).toEqual([]);
    expect(log.next).toBeNull();
    const code = (p: Promise<unknown>): Promise<string> => p.then(() => '', (e: unknown) => (e as { code?: string }).code ?? 'none');
    // Autopilot on a private chat is refused; the code the client surfaces is the real API's own.
    expect(await code(api.updateChat(c, { replyMode: 'autopilot', privacy: 'private' }))).toBe('autopilot_not_allowed');
  });
});
