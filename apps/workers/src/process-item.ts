// One claimed inbox work item (plan 8.2 steps 6-7, workers claim loop). The caller runs this inside
// withTenant(pool, accountId, ...): no BEGIN/COMMIT here. It does NOT call completeWork and does NOT
// enqueue: the caller commits first and only then adds the returned side jobs to BullMQ (plan 8.2
// step 7: side jobs after the database commit). Never logs anything (CONTRACTS rule 7): ids only.
import type { PoolClient } from 'pg';
import { QUEUES } from '@mr-agent/shared';
import type { WorkItem } from '@mr-agent/shared';
import { cancelPendingForChat } from '../../../packages/db/src/outbox';

/** A side job for the caller to enqueue once its transaction has committed. */
export interface SideJob {
  queue: string;
  data: object;
  jobId: string;
}

/** How long a message typed on the phone pauses the chat's autopilot (the "human wins" rule, 4.10). */
export const AUTOPILOT_PAUSE_MS = 2 * 60 * 60 * 1000;

/** Types that carry a downloadable payload (NormalizedType in packages/core; plan 4.8). */
const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker']);

/**
 * Decides the side jobs one work item produces (plan 8.2 step 7):
 * - inbound message in a watched, normal-privacy chat -> draft (skipDrafts = back-pressure pause);
 *   ai_off, private or unwatched chats get none;
 * - media types in dm chats whose privacy is not private -> media download (group media is only
 *   downloaded when opened, 4.8);
 * - a message from me that we did not send (typed on the phone) = human wins: every pending send of
 *   the chat is cancelled and its autopilot is paused for two hours.
 */
export async function processItem(
  db: PoolClient,
  accountId: string,
  item: WorkItem,
  opts: { skipDrafts: boolean; now: Date },
): Promise<SideJob[]> {
  // The message and its chat: flags and types only, never the text.
  const rows = await db.query<{
    session_id: string; chat_id: string; type: string; from_me: boolean; sent_by_us: boolean;
    chat_kind: string; privacy: string; watched: boolean;
  }>(
    `SELECT m.session_id, m.chat_id, m.type, m.from_me, m.sent_by_us,
            c.kind AS chat_kind, c.privacy, c.watched
       FROM messages m
       JOIN chats c ON c.id = m.chat_id
      WHERE m.id = $1`,
    [item.messageId],
  );
  if (!rows.rowCount) return [];
  const m = rows.rows[0];

  // Human wins (4.10): the human answered on the phone, so nothing queued for this chat may go out
  // any more and the autopilot stands down for two hours.
  if (m.from_me && !m.sent_by_us) {
    await cancelPendingForChat(db, m.chat_id, 'human_wins');
    await db.query(
      'UPDATE chats SET autopilot_paused_until = $2 WHERE id = $1',
      [m.chat_id, new Date(opts.now.getTime() + AUTOPILOT_PAUSE_MS)],
    );
  }

  const jobs: SideJob[] = [];

  // Draft: inbound only, watched chats only, never ai_off or private, and not while the account is
  // catching up (back-pressure, 8.2 step 9).
  if (!m.from_me && !opts.skipDrafts && m.privacy === 'normal' && m.watched) {
    jobs.push({
      queue: QUEUES.draft,
      data: { accountId, chatId: m.chat_id, messageId: item.messageId },
      jobId: `draft-${item.messageId}`,
    });
  }

  // Media: live dm media is downloaded as soon as it arrives (4.8). ai_off only silences the AI, so
  // media is still fetched there; private chats store nothing at all.
  if (m.chat_kind === 'dm' && m.privacy !== 'private' && MEDIA_TYPES.has(m.type)) {
    jobs.push({
      queue: QUEUES.mediaDownload,
      data: { accountId, sessionId: m.session_id, messageId: item.messageId },
      jobId: `media-${item.messageId}`,
    });
  }

  return jobs;
}