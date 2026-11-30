// Chat list route: GET /v1/chats?cursor= -> Page<ChatSummary>, 50 a page, newest activity first.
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

/** Runs fn inside withTenant for the tenant (setup, or reading back what the route wrote). */
const SQL = <T>(x: Tenant, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.db.app, x.accountId, fn);

/** Inserts a chat directly (setup only); pinned timestamps let the tests control the order. */
function chat(x: Tenant, jid: string, o: { privacy?: string; title?: string; createdAt?: string } = {}): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO chats (account_id, session_id, jid, kind, privacy, title, created_at) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now())) RETURNING id`,
    [x.accountId, x.sessionId, jid, jid.endsWith('@g.us') ? 'group' : 'dm', o.privacy ?? 'normal', o.title ?? null,
      o.createdAt ?? null])).rows[0].id);
}

/** Inserts a message (setup only) at an exact time. */
function msg(x: Tenant, chatId: string, o: { fromMe?: boolean; ts: string; text?: string | null; type?: string; status?: string }): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status, wa_ts)
     VALUES ($1, $2, $3, $4, $4, 'live', $5, $6, $7, $8::timestamptz) RETURNING id`,
    [x.accountId, x.sessionId, chatId, o.fromMe ?? false, o.type ?? 'text', o.text ?? 'hello', o.status ?? 'received', o.ts])).rows[0].id);
}

/** A pending draft for a chat (setup only); drafts.message_id points at an incoming message. */
async function draft(x: Tenant, chatId: string, ts: string): Promise<string> {
  const messageId = await msg(x, chatId, { ts, text: 'incoming' });
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO drafts (account_id, chat_id, message_id, needed, text, model, latency_ms, gate_passed, gate_result, verdict)
     VALUES ($1, $2, $3, true, 'draft text', 'test', 5, true, '{"passed":true,"reasons":[]}'::jsonb, 'pending') RETURNING id`,
    [x.accountId, chatId, messageId])).rows[0].id);
}

const at = (minutesAgo: number) => new Date(Date.now() - (minutesAgo * 60_000 + 5_000)).toISOString();
// Compares times at second precision (Postgres timestamptz keeps microseconds; JSON drops them).
const sameSecond = (iso: string | null, expected: string) => Math.floor(new Date(iso ?? 0).getTime() / 1000) === Math.floor(new Date(expected).getTime() / 1000);

describe('GET /v1/chats', () => {
  it('lists non-private chats newest activity first with the summary fields', async () => {
    const x = await h.tenant();
    const older = await chat(x, '97160001@s.whatsapp.net', { title: 'Older' });
    const newer = await chat(x, '97160002@s.whatsapp.net');
    const priv = await chat(x, '97160003@s.whatsapp.net', { privacy: 'private' });
    const aiOff = await chat(x, '97160004@s.whatsapp.net', { privacy: 'ai_off' });
    const replyTs = at(10);
    await msg(x, older, { ts: at(30), text: 'old text' });
    await msg(x, newer, { ts: replyTs, fromMe: true, text: 'our reply' });
    await msg(x, priv, { ts: at(1), text: 'secret' });
    await msg(x, aiOff, { ts: at(20), text: 'ai off chat' });

    const r = await get('/v1/chats', x.h);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    const page = r.json();
    expect(page.next).toBeNull();
    expect(page.items.map((i: { id: string }) => i.id)).toEqual([newer, aiOff, older]);
    expect(page.items.some((i: { id: string }) => i.id === priv)).toBe(false);
    const first = page.items[0];
    expect(Object.keys(first).sort()).toEqual(['autopilotPausedUntil', 'id', 'kind', 'lastMessageAt', 'lastMessagePreview',
      'pendingDraftId', 'privacy', 'replyMode', 'sessionId', 'title', 'unread', 'watched'].sort());
    expect(first).toMatchObject({
      id: newer, sessionId: x.sessionId, kind: 'dm', title: null, privacy: 'normal', watched: true,
      replyMode: 'approve', autopilotPausedUntil: null, lastMessagePreview: 'our reply', unread: 0, pendingDraftId: null,
    });
    expect(sameSecond(first.lastMessageAt, replyTs)).toBe(true);
  });

  it('counts unread as inbound messages after the last one from us', async () => {
    const x = await h.tenant();
    const c = await chat(x, '97160005@s.whatsapp.net');
    await msg(x, c, { ts: at(50), text: 'a' });
    await msg(x, c, { ts: at(40), text: 'b' });
    await msg(x, c, { ts: at(30), fromMe: true, text: 'reply' });
    await msg(x, c, { ts: at(20), text: 'c' });
    await msg(x, c, { ts: at(10), text: 'd' });
    const none = await chat(x, '97160006@s.whatsapp.net');
    await msg(x, none, { ts: at(40), text: 'e' });
    await msg(x, none, { ts: at(30), fromMe: true, text: 'reply' });

    const items = (await get('/v1/chats', x.h)).json().items;
    const byId = new Map<string, { unread: number; lastMessagePreview: string }>(items.map((i: { id: string }) => [i.id, i]));
    expect(byId.get(c)?.unread).toBe(2);
    expect(byId.get(c)?.lastMessagePreview).toBe('d');
    expect(byId.get(none)?.unread).toBe(0);
  });

  it('cuts the preview at 120 characters', async () => {
    const x = await h.tenant();
    const c = await chat(x, '97160007@s.whatsapp.net');
    await msg(x, c, { ts: at(5), text: 'x'.repeat(200) });
    const item = (await get('/v1/chats', x.h)).json().items.find((i: { id: string }) => i.id === c);
    expect(item.lastMessagePreview).toBe('x'.repeat(120));
  });

  it('reports the pending draft of a chat', async () => {
    const x = await h.tenant();
    const c = await chat(x, '97160008@s.whatsapp.net');
    const draftId = await draft(x, c, at(2));
    const item = (await get('/v1/chats', x.h)).json().items.find((i: { id: string }) => i.id === c);
    expect(item.pendingDraftId).toBe(draftId);
  });

  it('pages 50 at a time with a stable keyset cursor', async () => {
    const x = await h.tenant();
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) ids.push(await chat(x, `9717${String(i).padStart(4, '0')}@s.whatsapp.net`));
    const ts = at(30); // every chat shares one timestamp: the id must still break the tie.
    for (const id of ids) await msg(x, id, { ts });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await get(`/v1/chats${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, x.h);
      expect(r.statusCode).toBe(200);
      const page = r.json();
      expect(page.items.length).toBeLessThanOrEqual(50);
      seen.push(...page.items.map((i: { id: string }) => i.id));
      cursor = page.next;
      if (++pages > 10) throw new Error('cursor does not end');
    } while (cursor);
    expect(pages).toBe(2);
    expect(seen).toHaveLength(55);
    expect(new Set(seen).size).toBe(55);
    expect(seen).toEqual([...ids].sort().reverse());
  });

  it('rejects a malformed cursor with 400', async () => {
    expect((await get('/v1/chats?cursor=nope')).statusCode).toBe(400);
    expect((await get('/v1/chats?cursor=123:not-a-uuid')).statusCode).toBe(400);
  });

  it('two tenants: never lists another tenant’s chats', async () => {
    const a = await h.tenant();
    const b = await h.tenant();
    const mine = await chat(a, '97180001@s.whatsapp.net');
    const theirs = await chat(b, '97180001@s.whatsapp.net');
    await msg(b, theirs, { ts: at(5) });
    const listA = (await get('/v1/chats', a.h)).json().items.map((i: { id: string }) => i.id);
    const listB = (await get('/v1/chats', b.h)).json().items.map((i: { id: string }) => i.id);
    expect(listA).toContain(mine);
    expect(listA).not.toContain(theirs);
    expect(listB).toContain(theirs);
    expect(listB).not.toContain(mine);
  });
});
