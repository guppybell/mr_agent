// Deletions, edits, disappearing messages and view-once (plan 4.16). What a client or the agent removes
// in WhatsApp is removed in Mr. Agent too.
// - revoke: the message text and media pointer are deleted, a 'deleted' marker row is kept (status
//   'deleted', text null) so the chat's order and seq stay intact; drafts built on it are cancelled.
// - edit: the stored text is replaced, messages.edited = true; drafts built on the old text go stale.
// - disappearing messages: wa_chat_timers holds the chat's timer; every stored message of that chat gets
//   message_expiry = whatsapp time + timer, and the expiry sweeper deletes them once due.
// - view-once: never stored (the ingest path drops the content; a view-once flag adds no expiry row).
// Every function takes a PoolClient already inside withTenant(pool, accountId) (RLS applies). Ids are
// passed in and returned; message text never leaves applyEdit.
import type { PoolClient } from 'pg';
import type { UiEvent } from '@mr-agent/shared';

/** How drafts are marked stale (plan 4.16: "a draft based on the old text is marked out of date"). */
export interface DraftInvalidator {
  /** Called with the message the draft was built on; the owner marks the drafts stale. */
  invalidate?(db: PoolClient, accountId: string, sessionId: string, messageId: string): Promise<void>;
}

export interface LifecycleCtx {
  db: PoolClient;
  accountId: string;
  sessionId: string;
}

const iso = (d: Date): string => d.toISOString();

/** Cancels queued drafts built on this message; failures are not fatal to the privacy action. */
async function cancelDrafts(c: LifecycleCtx, messageId: string, hook: DraftInvalidator | undefined): Promise<void> {
  try {
    await c.db.query(
      `UPDATE messages SET status = 'cancelled'
       WHERE session_id = $1 AND id = $2 AND status = 'queued'`, [c.sessionId, messageId]);
  } catch {
    // The marker row never blocks the privacy action.
  }
  if (hook?.invalidate) await hook.invalidate(c.db, c.accountId, c.sessionId, messageId);
}

export interface RevokeResult {
  /** true when a stored message was found and cleared. */
  revoked: boolean;
  messageId: string | null;
  chatId: string | null;
  mediaDeleted: boolean;
}

/**
 * Delete for everyone (plan 4.16): clears the text, deletes the media object (when a store is given),
 * marks the row 'deleted' and revokes the raw copy. Cancels drafts built on the message.
 */
export async function applyRevoke(
  c: LifecycleCtx,
  waMessageId: string,
  opts: { media?: (db: PoolClient, s3Key: string) => Promise<void>; drafts?: DraftInvalidator } = {},
): Promise<RevokeResult> {
  const r = await c.db.query<{ id: string; chat_id: string; s3_key: string | null }>(
    `SELECT m.id, m.chat_id, mo.s3_key
       FROM messages m LEFT JOIN media_objects mo ON mo.message_id = m.id
      WHERE m.session_id = $1 AND m.wa_message_id = $2
      ORDER BY m.created_at DESC LIMIT 1`,
    [c.sessionId, waMessageId]);
  const row = r.rows[0];
  // A missing row is still a revoke: the raw copy and any key must go too.
  let mediaDeleted = false;
  if (row?.s3_key) {
    await opts.media?.(c.db, row.s3_key);
    await c.db.query('DELETE FROM media_objects WHERE message_id = $1', [row.id]);
    mediaDeleted = true;
  }
  const upd = await c.db.query<{ id: string; chat_id: string }>(
    `UPDATE messages SET text = NULL, status = 'deleted'
      WHERE session_id = $1 AND wa_message_id = $2
      RETURNING id, chat_id`,
    [c.sessionId, waMessageId]);
  // The raw proto is the client's message: it goes with the revoke (plan 4.16).
  await c.db.query('DELETE FROM wa_raw_messages WHERE session_id = $1 AND wa_message_id = $2', [c.sessionId, waMessageId]);

  const cleared = upd.rows[0] ?? row;
  if (!cleared) return { revoked: false, messageId: null, chatId: null, mediaDeleted: false };
  if (upd.rows[0]) await cancelDrafts(c, cleared.id, opts.drafts);
  return { revoked: true, messageId: cleared.id, chatId: cleared.chat_id, mediaDeleted };
}

export interface EditResult {
  edited: boolean;
  messageId: string | null;
  chatId: string | null;
}

/**
 * Edit (plan 4.16): replaces the stored text, keeps messages.edited = true, and marks drafts built on
 * the old text out of date.
 */
export async function applyEdit(
  c: LifecycleCtx,
  waMessageId: string,
  newText: string | null,
  opts: { drafts?: DraftInvalidator } = {},
): Promise<EditResult> {
  const r = await c.db.query<{ id: string; chat_id: string }>(
    `UPDATE messages SET text = $3, edited = true
      WHERE session_id = $1 AND wa_message_id = $2 AND status <> 'deleted'
      RETURNING id, chat_id`,
    [c.sessionId, waMessageId, newText]);
  const row = r.rows[0];
  if (!row) return { edited: false, messageId: null, chatId: null };
  if (opts.drafts?.invalidate) await opts.drafts.invalidate(c.db, c.accountId, c.sessionId, row.id);
  return { edited: true, messageId: row.id, chatId: row.chat_id };
}

/**
 * Sets the chat's disappearing-messages timer (plan 4.16). 0 turns it off: the timer row and every
 * pending expiry of the chat go. A new timer applies to the chat's stored messages from their WhatsApp
 * time. Returns the number of messages now carrying an expiry.
 */
export async function setChatTimer(c: LifecycleCtx, chatId: string, ephemeralSec: number): Promise<number> {
  if (ephemeralSec <= 0) {
    await c.db.query('DELETE FROM wa_chat_timers WHERE chat_id = $1', [chatId]);
    await c.db.query('DELETE FROM message_expiry WHERE account_id = $1 AND message_id IN (SELECT id FROM messages WHERE chat_id = $2)', [c.accountId, chatId]);
    return 0;
  }
  await c.db.query(
    `INSERT INTO wa_chat_timers (chat_id, account_id, ephemeral_sec, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (chat_id) DO UPDATE SET ephemeral_sec = EXCLUDED.ephemeral_sec, updated_at = now()`,
    [chatId, c.accountId, ephemeralSec]);
  const r = await c.db.query(
    `INSERT INTO message_expiry (message_id, account_id, expires_at)
     SELECT id, $2::uuid, to_timestamp(COALESCE(extract(epoch FROM wa_ts), extract(epoch FROM created_at)) + $3::int)
       FROM messages WHERE chat_id = $1 AND status <> 'deleted'
     ON CONFLICT (message_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [chatId, c.accountId, ephemeralSec]);
  return r.rowCount ?? 0;
}

/** The chat's timer in seconds, or null when none is set. */
export async function getChatTimer(c: Pick<LifecycleCtx, 'db'>, chatId: string): Promise<number | null> {
  const r = await c.db.query<{ ephemeral_sec: number }>(
    'SELECT ephemeral_sec FROM wa_chat_timers WHERE chat_id = $1', [chatId]);
  return r.rows[0]?.ephemeral_sec ?? null;
}

/**
 * Gives a freshly stored message its expiry from the chat's timer: WhatsApp time + timer. Without a
 * timer, any expiry row left on the id is removed.
 */
export async function scheduleExpiry(c: LifecycleCtx, chatId: string, messageId: string, waTs: Date): Promise<Date | null> {
  const sec = await getChatTimer(c, chatId);
  if (!sec || sec <= 0) {
    await c.db.query('DELETE FROM message_expiry WHERE message_id = $1', [messageId]);
    return null;
  }
  const at = new Date(waTs.getTime() + sec * 1000);
  await c.db.query(
    `INSERT INTO message_expiry (message_id, account_id, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (message_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [messageId, c.accountId, iso(at)]);
  return at;
}

export interface ExpirySweep {
  accounts: number;
  messages: number;
  chats: string[];
}

/**
 * The expiry sweeper (plan 4.16, 100_connector.sql accounts_with_expired_messages): asks which accounts
 * have messages due, then inside withTenant calls that account's dues(), which deletes the media objects,
 * message rows (their keys, work, expiry rows and raw copies cascade) and returns the affected chat ids.
 */
export async function sweepExpired(
  tenant: (accountId: string) => <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>,
  listAccounts: () => Promise<string[]>,
  opts: { now?: Date; media?: (db: PoolClient, s3Key: string) => Promise<void> } = {},
): Promise<ExpirySweep> {
  const now = opts.now ?? new Date();
  const accounts = await listAccounts();
  const out: ExpirySweep = { accounts: accounts.length, messages: 0, chats: [] };
  for (const accountId of accounts) {
    const one = await tenant(accountId)(async db => {
      // Media first, while the pointer rows still exist.
      const media = await db.query<{ s3_key: string }>(
        `SELECT mo.s3_key FROM media_objects mo JOIN message_expiry e ON e.message_id = mo.message_id
          WHERE e.expires_at <= $1`, [iso(now)]);
      if (opts.media) for (const m of media.rows) await opts.media(db, m.s3_key);
      await db.query('DELETE FROM media_objects WHERE message_id IN (SELECT message_id FROM message_expiry WHERE expires_at <= $1)', [iso(now)]);
      await db.query(
        `DELETE FROM wa_raw_messages WHERE wa_message_id IN (
           SELECT m.wa_message_id FROM messages m JOIN message_expiry e ON e.message_id = m.id
            WHERE e.expires_at <= $1 AND m.wa_message_id IS NOT NULL)`, [iso(now)]);
      const del = await db.query<{ chat_id: string }>(
        `DELETE FROM messages WHERE id IN (SELECT message_id FROM message_expiry WHERE expires_at <= $1)
         RETURNING chat_id`, [iso(now)]);
      return del.rows.map(x => x.chat_id);
    });
    out.messages += one.length;
    for (const chatId of one) if (!out.chats.includes(chatId)) out.chats.push(chatId);
  }
  return out;
}

/**
 * Lifecycle events reach the screens as ids only: 'message.updated' for a revoke or edit (status
 * 'deleted' or 'edited'), and 'chat.updated' for a chat whose expired messages left.
 */
export function lifecycleEvent(kind: 'revoked' | 'edited', chatId: string, messageId: string): UiEvent {
  return kind === 'revoked'
    ? { type: 'message.updated', chatId, messageId, status: 'deleted' }
    : { type: 'message.updated', chatId, messageId, status: 'edited' };
}
