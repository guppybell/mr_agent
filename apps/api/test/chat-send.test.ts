// Chat send route: POST /v1/chats/:id/messages.
// Every case is also checked across two tenants (no leak, no cross-tenant write). Requires local Docker services.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';

let h: Harness;
let t: Tenant;
let other: Tenant;
const HOUR_MS = 3_600_000;

beforeAll(async () => { h = await createHarness({ sendsPerMinute: 30 }); t = await h.tenant('Agent One'); other = await h.tenant('Agent Two'); }, 60_000);
afterAll(async () => { await h?.close(); });

const post = (url: string, payload: object, headers: Record<string, string> = t.h) => h.app.inject({ method: 'POST', url, payload, headers });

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

const outboxRow = (x: Tenant, messageId: string) => SQL(x, async c => (await c.query<{
  message_id: string; status: string; not_before: Date; idempotency_key: string;
}>('SELECT message_id, status, not_before, idempotency_key FROM outbox WHERE message_id = $1', [messageId])).rows[0]);
const sendDetail = (x: Tenant, messageId: string) => SQL(x, async c => (await c.query<{ sent_by: string; quoted_id: string | null }>(
  'SELECT sent_by, quoted_id FROM send_details WHERE message_id = $1', [messageId])).rows[0]);
const messageText = (x: Tenant, messageId: string) => SQL(x, async c => (await c.query<{ text: string | null }>(
  'SELECT text FROM messages WHERE id = $1', [messageId])).rows[0]?.text);
const pausedUntil = (x: Tenant, chatId: string) => SQL(x, async c => (await c.query<{ autopilot_paused_until: Date | null }>(
  'SELECT autopilot_paused_until FROM chats WHERE id = $1', [chatId])).rows[0]?.autopilot_paused_until ?? null);
/** Outbox rows of a chat (the setup inbound message is not an outbox row). */
const outboxCount = (x: Tenant, chatId: string) => SQL(x, async c => Number((await c.query<{ n: string }>(
  `SELECT COUNT(*)::text AS n FROM outbox o JOIN messages m ON m.id = o.message_id WHERE m.chat_id = $1`, [chatId])).rows[0].n));

describe('POST /v1/chats/:id/messages', () => {
  it('queues the text as sent by the agent and answers the message id', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97151001@s.whatsapp.net');
    const r = await post(`/v1/chats/${c}/messages`, { text: 'Hi there', idempotencyKey: `k-${c}` }, x.h);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    const { messageId } = r.json();
    expect(typeof messageId).toBe('string');
    expect(messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const row = await outboxRow(x, messageId);
    expect(row.status).toBe('pending');
    expect(await sendDetail(x, messageId)).toEqual({ sent_by: 'agent', quoted_id: null });
    expect(await messageText(x, messageId)).toBe('Hi there');
  });

  it('stores quotedId in send_details', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97151002@s.whatsapp.net');
    const r = await post(`/v1/chats/${c}/messages`, { text: 'reply', idempotencyKey: `q-${c}`, quotedId: '3EB0ABC' }, x.h);
    expect(r.statusCode).toBe(200);
    expect((await sendDetail(x, r.json().messageId)).quoted_id).toBe('3EB0ABC');
  });

  it('pauses autopilot for 2h and cancels pending autopilot sends, keeping agent ones', async () => {
    const x = await ready();
    const before = Date.now();
    const c = await chat(x, x.sessionId, '97151004@s.whatsapp.net');
    const auto = await queued(x, x.sessionId, c, 'autopilot', `auto-${c}`);
    const agent = await queued(x, x.sessionId, c, 'agent', `agent-${c}`);
    const r = await post(`/v1/chats/${c}/messages`, { text: 'I am here', idempotencyKey: `h-${c}` }, x.h);
    const after = Date.now();
    // Quiet hours only postpone; they never refuse. A refusal here is a test-setup problem, not a rule.
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect((await outboxRow(x, auto)).status).toBe('cancelled');
    expect((await outboxRow(x, agent)).status).toBe('pending');
    const until = await pausedUntil(x, c);
    expect(until).not.toBeNull();
    const pause = new Date(until as unknown as string).getTime();
    expect(pause).toBeGreaterThanOrEqual(before + 2 * HOUR_MS);
    expect(pause).toBeLessThanOrEqual(after + 2 * HOUR_MS);
  });

  it('uses notBefore for pacing waits when the guard allows it with a delay', async () => {
    const x = await ready();
    const before = Date.now();
    const c = await chat(x, x.sessionId, '97151003@s.whatsapp.net');
    // A send 10 s ago: the 30 s spacing to the same contact asks for about 20 more seconds.
    await SQL(x, async db => {
      const m = await db.query<{ id: string }>(
        `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status, created_at)
         VALUES ($1, $2, $3, true, true, 'outbox', 'text', 'earlier', 'sent', now() - interval '10 seconds') RETURNING id`,
        [x.accountId, x.sessionId, c]);
      await db.query(
        `INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status) VALUES ($1, $2, $3, $4, 'sent')`,
        [m.rows[0].id, x.accountId, x.sessionId, `pace-${c}`]);
    });
    const r = await post(`/v1/chats/${c}/messages`, { text: 'next', idempotencyKey: `pw-${c}` }, x.h);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    const row = await outboxRow(x, r.json().messageId);
    // Not sent at once: the same-contact spacing (30 s) outlasts the any-send spacing (20 s).
    const wait = new Date(row.not_before).getTime() - before;
    expect(wait).toBeGreaterThan(10_000);
    expect(wait).toBeLessThanOrEqual(20_000 + 2_000);
  });

  it('is idempotent: the same key returns the same message id and is never rate limited', async () => {
    const small = await createHarness({ sendsPerMinute: 1 });
    try {
      const x = await small.tenant();
      await withTenant(small.db.app, x.accountId, db => db.query(
        "UPDATE wa_sessions SET linked_at = now() - interval '60 days' WHERE id = $1", [x.sessionId]));
      const c = await withTenant(small.db.app, x.accountId, async db => {
        const id = (await db.query<{ id: string }>(
          `INSERT INTO chats (account_id, session_id, jid, kind, last_inbound_at) VALUES ($1, $2, '97151010@s.whatsapp.net', 'dm', now()) RETURNING id`,
          [x.accountId, x.sessionId])).rows[0].id;
        await db.query(
          `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', 'hello')`,
          [x.accountId, x.sessionId, id]);
        return id;
      });
      const first = await small.app.inject({ method: 'POST', url: `/v1/chats/${c}/messages`, payload: { text: 'one', idempotencyKey: 'same' }, headers: x.h });
      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      // A fresh send would now be rate limited; the repeated key still answers the first id.
      const again = await small.app.inject({ method: 'POST', url: `/v1/chats/${c}/messages`, payload: { text: 'one', idempotencyKey: 'same' }, headers: x.h });
      expect(again.statusCode).toBe(200);
      expect(again.json().messageId).toBe(first.json().messageId);
      const n = await withTenant(small.db.app, x.accountId, async db =>
        Number((await db.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM outbox WHERE session_id = $1', [x.sessionId])).rows[0].n));
      expect(n).toBe(1);
    } finally {
      await small.close();
    }
  });

  it('blocks with 422 send_blocked when the guard refuses for a reason other than quiet hours', async () => {
    const x = await ready();
    await SQL(x, c => c.query("UPDATE wa_sessions SET kill_switch = 'view_only' WHERE id = $1", [x.sessionId]));
    const c = await chat(x, x.sessionId, '97151005@s.whatsapp.net');
    const r = await post(`/v1/chats/${c}/messages`, { text: 'hello', idempotencyKey: `b-${c}` }, x.h);
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('send_blocked');
    expect(Array.isArray(r.json().error.details.reasons)).toBe(true);
    expect(r.json().error.details.reasons.length).toBeGreaterThan(0);
    expect(await outboxCount(x, c)).toBe(0);
    expect(await pausedUntil(x, c)).toBeNull();
  });

  it('rejects a blank text, a missing key and fields over their length (400)', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97151007@s.whatsapp.net');
    expect((await post(`/v1/chats/${c}/messages`, { text: '   ', idempotencyKey: 'blank' }, x.h)).statusCode).toBe(400);
    expect((await post(`/v1/chats/${c}/messages`, { text: '', idempotencyKey: 'empty' }, x.h)).statusCode).toBe(400);
    expect((await post(`/v1/chats/${c}/messages`, { text: 'hi' }, x.h)).statusCode).toBe(400);
    expect((await post(`/v1/chats/${c}/messages`, { text: 'hi', idempotencyKey: '' }, x.h)).statusCode).toBe(400);
    expect((await post(`/v1/chats/${c}/messages`, { text: 'a'.repeat(4097), idempotencyKey: 'long' }, x.h)).statusCode).toBe(400);
    expect((await post(`/v1/chats/${c}/messages`, { text: 'hi', idempotencyKey: 'k'.repeat(201) }, x.h)).statusCode).toBe(400);
    expect(await outboxCount(x, c)).toBe(0);
  });

  it('accepts the field limits exactly (4096 chars, 200-char key)', async () => {
    const x = await ready();
    const c = await chat(x, x.sessionId, '97151013@s.whatsapp.net');
    const r = await post(`/v1/chats/${c}/messages`, { text: 'a'.repeat(4096), idempotencyKey: 'k'.repeat(200) }, x.h);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(await messageText(x, r.json().messageId)).toBe('a'.repeat(4096));
  });

  it('answers 404 for a private chat, an unknown id and a non-uuid (400)', async () => {
    const x = await ready();
    const priv = await chat(x, x.sessionId, '97151008@s.whatsapp.net', 'private');
    const r = await post(`/v1/chats/${priv}/messages`, { text: 'hi', idempotencyKey: `p-${priv}` }, x.h);
    expect(r.statusCode).toBe(404);
    expect(await outboxCount(x, priv)).toBe(0);
    expect((await post('/v1/chats/00000000-0000-4000-8000-000000000000/messages', { text: 'hi', idempotencyKey: 'u' }, x.h)).statusCode).toBe(404);
    expect((await post('/v1/chats/xyz/messages', { text: 'hi', idempotencyKey: 'n' }, x.h)).statusCode).toBe(400);
  });

  it("two tenants: cannot send into another tenant's chat and writes nothing", async () => {
    const foreign = await chat(other, other.sessionId, '97151009@s.whatsapp.net');
    const r = await post(`/v1/chats/${foreign}/messages`, { text: 'intruder', idempotencyKey: `x-${foreign}` }, t.h);
    expect(r.statusCode).toBe(404);
    expect(await outboxCount(other, foreign)).toBe(0);
    expect(await pausedUntil(other, foreign)).toBeNull();
  });

  it("two tenants: a key already used by another tenant is not replayed", async () => {
    const mine = await chat(t, t.sessionId, '97151011@s.whatsapp.net');
    const key = `shared-${mine}`;
    const first = await post(`/v1/chats/${mine}/messages`, { text: 'theirs?', idempotencyKey: key }, t.h);
    expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
    const theirs = await chat(other, other.sessionId, '97151012@s.whatsapp.net');
    const r = await post(`/v1/chats/${theirs}/messages`, { text: 'mine', idempotencyKey: key }, other.h);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(r.json().messageId).not.toBe(first.json().messageId);
    expect(await outboxCount(other, theirs)).toBe(1);
    expect((await post(`/v1/chats/${mine}/messages`, { text: 'again', idempotencyKey: key }, t.h)).json().messageId).toBe(first.json().messageId);
  });
});
