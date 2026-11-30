// Chat settings routes (per-chat autopilot and privacy settings): registered by chatRoutes.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { ApiDeps } from '../deps';
import { HttpError, tenant } from '../app';
import { authOf } from '../auth/plugin';
import { appendUiEvent } from '../../../../packages/db/src/ui-events';
import { cancelSend, cancelPendingForChat } from '../../../../packages/db/src/outbox';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Plan 4.6: a group with more than this many members needs a second confirmation for autopilot.
const LARGE_GROUP = 100;

interface SettingsBody {
  replyMode?: 'approve' | 'autopilot';
  privacy?: 'normal' | 'private' | 'ai_off';
  watched?: boolean;
  largeGroupConfirmed?: boolean;
}

interface ChatRow {
  id: string; session_id: string; jid: string; kind: string; privacy: string; watched: boolean; reply_mode: string;
}

/** A uuid from the path, or a 400. Anything valid but unknown becomes a 404 further down. */
function idParam(req: FastifyRequest): string {
  const id = (req.params as { id?: unknown }).id;
  if (typeof id !== 'string' || !UUID.test(id)) throw new HttpError(400, 'invalid_request', 'id must be a uuid');
  return id;
}

async function audit(db: PoolClient, accountId: string, userId: string, action: string, detail: Record<string, unknown>) {
  await db.query('INSERT INTO audit_log (account_id, actor, action, detail) VALUES ($1, $2, $3, $4::jsonb)',
    [accountId, `user:${userId}`, action, JSON.stringify(detail)]);
}

/**
 * Member count of a group chat from `group_members` (owned by S1, so the table may not exist yet). The
 * existence check runs through to_regclass and the column name through information_schema, so a missing
 * table or column is "unknown size" instead of an error. RLS keeps the count inside the tenant.
 * null means the size is unknown.
 */
async function memberCount(db: PoolClient, sessionId: string, jid: string): Promise<number | null> {
  const reg = await db.query<{ t: string | null }>("SELECT to_regclass('public.group_members')::text AS t");
  if ((reg.rows[0]?.t ?? null) === null) return null;
  // The table may not be readable by app_user yet (not migrated, or no grant): that is unknown size too.
  const allowed = await db.query<{ c: boolean }>('SELECT has_table_privilege($1, \'SELECT\') AS c', ['public.group_members']);
  if (allowed.rows[0]?.c !== true) return null;
  const cols = await db.query<{ c: string }>(
    `SELECT column_name AS c FROM information_schema.columns
      WHERE table_name = 'group_members' AND column_name IN ('group_jid', 'jid')`);
  const jidCol = cols.rows.some(r => r.c === 'group_jid') ? 'group_jid' : 'jid';
  const r = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM group_members WHERE session_id = $1 AND ${jidCol} = $2`, [sessionId, jid]);
  return r.rows[0] ? Number(r.rows[0].n) : null;
}

/** Pending autopilot sends only (send_details.sent_by = 'autopilot'); the agent's approved sends stay. */
async function cancelAutopilot(db: PoolClient, chatId: string): Promise<number> {
  const rows = await db.query<{ message_id: string }>(
    `SELECT o.message_id
       FROM outbox o
       JOIN messages m ON m.id = o.message_id
       JOIN send_details d ON d.message_id = o.message_id
      WHERE m.chat_id = $1 AND o.status = 'pending' AND d.sent_by = 'autopilot'
      ORDER BY o.not_before, o.created_at`, [chatId]);
  let cancelled = 0;
  for (const row of rows.rows) if (await cancelSend(db, row.message_id, 'guard')) cancelled++;
  return cancelled;
}

export function chatSettingsRoutes(deps: ApiDeps) {
  return async (app: FastifyInstance) => {
    // PATCH /v1/chats/:id: reply mode, privacy, watched and the large-group confirmation (plan 4.6, 4.13, 8.2).
    const schema = {
      body: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: {
          replyMode: { type: 'string', enum: ['approve', 'autopilot'] },
          privacy: { type: 'string', enum: ['normal', 'private', 'ai_off'] },
          watched: { type: 'boolean' },
          largeGroupConfirmed: { type: 'boolean' },
        },
      },
    };

    app.patch('/v1/chats/:id', { schema }, async req => {
      const id = idParam(req);
      const { accountId, userId } = authOf(req);
      const body = req.body as SettingsBody;

      return tenant(deps, req, async db => {
        // The chat must be ours (RLS); anything else answers 404. The row lock serialises two edits.
        const c = await db.query<ChatRow>(
          'SELECT id, session_id, jid, kind, privacy, watched, reply_mode FROM chats WHERE id = $1 FOR UPDATE', [id]);
        if (c.rowCount === 0) throw new HttpError(404, 'not_found', 'chat not found');
        const chat = c.rows[0];

        const privacy = body.privacy ?? chat.privacy;
        const watched = body.watched ?? chat.watched;
        let replyMode = body.replyMode ?? chat.reply_mode;
        let deleted = 0;
        let cancelled = 0;

        // Large groups (plan 4.6): autopilot in a group of over 100 members, or of unknown size, needs the
        // agent's second confirmation. Only checked when autopilot is switched on.
        if (body.replyMode === 'autopilot' && chat.kind === 'group') {
          const members = await memberCount(db, chat.session_id, chat.jid);
          if ((members === null || members > LARGE_GROUP) && body.largeGroupConfirmed !== true) {
            throw new HttpError(422, 'large_group_confirmation_required', 'large_group_confirmation_required');
          }
        }

        // Autopilot needs a chat the agent talks to: ai_off and private chats keep the approve mode (plan 4.13).
        if (body.replyMode === 'autopilot' && (privacy === 'ai_off' || privacy === 'private')) {
          throw new HttpError(422, 'autopilot_not_allowed', 'autopilot_not_allowed');
        }

        // Rule (plan 4.13, 8.2): whenever the resulting privacy is private or ai_off, the stored reply mode
        // must be approve. Cancel the autopilot's queued answers; the agent's own sends stay pending.
        const restricted = privacy === 'ai_off' || privacy === 'private';
        if (body.privacy !== undefined && restricted && (body.replyMode !== undefined || chat.reply_mode !== 'approve')) {
          if (replyMode === 'autopilot') replyMode = 'approve';
        }
        let replyModeChanged = body.replyMode !== undefined && body.replyMode !== chat.reply_mode;
        if (restricted && replyMode !== chat.reply_mode) replyModeChanged = true;

        // Switching to approve (or being forced to it): the autopilot's queued answers are taken back; the
        // agent's own sends stay pending.
        if (replyModeChanged && chat.reply_mode === 'autopilot' && replyMode === 'approve') {
          cancelled += await cancelAutopilot(db, id);
        }

        // Private (plan 8.2 step 1): cancel anything still queued for the chat, then wipe every message we
        // stored for it.
        if (body.privacy === 'private' && chat.privacy !== 'private') {
          cancelled += (await cancelPendingForChat(db, id, 'agent')).length;
          deleted = (await db.query('DELETE FROM messages WHERE chat_id = $1', [id])).rowCount ?? 0;
        }

        // Write reply_mode whenever it actually changes (explicit request or forced by the privacy rule) so
        // the response always matches what is stored.
        if (replyMode !== chat.reply_mode) await db.query('UPDATE chats SET reply_mode = $2 WHERE id = $1', [id, replyMode]);
        if (body.privacy !== undefined) await db.query('UPDATE chats SET privacy = $2 WHERE id = $1', [id, body.privacy]);
        if (body.watched !== undefined) await db.query('UPDATE chats SET watched = $2 WHERE id = $1', [id, body.watched]);

        // Audit carries ids and counts only, never message text (CONTRACTS rule 7).
        await audit(db, accountId, userId, 'chat.settings', {
          chatId: id, replyMode: body.replyMode ?? null, privacy: body.privacy ?? null,
          watched: body.watched ?? null, cancelled, deleted,
        });
        await appendUiEvent(db, accountId, chat.session_id, { type: 'chat.updated', chatId: id });

        return {
          id, sessionId: chat.session_id, kind: chat.kind as 'dm' | 'group', privacy, watched, replyMode,
          cancelledSends: cancelled, deletedMessages: deleted,
        };
      });
    });
  };
}
