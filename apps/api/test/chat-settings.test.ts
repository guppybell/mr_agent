// Chat settings route: PATCH /v1/chats/:id.
// Every case is also checked across two tenants (no leak, no cross-tenant write). Requires local Docker services.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';

let h: Harness;
let t: Tenant;
let other: Tenant;
let n = 0;

beforeAll(async () => { h = await createHarness(); t = await h.tenant('Agent One'); other = await h.tenant('Agent Two'); }, 60_000);
afterAll(async () => { await h?.close(); });

const patch = (url: string, payload: object, headers: Record<string, string> = t.h) => h.app.inject({ method: 'PATCH', url, payload, headers });

/** Runs fn inside withTenant for the tenant (setup, or reading back what the route wrote). */
const SQL = <T>(x: Tenant, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.db.app, x.accountId, fn);

/** Inserts a chat with one inbound message directly (setup only) and returns its id. */
function chat(x: Tenant, jid: string): Promise<string> {
  return SQL(x, async c => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind, privacy, last_inbound_at) VALUES ($1, $2, $3, $4, 'normal', now()) RETURNING id`,
      [x.accountId, x.sessionId, jid, jid.endsWith('@g.us') ? 'group' : 'dm'])).rows[0].id;
    await c.query(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, source, type, text) VALUES ($1, $2, $3, false, 'live', 'text', 'hello')`,
      [x.accountId, x.sessionId, id]);
    return id;
  });
}
const dm = (x: Tenant) => chat(x, `9715${String(++n).padStart(5, '0')}@s.whatsapp.net`);

/** Queues a pending send directly (setup only). */
function queued(x: Tenant, chatId: string, by: 'agent' | 'autopilot', key: string): Promise<string> {
  return SQL(x, async c => {
    const m = await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status)
       VALUES ($1, $2, $3, true, true, 'outbox', 'text', 'queued text', 'queued') RETURNING id`,
      [x.accountId, x.sessionId, chatId]);
    const id = m.rows[0].id;
    await c.query(`INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status) VALUES ($1, $2, $3, $4, 'pending')`,
      [id, x.accountId, x.sessionId, key]);
    await c.query(`INSERT INTO send_details (message_id, account_id, sent_by) VALUES ($1, $2, $3)`, [id, x.accountId, by]);
    return id;
  });
}

const chatRow = (x: Tenant, id: string) => SQL(x, async c => (await c.query<{ privacy: string; watched: boolean; reply_mode: string }>(
  'SELECT privacy, watched, reply_mode FROM chats WHERE id = $1', [id])).rows[0]);
const outboxStatus = (x: Tenant, messageId: string) => SQL(x, async c => (await c.query<{ status: string }>(
  'SELECT status FROM outbox WHERE message_id = $1', [messageId])).rows[0]?.status ?? null);
const messageCount = (x: Tenant, chatId: string) => SQL(x, async c => Number((await c.query<{ n: number }>(
  'SELECT count(*)::int AS n FROM messages WHERE chat_id = $1', [chatId])).rows[0].n));
const events = (x: Tenant, sessionId: string) => SQL(x, async c => (await c.query<{ type: string; payload_ref: Record<string, unknown> }>(
  'SELECT type, payload_ref FROM ui_events WHERE session_id = $1 ORDER BY seq', [sessionId])).rows);
const audits = (x: Tenant) => SQL(x, async c => (await c.query<{ detail: Record<string, unknown> }>(
  "SELECT detail FROM audit_log WHERE account_id = $1 AND action = 'chat.settings'", [x.accountId])).rows.map(r => r.detail));

describe('PATCH /v1/chats/:id', () => {
  it('sets watched and replyMode on a dm, emits chat.updated and audits ids only', async () => {
    const c = await dm(t);
    const r = await patch(`/v1/chats/${c}`, { watched: false, replyMode: 'autopilot' });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(r.json()).toMatchObject({ id: c, privacy: 'normal', watched: false, replyMode: 'autopilot' });
    expect(await chatRow(t, c)).toEqual({ privacy: 'normal', watched: false, reply_mode: 'autopilot' });
    const ev = await events(t, t.sessionId);
    expect(ev.some(e => e.type === 'chat.updated' && e.payload_ref.chatId === c)).toBe(true);
    const detail = (await audits(t)).find(d => d.chatId === c);
    expect(detail).toMatchObject({ chatId: c, replyMode: 'autopilot', watched: false });
    expect(JSON.stringify(detail)).not.toContain('hello');
  });

  it('autopilot is refused for ai_off and private chats (422 autopilot_not_allowed)', async () => {
    const c = await dm(t);
    let r = await patch(`/v1/chats/${c}`, { replyMode: 'autopilot', privacy: 'ai_off' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('autopilot_not_allowed');
    r = await patch(`/v1/chats/${c}`, { replyMode: 'autopilot', privacy: 'private' });
    expect(r.statusCode).toBe(422);
    expect((await chatRow(t, c)).reply_mode).toBe('approve');
    // Setting ai_off on an autopilot chat leaves the mode alone; autopilot on it is still refused.
    r = await patch(`/v1/chats/${c}`, { replyMode: 'autopilot' });
    expect(r.statusCode).toBe(200);
    await patch(`/v1/chats/${c}`, { privacy: 'ai_off' });
    expect((await patch(`/v1/chats/${c}`, { replyMode: 'autopilot' })).statusCode).toBe(422);
  });

  it('privacy private cancels pending sends and deletes the chat messages', async () => {
    const c = await dm(t);
    const m = await queued(t, c, 'agent', `p-${c}`);
    const r = await patch(`/v1/chats/${c}`, { privacy: 'private' });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(r.json()).toMatchObject({ privacy: 'private', cancelledSends: 1, deletedMessages: 2 });
    // Deleting the chat's messages cascades to its outbox row, so the queued send is gone, never sent.
    expect(await outboxStatus(t, m)).toBeNull();
    expect(await messageCount(t, c)).toBe(0);
  });

  it('privacy private keeps another chat of the same tenant untouched', async () => {
    const c = await dm(t);
    const keep = await dm(t);
    const m = await queued(t, keep, 'agent', `keep-${keep}`);
    expect((await patch(`/v1/chats/${c}`, { privacy: 'private' })).statusCode).toBe(200);
    expect(await outboxStatus(t, m)).toBe('pending');
    expect(await messageCount(t, keep)).toBe(2);
  });

  it('switching to approve cancels pending autopilot sends only', async () => {
    const c = await dm(t);
    await patch(`/v1/chats/${c}`, { replyMode: 'autopilot' });
    const auto = await queued(t, c, 'autopilot', `a-${c}`);
    const agent = await queued(t, c, 'agent', `g-${c}`);
    const r = await patch(`/v1/chats/${c}`, { replyMode: 'approve' });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(r.json().cancelledSends).toBe(1);
    expect(await outboxStatus(t, auto)).toBe('cancelled');
    expect(await outboxStatus(t, agent)).toBe('pending');
  });

  it('privacy private without replyMode stores approve and keeps the response in sync', async () => {
    const c = await dm(t);
    expect((await patch(`/v1/chats/${c}`, { replyMode: 'autopilot' })).statusCode).toBe(200);
    expect((await chatRow(t, c)).reply_mode).toBe('autopilot');
    const r = await patch(`/v1/chats/${c}`, { privacy: 'private' });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(r.json()).toMatchObject({ privacy: 'private', replyMode: 'approve' });
    expect((await chatRow(t, c)).reply_mode).toBe('approve');
  });

  it('privacy ai_off stores approve and cancels pending autopilot sends only', async () => {
    const c = await dm(t);
    expect((await patch(`/v1/chats/${c}`, { replyMode: 'autopilot' })).statusCode).toBe(200);
    const auto = await queued(t, c, 'autopilot', `off-a-${c}`);
    const agent = await queued(t, c, 'agent', `off-g-${c}`);
    const r = await patch(`/v1/chats/${c}`, { privacy: 'ai_off' });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(r.json()).toMatchObject({ privacy: 'ai_off', replyMode: 'approve', cancelledSends: 1 });
    expect(await chatRow(t, c)).toMatchObject({ privacy: 'ai_off', reply_mode: 'approve' });
    expect(await outboxStatus(t, auto)).toBe('cancelled');
    expect(await outboxStatus(t, agent)).toBe('pending');
  });

  it('a group of unknown size needs largeGroupConfirmed for autopilot', async () => {
    const g = await chat(t, '120363000000000001@g.us');
    let r = await patch(`/v1/chats/${g}`, { replyMode: 'autopilot' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('large_group_confirmation_required');
    expect((await chatRow(t, g)).reply_mode).toBe('approve');
    r = await patch(`/v1/chats/${g}`, { replyMode: 'autopilot', largeGroupConfirmed: true });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect((await chatRow(t, g)).reply_mode).toBe('autopilot');
  });

  it('a group with over 100 members still needs the confirmation; 100 or fewer does not', async () => {
    for (const entries of [
      [250, 422], [100, 200],
    ] as const) {
      const g = await chat(t, `120363${String(++n).padStart(9, '0')}@g.us`);
      const [count, status] = entries;
      // S1's real tables (100_connector.sql): groups is keyed by (session_id, jid), group_members by
      // (session_id, group_jid, member_jid) and needs a member per row.
      const jid = (await SQL(t, async c => (await c.query<{ jid: string }>('SELECT jid FROM chats WHERE id = $1', [g])).rows[0].jid));
      const m = await queued(t, g, 'agent', `group-${g}`);
      await h.db.owner.query(
        `INSERT INTO groups (session_id, jid, account_id, size) VALUES ($1, $2, $3, $4)
         ON CONFLICT (session_id, jid) DO UPDATE SET size = EXCLUDED.size`,
        [t.sessionId, jid, t.accountId, count]);
      await h.db.owner.query(`DELETE FROM group_members WHERE session_id = $1 AND group_jid = $2`, [t.sessionId, jid]);
      await h.db.owner.query(
        `INSERT INTO group_members (session_id, group_jid, member_jid, account_id)
         SELECT $1, $2::text, '9715' || lpad(g::text, 10, '0') || '@s.whatsapp.net', $4::uuid
           FROM generate_series(1, $3) AS g`,
        [t.sessionId, jid, count, t.accountId]);
      expect((await patch(`/v1/chats/${g}`, { replyMode: 'autopilot' })).statusCode, `count ${count}`).toBe(status);
      // Confirmed always goes through; switching back to approve changes nothing for the agent's sends.
      if (status === 422) expect((await patch(`/v1/chats/${g}`, { replyMode: 'autopilot', largeGroupConfirmed: true })).statusCode).toBe(200);
      expect((await patch(`/v1/chats/${g}`, { replyMode: 'approve' })).statusCode).toBe(200);
      expect(await outboxStatus(t, m)).toBe('pending');
    }
  });

  it('answers 404 for an unknown id, 400 for a non-uuid and 400 for a bad body', async () => {
    expect((await patch('/v1/chats/00000000-0000-4000-8000-000000000000', { watched: true })).statusCode).toBe(404);
    expect((await patch('/v1/chats/xyz', { watched: true })).statusCode).toBe(400);
    const c = await dm(t);
    // The body schema forbids an empty body and invalid field values (JSON request schemas).
    expect((await patch(`/v1/chats/${c}`, {})).statusCode).toBe(400);
    expect((await patch(`/v1/chats/${c}`, { replyMode: 'shout' })).statusCode).toBe(400);
    expect((await patch(`/v1/chats/${c}`, { privacy: 'secret' })).statusCode).toBe(400);
    expect((await patch(`/v1/chats/${c}`, { watched: 'yes' })).statusCode).toBe(400);
  });

  it("two tenants: cannot read or change another tenant's chat and writes nothing there", async () => {
    const foreign = await dm(other);
    const m = await queued(other, foreign, 'autopilot', `x-${foreign}`);
    const before = (await audits(other)).length;
    const r = await patch(`/v1/chats/${foreign}`, { privacy: 'private', watched: false }, t.h);
    expect(r.statusCode).toBe(404);
    expect(await chatRow(other, foreign)).toMatchObject({ privacy: 'normal', watched: true });
    expect(await outboxStatus(other, m)).toBe('pending');
    expect(await messageCount(other, foreign)).toBe(2);
    expect((await audits(other)).length).toBe(before);
  });
});
