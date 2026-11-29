// Contract for the SQL stand-in of S2's pipeline functions (test/support/sql-pipeline.ts).
// The stand-in exports `sqlPipeline: PipelineFns` (src/pipeline-port.ts) implemented with plain SQL on
// the 001 tables only (chats, messages, message_keys, inbox_work, outbox, ui_events, wa_sessions).
// Semantics (plan 8.2):
//  ingestMessage(db, accountId, i):
//    - find chat by (session_id, jid); if absent insert it (kind = i.chatKind, account_id = accountId).
//    - if chat.privacy = 'private' -> { status: 'dropped_private' }, and NOTHING is written
//      (a chat row that did not exist before is not created either: check privacy only on existing rows,
//      and create the chat only after the key claim below succeeds).
//    - claim the key: INSERT INTO message_keys ... ON CONFLICT DO NOTHING (message_id is deferred, so use a
//      pre-generated uuid via gen_random_uuid() selected first). If it already existed ->
//      { status: 'duplicate', messageId: <existing message_keys.message_id> }.
//    - live: seq = chats.next_seq (then next_seq + 1), insert inbox_work (pending) for the row.
//      history: seq null, no inbox_work.
//    - messages row: from_me, sender_jid, source, type, text, wa_ts, status 'received', sent_by_us false.
//    - live and !fromMe: chats.last_inbound_at = greatest(existing, waTs) and wa_sessions.last_inbound_at likewise.
//    - returns { status: 'inserted', messageId, chatId, seq }.
//  enqueueSend(db, accountId, i): one messages row (source 'outbox', status 'queued', from_me true,
//    sent_by_us true, type 'text', text, session_id from the chat) + one outbox row
//    (idempotency_key, not_before = i.notBefore ?? now(), guard_result = {"quotedId":..,"by":..}).
//    Same idempotency key again -> { messageId: <first>, created: false }, nothing new written.
//  claimOutbox(db, sessionId, now = new Date()): the oldest pending row (order by not_before, created_at)
//    with not_before <= now, FOR UPDATE SKIP LOCKED; sets status 'sending', attempts + 1. Returns
//    OutboxItem { messageId, chatId, chatJid, chatKind, text, quotedId, attempts (after the increment), by }.
//  markSent(db, messageId, waMessageId): messages.wa_message_id + status 'sent'; outbox status 'sent';
//    message_keys (session_id, waMessageId, messageId) ON CONFLICT DO NOTHING, so the echo is a duplicate.
//  markSendFailed(db, messageId, error, now = new Date()): attempts >= 3 -> outbox and message 'failed',
//    returns 'failed'; else outbox back to 'pending' with not_before = now + 30 s * attempts, returns 'retry'.
//  cancelSend(db, messageId, reason): only while outbox status is 'pending' or 'sending': outbox and message
//    'cancelled', returns true; otherwise false.
//  appendUiEvent(db, accountId, sessionId, e): seq = wa_sessions.next_ui_seq (then + 1); inserts ui_events
//    (type = e.type, payload_ref = e as jsonb); returns seq.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { withTenant } from '@mr-agent/db';
import type { IngestInput } from '@mr-agent/shared';
import { sqlPipeline as p } from './support/sql-pipeline';

let db: TestDb;
let A: { accountId: string; sessionId: string };
const DM = '971501111111@s.whatsapp.net';

const input = (over: Partial<IngestInput> = {}): IngestInput => ({
  sessionId: A.sessionId, chatJid: DM, chatKind: 'dm', waMessageId: 'W1', fromMe: false, senderJid: DM,
  type: 'text', text: 'hello', waTs: new Date('2026-11-01T10:00:00Z'), source: 'live', ...over,
});
const t = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

beforeAll(async () => { db = await createTestDb(); A = await seedAccount(db); }, 60_000);
afterAll(async () => { await db?.drop(); });

describe('sql stand-in pipeline', () => {
  it('inserts once, numbers live messages in order, dedupes repeats', async () => {
    const r1 = await t(c => p.ingestMessage(c, A.accountId, input({ waMessageId: 'L1' })));
    const r2 = await t(c => p.ingestMessage(c, A.accountId, input({ waMessageId: 'L2' })));
    const r3 = await t(c => p.ingestMessage(c, A.accountId, input({ waMessageId: 'L1' })));
    expect(r1).toMatchObject({ status: 'inserted', seq: 1 });
    expect(r2).toMatchObject({ status: 'inserted', seq: 2 });
    expect(r3.status).toBe('duplicate');
    if (r1.status === 'inserted' && r3.status === 'duplicate') expect(r3.messageId).toBe(r1.messageId);
    const n = await t(c => c.query("SELECT count(*)::int n FROM messages WHERE wa_message_id IN ('L1','L2')"));
    expect(n.rows[0].n).toBe(2);
    const w = await t(c => c.query('SELECT count(*)::int n FROM inbox_work'));
    expect(w.rows[0].n).toBe(2);
    const last = await t(c => c.query('SELECT last_inbound_at FROM chats WHERE jid = $1', [DM]));
    expect(last.rows[0].last_inbound_at).not.toBeNull();
  });

  it('history rows get no seq and no work', async () => {
    const r = await t(c => p.ingestMessage(c, A.accountId, input({ waMessageId: 'H1', source: 'history' })));
    expect(r).toMatchObject({ status: 'inserted', seq: null });
    const w = await t(c => c.query("SELECT count(*)::int n FROM inbox_work w JOIN messages m ON m.id = w.message_id WHERE m.wa_message_id = 'H1'"));
    expect(w.rows[0].n).toBe(0);
  });

  it('drops messages for private chats without writing anything', async () => {
    const PJ = '971502222222@s.whatsapp.net';
    await t(c => c.query("INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, $3, 'dm', 'private')", [A.accountId, A.sessionId, PJ]));
    const r = await t(c => p.ingestMessage(c, A.accountId, input({ chatJid: PJ, waMessageId: 'P1' })));
    expect(r).toEqual({ status: 'dropped_private' });
    const n = await t(c => c.query("SELECT count(*)::int n FROM message_keys WHERE wa_message_id = 'P1'"));
    expect(n.rows[0].n).toBe(0);
  });

  it('enqueue is idempotent; claim, markSent, echo dedupes', async () => {
    const chat = await t(c => c.query('SELECT id FROM chats WHERE jid = $1', [DM]));
    const chatId = chat.rows[0].id as string;
    const e1 = await t(c => p.enqueueSend(c, A.accountId, { chatId, text: 'hi there', idempotencyKey: 'k1', by: 'agent', quotedId: 'L2' }));
    const e2 = await t(c => p.enqueueSend(c, A.accountId, { chatId, text: 'hi there', idempotencyKey: 'k1', by: 'agent' }));
    expect(e1.created).toBe(true);
    expect(e2).toEqual({ messageId: e1.messageId, created: false });
    const item = await t(c => p.claimOutbox(c, A.sessionId));
    expect(item).toMatchObject({ messageId: e1.messageId, chatId, chatJid: DM, chatKind: 'dm', text: 'hi there', quotedId: 'L2', attempts: 1, by: 'agent' });
    expect(await t(c => p.claimOutbox(c, A.sessionId))).toBeNull();
    await t(c => p.markSent(c, e1.messageId, 'SENT1'));
    const echo = await t(c => p.ingestMessage(c, A.accountId, input({ waMessageId: 'SENT1', fromMe: true, senderJid: null })));
    expect(echo).toEqual({ status: 'duplicate', messageId: e1.messageId });
    const m = await t(c => c.query('SELECT status, wa_message_id FROM messages WHERE id = $1', [e1.messageId]));
    expect(m.rows[0]).toEqual({ status: 'sent', wa_message_id: 'SENT1' });
  });

  it('respects not_before, retries then fails after 3 attempts, cancel works only before sending ends', async () => {
    const chatId = (await t(c => c.query('SELECT id FROM chats WHERE jid = $1', [DM]))).rows[0].id as string;
    const now = new Date();
    const e = await t(c => p.enqueueSend(c, A.accountId, { chatId, text: 'later', idempotencyKey: 'k2', by: 'autopilot', notBefore: new Date(now.getTime() + 60_000) }));
    expect(await t(c => p.claimOutbox(c, A.sessionId, now))).toBeNull();
    let when = new Date(now.getTime() + 61_000);
    for (let i = 1; i <= 3; i++) {
      const item = await t(c => p.claimOutbox(c, A.sessionId, when));
      expect(item?.messageId).toBe(e.messageId);
      expect(item?.by).toBe('autopilot');
      const r = await t(c => p.markSendFailed(c, e.messageId, 'boom', when));
      expect(r).toBe(i < 3 ? 'retry' : 'failed');
      when = new Date(when.getTime() + 31_000 * i);
    }
    expect(await t(c => p.cancelSend(c, e.messageId, 'agent'))).toBe(false);
    const e3 = await t(c => p.enqueueSend(c, A.accountId, { chatId, text: 'x', idempotencyKey: 'k3', by: 'agent' }));
    expect(await t(c => p.cancelSend(c, e3.messageId, 'human_wins'))).toBe(true);
    const s = await t(c => c.query('SELECT status FROM outbox WHERE message_id = $1', [e3.messageId]));
    expect(s.rows[0].status).toBe('cancelled');
  });

  it('ui events get a per-session sequence', async () => {
    const a = await t(c => p.appendUiEvent(c, A.accountId, A.sessionId, { type: 'chat.updated', chatId: 'c1' }));
    const b = await t(c => p.appendUiEvent(c, A.accountId, A.sessionId, { type: 'chat.updated', chatId: 'c2' }));
    expect(b).toBe(a + 1);
  });
});
