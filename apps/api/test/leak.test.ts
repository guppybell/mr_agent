// Cross-tenant leak test: tenant B signs in with its own token and calls every signed-in route that takes an
// id or lists data, using tenant A's ids. Expected for every case (CONTRACTS rule 6): 404 or an empty result,
// no A row changes (snapshots read with the owner role), nothing queued or sent to the internal client for A,
// and no response to B contains any of A's ids. An accountId in the query or body is ignored or rejected.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '@mr-agent/db';
import { createHarness, type Harness, type Tenant } from './harness';
import { appendUiEvent } from '../../../packages/db/src/ui-events';

let h: Harness;
let a: Tenant;
let b: Tenant;

/** Tenant A's fixture ids and texts: none of these may ever reach tenant B. */
const A = {
  chat: '', privacyChat: '', draft: '', autoMessage: '', failedMessage: '',
  text: 'plaintext-A-7f3a', text2: 'plaintext-A-9c1d', draftText: 'drafttext-A-5b2e',
};

/** One case: a signed-in route called by tenant B. `expect` is the accepted status (default 404). */
interface Case { step: string; method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object; expect?: number[]; list?: boolean }
let CASES: Case[] = [];

beforeAll(async () => {
  h = await createHarness({ sendsPerMinute: 100 });
  a = await h.tenant('Tenant A');
  b = await h.tenant('Tenant B');

  // Both numbers past warm-up so the send guard allows a send (otherwise a send answers 422 for either tenant).
  for (const x of [a, b]) {
    await withTenant(h.db.app, x.accountId, c =>
      c.query("UPDATE wa_sessions SET linked_at = now() - interval '60 days' WHERE id = $1", [x.sessionId]));
  }

  // Tenant A's fixtures, written as app_user inside A's tenant (the same path the services use).
  Object.assign(A, await withTenant(h.db.app, a.accountId, async c => {
    const chat = async (jid: string, privacy = 'normal') => (await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind, privacy, last_inbound_at)
       VALUES ($1, $2, $3, 'dm', $4, now()) RETURNING id`, [a.accountId, a.sessionId, jid, privacy])).rows[0].id;
    const msg = async (chatId: string, o: { fromMe?: boolean; text: string; status?: string; by?: 'agent' | 'autopilot'; waId?: string }) => {
      const fromMe = o.fromMe ?? false;
      const id = (await c.query<{ id: string }>(
        `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status, wa_message_id, wa_ts)
         VALUES ($1, $2, $3, $4, $4, $5, 'text', $6, $7, $8, now()) RETURNING id`,
        [a.accountId, a.sessionId, chatId, fromMe, fromMe ? 'outbox' : 'live', o.text, o.status ?? 'sent', o.waId ?? null])).rows[0].id;
      if (fromMe) {
        await c.query('INSERT INTO send_details (message_id, account_id, sent_by) VALUES ($1, $2, $3)',
          [id, a.accountId, o.by ?? 'agent']);
      }
      return id;
    };
    const queued = (messageId: string, key: string) => c.query(
      "INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status) VALUES ($1, $2, $3, $4, 'pending')",
      [messageId, a.accountId, a.sessionId, key]);

    const chatA = await chat('97170001@s.whatsapp.net');
    const chatB = await chat('97170002@s.whatsapp.net');
    const privacyChat = await chat('97170003@s.whatsapp.net', 'private');
    await msg(chatA, { text: A.text });
    await msg(privacyChat, { text: A.text2 });
    // A failed agent send: the delete route would only change it if it were not tenant safe.
    const failedMessage = await msg(chatB, { fromMe: true, text: A.text2, status: 'failed' });
    // An autopilot message still pending in the outbox: a B send or kill switch could cancel it.
    const autoMessage = await msg(chatA, { fromMe: true, by: 'autopilot', text: A.text2, waId: '3EB0AUTO' });
    await queued(autoMessage, `auto-${autoMessage}`);
    // A pending agent send in another chat: a B send to A's chat would pause A's autopilot.
    await queued(await msg(chatB, { fromMe: true, text: A.text }), 'pending-agent');

    const draft = async (verdict: string, sent?: string) => {
      const message = await msg(chatA, { text: A.text2 });
      return (await c.query<{ id: string }>(
        `INSERT INTO drafts (account_id, chat_id, message_id, needed, text, model, latency_ms, gate_passed, gate_result, verdict, sent_message_id)
         VALUES ($1, $2, $3, true, $4, 'test', 5, true, '{"passed":true,"reasons":[]}'::jsonb, $5, $6) RETURNING id`,
        [a.accountId, chatA, message, A.draftText, verdict, sent ?? null])).rows[0].id;
    };
    const pendingDraft = await draft('pending');
    await draft('auto_sent', autoMessage);

    await appendUiEvent(c, a.accountId, a.sessionId, { type: 'chat.updated', chatId: chatA });
    return { chat: chatA, privacyChat, draft: pendingDraft, autoMessage, failedMessage };
  }));

  const aId = { accountId: a.accountId };
  CASES = [
    // Sessions.
    { step: 'GET sessions/:id', method: 'GET', url: `/v1/sessions/${a.sessionId}` },
    // An accountId in the query or body is either rejected (400) or ignored (B's own rows, 200).
    { step: 'GET sessions (accountId in query)', method: 'GET', url: `/v1/sessions?accountId=${aId.accountId}`, expect: [400, 200], list: true },
    { step: 'POST sessions/:id/privacy', method: 'POST', url: `/v1/sessions/${a.sessionId}/privacy`, payload: { privateChatJids: [], aiOffChatJids: [] } },
    { step: 'POST sessions/:id/kill-switch', method: 'POST', url: `/v1/sessions/${a.sessionId}/kill-switch`, payload: { level: 'view_only' } },
    // Chats and messages.
    { step: 'GET chats (accountId in query)', method: 'GET', url: `/v1/chats?accountId=${aId.accountId}`, expect: [400, 200], list: true },
    { step: 'PATCH chats/:id', method: 'PATCH', url: `/v1/chats/${A.chat}`, payload: { watched: true } },
    { step: 'PATCH chats/:id (accountId in body)', method: 'PATCH', url: `/v1/chats/${A.chat}`, payload: { watched: true, ...aId } },
    { step: 'GET chats/:id/messages', method: 'GET', url: `/v1/chats/${A.chat}/messages` },
    { step: 'GET chats/:id/messages (private chat)', method: 'GET', url: `/v1/chats/${A.privacyChat}/messages` },
    { step: 'POST chats/:id/messages', method: 'POST', url: `/v1/chats/${A.chat}/messages`, payload: { text: 'hi from B', idempotencyKey: 'leak-1' } },
    { step: 'POST chats/:id/messages (accountId in body)', method: 'POST', url: `/v1/chats/${A.chat}/messages`, payload: { text: 'hi from B', idempotencyKey: 'leak-2', ...aId } },
    // Drafts.
    { step: 'GET chats/:id/drafts', method: 'GET', url: `/v1/chats/${A.chat}/drafts` },
    { step: 'POST drafts/:id/send', method: 'POST', url: `/v1/drafts/${A.draft}/send`, payload: { idempotencyKey: 'leak-3' } },
    { step: 'POST drafts/:id/discard', method: 'POST', url: `/v1/drafts/${A.draft}/discard`, payload: {} },
    // Autopilot log, delete for everyone.
    { step: 'GET autopilot/activity (accountId in query)', method: 'GET', url: `/v1/autopilot/activity?accountId=${aId.accountId}`, expect: [400, 200], list: true },
    { step: 'POST messages/:id/delete-for-everyone', method: 'POST', url: `/v1/messages/${A.autoMessage}/delete-for-everyone`, payload: {} },
    { step: 'POST messages/:id/delete-for-everyone (failed send)', method: 'POST', url: `/v1/messages/${A.failedMessage}/delete-for-everyone`, payload: {} },
    // Events, me, push.
    { step: 'GET events (A session)', method: 'GET', url: `/v1/events?sessionId=${a.sessionId}` },
    { step: 'GET me (accountId in query)', method: 'GET', url: `/v1/me?accountId=${aId.accountId}`, expect: [400, 200] },
    { step: 'POST push/subscribe (accountId in body)', method: 'POST', url: '/v1/push/subscribe', payload: { platform: 'expo', endpoint: 'https://push.example.com/b', ...aId }, expect: [400, 200] },
  ];
}, 120_000);

afterAll(async () => { await h?.close(); });

/** Every row of A's tenant tables, read with the owner role (bypasses RLS) so no write of B can hide. */
async function snapshot(): Promise<string> {
  const tables = ['wa_sessions', 'chats', 'messages', 'outbox', 'send_details', 'drafts', 'ui_events', 'audit_log', 'push_devices'];
  const parts: string[] = [];
  for (const t of tables) {
    const r = await h.db.owner.query(`SELECT to_jsonb(x) AS j FROM public.${t} x WHERE account_id = $1 ORDER BY 1::text`, [a.accountId]);
    parts.push(`${t}:${JSON.stringify(r.rows.map(row => row.j))}`);
  }
  return parts.join('\n');
}

/** The ids and texts of A that must never appear in a response to B. */
const leaks = (body: string) => Object.values(A).filter(v => v && body.includes(v));

describe('tenant B against tenant A ids', () => {
  it('answers 404 or an empty result, changes nothing of A, queues and sends nothing for A', async () => {
    const before = await snapshot();
    const jobs = h.queues.jobs.length, deletes = h.internal.deletes.length, links = h.internal.links.length;

    for (const c of CASES) {
      const r = await h.app.inject({ method: c.method, url: c.url, headers: b.h, ...(c.payload === undefined ? {} : { payload: c.payload }) });
      // 404 for another tenant's id; a list answers 200 with none of A's rows; refused bodies are never 5xx.
      expect(c.expect ?? [404], c.step).toContain(r.statusCode);
      // No response to B carries an id or a text of A.
      expect(leaks(r.body), c.step).toEqual([]);
      if (c.list) {
        const body = r.json();
        const ids: string[] = Array.isArray(body) ? body.map((i: { id: string }) => i.id) : (body.items as { id: string }[]).map(i => i.id);
        expect(ids, c.step).not.toContain(a.sessionId);
      }
      // `me` answers B's own account when the accountId is ignored, never A's account.
      if (c.step.startsWith('GET me') && r.statusCode === 200) expect(r.json().accountId).toBe(b.accountId);
    }

    // B's own list holds B's session only.
    const sessions = await h.app.inject({ method: 'GET', url: '/v1/sessions', headers: b.h });
    expect(sessions.json().map((s: { id: string }) => s.id)).toEqual([b.sessionId]);

    expect(await snapshot(), 'no row of tenant A changes').toBe(before);
    expect(h.queues.jobs.length, 'nothing queued for A').toBe(jobs);
    expect(h.internal.deletes, 'nothing deleted for A in WhatsApp').toHaveLength(deletes);
    expect(h.internal.links, 'no link started for A').toHaveLength(links);
  }, 60_000);
});
