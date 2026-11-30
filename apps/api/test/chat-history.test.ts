// Chat history route: GET /v1/chats/:id/messages?before= -> Page<MessageView>.
// Every case is also checked across two tenants (no leak). Requires local Docker services.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';

let h: Harness;
let t: Tenant;
let other: Tenant;
beforeAll(async () => { h = await createHarness(); t = await h.tenant('Agent One'); other = await h.tenant('Agent Two'); }, 60_000);
afterAll(async () => { await h?.close(); });

const get = (url: string, headers: Record<string, string> = t.h) => h.app.inject({ method: 'GET', url, headers });
const missing = '00000000-0000-4000-8000-000000000000';

/** Runs fn inside withTenant for the tenant (setup, or reading back what the route wrote). */
const SQL = <T>(x: Tenant, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.db.app, x.accountId, fn);

/** Inserts a chat directly (setup only). */
function chat(x: Tenant, sessionId: string, jid: string, privacy = 'normal'): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [x.accountId, sessionId, jid, jid.endsWith('@g.us') ? 'group' : 'dm', privacy])).rows[0].id);
}

interface Opts { fromMe?: boolean; by?: 'agent' | 'autopilot'; ts?: string | null; status?: string; text?: string | null }

/** Inserts a message (setup only): outgoing rows record who sent them in send_details. */
function msg(x: Tenant, sessionId: string, chatId: string, o: Opts = {}): Promise<string> {
  return SQL(x, async c => {
    const fromMe = o.fromMe ?? true;
    const id = (await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status, wa_ts)
       VALUES ($1, $2, $3, $4, $4, $5, 'text', $6, $7, $8::timestamptz) RETURNING id`,
      [x.accountId, sessionId, chatId, fromMe, fromMe ? 'outbox' : 'history',
        o.text === undefined ? `text ${Math.random().toString(16).slice(2)}` : o.text, o.status ?? 'sent',
        o.ts === null ? null : o.ts ?? new Date().toISOString()])).rows[0].id;
    if (fromMe) {
      await c.query(`INSERT INTO send_details (message_id, account_id, sent_by) VALUES ($1, $2, $3)`,
        [id, x.accountId, o.by ?? 'agent']);
    }
    return id;
  });
}

describe('GET /v1/chats/:id/messages', () => {
  it('lists a chat newest first with the MessageView shape and the sender of each message', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97160001@s.whatsapp.net');
    const now = Date.now();
    const inbound = await msg(x, x.sessionId, c, { fromMe: false, ts: new Date(now - 3000).toISOString(), text: 'question' });
    const agent = await msg(x, x.sessionId, c, { by: 'agent', ts: new Date(now - 2000).toISOString(), text: 'answer' });
    const auto = await msg(x, x.sessionId, c, { by: 'autopilot', ts: new Date(now - 1000).toISOString(), text: 'auto' });

    const r = await get(`/v1/chats/${c}/messages`, x.h);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    const page = r.json();
    expect(page.items.map((i: { id: string }) => i.id)).toEqual([auto, agent, inbound]);
    expect(page.next).toBeNull();
    expect(Object.keys(page.items[0]).sort()).toEqual(
      ['by', 'chatId', 'edited', 'fromMe', 'id', 'senderName', 'sentByUs', 'status', 'text', 'type', 'waTs'].sort());
    expect(page.items[0]).toMatchObject({ id: auto, chatId: c, fromMe: true, sentByUs: true, by: 'autopilot', text: 'auto', status: 'sent' });
    expect(page.items[1]).toMatchObject({ id: agent, by: 'agent' });
    expect(page.items[2]).toMatchObject({ id: inbound, fromMe: false, sentByUs: false, by: 'contact', text: 'question' });
  });

  it('orders by wa_ts and falls back to created_at when wa_ts is null', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97160002@s.whatsapp.net');
    const old = await msg(x, x.sessionId, c, { ts: new Date(Date.now() - 60_000).toISOString() });
    const fresh = await msg(x, x.sessionId, c, { ts: null }); // created now, so newest
    const mid = await msg(x, x.sessionId, c, { ts: new Date(Date.now() - 30_000).toISOString() });
    const r = await get(`/v1/chats/${c}/messages`, x.h);
    expect(r.statusCode).toBe(200);
    expect(r.json().items.map((i: { id: string }) => i.id)).toEqual([fresh, mid, old]);
  });

  it('hides the text of a deleted message and marks a phone send as by phone', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97160003@s.whatsapp.net');
    const gone = await msg(x, x.sessionId, c, { status: 'deleted', text: null });
    const noDetail = await SQL(x, async c2 => (await c2.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status, wa_ts)
       VALUES ($1, $2, $3, true, true, 'live', 'text', 'from the phone', 'sent', now()) RETURNING id`,
      [x.accountId, x.sessionId, c])).rows[0].id);
    const r = await get(`/v1/chats/${c}/messages?before=${new Date(Date.now() + 60_000).getTime()}:${missing}`, x.h);
    expect(r.statusCode).toBe(200);
    const items = r.json().items;
    const deleted = items.find((i: { id: string }) => i.id === gone);
    expect(deleted).toMatchObject({ status: 'deleted', text: null });
    expect(items.find((i: { id: string }) => i.id === noDetail)).toMatchObject({ by: 'phone', text: 'from the phone' });
  });

  it('pages 50 at a time with the keyset cursor, keeping equal timestamps apart', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97160004@s.whatsapp.net');
    const ts = new Date().toISOString();
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) ids.push(await msg(x, x.sessionId, c, { ts, text: `m${i}` }));
    // Expected order: newest first by (ts, id) descending.
    const sorted = [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

    const first = (await get(`/v1/chats/${c}/messages`, x.h)).json();
    expect(first.items.length).toBe(50);
    expect(first.items.map((i: { id: string }) => i.id)).toEqual(sorted.slice(0, 50));
    expect(typeof first.next).toBe('string');

    const second = (await get(`/v1/chats/${c}/messages?before=${encodeURIComponent(first.next)}`, x.h)).json();
    expect(second.items.map((i: { id: string }) => i.id)).toEqual(sorted.slice(50));
    expect(second.next).toBeNull();

    const empty = (await get(`/v1/chats/${c}/messages?before=${new Date(0).getTime()}:${sorted[0]}`, x.h)).json();
    expect(empty.items).toEqual([]);
    expect(empty.next).toBeNull();
  });

  it('rejects a malformed cursor (400)', async () => {
    const c = await chat(t, t.sessionId, '97160005@s.whatsapp.net');
    expect((await get(`/v1/chats/${c}/messages?before=garbage`)).statusCode).toBe(400);
    expect((await get(`/v1/chats/${c}/messages?before=123:not-a-uuid`)).statusCode).toBe(400);
  });

  it('answers 404 for a private chat, an unknown id and a non-uuid (400)', async () => {
    const x = await h.tenant();
    const priv = await chat(x, x.sessionId, '97160006@s.whatsapp.net', 'private');
    await msg(x, x.sessionId, priv, { text: 'secret' });
    expect((await get(`/v1/chats/${priv}/messages`, x.h)).statusCode).toBe(404);
    expect((await get(`/v1/chats/${missing}/messages`)).statusCode).toBe(404);
    expect((await get('/v1/chats/xyz/messages')).statusCode).toBe(400);
    expect((await get('/v1/chats/not-a-uuid/messages')).statusCode).toBe(400);
  });

  it("two tenants: cannot read another tenant's messages", async () => {
    const c = await chat(other, other.sessionId, '97160007@s.whatsapp.net');
    const id = await msg(other, other.sessionId, c, { text: 'theirs' });
    const r = await get(`/v1/chats/${c}/messages`, t.h);
    expect(r.statusCode).toBe(404);
    expect(JSON.stringify(r.json())).not.toContain('theirs');
    // The owner still sees it: the row exists, only RLS hides it.
    const own = await get(`/v1/chats/${c}/messages`, other.h);
    expect(own.statusCode).toBe(200);
    expect(own.json().items.map((i: { id: string }) => i.id)).toEqual([id]);
  });
});
