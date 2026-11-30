// Lead-written (S7). Where the soak and chaos harnesses store messages, and how they read them back.
//
// Until the Pipeline session's `ingestMessage` is merged into @mr-agent/db, `localIngest` stands in for it,
// following the documented pattern exactly (plan 8.2 steps 3-4, contract packages/shared/src/pipeline.ts):
// one transaction under withTenant: claim (session_id, wa_message_id) in message_keys with ON CONFLICT DO NOTHING,
// and only if that key is new, raise the chat's next_seq (live only) and write the message + inbox_work row.
// `pickIngest()` uses the real function automatically once @mr-agent/db exports it, so the same harness then
// tests the real pipeline. No message text is stored (the harness never has any), nothing is logged.
import type { Pool, PoolClient } from 'pg';
import * as dbmod from '@mr-agent/db';
import type { IngestInput, IngestResult } from '@mr-agent/shared';
import type { StoredRecord } from './ledger';

const { withTenant } = dbmod;

export type IngestFn = (db: PoolClient, accountId: string, i: IngestInput) => Promise<IngestResult>;

export async function localIngest(db: PoolClient, accountId: string, i: IngestInput): Promise<IngestResult> {
  const chat = await db.query<{ id: string; privacy: string }>(
    `INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, $4)
     ON CONFLICT (session_id, jid) DO UPDATE SET jid = EXCLUDED.jid RETURNING id, privacy`,
    [accountId, i.sessionId, i.chatJid, i.chatKind]);
  if (chat.rows[0].privacy === 'private') return { status: 'dropped_private' };
  const chatId = chat.rows[0].id;
  const key = await db.query<{ message_id: string }>(
    `INSERT INTO message_keys (session_id, wa_message_id, account_id, message_id) VALUES ($1, $2, $3, gen_random_uuid())
     ON CONFLICT DO NOTHING RETURNING message_id`, [i.sessionId, i.waMessageId, accountId]);
  if (key.rowCount === 0) {
    const ex = await db.query<{ message_id: string }>('SELECT message_id FROM message_keys WHERE session_id = $1 AND wa_message_id = $2',
      [i.sessionId, i.waMessageId]);
    return { status: 'duplicate', messageId: ex.rows[0].message_id };
  }
  const messageId = key.rows[0].message_id;
  let seq: number | null = null;
  if (i.source === 'live') {
    const s = await db.query<{ seq: string }>('UPDATE chats SET next_seq = next_seq + 1, last_inbound_at = now() WHERE id = $1 RETURNING next_seq - 1 AS seq', [chatId]);
    seq = Number(s.rows[0].seq);
  }
  await db.query(
    `INSERT INTO messages (id, account_id, session_id, chat_id, wa_message_id, seq, sender_jid, from_me, source, type, text, wa_ts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [messageId, accountId, i.sessionId, chatId, i.waMessageId, seq, i.senderJid, i.fromMe, i.source, i.type, i.text, i.waTs]);
  if (seq !== null) {
    await db.query('INSERT INTO inbox_work (message_id, account_id, chat_id, seq) VALUES ($1, $2, $3, $4)', [messageId, accountId, chatId, seq]);
  }
  return { status: 'inserted', messageId, chatId, seq };
}

/** The real pipeline function when it exists, else the local stand-in. */
export function pickIngest(): { fn: IngestFn; which: 'pipeline' | 'local' } {
  const real = (dbmod as Record<string, unknown>).ingestMessage;
  return typeof real === 'function' ? { fn: real as IngestFn, which: 'pipeline' } : { fn: localIngest, which: 'local' };
}

export async function ingestOnce(pool: Pool, accountId: string, i: IngestInput, fn: IngestFn = pickIngest().fn): Promise<IngestResult> {
  return withTenant(pool, accountId, db => fn(db, accountId, i));
}

/** Every stored message row of a session, for the ledger. chatKey = chat jid. */
export async function readStored(pool: Pool, accountId: string, sessionId: string): Promise<StoredRecord[]> {
  const r = await withTenant(pool, accountId, db => db.query<{ jid: string; wa_message_id: string; seq: string | null; created_at: Date }>(
    `SELECT c.jid, m.wa_message_id, m.seq, m.created_at FROM messages m JOIN chats c ON c.id = m.chat_id
     WHERE m.session_id = $1 AND m.wa_message_id IS NOT NULL`, [sessionId]));
  return r.rows.map(x => ({ chatKey: x.jid, waId: x.wa_message_id, seq: x.seq === null ? null : Number(x.seq), storedAtMs: x.created_at.getTime() }));
}
