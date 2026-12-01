// Outbound queue (plan 4.10, 8.2). Every function takes a PoolClient already inside withTenant(...):
// no BEGIN/COMMIT here and app.account_id is never set here. Never logs anything.
import type { PoolClient } from 'pg';
import type { EnqueueSendInput, OutboxItem } from '@mr-agent/shared';
import { appendUiEvent } from './ui-events';

/** A send is marked failed when its 3rd attempt fails (plan 4.10 retries). */
export const MAX_SEND_ATTEMPTS = 3;

/**
 * Queues an outbound text message once per idempotency key (plan 4.10).
 * A transaction-scoped advisory lock serialises concurrent callers with the same key.
 */
export async function enqueueSend(db: PoolClient, accountId: string, i: EnqueueSendInput): Promise<{ messageId: string; created: boolean }> {
  // Same key -> already queued: return the existing message and change nothing.
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [accountId, i.idempotencyKey]);
  const existing = await db.query<{ message_id: string }>(
    'SELECT message_id FROM outbox WHERE account_id = $1 AND idempotency_key = $2',
    [accountId, i.idempotencyKey],
  );
  if (existing.rowCount !== 0) return { messageId: existing.rows[0].message_id, created: false };

  // The chat must be visible to this tenant (foreign keys ignore RLS).
  const chatRow = await db.query<{ id: string; session_id: string }>(
    'SELECT id, session_id FROM chats WHERE id = $1',
    [i.chatId],
  );
  if (chatRow.rowCount === 0) throw new Error('chat_not_found');
  const { session_id: sessionId } = chatRow.rows[0];

  const messageId = crypto.randomUUID();
  const notBefore = i.notBefore ?? new Date();

  await db.query(
    `INSERT INTO messages (id, account_id, session_id, chat_id, wa_message_id, seq, sender_jid,
                           from_me, sent_by_us, source, type, text, status, wa_ts)
     VALUES ($1, $2, $3, $4, NULL, NULL, NULL, true, true, 'outbox', 'text', $5, 'queued', NULL)`,
    [messageId, accountId, sessionId, i.chatId, i.text],
  );
  await db.query(
    `INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status, attempts, not_before)
     VALUES ($1, $2, $3, $4, 'pending', 0, $5)`,
    [messageId, accountId, sessionId, i.idempotencyKey, notBefore],
  );
  await db.query(
    `INSERT INTO send_details (message_id, account_id, sent_by, quoted_id)
     VALUES ($1, $2, $3, $4)`,
    [messageId, accountId, i.by, i.quotedId ?? null],
  );
  await db.query('SELECT pg_notify($1, $2)', ['outbox', sessionId]);
  await appendUiEvent(db, accountId, sessionId, {
    type: 'message.queued', chatId: i.chatId, messageId, sendAt: new Date(notBefore).toISOString(),
  });
  return { messageId, created: true };
}

/**
 * Claims the oldest due send of a session and marks it 'sending'; the row lock lasts until commit,
 * so two hosts never claim the same row (plan 4.10, 8.2).
 */
// Claim a row first, set it 'sending', then read the details; the row lock is the claim.
export async function claimOutbox(db: PoolClient, sessionId: string, now: Date = new Date()): Promise<OutboxItem | null> {
  const claimed = await db.query<{ message_id: string }>(
    `UPDATE outbox
        SET status = 'sending', not_before = $2, claimed_at = $2
      WHERE message_id = (
              SELECT message_id FROM outbox
               WHERE session_id = $1 AND status = 'pending' AND not_before <= $2
               ORDER BY not_before, created_at
               LIMIT 1
               FOR UPDATE SKIP LOCKED)
      RETURNING message_id`,
    [sessionId, now],
  );
  if (claimed.rowCount === 0) return null;
  const messageId = claimed.rows[0].message_id;

  const rows = await db.query<{
    chat_id: string; chat_jid: string; kind: 'dm' | 'group'; text: string | null;
    quoted_id: string | null; attempts: number; sent_by: 'agent' | 'autopilot';
  }>(
    `SELECT m.chat_id, c.jid AS chat_jid, c.kind, m.text, d.quoted_id, o.attempts, d.sent_by
       FROM outbox o
       JOIN messages m ON m.id = o.message_id
       JOIN chats c ON c.id = m.chat_id
       LEFT JOIN send_details d ON d.message_id = o.message_id
      WHERE o.message_id = $1`,
    [messageId],
  );
  const r = rows.rows[0];
  return {
    messageId,
    chatId: r.chat_id,
    chatJid: r.chat_jid,
    chatKind: r.kind,
    text: r.text ?? '',
    quotedId: r.quoted_id,
    attempts: r.attempts,
    by: r.sent_by,
  };
}

/**
 * Recovers sends a crashed host left 'sending' (plan 4.10, BACKEND-REMAINING 1.12): rows of this session
 * with no claim for olderThanMs go back to 'pending' so the sender retries them. attempts are kept, so the
 * 3-attempt limit still applies; a row that was already at its last attempt goes to 'failed' instead
 * (same rule as markSendFailed). Returns how many rows were recovered.
 */
export async function recoverStuckSends(
  db: PoolClient,
  sessionId: string,
  olderThanMs = 120000,
  now = new Date(),
): Promise<number> {
  // RLS already scopes this to the current tenant; the session filter keeps other sessions untouched.
  const stuck = await db.query<{ message_id: string; attempts: number; status: string }>(
    `SELECT message_id, attempts, status
       FROM outbox
      WHERE session_id = $1 AND status = 'sending'
        AND claimed_at IS NOT NULL AND claimed_at <= $2::timestamptz - make_interval(secs => $3)
      FOR UPDATE`,
    [sessionId, now, olderThanMs / 1000],
  );

  let recovered = 0;
  for (const row of stuck.rows) {
    // Last attempt already used: a retry would exceed the limit, so the send fails now.
    if (row.attempts >= MAX_SEND_ATTEMPTS) {
      // The status guard repeats the locked row's state so nothing else can slip through.
      const upd = await db.query(
        `UPDATE outbox
            SET status = 'failed',
                guard_result = jsonb_build_object('lastError', 'stuck_in_sending'::text)
          WHERE message_id = $1 AND status = 'sending'`,
        [row.message_id],
      );
      if (upd.rowCount === 0) continue;
      await db.query("UPDATE messages SET status = 'failed' WHERE id = $1", [row.message_id]);
    } else {
      // Back to 'pending' with attempts kept; it becomes due right away so the sender retries it.
      const upd = await db.query(
        `UPDATE outbox
            SET status = 'pending', not_before = $2, claimed_at = NULL
          WHERE message_id = $1 AND status = 'sending'`,
        [row.message_id, now],
      );
      if (upd.rowCount === 0) continue;
    }
    recovered += 1;
  }

  if (recovered !== 0) await db.query('SELECT pg_notify($1, $2)', ['outbox', sessionId]);
  return recovered;
}

/**
 * Confirms a send: outbox/message 'sent' and the wa id keyed to this message so its echo dedupes.
 * If the echo was ingested first, that echo row is removed and the key re-pointed at our message.
 */
export async function markSent(db: PoolClient, messageId: string, waMessageId: string): Promise<void> {
  const msgRows = await db.query<{ account_id: string; session_id: string; chat_id: string }>(
    'SELECT account_id, session_id, chat_id FROM messages WHERE id = $1',
    [messageId],
  );
  if (msgRows.rowCount === 0) return;
  const { account_id: accountId, session_id: sessionId, chat_id: chatId } = msgRows.rows[0];

  await db.query("UPDATE outbox SET status = 'sent' WHERE message_id = $1", [messageId]);
  await db.query(
    `UPDATE messages
        SET status = 'sent', wa_message_id = $2, wa_ts = COALESCE(wa_ts, now())
      WHERE id = $1`,
    [messageId, waMessageId],
  );

  // Echo ingested before markSent: point the key at our message and drop the duplicate echo row.
  // The echo may have queued live work whose FK references it; that work is backed off past the
  // window and re-pointed so it will not run against a removed message.
  const key = await db.query<{ message_id: string }>(
    'SELECT message_id FROM message_keys WHERE session_id = $1 AND wa_message_id = $2',
    [sessionId, waMessageId],
  );
  if (key.rowCount === 0) {
    await db.query(
      `INSERT INTO message_keys (session_id, wa_message_id, account_id, message_id)
       VALUES ($1, $2, $3, $4)`,
      [sessionId, waMessageId, accountId, messageId],
    );
  } else {
    const echoId = key.rows[0].message_id;
    if (echoId !== messageId) {
      // Echo ingested before markSent: our message takes over the wa id, the echo's queued work goes and the
      // echo row is dropped. The key FK is deferred, so first point the key at our message (only the unique
      // wa id moves), then remove the echo row; the final FK check sees only our message.
      await db.query(
        'UPDATE messages SET wa_message_id = $2, status = $3 WHERE id = $1',
        [messageId, waMessageId, 'sent'],
      );
      await db.query(
        'UPDATE message_keys SET message_id = $3 WHERE session_id = $1 AND wa_message_id = $2',
        [sessionId, waMessageId, messageId],
      );
      await db.query('DELETE FROM inbox_work WHERE message_id = $1', [echoId]);
      await db.query('DELETE FROM messages WHERE id = $1', [echoId]);
    }
  }

  await appendUiEvent(db, accountId, sessionId, {
    type: 'message.updated', chatId, messageId, status: 'sent',
  });
}

/**
 * Records a failed send. Retries with backoff 5 s * 2^(attempts-1); the 3rd failure fails the message.
 */
export async function markSendFailed(db: PoolClient, messageId: string, error: string, now: Date = new Date()): Promise<'retry' | 'failed'> {
  const lastError = error.slice(0, 500);
  // Lock the outbox row first and only act on a send still in flight ('sending' or 'pending'). A sent or
  // cancelled message must never move back to 'pending', and a missing row changes nothing (plan 4.10, 8.2).
  const cur = await db.query<{ attempts: number; status: string }>(
    'SELECT attempts, status FROM outbox WHERE message_id = $1 FOR UPDATE',
    [messageId],
  );
  const row = cur.rows[0];
  if (!row || (row.status !== 'sending' && row.status !== 'pending')) return 'failed';

  const attempts = row.attempts + 1;
  const failed = attempts >= MAX_SEND_ATTEMPTS;

  if (failed) {
    // The WHERE repeats the status guard so nothing outside the locked row's state can slip through.
    await db.query(
      `UPDATE outbox
          SET attempts = $2, status = 'failed', guard_result = jsonb_build_object('lastError', $3::text)
        WHERE message_id = $1 AND status IN ('sending', 'pending')`,
      [messageId, attempts, lastError],
    );
  } else {
    // Retry after 5 s * 2^(attempts-1).
    const backoffSec = 5 * 2 ** (attempts - 1);
    const retried = await db.query(
      `UPDATE outbox
          SET attempts = $2, status = 'pending', guard_result = jsonb_build_object('lastError', $3::text),
              not_before = $4::timestamptz + make_interval(secs => $5)
        WHERE message_id = $1 AND status IN ('sending', 'pending')`,
      [messageId, attempts, lastError, now, backoffSec],
    );
    if (retried.rowCount === 0) return 'failed';
    return 'retry';
  }

  const msgRows = await db.query<{ account_id: string; session_id: string; chat_id: string }>(
    'SELECT account_id, session_id, chat_id FROM messages WHERE id = $1',
    [messageId],
  );
  await db.query("UPDATE messages SET status = 'failed' WHERE id = $1", [messageId]);
  if (msgRows.rowCount !== 0) {
    const { account_id: accountId, session_id: sessionId, chat_id: chatId } = msgRows.rows[0];
    await appendUiEvent(db, accountId, sessionId, {
      type: 'message.updated', chatId, messageId, status: 'failed',
    });
  }
  return 'failed';
}

/** Cancels a still-pending send (autopilot pace, guard block, human wins); false for anything else. */
export async function cancelSend(db: PoolClient, messageId: string, reason: 'human_wins' | 'agent' | 'guard'): Promise<boolean> {
  const msgRows = await db.query<{ account_id: string; session_id: string; chat_id: string }>(
    'SELECT account_id, session_id, chat_id FROM messages WHERE id = $1',
    [messageId],
  );
  if (msgRows.rowCount === 0) return false;

  const upd = await db.query(
    `UPDATE outbox
        SET status = 'cancelled', guard_result = jsonb_build_object('cancelled', $2::text)
      WHERE message_id = $1 AND status = 'pending'`,
    [messageId, reason],
  );
  if (upd.rowCount === 0) return false;

  const { account_id: accountId, session_id: sessionId, chat_id: chatId } = msgRows.rows[0];
  await db.query("UPDATE messages SET status = 'cancelled' WHERE id = $1", [messageId]);
  await appendUiEvent(db, accountId, sessionId, {
    type: 'message.updated', chatId, messageId, status: 'cancelled',
  });
  return true;
}

/** Human wins: cancels every pending send of a chat and returns their ids. */
export async function cancelPendingForChat(db: PoolClient, chatId: string, reason: 'human_wins' | 'agent' | 'guard'): Promise<string[]> {
  const rows = await db.query<{ message_id: string }>(
    `SELECT o.message_id
       FROM outbox o
       JOIN messages m ON m.id = o.message_id
      WHERE m.chat_id = $1 AND o.status = 'pending'
      ORDER BY o.not_before, o.created_at`,
    [chatId],
  );
  const cancelled: string[] = [];
  for (const row of rows.rows) {
    if (await cancelSend(db, row.message_id, reason)) cancelled.push(row.message_id);
  }
  return cancelled;
}
