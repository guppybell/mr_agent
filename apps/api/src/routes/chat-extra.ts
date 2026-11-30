// Extra chat routes (messages page, export, per-chat settings): registered by chatRoutes.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MessageView, Page } from '@mr-agent/shared';
import type { ApiDeps } from '../deps';
import { HttpError, tenant } from '../app';
import { authOf } from '../auth/plugin';
import { appendUiEvent } from '../../../../packages/db/src/ui-events';
import { cancelSend } from '../../../../packages/db/src/outbox';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// WhatsApp refuses to delete a message for everyone more than 48 hours after it was sent.
const DELETE_WINDOW_MS = 48 * 3_600_000;
const DEFAULT_LIMIT = 50;

type AutopilotItem = MessageView & { draftId: string | null };

/** One row of the activity query (the view() below maps it to MessageView). */
interface ActivityRow {
  id: string; chat_id: string; from_me: boolean; sent_by_us: boolean; sent_by: string | null;
  sender_name: string | null; type: string; text: string | null; status: string; wa_ts: Date | null;
  edited: boolean; draft_id: string | null; key_ts: Date; key_id: string;
}

const ACTIVITY_SQL = `
  SELECT m.id, m.chat_id, m.from_me, m.sent_by_us, d.sent_by,
         -- Name of the group member who wrote the message (dm: the chat partner), never the jid.
         CASE WHEN m.sender_jid IS NULL THEN NULL
              ELSE COALESCE(NULLIF(sp.name, ''), (SELECT p.name FROM person_identities pi
                                                    JOIN persons p ON p.id = pi.person_id
                                                   WHERE pi.session_id = m.session_id AND pi.jid = c.jid
                                                   LIMIT 1)) END AS sender_name,
         m.type, m.text, m.status, m.wa_ts, m.edited,
         -- Linked draft: the one recorded on the send, else the draft it was sent/held for.
         COALESCE(d.draft_id, dr.id) AS draft_id,
         COALESCE(m.wa_ts, m.created_at) AS key_ts, m.id AS key_id
    FROM messages m
    JOIN send_details d ON d.message_id = m.id AND d.sent_by = 'autopilot'
    JOIN chats c ON c.id = m.chat_id
    LEFT JOIN persons sp ON sp.account_id = m.account_id
         AND sp.id = (SELECT pi.person_id FROM person_identities pi
                       WHERE pi.session_id = m.session_id AND pi.jid = m.sender_jid LIMIT 1)
    -- The draft this message answered, when send_details did not record one.
    LEFT JOIN drafts dr ON dr.account_id = m.account_id
         AND (dr.sent_message_id = m.id OR dr.holding_message_id = m.id)
   WHERE c.privacy <> 'private'
     AND ($1::timestamptz IS NULL OR (COALESCE(m.wa_ts, m.created_at), m.id) < ($1::timestamptz, $2::uuid))
   ORDER BY key_ts DESC, m.id DESC
   LIMIT $3`;

const view = (r: ActivityRow): MessageView => ({
  id: r.id,
  chatId: r.chat_id,
  fromMe: r.from_me,
  sentByUs: r.sent_by_us,
  by: (r.sent_by as MessageView['by'] | null) ?? (r.from_me ? 'phone' : 'contact'),
  senderName: r.sender_name,
  type: r.type,
  text: r.text,
  status: r.status,
  waTs: r.wa_ts ? new Date(r.wa_ts).toISOString() : null,
  edited: r.edited,
});

/** A uuid from the path, or a 400. Anything valid but unknown becomes a 404 further down. */
function idParam(req: FastifyRequest): string {
  const id = (req.params as { id?: unknown }).id;
  if (typeof id !== 'string' || !UUID.test(id)) throw new HttpError(400, 'invalid_request', 'id must be a uuid');
  return id;
}

/** Keyset cursor "<sort key ms>:<message id>": the id breaks ties so paging never skips or repeats a row. */
function parseCursor(raw: unknown): { ts: Date; id: string } | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const m = typeof raw === 'string' ? /^(\d{1,15}):([0-9a-f-]{36})$/i.exec(raw) : null;
  if (!m || !UUID.test(m[2])) throw new HttpError(400, 'invalid_request', 'cursor is malformed');
  return { ts: new Date(Number(m[1])), id: m[2] };
}

/** Audit rows carry ids only, never text (CONTRACTS rule 7). */
async function audit(db: { query: (sql: string, values: unknown[]) => Promise<unknown> }, accountId: string, userId: string,
  action: string, detail: Record<string, unknown>) {
  await db.query('INSERT INTO audit_log (account_id, actor, action, detail) VALUES ($1, $2, $3, $4::jsonb)',
    [accountId, `user:${userId}`, action, JSON.stringify(detail)]);
}

export function chatExtraRoutes(deps: ApiDeps) {
  const now = () => deps.now?.() ?? new Date();

  return async (app: FastifyInstance) => {
    // Autopilot activity log (plan 3, 4.11): every message the autopilot sent, newest first. Private chats
    // are excluded as a rule, and RLS keeps it to the caller's account.
    app.get('/v1/autopilot/activity', {
      schema: {
        querystring: {
          type: 'object', additionalProperties: false,
          properties: { cursor: { type: 'string', maxLength: 60 } },
        },
      },
    }, async (req): Promise<Page<AutopilotItem>> => {
      const cursor = parseCursor((req.query as { cursor?: unknown }).cursor);

      const rows = await tenant(deps, req, db => db.query<ActivityRow>(ACTIVITY_SQL,
        [cursor ? cursor.ts : null, cursor ? cursor.id : null, DEFAULT_LIMIT + 1]).then(r => r.rows));

      const more = rows.length > DEFAULT_LIMIT;
      const page = more ? rows.slice(0, DEFAULT_LIMIT) : rows;
      const last = page[page.length - 1];
      return {
        items: page.map(r => ({ ...view(r), draftId: r.draft_id })),
        next: more && last ? `${new Date(last.key_ts).getTime()}:${last.key_id}` : null,
      };
    });

    // Delete for everyone (plan 4.10, 8.2). A send still waiting in the outbox never reached WhatsApp:
    // cancel it. Otherwise only our own sent message within 48 hours, deleted through the session host.
    app.post('/v1/messages/:id/delete-for-everyone', {
      // The operation takes no input; an empty body (or none) is the only accepted shape.
      schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: {} } },
    }, async req => {
      const id = idParam(req);
      const { accountId, userId } = authOf(req);

      // Step 1: decide and prepare inside a tenant transaction (row lock on the message).
      const target = await tenant(deps, req, async db => {
        const r = await db.query<{
          session_id: string; chat_id: string; from_me: boolean; wa_message_id: string | null; wa_ts: Date | null;
          status: string; chat_jid: string; outbox_status: string | null; sent_by: string | null; draft_id: string | null;
        }>(
          `SELECT m.session_id, m.chat_id, m.from_me, m.wa_message_id, m.wa_ts, m.status, c.jid AS chat_jid,
                  o.status AS outbox_status, d.sent_by, d.draft_id
             FROM messages m
             JOIN chats c ON c.id = m.chat_id
             LEFT JOIN outbox o ON o.message_id = m.id
             LEFT JOIN send_details d ON d.message_id = m.id
            WHERE m.id = $1
            FOR UPDATE OF m`,
          [id],
        );
        if (r.rowCount === 0) throw new HttpError(404, 'not_found', 'message not found');
        const m = r.rows[0];

        if (m.outbox_status === 'pending') {
          if (!(await cancelSend(db, id, 'agent'))) throw new HttpError(409, 'conflict', 'message changed while deleting');
          return { cancelled: true as const, sessionId: m.session_id as string, chatJid: m.chat_jid as string };
        }
        if (!m.from_me || !m.wa_message_id) throw new HttpError(409, 'not_sent', 'only a message we sent can be deleted for everyone');
        if (m.status === 'deleted') throw new HttpError(409, 'conflict', 'message already deleted');
        const sentAt = m.wa_ts ? new Date(m.wa_ts).getTime() : null;
        if (sentAt === null || now().getTime() - sentAt > DELETE_WINDOW_MS) throw new HttpError(409, 'too_old', 'too_old');
        return {
          cancelled: false as const, sessionId: m.session_id, chatJid: m.chat_jid,
          waMessageId: m.wa_message_id as string, chatId: m.chat_id, sentBy: m.sent_by, draftId: m.draft_id,
        };
      });

      if (target.cancelled) return { ok: true as const };

      // Step 2: talk to WhatsApp OUTSIDE any transaction (the call has its own timeout).
      try {
        await deps.internal.deleteForEveryone(target.sessionId, target.chatJid, target.waMessageId);
      } catch {
        throw new HttpError(502, 'upstream', 'delete for everyone failed');
      }

      // Step 3: record it. Status deleted, text wiped, screen event, audit (ids only), draft verdict.
      await tenant(deps, req, async db => {
        await db.query("UPDATE messages SET status = 'deleted', text = NULL WHERE id = $1", [id]);
        if (target.sentBy === 'autopilot') {
          // The autopilot's reply was taken back by the agent (plan 4.11): the recorded draft, else the
          // draft this message was sent or held for.
          await db.query(
            `UPDATE drafts SET verdict = 'unsent_by_agent', decided_at = now()
              WHERE account_id = $2 AND (id = $1 OR id = (SELECT id FROM drafts
                    WHERE account_id = $2 AND (sent_message_id = $3 OR holding_message_id = $3) LIMIT 1))`,
            [target.draftId, accountId, id]);
        }
        await appendUiEvent(db, accountId, target.sessionId, {
          type: 'message.updated', chatId: target.chatId, messageId: id, status: 'deleted',
        });
        await audit(db, accountId, userId, 'message.delete_for_everyone', {
          messageId: id, chatId: target.chatId, draftId: target.sentBy === 'autopilot' ? target.draftId : null,
        });
      });

      return { ok: true as const };
    });
  };
}
