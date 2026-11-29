// Lead-written contract for the db pipeline (plan 8.2, 8.4, 4.10). Workers: do not edit.
//
// Files and exports (signatures from packages/shared/src/pipeline.ts; every function takes a PoolClient
// already inside withTenant(pool, accountId, ...)):
//
// src/ui-events.ts
//   appendUiEvent(db, accountId, sessionId, e: UiEvent): Promise<number>
//     UPDATE wa_sessions SET next_ui_seq = next_ui_seq + 1 ... RETURNING the old value = this event's seq
//     (the row lock serialises writers per session, so seq order = commit order). No row visible -> throw
//     Error('session_not_found'). INSERT ui_events
//     (type = e.type, payload_ref = e without `type`). Then pg_notify(UI_NOTIFY_CHANNEL, `${accountId}:${sessionId}:${seq}`).
//   UI_NOTIFY_CHANNEL = 'ui'
//   listUiEvents(db, sessionId, sinceSeq: number, limit = 500): Promise<UiEventEnvelope[]>
//     rows with seq > sinceSeq ordered by seq; envelope { sessionId, seq, at: created_at ISO, event: { type, ...payload_ref } }
//
// src/inbox.ts
//   ingestMessage(db, accountId, i: IngestInput): Promise<IngestResult>
//     0. the session must be visible to this tenant (SELECT from wa_sessions), else throw Error('session_not_found')
//        (foreign keys ignore RLS, so without this check a tenant could write rows under another tenant's session).
//     1. find chat by (session_id, jid); create it (kind = i.chatKind) if missing (INSERT ... ON CONFLICT (session_id, jid) DO NOTHING, then SELECT).
//        chat.privacy = 'private' -> return { status: 'dropped_private' } and write NOTHING.
//     2. pre-generate the message uuid; INSERT message_keys (session_id, wa_message_id, account_id, message_id)
//        ON CONFLICT DO NOTHING (the FK is deferred). No row -> { status: 'duplicate', messageId: <existing key's message_id> }.
//     3. live: seq = chats.next_seq, then next_seq + 1 (one UPDATE ... RETURNING). history: seq = null.
//     4. INSERT messages: source = i.source, status = fromMe ? 'sent' : 'received', sent_by_us = false.
//     5. live and !fromMe: chats.last_inbound_at and wa_sessions.last_inbound_at = greatest(existing, waTs).
//     6. live (fromMe too, for "human wins"): INSERT inbox_work (status pending, attempts 0, next_attempt_at now())
//        and pg_notify('inbox', chatId).
//     7. live: appendUiEvent message.new. History rows: no event, no work.
//     -> { status: 'inserted', messageId, chatId, seq }
//   claimNext(db, limit, now = new Date()): Promise<WorkItem[]>
//     pending rows with next_attempt_at <= now that are the LOWEST pending seq of their chat (a chat whose lowest
//     pending row is backing off or locked by another claimer yields nothing), FOR UPDATE SKIP LOCKED, ordered by seq.
//     The row lock is the claim: it lasts until the caller's transaction ends.
//   completeWork(db, messageId): Promise<void>                 status = 'done'
//   failWork(db, messageId, error, now = new Date()): Promise<'retry' | 'dead'>
//     attempts + 1, last_error = error (first 500 chars), status = 'pending' (also when it was 'done'),
//     next_attempt_at = now + min(2^attempts s, 60 s). When attempts reaches 5 (MAX_WORK_ATTEMPTS): insert
//     inbox_dead_letters (attempts, last_error), DELETE the inbox_work row, return 'dead'.
//   replayDeadLetter(db, messageId): Promise<boolean>         dead letter -> inbox_work again (seq from messages, attempts 0); false if none
//   countDeadLetters(db): Promise<number>
//   backlogStats(db, now = new Date()): Promise<{ pending: number; oldestAgeMs: number }>   oldest = min(next_attempt_at) of pending, 0 if none
//   MAX_WORK_ATTEMPTS = 5
//
// src/outbox.ts
//   enqueueSend(db, accountId, i: EnqueueSendInput): Promise<{ messageId; created }>
//     pg_advisory_xact_lock on (accountId, idempotencyKey) first; an existing outbox row with that key ->
//     { messageId, created: false } and nothing else changes. Chat not visible -> throw Error('chat_not_found').
//     INSERT messages (from_me true, sent_by_us true, source 'outbox', type 'text', status 'queued', seq null,
//     wa_message_id null), outbox (session_id = chat's session, not_before = i.notBefore ?? now()),
//     send_details (sent_by = i.by, quoted_id). pg_notify('outbox', sessionId).
//     appendUiEvent message.queued { chatId, messageId, sendAt: not_before ISO }.
//   claimOutbox(db, sessionId, now = new Date()): Promise<OutboxItem | null>
//     oldest pending (not_before, created_at) row of that session with not_before <= now, FOR UPDATE SKIP LOCKED;
//     set status 'sending', not_before = now (claim time). Item text from messages, chatJid/chatKind from chats,
//     by/quotedId from send_details, attempts = outbox.attempts.
//   markSent(db, messageId, waMessageId): Promise<void>
//     outbox 'sent'; messages status 'sent', wa_message_id, wa_ts = coalesce(wa_ts, now()); INSERT message_keys
//     (session, waMessageId) -> messageId so the echo dedupes. If the echo was ingested FIRST (key exists for
//     another message), delete that echo message row and point the key at messageId. appendUiEvent message.updated status 'sent'.
//   markSendFailed(db, messageId, error, now = new Date()): Promise<'retry' | 'failed'>
//     attempts + 1, guard_result = { lastError: error (first 500 chars) }. attempts reaches 3 (MAX_SEND_ATTEMPTS):
//     outbox 'failed', messages 'failed', appendUiEvent message.updated status 'failed', 'failed'.
//     Otherwise status 'pending', not_before = now + 5 s * 2^(attempts-1), 'retry'.
//   cancelSend(db, messageId, reason): Promise<boolean>
//     only a 'pending' outbox row: outbox 'cancelled', guard_result = { cancelled: reason }, messages 'cancelled',
//     appendUiEvent message.updated status 'cancelled', true. Anything else (sending, sent, unknown): false.
//   cancelPendingForChat(db, chatId, reason): Promise<string[]>   cancelSend for every pending row of the chat; returns ids
//   MAX_SEND_ATTEMPTS = 3
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import type { IngestInput, UiEvent } from '@mr-agent/shared';
import { createTestDb, seedAccount, type TestDb } from './helpers';
import { withTenant } from '../src/tenant';
import {
  ingestMessage, claimNext, completeWork, failWork, replayDeadLetter, countDeadLetters, backlogStats, MAX_WORK_ATTEMPTS,
} from '../src/inbox';
import {
  enqueueSend, claimOutbox, markSent, markSendFailed, cancelSend, cancelPendingForChat, MAX_SEND_ATTEMPTS,
} from '../src/outbox';
import { appendUiEvent, listUiEvents, UI_NOTIFY_CHANNEL } from '../src/ui-events';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let n = 0;

const msg = (s: { sessionId: string }, over: Partial<IngestInput> = {}): IngestInput => ({
  sessionId: s.sessionId, chatJid: '971501111111@s.whatsapp.net', chatKind: 'dm',
  waMessageId: 'WA' + (++n), fromMe: false, senderJid: '971501111111@s.whatsapp.net',
  type: 'text', text: 'hello', waTs: new Date(), source: 'live', ...over,
});
const asA = <T>(fn: (c: pg.PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);
const asB = <T>(fn: (c: pg.PoolClient) => Promise<T>) => withTenant(db.app, B.accountId, fn);

/** Opens a tenant transaction, runs fn, and keeps it open until release() is called. */
async function holdTx<T>(accountId: string, fn: (c: pg.PoolClient) => Promise<T>) {
  const c = await db.app.connect();
  await c.query('BEGIN');
  await c.query("SELECT set_config('app.account_id', $1, true)", [accountId]);
  const value = await fn(c);
  return { value, c, async release(commit = true) { await c.query(commit ? 'COMMIT' : 'ROLLBACK'); c.release(); } };
}

/** Drains every pending row of account A (test isolation between cases). */
async function drainA() {
  for (;;) {
    const items = await asA(async c => {
      const it = await claimNext(c, 100, new Date(Date.now() + 3600_000));
      for (const i of it) await completeWork(c, i.messageId);
      return it;
    });
    if (items.length === 0) return;
  }
}

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 60_000);
afterAll(async () => { await db?.drop(); });

describe('ingestMessage', () => {
  it('inserts a live message with seq 1, 2, 3 per chat and a new chat on first sight', async () => {
    const r1 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'seq@s.whatsapp.net' })));
    const r2 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'seq@s.whatsapp.net' })));
    expect(r1.status).toBe('inserted');
    expect(r2.status).toBe('inserted');
    if (r1.status !== 'inserted' || r2.status !== 'inserted') return;
    expect(r1.chatId).toBe(r2.chatId);
    expect([r1.seq, r2.seq]).toEqual([1, 2]);
    const chat = await asA(c => c.query('SELECT kind, next_seq, last_inbound_at FROM chats WHERE id = $1', [r1.chatId]));
    expect(chat.rows[0].kind).toBe('dm');
    expect(Number(chat.rows[0].next_seq)).toBe(3);
    expect(chat.rows[0].last_inbound_at).not.toBeNull();
    const w = await asA(c => c.query('SELECT seq, status, attempts FROM inbox_work WHERE chat_id = $1 ORDER BY seq', [r1.chatId]));
    expect(w.rows.map(r => [Number(r.seq), r.status, r.attempts])).toEqual([[1, 'pending', 0], [2, 'pending', 0]]);
    await drainA();
  });

  it('the same wa message id twice is a duplicate, stored once', async () => {
    const m = msg(A, { waMessageId: 'DUP-1' });
    const r1 = await asA(c => ingestMessage(c, A.accountId, m));
    const r2 = await asA(c => ingestMessage(c, A.accountId, { ...m, source: 'history' }));
    expect(r1.status).toBe('inserted');
    expect(r2).toEqual({ status: 'duplicate', messageId: (r1 as { messageId: string }).messageId });
    const cnt = await asA(c => c.query("SELECT count(*)::int n FROM messages WHERE wa_message_id = 'DUP-1'"));
    expect(cnt.rows[0].n).toBe(1);
    await drainA();
  });

  it('concurrent ingests of the same message store it once', async () => {
    const m = msg(A, { waMessageId: 'RACE-1', chatJid: 'race@s.whatsapp.net' });
    const rs = await Promise.all([1, 2, 3, 4].map(() => asA(c => ingestMessage(c, A.accountId, m))));
    expect(rs.filter(r => r.status === 'inserted').length).toBe(1);
    expect(rs.filter(r => r.status === 'duplicate').length).toBe(3);
    const cnt = await asA(c => c.query("SELECT count(*)::int n FROM messages WHERE wa_message_id = 'RACE-1'"));
    expect(cnt.rows[0].n).toBe(1);
    await drainA();
  });

  it('history rows get no seq, no work and no event', async () => {
    const before = await asA(c => c.query('SELECT next_ui_seq FROM wa_sessions WHERE id = $1', [A.sessionId]));
    const r = await asA(c => ingestMessage(c, A.accountId, msg(A, { source: 'history', chatJid: 'hist@s.whatsapp.net' })));
    expect(r.status).toBe('inserted');
    if (r.status !== 'inserted') return;
    expect(r.seq).toBeNull();
    const w = await asA(c => c.query('SELECT count(*)::int n FROM inbox_work WHERE message_id = $1', [r.messageId]));
    expect(w.rows[0].n).toBe(0);
    const after = await asA(c => c.query('SELECT next_ui_seq FROM wa_sessions WHERE id = $1', [A.sessionId]));
    expect(after.rows[0].next_ui_seq).toBe(before.rows[0].next_ui_seq);
  });

  it('a private chat is dropped and nothing is written', async () => {
    await asA(c => c.query("INSERT INTO chats (account_id, session_id, jid, kind, privacy) VALUES ($1, $2, 'secret@s.whatsapp.net', 'dm', 'private')",
      [A.accountId, A.sessionId]));
    const r = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'secret@s.whatsapp.net', waMessageId: 'PRIV-1' })));
    expect(r).toEqual({ status: 'dropped_private' });
    const k = await asA(c => c.query("SELECT count(*)::int n FROM message_keys WHERE wa_message_id = 'PRIV-1'"));
    expect(k.rows[0].n).toBe(0);
  });

  it('a live message writes a message.new ui event and notifies inbox and ui after commit', async () => {
    const listener = new pg.Client({ connectionString: (db.app as unknown as { options: { connectionString: string } }).options.connectionString });
    await listener.connect();
    const got: { channel: string; payload?: string }[] = [];
    listener.on('notification', m => got.push({ channel: m.channel, payload: m.payload }));
    await listener.query('LISTEN inbox');
    await listener.query(`LISTEN ${UI_NOTIFY_CHANNEL}`);
    const r = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'notify@s.whatsapp.net' })));
    await new Promise(res => setTimeout(res, 300));
    await listener.end();
    if (r.status !== 'inserted') throw new Error('not inserted');
    expect(got.find(g => g.channel === 'inbox')?.payload).toBe(r.chatId);
    const ui = got.find(g => g.channel === UI_NOTIFY_CHANNEL);
    expect(ui?.payload?.startsWith(`${A.accountId}:${A.sessionId}:`)).toBe(true);
    const seq = Number(ui!.payload!.split(':')[2]);
    const ev = await asA(c => listUiEvents(c, A.sessionId, seq - 1, 1));
    expect(ev[0].event).toEqual({ type: 'message.new', chatId: r.chatId, messageId: r.messageId });
    for (const g of got) expect(g.payload).not.toContain('hello');
    await drainA();
  });

  it('a tenant cannot ingest into another tenant\'s session', async () => {
    await expect(asB(c => ingestMessage(c, B.accountId, msg(A, { waMessageId: 'CROSS-1' })))).rejects.toThrow();
  });
});

describe('claimNext', () => {
  it('two concurrent claimers never get the same row, and never two rows of one chat', async () => {
    for (let chat = 0; chat < 4; chat++) {
      for (let k = 0; k < 3; k++) await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: `claim${chat}@s.whatsapp.net` })));
    }
    const t1 = await holdTx(A.accountId, c => claimNext(c, 10));
    const t2 = await holdTx(A.accountId, c => claimNext(c, 10));
    const ids1 = t1.value.map(w => w.messageId);
    const ids2 = t2.value.map(w => w.messageId);
    expect(ids1.length + ids2.length).toBe(4);           // one row (the lowest) per chat
    expect(ids1.filter(id => ids2.includes(id))).toEqual([]);
    const chats = [...t1.value, ...t2.value].map(w => w.chatId);
    expect(new Set(chats).size).toBe(4);
    expect([...t1.value, ...t2.value].every(w => w.seq === 1)).toBe(true);
    await t1.release(false);
    await t2.release(false);
    await drainA();
  });

  it('keeps order per chat: seq 2 is not claimable while seq 1 is locked or backing off', async () => {
    const jid = 'order@s.whatsapp.net';
    const r1 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: jid })));
    await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: jid })));
    const t1 = await holdTx(A.accountId, c => claimNext(c, 10));
    expect(t1.value.map(w => w.seq)).toEqual([1]);
    const other = await asA(c => claimNext(c, 10));
    expect(other).toEqual([]);
    await t1.release(false);
    // seq 1 fails -> backs off -> seq 2 must still wait
    await asA(c => failWork(c, (r1 as { messageId: string }).messageId, 'boom'));
    const during = await asA(c => claimNext(c, 10));
    expect(during).toEqual([]);
    const later = await asA(c => claimNext(c, 10, new Date(Date.now() + 120_000)));
    expect(later.map(w => [w.seq, w.attempts])).toEqual([[1, 1]]);
    await drainA();
  });

  it('a done row frees the next seq', async () => {
    const jid = 'next@s.whatsapp.net';
    await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: jid })));
    await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: jid })));
    const first = await asA(async c => { const w = await claimNext(c, 10); for (const i of w) await completeWork(c, i.messageId); return w; });
    const second = await asA(c => claimNext(c, 10));
    expect(first.map(w => w.seq)).toEqual([1]);
    expect(second.map(w => w.seq)).toEqual([2]);
    await drainA();
  });

  it('many parallel claim loops process every row exactly once and in order per chat', async () => {
    for (let k = 0; k < 6; k++) {
      for (let chat = 0; chat < 5; chat++) await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: `par${chat}@s.whatsapp.net` })));
    }
    const seen: { chatId: string; seq: number; messageId: string }[] = [];
    const loop = async () => {
      for (let idle = 0; idle < 3;) {
        const got = await asA(async c => {
          const w = await claimNext(c, 3);
          for (const i of w) { await new Promise(r => setTimeout(r, 5)); seen.push(i); await completeWork(c, i.messageId); }
          return w;
        });
        idle = got.length === 0 ? idle + 1 : 0;
      }
    };
    await Promise.all([loop(), loop(), loop(), loop()]);
    expect(new Set(seen.map(s => s.messageId)).size).toBe(seen.length);
    expect(seen.length).toBe(30);
    const byChat = new Map<string, number[]>();
    for (const s of seen) byChat.set(s.chatId, [...(byChat.get(s.chatId) ?? []), s.seq]);
    for (const seqs of byChat.values()) expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('a tenant claims only its own work', async () => {
    await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'mine@s.whatsapp.net' })));
    expect(await asB(c => claimNext(c, 10))).toEqual([]);
    await drainA();
  });
});

describe('failWork and dead letters', () => {
  it('dead after 5 attempts; the chat continues; replay brings it back', async () => {
    expect(MAX_WORK_ATTEMPTS).toBe(5);
    const jid = 'dead@s.whatsapp.net';
    const r1 = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: jid })));
    await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: jid })));
    const id = (r1 as { messageId: string }).messageId;
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i++) outcomes.push(await asA(c => failWork(c, id, 'err ' + i)));
    expect(outcomes).toEqual(['retry', 'retry', 'retry', 'retry', 'dead']);
    const dl = await asA(c => c.query('SELECT attempts, last_error FROM inbox_dead_letters WHERE message_id = $1', [id]));
    expect(dl.rows[0]).toEqual({ attempts: 5, last_error: 'err 4' });
    expect(await asA(c => countDeadLetters(c))).toBe(1);
    const next = await asA(c => claimNext(c, 10, new Date(Date.now() + 3600_000)));
    expect(next.map(w => w.seq)).toEqual([2]);
    await drainA();
    expect(await asA(c => replayDeadLetter(c, id))).toBe(true);
    expect(await asA(c => countDeadLetters(c))).toBe(0);
    const again = await asA(c => claimNext(c, 10));
    expect(again.map(w => [w.messageId, w.attempts])).toEqual([[id, 0]]);
    expect(await asA(c => replayDeadLetter(c, id))).toBe(false);
    await drainA();
  });

  it('failWork re-opens a row that was already completed (side-job enqueue failed after commit)', async () => {
    const r = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'reopen@s.whatsapp.net' })));
    const id = (r as { messageId: string }).messageId;
    await asA(async c => { await claimNext(c, 10); await completeWork(c, id); });
    expect(await asA(c => failWork(c, id, 'redis down'))).toBe('retry');
    const later = await asA(c => claimNext(c, 10, new Date(Date.now() + 120_000)));
    expect(later.map(w => w.messageId)).toEqual([id]);
    await drainA();
  });

  it('backlogStats counts pending rows and the oldest age', async () => {
    expect(await asA(c => backlogStats(c))).toEqual({ pending: 0, oldestAgeMs: 0 });
    await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'bl1@s.whatsapp.net' })));
    await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'bl2@s.whatsapp.net' })));
    const s = await asA(c => backlogStats(c, new Date(Date.now() + 20_000)));
    expect(s.pending).toBe(2);
    expect(s.oldestAgeMs).toBeGreaterThanOrEqual(19_000);
    await drainA();
  });
});

describe('outbox', () => {
  let chatId: string;
  beforeAll(async () => {
    const r = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'client@s.whatsapp.net' })));
    chatId = (r as { chatId: string }).chatId;
    await drainA();
  });

  it('enqueueSend is idempotent per key, also under concurrency', async () => {
    const input = { chatId, text: 'Hi there', idempotencyKey: 'k-1', by: 'agent' as const };
    const rs = await Promise.all([1, 2, 3].map(() => asA(c => enqueueSend(c, A.accountId, input))));
    expect(rs.filter(r => r.created).length).toBe(1);
    expect(new Set(rs.map(r => r.messageId)).size).toBe(1);
    const m = await asA(c => c.query('SELECT status, from_me, sent_by_us, source, seq FROM messages WHERE id = $1', [rs[0].messageId]));
    expect(m.rows[0]).toEqual({ status: 'queued', from_me: true, sent_by_us: true, source: 'outbox', seq: null });
    const ev = await asA(c => listUiEvents(c, A.sessionId, 0, 10_000));
    const q = ev.filter(e => e.event.type === 'message.queued' && e.event.messageId === rs[0].messageId);
    expect(q.length).toBe(1);
    expect(await asA(c => cancelSend(c, rs[0].messageId, 'agent'))).toBe(true);
  });

  it('an unknown chat throws chat_not_found; another tenant\'s chat too', async () => {
    await expect(asB(c => enqueueSend(c, B.accountId, { chatId, text: 'x', idempotencyKey: 'k-x', by: 'agent' }))).rejects.toThrow('chat_not_found');
  });

  it('claim -> markSent -> the echo is a duplicate', async () => {
    const { messageId } = await asA(c => enqueueSend(c, A.accountId, { chatId, text: 'Price list attached', idempotencyKey: 'k-2', by: 'autopilot', quotedId: 'Q1' }));
    const item = await asA(c => claimOutbox(c, A.sessionId));
    expect(item).toEqual({ messageId, chatId, chatJid: 'client@s.whatsapp.net', chatKind: 'dm', text: 'Price list attached', quotedId: 'Q1', attempts: 0, by: 'autopilot' });
    expect(await asA(c => claimOutbox(c, A.sessionId))).toBeNull();    // it is 'sending' now
    await asA(c => markSent(c, messageId, 'WA-SENT-1'));
    const echo = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'client@s.whatsapp.net', waMessageId: 'WA-SENT-1', fromMe: true })));
    expect(echo).toEqual({ status: 'duplicate', messageId });
    const m = await asA(c => c.query('SELECT status, wa_message_id FROM messages WHERE id = $1', [messageId]));
    expect(m.rows[0]).toEqual({ status: 'sent', wa_message_id: 'WA-SENT-1' });
    expect(await asA(c => cancelSend(c, messageId, 'agent'))).toBe(false);
  });

  it('markSent repairs an echo that was ingested before markSent', async () => {
    const { messageId } = await asA(c => enqueueSend(c, A.accountId, { chatId, text: 'race', idempotencyKey: 'k-3', by: 'agent' }));
    await asA(c => claimOutbox(c, A.sessionId));
    const early = await asA(c => ingestMessage(c, A.accountId, msg(A, { chatJid: 'client@s.whatsapp.net', waMessageId: 'WA-EARLY', fromMe: true })));
    expect(early.status).toBe('inserted');
    await asA(c => markSent(c, messageId, 'WA-EARLY'));
    const rows = await asA(c => c.query("SELECT id FROM messages WHERE wa_message_id = 'WA-EARLY'"));
    expect(rows.rows.map(r => r.id)).toEqual([messageId]);
    const key = await asA(c => c.query("SELECT message_id FROM message_keys WHERE wa_message_id = 'WA-EARLY'"));
    expect(key.rows[0].message_id).toBe(messageId);
    await drainA();
  });

  it('not_before delays the claim; two hosts never claim the same row', async () => {
    const soon = new Date(Date.now() + 60_000);
    const { messageId } = await asA(c => enqueueSend(c, A.accountId, { chatId, text: 'later', idempotencyKey: 'k-4', by: 'autopilot', notBefore: soon }));
    expect(await asA(c => claimOutbox(c, A.sessionId))).toBeNull();
    const t1 = await holdTx(A.accountId, c => claimOutbox(c, A.sessionId, new Date(Date.now() + 61_000)));
    const t2 = await holdTx(A.accountId, c => claimOutbox(c, A.sessionId, new Date(Date.now() + 61_000)));
    expect(t1.value?.messageId).toBe(messageId);
    expect(t2.value).toBeNull();
    await t2.release();
    await t1.release(false);
    expect(await asA(c => cancelSend(c, messageId, 'guard'))).toBe(true);
  });

  it('markSendFailed retries with backoff and fails after 3 attempts', async () => {
    expect(MAX_SEND_ATTEMPTS).toBe(3);
    const { messageId } = await asA(c => enqueueSend(c, A.accountId, { chatId, text: 'flaky', idempotencyKey: 'k-5', by: 'agent' }));
    const res: string[] = [];
    let t = Date.now();
    for (let i = 0; i < 3; i++) {
      t += 3600_000;
      const item = await asA(c => claimOutbox(c, A.sessionId, new Date(t)));
      expect(item?.messageId).toBe(messageId);
      expect(item?.attempts).toBe(i);
      res.push(await asA(c => markSendFailed(c, messageId, 'socket closed', new Date(t))));
    }
    expect(res).toEqual(['retry', 'retry', 'failed']);
    const m = await asA(c => c.query('SELECT m.status, o.status os, o.attempts FROM messages m JOIN outbox o ON o.message_id = m.id WHERE m.id = $1', [messageId]));
    expect(m.rows[0]).toEqual({ status: 'failed', os: 'failed', attempts: 3 });
  });

  it('cancelPendingForChat cancels only pending rows of that chat (human wins)', async () => {
    const a = await asA(c => enqueueSend(c, A.accountId, { chatId, text: 'one', idempotencyKey: 'k-6', by: 'autopilot' }));
    const b = await asA(c => enqueueSend(c, A.accountId, { chatId, text: 'two', idempotencyKey: 'k-7', by: 'autopilot' }));
    const ids = await asA(c => cancelPendingForChat(c, chatId, 'human_wins'));
    expect(ids.sort()).toEqual([a.messageId, b.messageId].sort());
    const g = await asA(c => c.query('SELECT guard_result FROM outbox WHERE message_id = $1', [a.messageId]));
    expect(g.rows[0].guard_result).toEqual({ cancelled: 'human_wins' });
    expect(await asA(c => claimOutbox(c, A.sessionId, new Date(Date.now() + 3600_000)))).toBeNull();
  });
});

describe('ui events', () => {
  it('seq is per session, gap-free and in commit order under concurrency', async () => {
    const start = await asB(c => c.query('SELECT next_ui_seq FROM wa_sessions WHERE id = $1', [B.sessionId]));
    const first = Number(start.rows[0].next_ui_seq);
    const e: UiEvent = { type: 'chat.updated', chatId: '00000000-0000-0000-0000-000000000001' };
    const seqs = await Promise.all(Array.from({ length: 10 }, () => asB(c => appendUiEvent(c, B.accountId, B.sessionId, e))));
    expect([...seqs].sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => first + i));
    const list = await asB(c => listUiEvents(c, B.sessionId, first - 1));
    expect(list.map(x => x.seq)).toEqual(Array.from({ length: 10 }, (_, i) => first + i));
    expect(list[0]).toMatchObject({ sessionId: B.sessionId, event: e });
    expect(typeof list[0].at).toBe('string');
    const since = await asB(c => listUiEvents(c, B.sessionId, first + 7));
    expect(since.map(x => x.seq)).toEqual([first + 8, first + 9]);
  });

  it('a tenant cannot read or append another tenant\'s events', async () => {
    expect(await asA(c => listUiEvents(c, B.sessionId, 0))).toEqual([]);
    await expect(asA(c => appendUiEvent(c, A.accountId, B.sessionId, { type: 'chat.updated', chatId: 'x' }))).rejects.toThrow();
  });
});
