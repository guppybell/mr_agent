// Chat list routes (list, search, detail): registered under the signed-in scope by chatRoutes.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import type { ChatSummary, Page } from '@mr-agent/shared';
import type { ApiDeps } from '../deps';
import { HttpError, tenant } from '../app';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The list shows 50 chats a page.
const PAGE_SIZE = 50;
// Previews are cut at 120 characters so the list payload stays small.
const PREVIEW_CHARS = 120;
const DEFAULT_PREVIEW = 'Media';

/** One row of the list query (view() below maps it to ChatSummary). */
interface ListRow {
  id: string; session_id: string; kind: 'dm' | 'group'; title: string | null; privacy: ChatSummary['privacy'];
  watched: boolean; reply_mode: ChatSummary['replyMode']; autopilot_paused_until: Date | null;
  last_message_at: Date | null; preview: string | null; sort_ms: number | string; sort_id: string;
}

/**
 * Chats, newest activity first (the inbox list). A lateral picks the chat's newest message time, which
 * also breaks ties for chats with no messages via last_inbound_at, else created_at. Private chats are
 * excluded. The keyset cursor "(sort ms, chat id)" keeps pages stable when two chats share a timestamp.
 */
const LIST_SQL = `
  SELECT c.id, c.session_id, c.kind, c.title, c.privacy, c.watched, c.reply_mode, c.autopilot_paused_until,
         t.ts AS last_message_at, t.text AS preview,
         k.ms AS sort_ms, c.id AS sort_id
    FROM chats c
    CROSS JOIN LATERAL (SELECT COALESCE((SELECT max(COALESCE(m.wa_ts, m.created_at)) FROM messages m WHERE m.chat_id = c.id),
                                        c.last_inbound_at, c.created_at) AS ms) k
    LEFT JOIN LATERAL (SELECT COALESCE(m.wa_ts, m.created_at) AS ts, m.text
                         FROM messages m WHERE m.chat_id = c.id
                        ORDER BY COALESCE(m.wa_ts, m.created_at) DESC, m.id DESC LIMIT 1) t ON true
   WHERE c.privacy <> 'private'
     AND ($1::timestamptz IS NULL OR (k.ms, c.id) < ($1::timestamptz, $2::uuid))
   ORDER BY k.ms DESC, c.id DESC
   LIMIT $3`;

/**
 * Unread = inbound messages after the chat's last message from us. Returns 0 when we never wrote in the
 * chat (nothing to count). Times compare at second precision, the same key the preview uses.
 */
const UNREAD_SQL = `
  SELECT count(*)::int AS unread
    FROM messages i
   WHERE i.chat_id = $1 AND i.from_me = false AND i.status <> 'deleted'
     AND (date_trunc('second', COALESCE(i.wa_ts, i.created_at)), i.id) >
         (SELECT date_trunc('second', COALESCE(o.wa_ts, o.created_at)), o.id
            FROM messages o WHERE o.chat_id = $1 AND o.from_me = true
           ORDER BY COALESCE(o.wa_ts, o.created_at) DESC, o.id DESC LIMIT 1)`;

/** Cut a preview at 120 characters (text of a non-text message falls back to a neutral label). */
function preview(r: ListRow): string | null {
  if (r.last_message_at === null) return null;
  if (r.preview === null) return DEFAULT_PREVIEW;
  const chars = Array.from(r.preview);
  return chars.length > PREVIEW_CHARS ? chars.slice(0, PREVIEW_CHARS).join('') : r.preview;
}

const view = (r: ListRow, unread: number, drafts: Map<string, string>): ChatSummary => ({
  id: r.id,
  sessionId: r.session_id,
  kind: r.kind,
  title: r.title,
  privacy: r.privacy,
  watched: r.watched,
  replyMode: r.reply_mode,
  autopilotPausedUntil: r.autopilot_paused_until ? new Date(r.autopilot_paused_until).toISOString() : null,
  lastMessageAt: r.last_message_at ? new Date(r.last_message_at).toISOString() : null,
  lastMessagePreview: preview(r),
  unread,
  pendingDraftId: drafts.get(r.id) ?? null,
});

/** Inbound messages after the chat's last message from us (0 when we never wrote in the chat). */
function unreadForChat(db: PoolClient, chatId: string): Promise<number> {
  return db.query<{ unread: number }>(UNREAD_SQL, [chatId])
    .then(r => (r.rows[0] ? Number(r.rows[0].unread) : 0));
}

/** Keyset cursor "<sort key ms>:<chat id>": the id breaks ties so paging never skips or repeats a row. */
function parseCursor(raw: unknown): { ts: Date; id: string } | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const m = typeof raw === 'string' ? /^(\d{1,15}):([0-9a-f-]{36})$/i.exec(raw) : null;
  if (!m || !UUID.test(m[2])) throw new HttpError(400, 'invalid_request', 'cursor is malformed');
  return { ts: new Date(Number(m[1])), id: m[2] };
}

export function chatListRoutes(deps: ApiDeps) {
  return async (app: FastifyInstance) => {
    // GET /v1/chats?cursor= -> Page<ChatSummary>, 50 a page, newest activity first.
    app.get('/v1/chats', {
      schema: {
        querystring: {
          type: 'object', additionalProperties: false,
          properties: { cursor: { type: 'string', maxLength: 60 } },
        },
      },
    }, async (req): Promise<Page<ChatSummary>> => {
      const cursor = parseCursor((req.query as { cursor?: unknown }).cursor);
      // The account comes only from the verified token (authOf inside tenant); never from the query.
      return tenant(deps, req, async db => {
        // One extra row tells us whether another page exists.
        const rows = (await db.query<ListRow>(LIST_SQL,
          [cursor ? cursor.ts : null, cursor ? cursor.id : null, PAGE_SIZE + 1])).rows;
        const page = rows.slice(0, PAGE_SIZE);

        const items: ChatSummary[] = [];
        for (const row of page) {
          const unread = await unreadForChat(db, row.id);
          // The pending draft comes from the drafts store (owned by the Brain session, same transaction).
          const [draft] = await deps.drafts.listForChat(db, row.id);
          items.push(view(row, unread, new Map(draft ? [[row.id, draft.id]] : [])));
        }

        const last = page.at(-1);
        const next = rows.length > PAGE_SIZE && last ? `${Number(last.sort_ms)}:${last.sort_id}` : null;
        return { items, next };
      });
    });
  };
}
