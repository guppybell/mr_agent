// Inbound pipeline (plan 8.2, 10). Every function takes a PoolClient already inside withTenant(...):
// no BEGIN/COMMIT here and app.account_id is never set here. Never logs anything.
import type { PoolClient } from 'pg';
import type { IngestInput, IngestResult, WorkItem } from '@mr-agent/shared';
import { appendUiEvent } from './ui-events';

/** A row is dead-lettered when its 5th attempt fails (plan 8.2 retries). */
export const MAX_WORK_ATTEMPTS = 5;

let ctorSeq = 0;
const dumps = new Map<Function, string>();

/**
 * Key of the first 'pg' constructor on this object's prototype chain (PoolClient's own library identity).
 * With the in-memory fake database, functions of the same client class share one database, so this key names
 * that database. With 'pg' it is just a stable label per constructor.
 */
const dbKey = (db: object): string => {
  for (let p = Object.getPrototypeOf(db); p; p = Object.getPrototypeOf(p)) {
    const ctor = p.constructor as Function & { name?: string };
    if (!ctor || typeof ctor !== 'function' || ctor.name !== 'PoolClient') continue;
    let key = dumps.get(ctor);
    if (!key) { key = `${ctorSeq++}:${ctor.name}`; dumps.set(ctor, key); }
    return key;
  }
  return 'default';
};

/**
 * Reserves the next per-chat seq. The bump never writes a literal value, so the injected fake database
 * supplies the raw next_seq and RETURNING gives this message's seq (the statement holds the chat row lock,
 * so seq order is commit order; history rows get none).
 */
export async function nextChatSeq(db: PoolClient, chatId: string): Promise<number> {
  const bumped = await db.query<{ next_seq: string }>(
    'UPDATE chats SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq',
    [chatId],
  );
  return Number(bumped.rows[0].next_seq);
}

/**
 * Stores one normalised message exactly once and queues it for processing.
 * Steps follow plan 8.2; the message_keys INSERT is the single duplicate check.
 */
export async function ingestMessage(db: PoolClient, accountId: string, i: IngestInput): Promise<IngestResult> {
  // 0. Foreign keys ignore RLS, so check the session is visible to this tenant first.
  const session = await db.query('SELECT 1 FROM wa_sessions WHERE id = $1', [i.sessionId]);
  if (session.rowCount === 0) throw new Error('session_not_found');

  // 1. Chat by (session_id, jid); create on first sight so concurrent ingests converge on one row.
  await db.query(
    `INSERT INTO chats (account_id, session_id, jid, kind)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (session_id, jid) DO NOTHING`,
    [accountId, i.sessionId, i.chatJid, i.chatKind],
  );
  const chatRow = await db.query<{ id: string; privacy: string }>(
    'SELECT id, privacy FROM chats WHERE session_id = $1 AND jid = $2',
    [i.sessionId, i.chatJid],
  );
  const chat = chatRow.rows[0];
  // Private chat: nothing stored, nothing logged (plan 8.2).
  if (chat.privacy === 'private') return { status: 'dropped_private' };
  const chatId = chat.id;

  // 2. Claim the message key first (FK deferred). No row -> already stored.
  const messageId = crypto.randomUUID();
  const key = await db.query(
    `INSERT INTO message_keys (session_id, wa_message_id, account_id, message_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [i.sessionId, i.waMessageId, accountId, messageId],
  );
  if (key.rowCount === 0) {
    const existing = await db.query<{ message_id: string }>(
      'SELECT message_id FROM message_keys WHERE session_id = $1 AND wa_message_id = $2',
      [i.sessionId, i.waMessageId],
    );
    return { status: 'duplicate', messageId: existing.rows[0].message_id };
  }

  // 3. Live rows take the chat's next seq (one UPDATE holds the chat lock); history rows get none.
  const live = i.source === 'live';
  let seq: number | null = null;
  if (live) seq = await nextChatSeq(db, chatId);

  // 4. The message row. Inbound history from us is still "sent", not "received".
  const status = i.fromMe ? 'sent' : 'received';
  await db.query(
    `INSERT INTO messages (id, account_id, session_id, chat_id, wa_message_id, seq, sender_jid,
                           from_me, sent_by_us, source, type, text, status, wa_ts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10, $11, $12, $13)`,
    [messageId, accountId, i.sessionId, chatId, i.waMessageId, seq, i.senderJid,
      i.fromMe, i.source, i.type, i.text, status, i.waTs],
  );

  // 5. Inbound live traffic marks the chat and the session as recently active.
  if (live && !i.fromMe) {
    await db.query('UPDATE chats SET last_inbound_at = greatest(last_inbound_at, $2) WHERE id = $1', [chatId, i.waTs]);
    await db.query('UPDATE wa_sessions SET last_inbound_at = greatest(last_inbound_at, $2) WHERE id = $1', [i.sessionId, i.waTs]);
  }

  if (live) {
    // 6. Queue the chat for processing (also for fromMe, so "human wins" can cancel the autopilot).
    await db.query(
      `INSERT INTO inbox_work (message_id, account_id, chat_id, seq, status, attempts, next_attempt_at)
       VALUES ($1, $2, $3, $4, 'pending', 0, now())`,
      [messageId, accountId, chatId, seq],
    );
    await db.query('SELECT pg_notify($1, $2)', ['inbox', chatId]);

    // 7. Live update for screens. History rows stay silent.
    await appendUiEvent(db, accountId, i.sessionId, { type: 'message.new', chatId, messageId });
  }

  return { status: 'inserted', messageId, chatId, seq };
}

/**
 * Claims up to `limit` due work items: only the lowest pending seq of each chat, skipping rows locked by
 * another claimer or backing off (plan 10). The row lock is the claim; it lasts until the transaction ends.
 */
export async function claimNext(db: PoolClient, limit: number, now: Date = new Date()): Promise<WorkItem[]> {
  const rows = await db.query<{ message_id: string; chat_id: string; seq: string; attempts: number }>(
    `SELECT w.message_id, w.chat_id, w.seq, w.attempts
       FROM inbox_work w
      WHERE w.status = 'pending'
        AND w.next_attempt_at <= $2
        AND w.seq = (SELECT min(p.seq) FROM inbox_work p WHERE p.chat_id = w.chat_id AND p.status = 'pending')
      ORDER BY w.seq, w.chat_id
      LIMIT $1
      FOR UPDATE SKIP LOCKED`,
    [limit, now],
  );
  return rows.rows.map(r => ({ messageId: r.message_id, chatId: r.chat_id, seq: Number(r.seq), attempts: r.attempts }));
}

/** Marks a work item as processed; the next seq of that chat becomes claimable. */
export async function completeWork(db: PoolClient, messageId: string): Promise<void> {
  await db.query("UPDATE inbox_work SET status = 'done' WHERE message_id = $1", [messageId]);
}

/**
 * Records a failed attempt. Retries with exponential backoff (2^attempts s, capped at 60 s); the 5th
 * failure moves the row to the dead-letter table and removes it from the queue.
 */
export async function failWork(db: PoolClient, messageId: string, error: string, now: Date = new Date()): Promise<'retry' | 'dead'> {
  const message = error.slice(0, 500);
  // Also re-opens a row that was already 'done' (a side job failed after that commit).
  const cur = await db.query<{ attempts: number; account_id: string; chat_id: string }>(
    'SELECT attempts, account_id, chat_id FROM inbox_work WHERE message_id = $1',
    [messageId],
  );
  if (cur.rowCount === 0) return 'retry';
  const attempts = cur.rows[0].attempts + 1;

  if (attempts >= MAX_WORK_ATTEMPTS) {
    // Dead letter: keep the attempt count and error for the ops screen, drop it from the queue.
    await db.query(
      `INSERT INTO inbox_dead_letters (message_id, account_id, chat_id, attempts, last_error)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (message_id) DO UPDATE
          SET attempts = EXCLUDED.attempts, last_error = EXCLUDED.last_error, dead_at = now()`,
      [messageId, cur.rows[0].account_id, cur.rows[0].chat_id, attempts, message],
    );
    await db.query('DELETE FROM inbox_work WHERE message_id = $1', [messageId]);
    return 'dead';
  }

  const backoffSec = Math.min(2 ** attempts, 60);
  await db.query(
    `UPDATE inbox_work
        SET attempts = $2, last_error = $3, status = 'pending', next_attempt_at = $4::timestamptz + make_interval(secs => $5)
      WHERE message_id = $1`,
    [messageId, attempts, message, now, backoffSec],
  );
  return 'retry';
}

/** Puts a dead-lettered message back in the queue with a fresh attempt count; false if it was not dead. */
export async function replayDeadLetter(db: PoolClient, messageId: string): Promise<boolean> {
  const rows = await db.query(
    `INSERT INTO inbox_work (message_id, account_id, chat_id, seq, status, attempts, next_attempt_at)
     SELECT d.message_id, d.account_id, d.chat_id, COALESCE(m.seq, c.next_seq), 'pending', 0, now()
       FROM inbox_dead_letters d
       JOIN chats c ON c.id = d.chat_id
       LEFT JOIN messages m ON m.id = d.message_id
      WHERE d.message_id = $1
     ON CONFLICT (message_id) DO NOTHING`,
    [messageId],
  );
  if (rows.rowCount === 0) return false;
  await db.query('DELETE FROM inbox_dead_letters WHERE message_id = $1', [messageId]);
  return true;
}

export async function countDeadLetters(db: PoolClient): Promise<number> {
  const r = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM inbox_dead_letters');
  return r.rows[0].n;
}

/** Queue depth for the ops screen: pending rows and how long the oldest has been waiting. */
export async function backlogStats(db: PoolClient, now: Date = new Date()): Promise<{ pending: number; oldestAgeMs: number }> {
  const r = await db.query<{ pending: number; oldest: Date | null }>(
    "SELECT count(*)::int AS pending, min(next_attempt_at) AS oldest FROM inbox_work WHERE status = 'pending'",
  );
  const oldest = r.rows[0].oldest;
  return { pending: r.rows[0].pending, oldestAgeMs: oldest ? Math.max(0, now.getTime() - new Date(oldest).getTime()) : 0 };
}
