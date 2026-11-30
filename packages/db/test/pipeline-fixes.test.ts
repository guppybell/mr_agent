// Lead contract for two db pipeline fixes (plan 4.10, 8.2 step 9). Workers: do not edit.
//
// 1. outbox.markSendFailed acts only on an outbox row whose status is 'sending' or 'pending' (locked FOR UPDATE).
//    'sent', 'cancelled', 'failed' or an unknown row: nothing changes, returns 'failed'. A sent or cancelled
//    message is never moved back to 'pending'.
// 2. inbox.backlogStats counts ALL inbox_work rows with status 'pending' (not only chat heads; backing-off rows
//    count too) and oldestAgeMs = max(0, now - min(next_attempt_at)) over pending rows, 0 if none.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { IngestInput } from '@mr-agent/shared';
import { createTestDb, seedAccount, type TestDb } from './helpers';
import { withTenant } from '../src/tenant';
import { ingestMessage, backlogStats } from '../src/inbox';
import { enqueueSend, markSendFailed, cancelSend, MAX_SEND_ATTEMPTS } from '../src/outbox';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let n = 0;

const msg = (s: { sessionId: string }, over: Partial<IngestInput> = {}): IngestInput => ({
  sessionId: s.sessionId, chatJid: '971502222222@s.whatsapp.net', chatKind: 'dm',
  waMessageId: 'FIX' + (++n), fromMe: false, senderJid: '971502222222@s.whatsapp.net',
  type: 'text', text: 'hello', waTs: new Date(), source: 'live', ...over,
});
const asA = <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

/** Creates a chat in account A and returns its id. */
async function makeChat(jid: string): Promise<string> {
  const r = await asA(c => c.query<{ id: string }>(
    'INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, $4) RETURNING id',
    [A.accountId, A.sessionId, jid, 'dm'],
  ));
  return r.rows[0].id;
}

/** Queues one outbox send in account A and returns its message id. */
async function enqueue(chatId: string, key: string): Promise<string> {
  const r = await asA(c => enqueueSend(c, A.accountId, { chatId, text: 'hi', idempotencyKey: key, by: 'agent' }));
  return r.messageId;
}

/** Reads the outbox row (status, attempts, guard_result) and the message status. */
async function outboxRow(messageId: string) {
  const r = await asA(c => c.query(
    'SELECT o.status ostatus, o.attempts, o.guard_result, m.status mstatus FROM outbox o JOIN messages m ON m.id = o.message_id WHERE o.message_id = $1',
    [messageId],
  ));
  return r.rows[0];
}

/** Marks every pending inbox_work row of account A as done (test isolation). */
async function drainA(): Promise<void> {
  await asA(c => c.query("UPDATE inbox_work SET status = 'done' WHERE status = 'pending'"));
}

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 60_000);
afterAll(async () => { await db?.drop(); });

describe('markSendFailed only touches in-flight sends', () => {
  it('a sent row is unchanged and the call returns failed', async () => {
    const chatId = await makeChat('sent@s.whatsapp.net');
    const messageId = await enqueue(chatId, 'fix-sent');
    await asA(c => c.query("UPDATE outbox SET status = 'sent' WHERE message_id = $1", [messageId]));
    expect(await asA(c => markSendFailed(c, messageId, 'late socket error'))).toBe('failed');
    const row = await outboxRow(messageId);
    expect(row).toMatchObject({ ostatus: 'sent', attempts: 0, guard_result: null });
  });

  it('a cancelled row stays cancelled and is never moved back to pending', async () => {
    const chatId = await makeChat('cancelled@s.whatsapp.net');
    const messageId = await enqueue(chatId, 'fix-cancelled');
    expect(await asA(c => cancelSend(c, messageId, 'human_wins'))).toBe(true);
    expect(await asA(c => markSendFailed(c, messageId, 'socket closed'))).toBe('failed');
    const row = await outboxRow(messageId);
    expect(row).toMatchObject({ ostatus: 'cancelled', attempts: 0, guard_result: { cancelled: 'human_wins' } });
    expect(row.mstatus).toBe('cancelled');
  });

  it('an already failed row is unchanged', async () => {
    const chatId = await makeChat('failed@s.whatsapp.net');
    const messageId = await enqueue(chatId, 'fix-failed');
    await asA(c => c.query("UPDATE outbox SET status = 'failed', attempts = 3 WHERE message_id = $1", [messageId]));
    expect(await asA(c => markSendFailed(c, messageId, 'again'))).toBe('failed');
    expect(await outboxRow(messageId)).toMatchObject({ ostatus: 'failed', attempts: 3, guard_result: null });
  });

  it('an unknown message id changes nothing and returns failed', async () => {
    const ghost = '00000000-0000-4000-8000-0000000009ff';
    expect(await asA(c => markSendFailed(c, ghost, 'boom'))).toBe('failed');
  });

  it('a pending row still retries with backoff and then fails on the third attempt', async () => {
    const chatId = await makeChat('pending@s.whatsapp.net');
    const messageId = await enqueue(chatId, 'fix-pending');
    const now = new Date();
    expect(await asA(c => markSendFailed(c, messageId, 'step 1', now))).toBe('retry');
    expect(await outboxRow(messageId)).toMatchObject({
      ostatus: 'pending', attempts: 1, guard_result: { lastError: 'step 1' },
    });
    // The retry is due 5 s * 2^(attempts-1) = 5 s after `now`.
    const notBefore = await asA(c => c.query('SELECT not_before FROM outbox WHERE message_id = $1', [messageId]));
    expect(new Date(notBefore.rows[0].not_before).getTime() - now.getTime()).toBe(5_000);
    expect(await asA(c => markSendFailed(c, messageId, 'step 2', now))).toBe('retry');
    expect(await asA(c => markSendFailed(c, messageId, 'step 3', now))).toBe('failed');
    expect(MAX_SEND_ATTEMPTS).toBe(3);
    expect(await outboxRow(messageId)).toMatchObject({
      ostatus: 'failed', mstatus: 'failed', attempts: 3, guard_result: { lastError: 'step 3' },
    });
    // A failed row is terminal: another failure report changes nothing.
    expect(await asA(c => markSendFailed(c, messageId, 'step 4', now))).toBe('failed');
    expect((await outboxRow(messageId)).attempts).toBe(3);
  });
});

describe('backlogStats counts every pending row', () => {
  it('is zero when nothing is pending', async () => {
    await drainA();
    expect(await asA(c => backlogStats(c))).toEqual({ pending: 0, oldestAgeMs: 0 });
  });

  it('counts backing-off rows behind a chat head and clamps a future next_attempt_at to 0', async () => {
    await drainA();
    const now = new Date();
    const chatId = await makeChat('backlog@s.whatsapp.net');
    // Two live messages: seq 1 (head) and seq 2 (behind the head).
    const r1 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'backlog@s.whatsapp.net' })));
    const r2 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'backlog@s.whatsapp.net' })));
    if (r1.status !== 'inserted' || r2.status !== 'inserted') throw new Error('not inserted');
    expect(r1.chatId).toBe(chatId);

    // Head is backing off (not due yet); the row behind it is due 3 s ago (waiting longer than the head).
    await asA(c => c.query(
      "UPDATE inbox_work SET next_attempt_at = $2::timestamptz + interval '20 seconds' WHERE message_id = $1",
      [r1.messageId, now.toISOString()],
    ));
    await asA(c => c.query(
      "UPDATE inbox_work SET next_attempt_at = $2::timestamptz - interval '3 seconds' WHERE message_id = $1",
      [r2.messageId, now.toISOString()],
    ));
    // A second chat, due 10 s ago, and a third one, not yet due.
    const r3 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'backlog2@s.whatsapp.net' })));
    const r4 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'backlog3@s.whatsapp.net' })));
    if (r3.status !== 'inserted' || r4.status !== 'inserted') throw new Error('not inserted');
    await asA(c => c.query(
      "UPDATE inbox_work SET next_attempt_at = $2::timestamptz - interval '10 seconds' WHERE message_id = $1",
      [r3.messageId, now.toISOString()],
    ));
    await asA(c => c.query(
      "UPDATE inbox_work SET next_attempt_at = $2::timestamptz - interval '1 second' WHERE message_id = $1",
      [r4.messageId, now.toISOString()],
    ));

    // All four pending rows count, including the backed-off head and the rows behind it.
    const s = await asA(c => backlogStats(c, now));
    expect(s.pending).toBe(4);
    expect(s.oldestAgeMs).toBe(10_000);

    // A done row is not backlog.
    await asA(c => c.query("UPDATE inbox_work SET status = 'done' WHERE message_id = $1", [r3.messageId]));
    const s2 = await asA(c => backlogStats(c, now));
    expect(s2.pending).toBe(3);
    expect(s2.oldestAgeMs).toBe(3_000);

    // Nothing due yet: the oldest is in the future, so the age is clamped to 0.
    await asA(c => c.query(
      "UPDATE inbox_work SET next_attempt_at = $1::timestamptz + interval '30 seconds' WHERE status = 'pending'",
      [now.toISOString()],
    ));
    expect(await asA(c => backlogStats(c, now))).toEqual({ pending: 3, oldestAgeMs: 0 });

    await drainA();
  });

  it('a tenant only sees its own backlog', async () => {
    await drainA();
    // Account B has one pending row; account A has none.
    await withTenant(db.app, B.accountId, c => ingestMessage(c, B.accountId, msg(B, { chatJid: 'own@s.whatsapp.net' })));
    expect(await asA(c => backlogStats(c))).toEqual({ pending: 0, oldestAgeMs: 0 });
    const b = await withTenant(db.app, B.accountId, c => backlogStats(c));
    expect(b.pending).toBe(1);
    expect(b.oldestAgeMs).toBeGreaterThanOrEqual(0);
    await withTenant(db.app, B.accountId, c => c.query("UPDATE inbox_work SET status = 'done' WHERE status = 'pending'"));
  });
});
