// checkAgentSend: the instant-feedback send guard (plan 4.10 step 2, 4.13). Needs local Docker services.
// Every count comes from the chat's own session; other sessions and other tenants never leak in.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';
import { checkAgentSend } from '../src/send-check';

let h: Harness;
let a: Tenant;
let b: Tenant;
beforeAll(async () => { h = await createHarness(); a = await h.tenant('Agent A'); b = await h.tenant('Agent B'); }, 60_000);
afterAll(async () => { await h?.close(); });

const SQL = <T>(x: Tenant, fn: (c: PoolClient) => Promise<T>): Promise<T> => withTenant(h.db.app, x.accountId, fn);
const check = (x: Tenant, chatId: string, now: Date) => SQL(x, c => checkAgentSend(c, chatId, now));

async function newSession(x: Tenant): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    "INSERT INTO wa_sessions (account_id, phone, state, privacy_done, linked_at) VALUES ($1, '971500000009', 'connected', true, now() - interval '30 days') RETURNING id",
    [x.accountId])).rows[0].id);
}

async function newChat(x: Tenant, sessionId: string, jid: string): Promise<string> {
  return SQL(x, async c => (await c.query<{ id: string }>(
    `INSERT INTO chats (account_id, session_id, jid, kind, last_inbound_at) VALUES ($1, $2, $3, 'dm', now() - interval '1 day') RETURNING id`,
    [x.accountId, sessionId, jid])).rows[0].id);
}

/** An outbox row for a send queued `minsAgo` minutes ago (setup only; content is a fixed string). */
async function send(x: Tenant, sessionId: string, chatId: string, status: string, minsAgo: number, n: number): Promise<void> {
  await SQL(x, async c => {
    const m = await c.query<{ id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status)
       VALUES ($1, $2, $3, true, true, 'outbox', 'text', 'x', 'sent') RETURNING id`,
      [x.accountId, sessionId, chatId]);
    await c.query(
      `INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status)
       VALUES ($1, $2, $3, $4, $5)`,
      [m.rows[0].id, x.accountId, sessionId, `k-${n}-${Math.random()}`, status]);
    await c.query('UPDATE messages SET created_at = now() - make_interval(mins => $2) WHERE id = $1', [m.rows[0].id, minsAgo]);
  });
}

describe('checkAgentSend', () => {
  it('allows a send when nothing is near a limit (night allowed for a person)', async () => {
    const sid = await newSession(a);
    const chatId = await newChat(a, sid, '97151111@s.whatsapp.net');
    await send(a, sid, chatId, 'sent', 60 * 24, 1);
    const now = new Date('2026-11-30T22:30:00Z'); // 02:30 Dubai: quiet hours, but a person may send
    expect(await check(a, chatId, now)).toEqual({ ok: true, reasons: [], waitMs: 0 });
  });

  it('blocks when the hourly limit is reached', async () => {
    const sid = await newSession(a);
    const chatId = await newChat(a, sid, '97151112@s.whatsapp.net');
    for (let n = 0; n < 25; n++) await send(a, sid, chatId, 'sent', 10, 100 + n);
    const r = await check(a, chatId, new Date());
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('hourly_limit');
  });

  it('allows a send when 3 went to the contact in the last hour', async () => {
    const sid = await newSession(a);
    const chatId = await newChat(a, sid, '97151117@s.whatsapp.net');
    for (let n = 0; n < 3; n++) await send(a, sid, chatId, 'sent', 50 + n, 400 + n);
    expect(await check(a, chatId, new Date())).toEqual({ ok: true, reasons: [], waitMs: 0 });
  });

  it('refuses with contact_limit when 4 went to the contact in the last hour', async () => {
    const sid = await newSession(a);
    const chatId = await newChat(a, sid, '97151118@s.whatsapp.net');
    for (let n = 0; n < 4; n++) await send(a, sid, chatId, 'sent', 50 + n, 500 + n);
    const r = await check(a, chatId, new Date());
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('contact_limit');
  });

  it('does not count cancelled or failed rows', async () => {
    const sid = await newSession(a);
    const chatId = await newChat(a, sid, '97151113@s.whatsapp.net');
    for (let n = 0; n < 30; n++) await send(a, sid, chatId, n % 2 ? 'cancelled' : 'failed', 10, 200 + n);
    expect((await check(a, chatId, new Date())).ok).toBe(true);
  });

  it('does not count another session\'s sends', async () => {
    const sid = await newSession(a);
    const other = await newSession(a);
    const chatId = await newChat(a, sid, '97151114@s.whatsapp.net');
    const otherChat = await newChat(a, other, '97151115@s.whatsapp.net');
    for (let n = 0; n < 25; n++) await send(a, other, otherChat, 'sent', 10, 300 + n);
    expect((await check(a, chatId, new Date())).ok).toBe(true);
  });

  it('two tenants: another tenant\'s chat id throws chat_not_found', async () => {
    const chatId = await newChat(b, b.sessionId, '97151116@s.whatsapp.net');
    await expect(check(a, chatId, new Date())).rejects.toThrow('chat_not_found');
    await expect(check(a, '00000000-0000-4000-8000-000000000000', new Date())).rejects.toThrow('chat_not_found');
  });
});
