// Dead-letter replay (plan 8.2 step 8): the agent sees a count, and the ops screen or CLI can put dead
// rows back in the queue with a fresh attempt count and their original seq. Ids and counts only.
import type { Pool } from 'pg';
import { withTenant } from '@mr-agent/db';
import { replayDeadLetter } from '../../../packages/db/src/inbox';

export interface DeadLetterRow {
  messageId: string;
  chatId: string;
  attempts: number;
  deadAt: string;
}

/** Dead lettered rows for one account (or one of its messages); nothing but ids, attempts and time. */
export async function listDeadLetters(pool: Pool, accountId: string): Promise<DeadLetterRow[]> {
  return withTenant(pool, accountId, async db => {
    const r = await db.query<{ message_id: string; chat_id: string; attempts: number; dead_at: Date }>(
      'SELECT message_id, chat_id, attempts, dead_at FROM inbox_dead_letters ORDER BY dead_at, message_id');
    return r.rows.map(row => ({
      messageId: row.message_id, chatId: row.chat_id, attempts: row.attempts,
      deadAt: new Date(row.dead_at).toISOString(),
    }));
  });
}

export interface ReplaySummary {
  listed: number;
  replayed: string[];
  skipped: string[];
}

/**
 * Puts every dead letter of the account (or the one message) back in the queue through replayDeadLetter,
 * which keeps the original seq and resets attempts to 0. A row that is not dead is reported as skipped.
 */
export async function replayAll(pool: Pool, accountId: string, messageId?: string): Promise<ReplaySummary> {
  return withTenant(pool, accountId, async db => {
    const r = messageId
      ? await db.query<{ message_id: string }>(
        'SELECT message_id FROM inbox_dead_letters WHERE message_id = $1 ORDER BY dead_at', [messageId])
      : await db.query<{ message_id: string }>('SELECT message_id FROM inbox_dead_letters ORDER BY dead_at, message_id');
    const summary: ReplaySummary = { listed: r.rows.length, replayed: [], skipped: [] };
    for (const row of r.rows) {
      const ok = await replayDeadLetter(db, row.message_id);
      (ok ? summary.replayed : summary.skipped).push(row.message_id);
    }
    return summary;
  });
}
