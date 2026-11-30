// Chat history route (message page): registered by chatRoutes.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MessageView, Page } from '@mr-agent/shared';
import type { ApiDeps } from '../deps';
import { HttpError, tenant } from '../app';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 50;

/** One row of the history query (the view() below maps it to MessageView). */
interface MessageRow {
  id: string; chat_id: string; from_me: boolean; sent_by_us: boolean; sent_by: string | null;
  sender_name: string | null; type: string; text: string | null; status: string; wa_ts: Date | null;
  edited: boolean; key_ts: Date; key_id: string;
}

// Newest first by the WhatsApp time, else the row time; the id breaks ties so paging never skips or
// repeats a row. A deleted message keeps its row but never its text (plan 4.11).
const HISTORY_SQL = `
  SELECT m.id, m.chat_id, m.from_me, m.sent_by_us, d.sent_by,
         -- Name of the group member who wrote the message (dm: the chat partner), never the jid.
         CASE WHEN m.sender_jid IS NULL THEN NULL
              ELSE COALESCE(NULLIF(sp.name, ''), (SELECT p.name FROM person_identities pi
                                                    JOIN persons p ON p.id = pi.person_id
                                                   WHERE pi.session_id = m.session_id AND pi.jid = c.jid
                                                   LIMIT 1)) END AS sender_name,
         m.type, CASE WHEN m.status = 'deleted' THEN NULL ELSE m.text END AS text,
         m.status, m.wa_ts, m.edited,
         COALESCE(m.wa_ts, m.created_at) AS key_ts, m.id AS key_id
    FROM messages m
    JOIN chats c ON c.id = m.chat_id
    LEFT JOIN send_details d ON d.message_id = m.id
    LEFT JOIN persons sp ON sp.account_id = m.account_id
         AND sp.id = (SELECT pi.person_id FROM person_identities pi
                       WHERE pi.session_id = m.session_id AND pi.jid = m.sender_jid LIMIT 1)
   WHERE m.chat_id = $1
     AND ($2::timestamptz IS NULL OR (COALESCE(m.wa_ts, m.created_at), m.id) < ($2::timestamptz, $3::uuid))
   ORDER BY key_ts DESC, m.id DESC
   LIMIT $4`;

const view = (r: MessageRow): MessageView => ({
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

export function chatHistoryRoutes(deps: ApiDeps) {
  return async (app: FastifyInstance) => {
    // GET /v1/chats/:id/messages?before=: one page of the chat, newest first (plan 4.2 chat screen).
    app.get('/v1/chats/:id/messages', {
      schema: {
        querystring: {
          type: 'object', additionalProperties: false,
          properties: { before: { type: 'string', maxLength: 60 } },
        },
      },
    }, async (req): Promise<Page<MessageView>> => {
      const id = idParam(req);
      const cursor = parseCursor((req.query as { before?: unknown }).before);

      const rows = await tenant(deps, req, async db => {
        // The chat must be ours (RLS) and not private: private chats answer 404 (plan 4.5).
        const c = await db.query<{ id: string }>('SELECT id FROM chats WHERE id = $1 AND privacy <> $2', [id, 'private']);
        if (c.rowCount === 0) throw new HttpError(404, 'not_found', 'chat not found');
        const r = await db.query<MessageRow>(HISTORY_SQL,
          [id, cursor ? cursor.ts : null, cursor ? cursor.id : null, PAGE_SIZE + 1]);
        return r.rows;
      });

      const more = rows.length > PAGE_SIZE;
      const page = more ? rows.slice(0, PAGE_SIZE) : rows;
      const last = page[page.length - 1];
      return {
        items: page.map(view),
        next: more && last ? `${new Date(last.key_ts).getTime()}:${last.key_id}` : null,
      };
    });
  };
}
