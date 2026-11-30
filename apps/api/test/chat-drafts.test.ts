// Chat draft routes: GET /v1/chats/:id/drafts, POST /v1/drafts/:id/send, POST /v1/drafts/:id/discard.
// Every route is also checked across two tenants (no leak, no cross-tenant write). Requires local Docker services.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';

let h: Harness;
let t: Tenant;
let other: Tenant;
const PAUSE_MS = 2 * 3_600_000;
const missing = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => { h = await createHarness({ sendsPerMinute: 30 }); t = await h.tenant('Agent One'); other = await h.tenant('Agent Two'); }, 60_000);
afterAll(async () => { await h?.close(); });

const get = (x: Tenant, url: string) => h.app.inject({ method: 'GET', url, headers: x.h });
const post = (x: Tenant, url: string, payload: object = {}) => h.app.inject({ method: 'POST', url, payload, headers: x.h });

/** Runs fn inside withTenant for the tenant (setup, or reading back what the route wrote). */
const SQL = <T>(x: Tenant, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.db.app, x.accountId, fn);

/** Inserts a chat with a fresh inbound message directly (setup only; the guard needs recent inbound). */
function chat(x: Tenant, sessionId: string, jid: string, privacy = 'normal'): Promise<string> {
  return SQL(x, async c => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind, privacy, last_inbound_at) VALUES ($1, $2, $3, $4, $5, now()) RETURNING id`,
      [x.accountId, sessionId, jid, jid.endsWith('@g.us') ? 'group' : 'dm', privacy])).rows[0].id;
    await c.query(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', 'hello')`,
      [x.accountId, sessionId, id]);
    return id;
  });
}

/**
 * A tenant whose number is past warm-up. The harness links every number 30 days before the real clock,
 * which the guard reports as warm-up, so a send can never succeed on it; 60 days ago is a normal number.
 */
async function ready(): Promise<Tenant> {
  const x = await h.tenant();
  await SQL(x, c => c.query("UPDATE wa_sessions SET linked_at = now() - interval '60 days' WHERE id = $1", [x.sessionId]));
  return x;
}

/** Inserts a draft for a fresh inbound message of the chat (setup only). */
function draft(x: Tenant, sessionId: string, chatId: string, verdict = 'pending', text = 'draft text'): Promise<string> {
  return SQL(x, async c => {
    const incoming = (await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', 'question') RETURNING id`,
      [x.accountId, sessionId, chatId])).rows[0].id;
    return (await c.query<{ id: string }>(
      `INSERT INTO drafts (account_id, chat_id, message_id, needed, text, model, latency_ms, gate_passed, gate_result, verdict)
       VALUES ($1, $2, $3, true, $4, 'test', 5, true, '{"passed":true,"reasons":[]}'::jsonb, $5) RETURNING id`,
      [x.accountId, chatId, incoming, text, verdict])).rows[0].id;
  });
}

/** Queues a pending send directly (setup only). */
function queued(x: Tenant, sessionId: string, chatId: string, by: 'agent' | 'autopilot', key: string): Promise<string> {
  return SQL(x, async c => {
    const m = await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status)
       VALUES ($1, $2, $3, true, true, 'outbox', 'text', 'queued text', 'queued') RETURNING id`,
      [x.accountId, sessionId, chatId]);
    const id = m.rows[0].id;
    await c.query(`INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status) VALUES ($1, $2, $3, $4, 'pending')`,
      [id, x.accountId, sessionId, key]);
    await c.query(`INSERT INTO send_details (message_id, account_id, sent_by) VALUES ($1, $2, $3)`, [id, x.accountId, by]);
    return id;
  });
}

const draftRow = (x: Tenant, id: string) => SQL(x, async c => (await c.query<{ verdict: string; sent_message_id: string | null }>(
  'SELECT verdict, sent_message_id FROM drafts WHERE id = $1', [id])).rows[0]);
const outboxCount = (x: Tenant, chatId: string) => SQL(x, async c => Number((await c.query<{ n: string }>(
  'SELECT count(*) AS n FROM outbox o JOIN messages m ON m.id = o.message_id WHERE m.chat_id = $1', [chatId])).rows[0].n));
const messageRow = (x: Tenant, id: string) => SQL(x, async c => (await c.query<{ text: string | null; status: string }>(
  'SELECT text, status FROM messages WHERE id = $1', [id])).rows[0]);
const sendDetail = (x: Tenant, messageId: string) => SQL(x, async c => (await c.query<{ sent_by: string; draft_id: string | null }>(
  'SELECT sent_by, draft_id FROM send_details WHERE message_id = $1', [messageId])).rows[0]);
const pausedUntil = (x: Tenant, chatId: string) => SQL(x, async c => (await c.query<{ p: Date | null }>(
  'SELECT autopilot_paused_until AS p FROM chats WHERE id = $1', [chatId])).rows[0].p);
const picked = (x: Tenant, draftId: string) => SQL(x, async c => (await c.query<{ verdict: string }>(
  'SELECT verdict FROM drafts WHERE id = $1', [draftId])).rows[0].verdict);

describe('GET /v1/chats/:id/drafts', () => {
  it('lists only drafts still waiting, newest first', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97152001@s.whatsapp.net');
    const older = await draft(x, x.sessionId, c, 'pending');
    const held = await draft(x, x.sessionId, c, 'held');
    await draft(x, x.sessionId, c, 'discarded');
    await draft(x, x.sessionId, c, 'approved');
    const r = await get(x, `/v1/chats/${c}/drafts`);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    const items = r.json();
    expect(items.map((d: { id: string }) => d.id)).toEqual([held, older]);
    expect(Object.keys(items[0]).sort()).toEqual(['chatId', 'createdAt', 'gate', 'id', 'text', 'verdict'].sort());
    expect(items[0]).toMatchObject({ chatId: c, text: 'draft text', verdict: 'held', gate: { passed: true, reasons: [] } });
  });

  it('answers 404 for a private chat, an unknown id and a non-uuid (400)', async () => {
    const x = await h.tenant();
    const priv = await chat(x, x.sessionId, '97152002@s.whatsapp.net', 'private');
    await draft(x, x.sessionId, priv, 'pending');
    expect((await get(x, `/v1/chats/${priv}/drafts`)).statusCode).toBe(404);
    expect((await get(x, `/v1/chats/${missing}/drafts`)).statusCode).toBe(404);
    expect((await get(x, '/v1/chats/xyz/drafts')).statusCode).toBe(400);
  });

  it("two tenants: cannot list another tenant's chat drafts", async () => {
    const c = await chat(other, other.sessionId, '97152003@s.whatsapp.net');
    await draft(other, other.sessionId, c, 'pending');
    const r = await get(t, `/v1/chats/${c}/drafts`);
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe('not_found');
  });
});

describe('POST /v1/drafts/:id/send', () => {
  it('sends the draft text as the agent: approved, draft linked, autopilot paused and cancelled', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97153001@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    const auto = await queued(x, x.sessionId, c, 'autopilot', `auto-${d}`);
    const agent = await queued(x, x.sessionId, c, 'agent', `agent-${d}`);

    const r = await post(x, `/v1/drafts/${d}/send`, { idempotencyKey: `k-${d}` });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    const messageId = r.json().messageId;

    expect(await messageRow(x, messageId)).toMatchObject({ text: 'draft text', status: 'queued' });
    expect(await sendDetail(x, messageId)).toMatchObject({ sent_by: 'agent', draft_id: d });
    expect(await draftRow(x, d)).toMatchObject({ verdict: 'approved', sent_message_id: messageId });
    const paused = await pausedUntil(x, c);
    expect(paused).not.toBeNull();
    expect(Math.abs(paused!.getTime() - (Date.now() + PAUSE_MS))).toBeLessThan(120_000);
    const status = (id: string) => SQL(x, async q => (await q.query<{ status: string }>('SELECT status FROM outbox WHERE message_id = $1', [id])).rows[0].status);
    expect(await status(auto)).toBe('cancelled');
    expect(await status(agent)).toBe('pending');
  });

  it('records edited when the agent changes the text', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97153002@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    const r = await post(x, `/v1/drafts/${d}/send`, { text: 'my own words', idempotencyKey: `e-${d}` });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(await messageRow(x, r.json().messageId)).toMatchObject({ text: 'my own words' });
    expect((await draftRow(x, d)).verdict).toBe('edited');
  });

  it('a retry with the same idempotency key returns the same message and enqueues nothing twice', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97153003@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    const first = await post(x, `/v1/drafts/${d}/send`, { idempotencyKey: `r-${d}` });
    expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
    expect(await outboxCount(x, c)).toBe(1);
    const again = await post(x, `/v1/drafts/${d}/send`, { idempotencyKey: `r-${d}` });
    expect(again.statusCode, JSON.stringify(again.json())).toBe(200);
    expect(again.json().messageId).toBe(first.json().messageId);
    expect(await outboxCount(x, c)).toBe(1);
  });

  it('answers 409 draft_not_pending for a draft that is not pending or held', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97153004@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c, 'discarded');
    const r = await post(x, `/v1/drafts/${d}/send`, { idempotencyKey: `c-${d}` });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe('draft_not_pending');
    expect(await outboxCount(x, c)).toBe(0);
  });

  it('answers 404 for an unknown draft and 400 for a non-uuid', async () => {
    expect((await post(t, `/v1/drafts/${missing}/send`, { idempotencyKey: 'u' })).statusCode).toBe(404);
    expect((await post(t, '/v1/drafts/xyz/send', { idempotencyKey: 'n' })).statusCode).toBe(400);
  });

  it('rejects a missing key, a blank or long text (400)', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97153005@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    expect((await post(x, `/v1/drafts/${d}/send`, {})).statusCode).toBe(400);
    expect((await post(x, `/v1/drafts/${d}/send`, { text: '   ', idempotencyKey: 'b' })).statusCode).toBe(400);
    expect((await post(x, `/v1/drafts/${d}/send`, { text: 'a'.repeat(4097), idempotencyKey: 'l' })).statusCode).toBe(400);
    expect(await outboxCount(x, c)).toBe(0);
  });

  it('follows the send guard: a number still in warm-up cannot send', async () => {
    const x = await h.tenant();
    // Linked two days ago: the guard blocks with 'warmup' (plan 4.13, days 0-6).
    await SQL(x, c => c.query("UPDATE wa_sessions SET linked_at = now() - interval '2 days' WHERE id = $1", [x.sessionId]));
    const c = await chat(x, x.sessionId, '97153006@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    const r = await post(x, `/v1/drafts/${d}/send`, { idempotencyKey: `g-${d}` });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('send_blocked');
    expect(await outboxCount(x, c)).toBe(0);
    expect((await draftRow(x, d)).verdict).toBe('pending');
    expect(await pausedUntil(x, c)).toBeNull();
  });

  it("two tenants: cannot send another tenant's draft and writes nothing", async () => {
    const x = await ready();
    const c = await chat(other, other.sessionId, '97153007@s.whatsapp.net');
    const d = await draft(other, other.sessionId, c);
    const auto = await queued(other, other.sessionId, c, 'autopilot', `auto-${d}`);
    const r = await post(x, `/v1/drafts/${d}/send`, { idempotencyKey: `x-${d}` });
    expect(r.statusCode).toBe(404);
    expect(await outboxCount(other, c)).toBe(1);
    expect((await draftRow(other, d)).verdict).toBe('pending');
    expect(await pausedUntil(other, c)).toBeNull();
    const st = await SQL(other, async q => (await q.query<{ status: string }>('SELECT status FROM outbox WHERE message_id = $1', [auto])).rows[0].status);
    expect(st).toBe('pending');
  });
});

describe('POST /v1/drafts/:id/discard', () => {
  it('marks a pending draft discarded', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97154001@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    const r = await post(x, `/v1/drafts/${d}/discard`);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(await picked(x, d)).toBe('discarded');
    expect(await outboxCount(x, c)).toBe(0);
  });

  it('drops a discarded draft from the pending list', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97154002@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    expect((await post(x, `/v1/drafts/${d}/discard`)).statusCode).toBe(200);
    expect((await get(x, `/v1/chats/${c}/drafts`)).json()).toEqual([]);
  });

  it('answers 409 for a draft that is not pending or held, 404 unknown, 400 non-uuid', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97154003@s.whatsapp.net');
    const d = await draft(x, x.sessionId, c);
    expect((await post(x, `/v1/drafts/${d}/discard`)).statusCode).toBe(200);
    const again = await post(x, `/v1/drafts/${d}/discard`);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('draft_not_pending');
    expect((await post(x, `/v1/drafts/${missing}/discard`)).statusCode).toBe(404);
    expect((await post(x, '/v1/drafts/xyz/discard')).statusCode).toBe(400);
  });

  it("two tenants: cannot discard another tenant's draft", async () => {
    const c = await chat(other, other.sessionId, '97154004@s.whatsapp.net');
    const d = await draft(other, other.sessionId, c);
    expect((await post(t, `/v1/drafts/${d}/discard`)).statusCode).toBe(404);
    expect(await picked(other, d)).toBe('pending');
  });
});
