// Chat extras: the autopilot activity log and delete-for-everyone.
// Every route also has a two-tenant check (no leak, no cross-tenant write). Requires local Docker services.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';

let h: Harness;
let t: Tenant;
let other: Tenant;
beforeAll(async () => { h = await createHarness(); t = await h.tenant('Agent One'); other = await h.tenant('Agent Two'); }, 60_000);
afterAll(async () => { await h?.close(); });

const get = (url: string, headers: Record<string, string> = t.h) => h.app.inject({ method: 'GET', url, headers });
const post = (x: Tenant, url: string, payload: object = {}) => h.app.inject({ method: 'POST', url, payload, headers: x.h });
const missing = '00000000-0000-4000-8000-000000000000';

/** Runs fn inside withTenant for the tenant (setup, or reading back what the route wrote). */
const SQL = <T>(x: Tenant, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.db.app, x.accountId, fn);

/** Inserts a chat directly (setup only). */
function chat(x: Tenant, sessionId: string, jid: string, privacy = 'normal'): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [x.accountId, sessionId, jid, jid.endsWith('@g.us') ? 'group' : 'dm', privacy])).rows[0].id);
}

interface SentOpts { by?: 'agent' | 'autopilot'; waId?: string | null; ts?: string; status?: string; text?: string }

/** Inserts a message we sent (setup only): a real WhatsApp id and time unless asked otherwise. */
function sent(x: Tenant, sessionId: string, chatId: string, o: SentOpts = {}): Promise<string> {
  return SQL(x, async c => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status, wa_message_id, wa_ts)
       VALUES ($1, $2, $3, true, true, 'outbox', 'text', $4, $5, $6, COALESCE($7::timestamptz, now())) RETURNING id`,
      [x.accountId, sessionId, chatId, o.text ?? 'reply text', o.status ?? 'sent',
        o.waId === undefined ? `WA${Math.random().toString(16).slice(2)}` : o.waId, o.ts ?? null])).rows[0].id;
    await c.query(`INSERT INTO send_details (message_id, account_id, sent_by) VALUES ($1, $2, $3)`,
      [id, x.accountId, o.by ?? 'agent']);
    return id;
  });
}

/** Inserts a still-pending queued send (setup only). */
function queued(x: Tenant, sessionId: string, chatId: string): Promise<string> {
  return SQL(x, async c => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status)
       VALUES ($1, $2, $3, true, true, 'outbox', 'text', 'queued text', 'queued') RETURNING id`,
      [x.accountId, sessionId, chatId])).rows[0].id;
    await c.query(`INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status) VALUES ($1, $2, $3, $4, 'pending')`,
      [id, x.accountId, sessionId, `k-${id}`]);
    await c.query(`INSERT INTO send_details (message_id, account_id, sent_by) VALUES ($1, $2, 'agent')`, [id, x.accountId]);
    return id;
  });
}

/** A draft row linked to a message by sent_message_id; `messageId` is the incoming message it answered. */
function draft(x: Tenant, chatId: string, incomingId: string, sentId: string | null): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO drafts (account_id, chat_id, message_id, needed, text, model, latency_ms, gate_passed, gate_result, verdict, sent_message_id)
     VALUES ($1, $2, $3, true, 'draft text', 'test', 5, true, '{"passed":true,"reasons":[]}'::jsonb, 'auto_sent', $4) RETURNING id`,
    [x.accountId, chatId, incomingId, sentId])).rows[0].id);
}

/** An incoming message the draft answered (setup only). */
function incoming(x: Tenant, sessionId: string, chatId: string): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', 'hi') RETURNING id`,
    [x.accountId, sessionId, chatId])).rows[0].id);
}

const messageRow = (x: Tenant, id: string) => SQL(x, async c => (await c.query<{ status: string; text: string | null }>(
  'SELECT status, text FROM messages WHERE id = $1', [id])).rows[0]);
const outboxStatus = (x: Tenant, id: string) => SQL(x, async c => (await c.query<{ status: string }>(
  'SELECT status FROM outbox WHERE message_id = $1', [id])).rows[0]?.status);

describe('GET /v1/autopilot/activity', () => {
  it('lists autopilot sends newest first with the linked draft, skipping other senders and private chats', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97151111@s.whatsapp.net');
    const priv = await chat(x, x.sessionId, '97152222@s.whatsapp.net', 'private');
    const now = Date.now();
    const a = await sent(x, x.sessionId, c, { by: 'autopilot', ts: new Date(now - 3000).toISOString(), text: 'auto one' });
    const b = await sent(x, x.sessionId, c, { by: 'autopilot', ts: new Date(now - 2000).toISOString(), text: 'auto two' });
    const d = await sent(x, x.sessionId, c, { by: 'autopilot', ts: new Date(now - 1000).toISOString(), text: 'auto three' });
    const agent = await sent(x, x.sessionId, c, { by: 'agent', ts: new Date(now - 500).toISOString() });
    const hidden = await sent(x, x.sessionId, priv, { by: 'autopilot', ts: new Date(now).toISOString() });
    const draftId = await draft(x, c, await incoming(x, x.sessionId, c), a);

    const r = await get('/v1/autopilot/activity', x.h);
    expect(r.statusCode).toBe(200);
    const page = r.json();
    expect(page.items.map((i: { id: string }) => i.id)).toEqual([d, b, a]);
    expect(page.next).toBeNull();
    expect(page.items.some((i: { id: string }) => i.id === agent)).toBe(false);
    expect(page.items.some((i: { id: string }) => i.id === hidden)).toBe(false);
    const first = page.items[0];
    expect(Object.keys(first).sort()).toEqual(['by', 'chatId', 'draftId', 'edited', 'fromMe', 'id', 'senderName', 'sentByUs', 'status', 'text', 'type', 'waTs'].sort());
    expect(first).toMatchObject({ id: d, chatId: c, by: 'autopilot', fromMe: true, sentByUs: true, text: 'auto three', status: 'sent', draftId: null });
    expect(page.items[2]).toMatchObject({ id: a, draftId });
    expect(page.items[1]).toMatchObject({ id: b, draftId: null });
  });

  it('pages with the keyset cursor and keeps the same wa_ts messages apart', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97153333@s.whatsapp.net');
    const ts = new Date().toISOString();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await sent(x, x.sessionId, c, { by: 'autopilot', ts, text: `same ${i}` }));
    const older = await sent(x, x.sessionId, c, { by: 'autopilot', ts: new Date(Date.now() - 60_000).toISOString() });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await get(`/v1/autopilot/activity${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, x.h);
      expect(r.statusCode).toBe(200);
      const page = r.json();
      seen.push(...page.items.map((i: { id: string }) => i.id));
      cursor = page.next;
      if (++pages > 10) throw new Error('cursor does not end');
    } while (cursor);
    expect(seen).toEqual([...ids].sort().reverse().concat(older));
    expect(new Set(seen).size).toBe(4);
  });

  it('rejects a malformed cursor with 400', async () => {
    expect((await get('/v1/autopilot/activity?cursor=nope')).statusCode).toBe(400);
    expect((await get('/v1/autopilot/activity?cursor=123:not-a-uuid')).statusCode).toBe(400);
  });

  it('two tenants: activity of one is never in the other', async () => {
    const a = await h.tenant();
    const b = await h.tenant();
    const ca = await chat(a, a.sessionId, '97154444@s.whatsapp.net');
    const cb = await chat(b, b.sessionId, '97154444@s.whatsapp.net');
    const mine = await sent(a, a.sessionId, ca, { by: 'autopilot' });
    const theirs = await sent(b, b.sessionId, cb, { by: 'autopilot' });
    const listA = (await get('/v1/autopilot/activity', a.h)).json().items.map((i: { id: string }) => i.id);
    const listB = (await get('/v1/autopilot/activity', b.h)).json().items.map((i: { id: string }) => i.id);
    expect(listA).toContain(mine);
    expect(listA).not.toContain(theirs);
    expect(listB).toContain(theirs);
    expect(listB).not.toContain(mine);
  });
});

describe('POST /v1/messages/:id/delete-for-everyone', () => {
  it('cancels a still-pending send without calling WhatsApp', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97155555@s.whatsapp.net');
    const id = await queued(x, x.sessionId, c);
    const r = await post(x, `/v1/messages/${id}/delete-for-everyone`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(await outboxStatus(x, id)).toBe('cancelled');
    expect(h.internal.deletes).toEqual([]);
  });

  it('deletes for everyone: status deleted, text wiped, event and audit with ids only', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97156666@s.whatsapp.net');
    const id = await sent(x, x.sessionId, c, { by: 'agent', waId: 'WA-DEL-1' });
    const r = await post(x, `/v1/messages/${id}/delete-for-everyone`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(h.internal.deletes.at(-1)).toEqual({ sessionId: x.sessionId, chatJid: '97156666@s.whatsapp.net', waMessageId: 'WA-DEL-1' });
    expect(await messageRow(x, id)).toEqual({ status: 'deleted', text: null });
    const events = await SQL(x, async c2 => (await c2.query<{ type: string; payload_ref: Record<string, unknown> }>(
      'SELECT type, payload_ref FROM ui_events WHERE session_id = $1 ORDER BY seq', [x.sessionId])).rows);
    expect(events.at(-1)).toMatchObject({ type: 'message.updated', payload_ref: { chatId: c, messageId: id, status: 'deleted' } });
    const audit = (await h.db.owner.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM audit_log WHERE account_id = $1 AND action = 'message.delete_for_everyone'", [x.accountId])).rows;
    expect(audit).toHaveLength(1);
    const detail = JSON.stringify(audit[0].detail);
    expect(audit[0].detail).toMatchObject({ messageId: id, chatId: c });
    expect(detail).not.toContain('reply text');
  });

  it('marks the draft of an autopilot message unsent_by_agent', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97157777@s.whatsapp.net');
    const draftId = await draft(x, c, await incoming(x, x.sessionId, c), null);
    const id = await sent(x, x.sessionId, c, { by: 'autopilot', waId: 'WA-AUTO-1' });
    await SQL(x, c2 => c2.query('UPDATE drafts SET sent_message_id = $2, holding_message_id = $2 WHERE id = $1', [draftId, id]));
    const r = await post(x, `/v1/messages/${id}/delete-for-everyone`);
    expect(r.statusCode).toBe(200);
    const row = await SQL(x, async c2 => (await c2.query<{ verdict: string }>('SELECT verdict FROM drafts WHERE id = $1', [draftId])).rows[0]);
    expect(row.verdict).toBe('unsent_by_agent');
  });

  it('answers 409 for a message we did not send or that has no WhatsApp id', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97158888@s.whatsapp.net');
    const inbound = await incoming(x, x.sessionId, c);
    expect((await post(x, `/v1/messages/${inbound}/delete-for-everyone`)).statusCode).toBe(409);
    const noWa = await sent(x, x.sessionId, c, { by: 'agent', waId: null });
    expect((await post(x, `/v1/messages/${noWa}/delete-for-everyone`)).statusCode).toBe(409);
    expect(await messageRow(x, noWa)).toMatchObject({ status: 'sent' });
  });

  it('answers 409 too_old outside the 48 hour window', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97159999@s.whatsapp.net');
    const old = await sent(x, x.sessionId, c, { by: 'agent', ts: new Date(Date.now() - 49 * 3_600_000).toISOString() });
    const before = h.internal.deletes.length;
    const r = await post(x, `/v1/messages/${old}/delete-for-everyone`);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe('too_old');
    expect(h.internal.deletes.length).toBe(before);
    expect(await messageRow(x, old)).toMatchObject({ status: 'sent', text: 'reply text' });
  });

  it('answers 502 and keeps the message when the session host fails', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97150001@s.whatsapp.net');
    const id = await sent(x, x.sessionId, c, { by: 'agent', waId: 'WA-FAIL-1' });
    const real = h.internal.deleteForEveryone.bind(h.internal);
    h.internal.deleteForEveryone = async () => { throw new Error('down'); };
    try {
      const r = await post(x, `/v1/messages/${id}/delete-for-everyone`);
      expect(r.statusCode).toBe(502);
    } finally {
      h.internal.deleteForEveryone = real;
    }
    expect(await messageRow(x, id)).toMatchObject({ status: 'sent', text: 'reply text' });
  });

  it('rejects unknown ids (404) and non-uuid ids (400)', async () => {
    expect((await post(t, `/v1/messages/${missing}/delete-for-everyone`)).statusCode).toBe(404);
    expect((await post(t, '/v1/messages/xyz/delete-for-everyone')).statusCode).toBe(400);
  });

  it('two tenants: cannot delete another tenant\'s message', async () => {
    const c = await chat(other, other.sessionId, '97150002@s.whatsapp.net');
    const id = await sent(other, other.sessionId, c, { by: 'agent', waId: 'WA-OTHER-1' });
    const before = h.internal.deletes.length;
    expect((await post(t, `/v1/messages/${id}/delete-for-everyone`)).statusCode).toBe(404);
    const pending = await queued(other, other.sessionId, c);
    expect((await post(t, `/v1/messages/${pending}/delete-for-everyone`)).statusCode).toBe(404);
    expect(h.internal.deletes.length).toBe(before);
    expect(await messageRow(other, id)).toMatchObject({ status: 'sent', text: 'reply text' });
    expect(await outboxStatus(other, pending)).toBe('pending');
  });
});
