// Reads/updates S3's `drafts` table (columns as in S3's 300_brain.sql, seen 2026-11-29).
import type { PoolClient } from 'pg';
import type { DraftView } from '@mr-agent/shared';
import type { DraftRow, DraftStore } from './deps';

interface Row { id: string; chat_id: string; message_id: string | null; text: string | null; gate_result: { passed?: boolean; reasons?: string[] } | null; created_at: Date; verdict: string }

const view = (r: Row): DraftRow => ({
  id: r.id, chatId: r.chat_id, messageId: r.message_id, text: r.text,
  gate: { passed: Boolean(r.gate_result?.passed), reasons: r.gate_result?.reasons ?? [] },
  createdAt: r.created_at.toISOString(), verdict: r.verdict as DraftView['verdict'],
});

export class SqlDraftStore implements DraftStore {
  async listForChat(db: PoolClient, chatId: string): Promise<DraftView[]> {
    const r = await db.query<Row>(
      `SELECT id, chat_id, message_id, text, gate_result, created_at, verdict FROM drafts
       WHERE chat_id = $1 AND verdict IN ('pending', 'held') AND text IS NOT NULL ORDER BY created_at DESC LIMIT 20`, [chatId]);
    return r.rows.map(row => { const { messageId: _m, ...v } = view(row); return v; });
  }
  async get(db: PoolClient, draftId: string): Promise<DraftRow | null> {
    const r = await db.query<Row>('SELECT id, chat_id, message_id, text, gate_result, created_at, verdict FROM drafts WHERE id = $1 FOR UPDATE', [draftId]);
    return r.rows[0] ? view(r.rows[0]) : null;
  }
  async setVerdict(db: PoolClient, draftId: string, verdict: DraftView['verdict'], sentMessageId?: string): Promise<void> {
    await db.query('UPDATE drafts SET verdict = $2, decided_at = now(), sent_message_id = coalesce($3, sent_message_id) WHERE id = $1',
      [draftId, verdict, sentMessageId ?? null]);
  }
}
