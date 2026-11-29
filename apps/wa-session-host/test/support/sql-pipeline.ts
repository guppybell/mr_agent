// Plain-SQL stand-in for S2's database pipeline functions (see test/sql-pipeline.test.ts for the
// contract and plan 8.2 for the semantics). Uses only the 001_core tables. Every call receives a
// PoolClient already inside withTenant(...), so RLS applies and account_id is always written.
import type { PoolClient } from 'pg';
import type { IngestInput, IngestResult, EnqueueSendInput, OutboxItem, UiEvent } from '@mr-agent/shared';
import type { PipelineFns } from '../../src/pipeline-port';

interface ChatRow { id: string; privacy: string; next_seq: string }

/** Dates are sent as ISO strings so Postgres parses them explicitly (no driver/Date ambiguity). */
const iso = (d: Date): string => d.toISOString();

/** Epoch milliseconds: exact for boundary comparisons built in SQL with to_timestamp(). */
const unixMs = (d: Date): number => d.getTime();

/** Reads one column as a number (bigint comes back from pg as a string). */
const num = (v: unknown): number => Number(v ?? 0);

export const sqlPipeline: PipelineFns = {
  async ingestMessage(db: PoolClient, accountId: string, i: IngestInput): Promise<IngestResult> {
    const found = await db.query<ChatRow>(
      'SELECT id, privacy, next_seq FROM chats WHERE session_id = $1 AND jid = $2',
      [i.sessionId, i.chatJid],
    );
    const existing = found.rows[0];
    // Private chats store nothing; a chat that does not exist yet is created only after the key claim.
    if (existing && existing.privacy === 'private') return { status: 'dropped_private' };

    // message_keys.message_id is deferred: pick the id first, claim the key, then write the message row.
    const uuid = (await db.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0].id;
    const claim = await db.query<{ message_id: string }>(
      `INSERT INTO message_keys (session_id, wa_message_id, account_id, message_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING
       RETURNING message_id`,
      [i.sessionId, i.waMessageId, accountId, uuid],
    );
    if (!claim.rowCount) {
      const dup = await db.query<{ message_id: string }>(
        'SELECT message_id FROM message_keys WHERE session_id = $1 AND wa_message_id = $2',
        [i.sessionId, i.waMessageId],
      );
      return { status: 'duplicate', messageId: dup.rows[0].message_id };
    }

    // Live messages take the chat's processing order; history rows stay unordered and get no work.
    let chatId: string;
    let seq: number | null = null;
    if (existing) {
      chatId = existing.id;
      if (i.source === 'live') {
        seq = num(existing.next_seq);
        await db.query('UPDATE chats SET next_seq = next_seq + 1 WHERE id = $1', [chatId]);
      }
    } else {
      const created = await db.query<{ id: string; next_seq: string }>(
        `INSERT INTO chats (account_id, session_id, jid, kind, next_seq)
         VALUES ($1, $2, $3, $4, 2)
         RETURNING id, next_seq`,
        [accountId, i.sessionId, i.chatJid, i.chatKind],
      );
      chatId = created.rows[0].id;
      if (i.source === 'live') seq = num(created.rows[0].next_seq) - 1;
    }

    await db.query(
      `INSERT INTO messages (id, account_id, session_id, chat_id, wa_message_id, seq, sender_jid, from_me,
         sent_by_us, source, type, text, wa_ts, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10, $11, $12, 'received')`,
      [uuid, accountId, i.sessionId, chatId, i.waMessageId, seq, i.senderJid, i.fromMe, i.source, i.type,
        i.text, iso(i.waTs)],
    );

    if (i.source === 'live') {
      await db.query(
        `INSERT INTO inbox_work (message_id, account_id, chat_id, seq, status)
         VALUES ($1, $2, $3, $4, 'pending')`,
        [uuid, accountId, chatId, seq],
      );
      if (!i.fromMe) {
        // Inbound activity for pacing (4.11): never move the marker backwards.
        await db.query(
          'UPDATE chats SET last_inbound_at = greatest(coalesce(last_inbound_at, $2::timestamptz), $2::timestamptz) WHERE id = $1',
          [chatId, iso(i.waTs)],
        );
        await db.query(
          'UPDATE wa_sessions SET last_inbound_at = greatest(coalesce(last_inbound_at, $2::timestamptz), $2::timestamptz) WHERE id = $1',
          [i.sessionId, iso(i.waTs)],
        );
      }
    }
    return { status: 'inserted', messageId: uuid, chatId, seq };
  },

  async enqueueSend(db: PoolClient, accountId: string, i: EnqueueSendInput) {
    const chat = await db.query<{ id: string; session_id: string }>(
      'SELECT id, session_id FROM chats WHERE id = $1',
      [i.chatId],
    );
    if (!chat.rowCount) throw new Error('te-chat-not-found');
    const sessionId = chat.rows[0].session_id;

    // The outbox idempotency key is the gate: the same key again means nothing new is written.
    const prior = await db.query<{ message_id: string }>(
      'SELECT message_id FROM outbox WHERE account_id = $1 AND idempotency_key = $2',
      [accountId, i.idempotencyKey],
    );
    if (prior.rowCount) return { messageId: prior.rows[0].message_id, created: false };

    // The outbox row references the message, so the message row is written first.
    const messageId = (await db.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0].id;
    await db.query(
      `INSERT INTO messages (id, account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status)
       VALUES ($1, $2, $3, $4, true, true, 'outbox', 'text', $5, 'queued')`,
      [messageId, accountId, sessionId, i.chatId, i.text],
    );
    // guard_result keeps the quote target and the sender role (ids and a role only, never message text).
    await db.query(
      `INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, status, not_before, guard_result)
       VALUES ($1, $2, $3, $4, 'pending', coalesce($5::timestamptz, now()), $6::jsonb)`,
      [messageId, accountId, sessionId, i.idempotencyKey, i.notBefore ? iso(i.notBefore) : null,
        JSON.stringify({ quotedId: i.quotedId ?? null, by: i.by })],
    );
    return { messageId, created: true };
  },

  async claimOutbox(db: PoolClient, sessionId: string, now: Date = new Date()): Promise<OutboxItem | null> {
    // The oldest pending send that is due; the row lock (SKIP LOCKED) keeps two workers apart. The
    // due check is built from epoch milliseconds so it is exact at the boundary.
    const due = await db.query<{
      message_id: string; chat_id: string; jid: string; kind: 'dm' | 'group'; text: string | null;
      guard_result: { quotedId?: string | null; by?: 'agent' | 'autopilot' } | null;
    }>(
      `SELECT o.message_id, o.guard_result, m.chat_id, m.text, c.jid, c.kind
         FROM outbox o
         JOIN messages m ON m.id = o.message_id
         JOIN chats c ON c.id = m.chat_id
        WHERE o.session_id = $1 AND o.status = 'pending'
          AND o.not_before <= to_timestamp($2::double precision / 1000)
        ORDER BY o.not_before, o.created_at
        LIMIT 1
        FOR UPDATE OF o SKIP LOCKED`,
      [sessionId, unixMs(now)],
    );
    const row = due.rows[0];
    if (!row) return null;
    const claimed = await db.query<{ attempts: number }>(
      `UPDATE outbox SET status = 'sending', attempts = attempts + 1 WHERE message_id = $1 RETURNING attempts`,
      [row.message_id],
    );
    return {
      messageId: row.message_id,
      chatId: row.chat_id,
      chatJid: row.jid,
      chatKind: row.kind,
      text: row.text ?? '',
      quotedId: row.guard_result?.quotedId ?? null,
      attempts: claimed.rows[0].attempts,
      by: row.guard_result?.by ?? 'agent',
    };
  },

  async markSent(db: PoolClient, messageId: string, waMessageId: string): Promise<void> {
    const m = await db.query<{ account_id: string; session_id: string }>(
      'UPDATE messages SET wa_message_id = $2, status = $3 WHERE id = $1 RETURNING account_id, session_id',
      [messageId, waMessageId, 'sent'],
    );
    if (!m.rowCount) throw new Error('te-message-not-found');
    await db.query(`UPDATE outbox SET status = 'sent' WHERE message_id = $1`, [messageId]);
    // Recording the key makes the outgoing echo a duplicate (8.2 step 3).
    await db.query(
      `INSERT INTO message_keys (session_id, wa_message_id, account_id, message_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [m.rows[0].session_id, waMessageId, m.rows[0].account_id, messageId],
    );
  },

  async markSendFailed(db: PoolClient, messageId: string, error: string, now: Date = new Date()): Promise<'retry' | 'failed'> {
    // attempts counts the claims so far (the claim is the only place it increments). The third
    // failure is final; before that, back off not_before = now + 30 s * attempts on the caller's clock.
    const o = await db.query<{ attempts: number }>(
      'SELECT attempts FROM outbox WHERE message_id = $1',
      [messageId],
    );
    if (!o.rowCount) throw new Error('te-outbox-not-found');
    const attempts = o.rows[0].attempts;
    if (attempts >= 3) {
      await db.query(`UPDATE outbox SET status = 'failed' WHERE message_id = $1`, [messageId]);
      await db.query(`UPDATE messages SET status = 'failed' WHERE id = $1`, [messageId]);
      return 'failed';
    }
    await db.query(
      `UPDATE outbox
          SET status = 'pending',
              not_before = to_timestamp($2::double precision / 1000) + ($3::int * interval '30 seconds')
        WHERE message_id = $1`,
      [messageId, unixMs(now), attempts],
    );
    return 'retry';
  },

  async cancelSend(db: PoolClient, messageId: string, reason: 'human_wins' | 'agent' | 'guard'): Promise<boolean> {
    // Only while the send is still pending or in flight; the reason is recorded, never message text.
    const cancelled = await db.query(
      `UPDATE outbox SET status = 'cancelled',
              guard_result = coalesce(guard_result, '{}'::jsonb) || jsonb_build_object('cancelledBy', $2::text)
        WHERE message_id = $1 AND status IN ('pending', 'sending')`,
      [messageId, reason],
    );
    if (!cancelled.rowCount) return false;
    await db.query(`UPDATE messages SET status = 'cancelled' WHERE id = $1`, [messageId]);
    return true;
  },

  async appendUiEvent(db: PoolClient, accountId: string, sessionId: string, e: UiEvent): Promise<number> {
    // Live-update cursor, one counter per agent number (8.4).
    const s = await db.query<{ seq: string }>(
      'SELECT next_ui_seq AS seq FROM wa_sessions WHERE id = $1',
      [sessionId],
    );
    const seq = num(s.rows[0].seq);
    await db.query('UPDATE wa_sessions SET next_ui_seq = next_ui_seq + 1 WHERE id = $1', [sessionId]);
    await db.query(
      `INSERT INTO ui_events (session_id, seq, account_id, type, payload_ref) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [sessionId, seq, accountId, e.type, JSON.stringify(e)],
    );
    return seq;
  },
};
