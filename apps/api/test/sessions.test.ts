// Session routes: me, session list/detail, start linking, the privacy picker and the kill switch.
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
const post = (url: string, payload: object, headers: Record<string, string> = t.h) => h.app.inject({ method: 'POST', url, payload, headers });

/** Runs fn inside withTenant for the tenant (setup, or reading back what the route wrote). */
const SQL = <T>(x: Tenant, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.db.app, x.accountId, fn);

/** Inserts a chat directly (setup only). */
function chat(x: Tenant, sessionId: string, jid: string, privacy = 'normal'): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [x.accountId, sessionId, jid, jid.endsWith('@g.us') ? 'group' : 'dm', privacy])).rows[0].id);
}

/** Inserts a received message directly (setup only). */
function message(x: Tenant, sessionId: string, chatId: string, text = 'hello'): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', $4) RETURNING id`,
    [x.accountId, sessionId, chatId, text])).rows[0].id);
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

const outboxStatus = (x: Tenant, ids: string[]) => SQL(x, async c =>
  (await c.query<{ message_id: string; status: string }>('SELECT message_id, status FROM outbox WHERE message_id = ANY($1::uuid[])', [ids])).rows);
const statusOf = async (x: Tenant, id: string) => (await outboxStatus(x, [id]))[0]?.status;

describe('GET /v1/me', () => {
  it('answers the signed-in user and account', async () => {
    const r = await get('/v1/me');
    expect(r.statusCode).toBe(200);
    const me = r.json();
    expect(Object.keys(me).sort()).toEqual(['accountId', 'email', 'name', 'userId']);
    expect(me).toMatchObject({ userId: t.userId, accountId: t.accountId, email: t.email });
    await SQL(t, c => c.query("UPDATE users SET name = 'Agent One' WHERE id = $1", [t.userId]));
    expect((await get('/v1/me')).json().name).toBe('Agent One');
  });
  it('each tenant sees only their own identity', async () => {
    const a = (await get('/v1/me', t.h)).json();
    const b = (await get('/v1/me', other.h)).json();
    expect(a.accountId).not.toBe(b.accountId);
    expect(b.userId).toBe(other.userId);
    expect(b.email).toBe(other.email);
  });
});

describe('GET /v1/sessions', () => {
  it('lists only the caller\'s sessions with daysSinceLink and a null historyPercent', async () => {
    const r = await get('/v1/sessions');
    expect(r.statusCode).toBe(200);
    const list = r.json();
    expect(list.map((s: { id: string }) => s.id)).toEqual([t.sessionId]);
    expect(list[0]).toMatchObject({ id: t.sessionId, state: 'connected', restriction: 'none', killSwitch: 'off', privacyDone: true, historyPercent: null });
    expect(list[0].daysSinceLink).toBe(30);
    expect(list[0].phone).toBe('971500000000');
  });
  it('historyPercent comes from the newest history.progress event', async () => {
    const x = await h.tenant();
    await SQL(x, async c => {
      for (const [seq, payload] of [
        [1, { percent: 40, done: false }], [2, { percent: 75, done: false }], [3, { percent: 75, done: true }],
      ] as const) {
        await c.query(`INSERT INTO ui_events (session_id, seq, account_id, type, payload_ref) VALUES ($1, $2, $3, 'history.progress', $4::jsonb)`,
          [x.sessionId, seq, x.accountId, JSON.stringify({ sessionId: x.sessionId, ...payload })]);
        // reserve the seq like appendUiEvent does
        await c.query('UPDATE wa_sessions SET next_ui_seq = next_ui_seq + 1 WHERE id = $1', [x.sessionId]);
      }
    });
    const one = (await get('/v1/sessions', x.h)).json();
    expect(one.length).toBe(1);
    // the newest history.progress event wins (75), not the older 40
    expect(one[0].historyPercent).toBe(75);

    // a newer history.progress event with percent null (unknown) is not used: the last known percent stays
    const after = await SQL(x, async c => {
      await c.query(`INSERT INTO ui_events (session_id, seq, account_id, type, payload_ref) VALUES ($1, 4, $2, 'history.progress', $3::jsonb)`,
        [x.sessionId, x.accountId, JSON.stringify({ sessionId: x.sessionId, percent: null, done: true })]);
      // a newer event of another type does not count
      await c.query(`INSERT INTO ui_events (session_id, seq, account_id, type, payload_ref) VALUES ($1, 5, $2, 'session.state', $3::jsonb)`,
        [x.sessionId, x.accountId, JSON.stringify({ sessionId: x.sessionId, state: 'connected', restriction: 'none' })]);
      return (await c.query(
        `SELECT (SELECT (e.payload_ref->>'percent')::numeric FROM ui_events e WHERE e.session_id = $1 AND e.type = 'history.progress'
           AND e.payload_ref->>'percent' IS NOT NULL ORDER BY e.seq DESC LIMIT 1) AS p`, [x.sessionId])).rows;
    });
    expect(after).toEqual([{ p: '75' }]);
    expect((await get('/v1/sessions', x.h)).json()[0].historyPercent).toBe(75);
  });
  it('daysSinceLink is null before linking', async () => {
    const x = await h.tenant();
    await SQL(x, c => c.query("UPDATE wa_sessions SET linked_at = NULL, state = 'new' WHERE id = $1", [x.sessionId]));
    const one = (await get('/v1/sessions', x.h)).json();
    expect(one[0].daysSinceLink).toBeNull();
    expect(one[0].state).toBe('new');
  });
  it('two tenants: the list never leaks another account\'s session', async () => {
    const a = (await get('/v1/sessions', t.h)).json().map((s: { id: string }) => s.id);
    const b = (await get('/v1/sessions', other.h)).json().map((s: { id: string }) => s.id);
    expect(a).toContain(t.sessionId);
    expect(a).not.toContain(other.sessionId);
    expect(b).not.toContain(t.sessionId);
  });
});

describe('GET /v1/sessions/:id', () => {
  it('answers the session view', async () => {
    const r = await get(`/v1/sessions/${t.sessionId}`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      id: t.sessionId, phone: '971500000000', state: 'connected', restriction: 'none', killSwitch: 'off',
      privacyDone: true, lastInboundAt: null, historyPercent: null, daysSinceLink: 30,
    });
  });
  it('unknown id is 404, non-uuid is 400 (never 500)', async () => {
    expect((await get('/v1/sessions/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    const bad = await get('/v1/sessions/not-a-uuid');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_request');
  });
  it('two tenants: another tenant\'s session is 404', async () => {
    const r = await get(`/v1/sessions/${other.sessionId}`, t.h);
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe('not_found');
  });
});

describe('POST /v1/sessions', () => {
  it('creates a linking session with the + stripped, then asks the supervisor to start the link', async () => {
    const r = await post('/v1/sessions', { phone: '+971501234567', method: 'code' });
    expect(r.statusCode).toBe(201);
    const { sessionId } = r.json();
    expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const row = await SQL(t, async c => (await c.query<{ phone: string; state: string }>('SELECT phone, state FROM wa_sessions WHERE id = $1', [sessionId])).rows[0]);
    expect(row).toEqual({ phone: '971501234567', state: 'linking' });
    expect(h.internal.links.find(l => l.sessionId === sessionId)).toEqual({ sessionId, phone: '971501234567', method: 'code' });
  });
  it('accepts qr linking', async () => {
    const r = await post('/v1/sessions', { phone: '971501112222', method: 'qr' });
    expect(r.statusCode).toBe(201);
    expect(h.internal.links.find(l => l.sessionId === r.json().sessionId)?.method).toBe('qr');
  });
  it('rejects a phone that is not 8-15 digits and an unknown method', async () => {
    expect((await post('/v1/sessions', { phone: '1234567', method: 'code' })).statusCode).toBe(400);
    expect((await post('/v1/sessions', { phone: '1234567890123456', method: 'code' })).statusCode).toBe(400);
    expect((await post('/v1/sessions', { phone: '9715abc4567', method: 'code' })).statusCode).toBe(400);
    expect((await post('/v1/sessions', { phone: '971501234567', method: 'sms' })).statusCode).toBe(400);
    expect((await post('/v1/sessions', { method: 'code' })).statusCode).toBe(400);
  });
  it('answers 502 link_unavailable when the supervisor fails', async () => {
    const fake = h.deps.internal;
    const original = fake.startLink.bind(fake);
    fake.startLink = async () => { throw new Error('supervisor down'); };
    try {
      const r = await post('/v1/sessions', { phone: '971509998888', method: 'code' });
      expect(r.statusCode).toBe(502);
      expect(r.json().error.code).toBe('link_unavailable');
    } finally { fake.startLink = original; }
  });
  it('two tenants: a new session is stored for the caller only', async () => {
    const { sessionId } = (await post('/v1/sessions', { phone: '971503334444', method: 'qr' }, t.h)).json();
    expect((await get('/v1/sessions', other.h)).json().some((s: { id: string }) => s.id === sessionId)).toBe(false);
    expect((await get(`/v1/sessions/${sessionId}`, other.h)).statusCode).toBe(404);
  });
});

describe('POST /v1/sessions/:id/privacy', () => {
  it('marks chats private / ai_off, private wins, groups are groups, and wipes private messages', async () => {
    const x = await h.tenant();
    const dm = await chat(x, x.sessionId, '97151111@s.whatsapp.net');
    const both = await chat(x, x.sessionId, '97152222@s.whatsapp.net');
    await chat(x, x.sessionId, '97153333@s.whatsapp.net', 'ai_off');
    const m1 = await message(x, x.sessionId, dm, 'private text');
    await message(x, x.sessionId, both, 'other private text');
    const pendingSend = await queued(x, x.sessionId, dm, 'agent', `k-${dm}`);

    const r = await post(`/v1/sessions/${x.sessionId}/privacy`, {
      privateChatJids: ['97151111@s.whatsapp.net', '97152222@s.whatsapp.net', '120363000@g.us'],
      aiOffChatJids: ['97152222@s.whatsapp.net', '97153333@s.whatsapp.net'],
    }, x.h);
    expect(r.statusCode).toBe(200);
    // deleted: the two received messages plus the cancelled queued send in the same private chat
    expect(r.json()).toMatchObject({ sessionId: x.sessionId, privacyDone: true, privateChats: 3, aiOffChats: 1, cancelledSends: 1, deletedMessages: 3 });
    // the response never echoes jids
    expect(JSON.stringify(r.json())).not.toContain('s.whatsapp.net');

    const chats = await SQL(x, async c => (await c.query<{ jid: string; privacy: string; kind: string }>(
      'SELECT jid, privacy, kind FROM chats WHERE session_id = $1 ORDER BY jid', [x.sessionId])).rows);
    expect(chats).toEqual([
      { jid: '120363000@g.us', privacy: 'private', kind: 'group' },
      { jid: '97151111@s.whatsapp.net', privacy: 'private', kind: 'dm' },
      { jid: '97152222@s.whatsapp.net', privacy: 'private', kind: 'dm' },
      { jid: '97153333@s.whatsapp.net', privacy: 'ai_off', kind: 'dm' },
    ]);
    expect(await SQL(x, async c => (await c.query('SELECT message_id FROM message_keys WHERE session_id = $1', [x.sessionId])).rows)).toEqual([]);
    expect(await SQL(x, async c => (await c.query('SELECT id FROM messages WHERE id = $1', [m1])).rows)).toEqual([]);
    // the queued send was cancelled (message.updated cancelled) and then its message rows were deleted
    expect(await SQL(x, async c => (await c.query(
      "SELECT payload_ref FROM ui_events WHERE session_id = $1 AND type = 'message.updated' AND payload_ref->>'messageId' = $2",
      [x.sessionId, pendingSend])).rows)).toEqual([{ payload_ref: { chatId: dm, messageId: pendingSend, status: 'cancelled' } }]);
    expect(await SQL(x, async c => (await c.query('SELECT message_id FROM outbox WHERE message_id = $1', [pendingSend])).rows)).toEqual([]);
    const sess = await SQL(x, async c => (await c.query<{ privacy_done: boolean }>('SELECT privacy_done FROM wa_sessions WHERE id = $1', [x.sessionId])).rows[0]);
    expect(sess.privacy_done).toBe(true);
    // Audit carries counts only.
    const audit = (await h.db.owner.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM audit_log WHERE account_id = $1 AND action = 'session.privacy'", [x.accountId])).rows;
    expect(audit.length).toBe(1);
    expect(audit[0].detail).toEqual({ private: 3, aiOff: 1, cancelled: 1, deleted: 3 });
  });
  it('a second picker resets chats no longer listed back to normal, and only cancels sends of private chats', async () => {
    const x = await h.tenant();
    const wasPrivate = await chat(x, x.sessionId, '97154444@s.whatsapp.net', 'private');
    const keep = await chat(x, x.sessionId, '97155555@s.whatsapp.net', 'ai_off');
    const normal = await chat(x, x.sessionId, '97150000@s.whatsapp.net');
    const inNormal = await queued(x, x.sessionId, normal, 'agent', `n-${normal}`);
    const inKeep = await queued(x, x.sessionId, keep, 'agent', `p-${keep}`);
    const r = await post(`/v1/sessions/${x.sessionId}/privacy`, { privateChatJids: [], aiOffChatJids: ['97155555@s.whatsapp.net'] }, x.h);
    expect(r.statusCode).toBe(200);
    const rows = await SQL(x, async c => (await c.query<{ id: string; privacy: string }>('SELECT id, privacy FROM chats WHERE session_id = $1', [x.sessionId])).rows);
    expect(rows.find(row => row.id === wasPrivate)?.privacy).toBe('normal');
    expect(rows.find(row => row.id === keep)?.privacy).toBe('ai_off');
    expect(await statusOf(x, inNormal)).toBe('pending');
    expect(await statusOf(x, inKeep)).toBe('pending');
  });
  it('rejects bad jids and bad bodies', async () => {
    expect((await post(`/v1/sessions/${t.sessionId}/privacy`, { privateChatJids: ['nope'], aiOffChatJids: [] })).statusCode).toBe(400);
    expect((await post(`/v1/sessions/${t.sessionId}/privacy`, { privateChatJids: [] })).statusCode).toBe(400);
    const many = Array.from({ length: 501 }, (_, i) => `${i}@s.whatsapp.net`);
    expect((await post(`/v1/sessions/${t.sessionId}/privacy`, { privateChatJids: many, aiOffChatJids: [] })).statusCode).toBe(400);
  });
  it('unknown id is 404, non-uuid is 400', async () => {
    expect((await post('/v1/sessions/00000000-0000-4000-8000-000000000000/privacy', { privateChatJids: [], aiOffChatJids: [] })).statusCode).toBe(404);
    expect((await post('/v1/sessions/xyz/privacy', { privateChatJids: [], aiOffChatJids: [] })).statusCode).toBe(400);
  });
  it('two tenants: cannot change another tenant\'s session', async () => {
    const foreignChat = await chat(other, other.sessionId, '97156666@s.whatsapp.net');
    const r = await post(`/v1/sessions/${other.sessionId}/privacy`, { privateChatJids: ['97156666@s.whatsapp.net'], aiOffChatJids: [] }, t.h);
    expect(r.statusCode).toBe(404);
    const row = await SQL(other, async c => (await c.query<{ privacy: string }>('SELECT privacy FROM chats WHERE id = $1', [foreignChat])).rows[0]);
    expect(row.privacy).toBe('normal');
    const created = await SQL(other, async c => (await c.query('SELECT 1 FROM chats WHERE session_id = $1', [other.sessionId])).rows.length);
    expect(created).toBe(1);
  });
});

describe('POST /v1/sessions/:id/kill-switch', () => {
  it('approve_only cancels pending autopilot sends only and records the event', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97157777@s.whatsapp.net');
    const auto = await queued(x, x.sessionId, c, 'autopilot', `a-${c}`);
    const agent = await queued(x, x.sessionId, c, 'agent', `g-${c}`);
    const r = await post(`/v1/sessions/${x.sessionId}/kill-switch`, { level: 'approve_only' }, x.h);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ sessionId: x.sessionId, killSwitch: 'approve_only', cancelledSends: 1 });
    expect(await statusOf(x, auto)).toBe('cancelled');
    expect(await statusOf(x, agent)).toBe('pending');
    const sess = await SQL(x, async c2 => (await c2.query<{ kill_switch: string }>('SELECT kill_switch FROM wa_sessions WHERE id = $1', [x.sessionId])).rows[0]);
    expect(sess.kill_switch).toBe('approve_only');
    const events = await SQL(x, async c2 => (await c2.query<{ type: string; payload_ref: Record<string, unknown> }>(
      'SELECT type, payload_ref FROM ui_events WHERE session_id = $1 ORDER BY seq', [x.sessionId])).rows);
    expect(events[events.length - 1].type).toBe('session.state');
    expect(events[events.length - 1].payload_ref).toMatchObject({ sessionId: x.sessionId, state: 'connected', restriction: 'none' });
    const audit = (await h.db.owner.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM audit_log WHERE account_id = $1 AND action = 'session.kill_switch'", [x.accountId])).rows;
    expect(audit[0].detail).toEqual({ level: 'approve_only', cancelled: 1 });
  });
  it('view_only cancels every pending send of the session, and not another session\'s', async () => {
    const x = await h.tenant();
    const otherSession = await SQL(x, async c => (await c.query<{ id: string }>(
      "INSERT INTO wa_sessions (account_id, phone, state) VALUES ($1, '971500000001', 'connected') RETURNING id", [x.accountId])).rows[0].id);
    const c = await chat(x, x.sessionId, '97158888@s.whatsapp.net');
    const c2 = await chat(x, otherSession, '97159999@s.whatsapp.net');
    const auto = await queued(x, x.sessionId, c, 'autopilot', `a2-${c}`);
    const agent = await queued(x, x.sessionId, c, 'agent', `g2-${c}`);
    const elsewhere = await queued(x, otherSession, c2, 'agent', `h-${c2}`);
    const r = await post(`/v1/sessions/${x.sessionId}/kill-switch`, { level: 'view_only' }, x.h);
    expect(r.statusCode).toBe(200);
    expect(r.json().cancelledSends).toBe(2);
    expect(await statusOf(x, auto)).toBe('cancelled');
    expect(await statusOf(x, agent)).toBe('cancelled');
    expect(await statusOf(x, elsewhere)).toBe('pending');
  });
  it('off sets the switch back without cancelling', async () => {
    const x = await h.tenant();
    const c = await chat(x, x.sessionId, '97150001@s.whatsapp.net');
    const pending = await queued(x, x.sessionId, c, 'agent', `o-${c}`);
    const r = await post(`/v1/sessions/${x.sessionId}/kill-switch`, { level: 'off' }, x.h);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ killSwitch: 'off', cancelledSends: 0 });
    expect(await statusOf(x, pending)).toBe('pending');
    expect((await get(`/v1/sessions/${x.sessionId}`, x.h)).json().killSwitch).toBe('off');
  });
  it('rejects an unknown level, unknown id (404) and non-uuid (400)', async () => {
    expect((await post(`/v1/sessions/${t.sessionId}/kill-switch`, { level: 'panic' })).statusCode).toBe(400);
    expect((await post('/v1/sessions/00000000-0000-4000-8000-000000000000/kill-switch', { level: 'off' })).statusCode).toBe(404);
    expect((await post('/v1/sessions/xyz/kill-switch', { level: 'off' })).statusCode).toBe(400);
  });
  it('two tenants: cannot flip another tenant\'s switch', async () => {
    const r = await post(`/v1/sessions/${other.sessionId}/kill-switch`, { level: 'view_only' }, t.h);
    expect(r.statusCode).toBe(404);
    const row = await SQL(other, async c => (await c.query<{ kill_switch: string }>('SELECT kill_switch FROM wa_sessions WHERE id = $1', [other.sessionId])).rows[0]);
    expect(row.kill_switch).toBe('off');
  });
});
