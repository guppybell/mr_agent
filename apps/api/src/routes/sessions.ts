// Session routes (plan 4.2, 4.10, 8.2 step 1, 8.4; docs/sessions/S2-pipeline-api.md).
// Every query reaches the database only through tenant(deps, req, fn); the account id comes only from
// the verified token (authOf). Unknown and other-tenant ids answer 404, malformed uuids 400 (never 500).
// Nothing here logs message text, phone numbers or tokens: audit rows carry counts only.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { SessionView } from '@mr-agent/shared';
import type { ApiDeps } from '../deps';
import { HttpError, tenant } from '../app';
import { authOf } from '../auth/plugin';
import { appendUiEvent } from '../../../../packages/db/src/ui-events';
import { cancelSend } from '../../../../packages/db/src/outbox';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
// Plan 4.2 step 2: digits with the country code, 8-15 of them, a leading + is not stored.
const PHONE = /^\+?(\d{8,15})$/;
const JIDS = { type: 'array', maxItems: 500, items: { type: 'string', maxLength: 100 } } as const;
const JID = /@(s\.whatsapp\.net|lid|g\.us)$/;

interface SessionRow {
  id: string; phone: string | null; state: string; restriction_state: string; kill_switch: SessionView['killSwitch'];
  privacy_done: boolean; last_inbound_at: Date | null; linked_at: Date | null; history_percent: number | null;
}

const SESSION_COLUMNS = `
  id, phone, state, restriction_state, kill_switch, privacy_done, last_inbound_at, linked_at,
  (SELECT (e.payload_ref->>'percent')::numeric
     FROM ui_events e
    WHERE e.session_id = wa_sessions.id
      AND e.type = 'history.progress'
      AND e.payload_ref->>'percent' IS NOT NULL
    ORDER BY e.seq DESC
    LIMIT 1) AS history_percent`;

const view = (r: SessionRow, now: Date): SessionView => ({
  id: r.id,
  phone: r.phone,
  state: r.state,
  restriction: r.restriction_state,
  killSwitch: r.kill_switch,
  privacyDone: r.privacy_done,
  lastInboundAt: r.last_inbound_at ? r.last_inbound_at.toISOString() : null,
  // Newest history.progress event wins; percent may be null (unknown) until the first tick.
  historyPercent: r.history_percent === null ? null : Number(r.history_percent),
  // Whole days since linking (floor), null before the number is linked.
  daysSinceLink: r.linked_at ? Math.floor(Math.max(0, now.getTime() - r.linked_at.getTime()) / DAY_MS) : null,
});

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

export function sessionRoutes(deps: ApiDeps) {
  const now = () => deps.now?.() ?? new Date();

  return async (app: FastifyInstance) => {
    app.get('/v1/me', async req => {
      const { userId, accountId } = authOf(req);
      // users is visible under RLS only for the caller's own account.
      const r = await tenant(deps, req, db => db.query<{ id: string; email: string; name: string | null }>(
        'SELECT id, email, name FROM users WHERE id = $1', [userId]));
      const u = r.rows[0];
      if (!u) throw new HttpError(404, 'not_found', 'not found');
      return { userId: u.id, accountId, email: u.email, name: u.name };
    });

    app.get('/v1/sessions', async req => {
      const rows = await tenant(deps, req, db => db.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM wa_sessions ORDER BY created_at`));
      const at = now();
      return rows.rows.map(r => view(r, at));
    });

    app.get('/v1/sessions/:id', async req => {
      const id = idParam(req);
      const rows = await tenant(deps, req, db => db.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM wa_sessions WHERE id = $1`, [id]));
      if (rows.rowCount === 0) throw new HttpError(404, 'not_found', 'session not found');
      return view(rows.rows[0], now());
    });

    // Start linking (plan 4.2 steps 2-3). The session row commits first, then the supervisor is asked to
    // start the pairing; if it cannot, the reply is 502 link_unavailable and the row stays 'linking'.
    app.post('/v1/sessions', {
      schema: {
        body: {
          type: 'object', required: ['phone', 'method'], additionalProperties: false,
          properties: {
            phone: { type: 'string' },
            method: { type: 'string', enum: ['code', 'qr'] },
          },
        },
      },
    }, async (req, reply) => {
      const { accountId } = authOf(req);
      const body = req.body as { phone: string; method: 'code' | 'qr' };
      const m = PHONE.exec(body.phone.trim());
      if (!m) throw new HttpError(400, 'invalid_request', 'phone must be 8 to 15 digits');
      const phone = m[1];

      const sessionId = await tenant(deps, req, async db => {
        const r = await db.query<{ id: string }>(
          "INSERT INTO wa_sessions (account_id, phone, state) VALUES ($1, $2, 'linking') RETURNING id",
          [accountId, phone]);
        return r.rows[0].id;
      });

      // After commit only (a queued message must never name a session that rolled back).
      try {
        await deps.internal.startLink(sessionId, phone, body.method);
      } catch {
        throw new HttpError(502, 'link_unavailable', 'WhatsApp linking is unavailable, try again later');
      }
      return reply.code(201).send({ sessionId });
    });

    // Privacy picker (plan 4.2 step 7, 8.2 step 1). Upsert the listed chats, reset the ones no longer
    // listed, then for private chats: cancel pending sends and delete every stored message.
    app.post('/v1/sessions/:id/privacy', {
      schema: {
        body: {
          type: 'object', required: ['privateChatJids', 'aiOffChatJids'], additionalProperties: false,
          properties: { privateChatJids: JIDS, aiOffChatJids: JIDS },
        },
      },
    }, async req => {
      const id = idParam(req);
      const { accountId, userId } = authOf(req);
      const body = req.body as { privateChatJids: string[]; aiOffChatJids: string[] };
      const all = [...body.privateChatJids, ...body.aiOffChatJids];
      if (!all.every(j => typeof j === 'string' && JID.test(j))) throw new HttpError(400, 'invalid_request', 'invalid chat jid');

      const counts = await tenant(deps, req, async db => {
        const s = await db.query('SELECT id FROM wa_sessions WHERE id = $1 FOR UPDATE', [id]);
        if (s.rowCount === 0) throw new HttpError(404, 'not_found', 'session not found');

        // Private wins when a jid is in both lists.
        const privateJids = [...new Set(body.privateChatJids)];
        const aiOffJids = [...new Set(body.aiOffChatJids)].filter(j => !privateJids.includes(j));
        const listed = [...privateJids, ...aiOffJids];

        // Reset what is no longer listed back to normal.
        await db.query(
          `UPDATE chats SET privacy = 'normal'
            WHERE session_id = $1 AND privacy <> 'normal' AND NOT (jid = ANY($2::text[]))`,
          [id, listed]);

        const mark = async (jids: string[], privacy: 'private' | 'ai_off') => {
          for (const jid of jids) {
            await db.query(
              `INSERT INTO chats (account_id, session_id, jid, kind, privacy)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (session_id, jid) DO UPDATE SET privacy = EXCLUDED.privacy`,
              [accountId, id, jid, jid.endsWith('@g.us') ? 'group' : 'dm', privacy]);
          }
          return jids.length;
        };
        const priv = await mark(privateJids, 'private');
        const aiOff = await mark(aiOffJids, 'ai_off');

        // Private chats: cancel anything still queued, then wipe every message we stored (8.2 step 1).
        let cancelled = 0, deleted = 0;
        for (const jid of privateJids) {
          const chats = await db.query<{ id: string }>('SELECT id FROM chats WHERE session_id = $1 AND jid = $2', [id, jid]);
          const chatId = chats.rows[0].id;
          const pending = await db.query<{ message_id: string }>(
            `SELECT o.message_id FROM outbox o JOIN messages m ON m.id = o.message_id
              WHERE m.chat_id = $1 AND o.status = 'pending'`, [chatId]);
          for (const row of pending.rows) if (await cancelSend(db, row.message_id, 'agent')) cancelled++;
          const del = await db.query('DELETE FROM messages WHERE chat_id = $1', [chatId]);
          deleted += del.rowCount ?? 0;
        }

        await db.query('UPDATE wa_sessions SET privacy_done = true WHERE id = $1', [id]);
        await audit(db, accountId, userId, 'session.privacy', { private: priv, aiOff, cancelled, deleted });
        return { priv, aiOff, cancelled, deleted };
      });

      // Audit and response carry counts only, never jids or message content.
      return {
        sessionId: id, privacyDone: true,
        privateChats: counts.priv, aiOffChats: counts.aiOff, cancelledSends: counts.cancelled, deletedMessages: counts.deleted,
      };
    });

    // Kill switch (plan 4.13, 8.4). view_only stops every queued send of the session; approve_only stops
    // the autopilot ones (send_details.sent_by) and keeps the agent's own approved sends.
    app.post('/v1/sessions/:id/kill-switch', {
      schema: {
        body: {
          type: 'object', required: ['level'], additionalProperties: false,
          properties: { level: { type: 'string', enum: ['off', 'approve_only', 'view_only'] } },
        },
      },
    }, async req => {
      const id = idParam(req);
      const { accountId, userId } = authOf(req);
      const { level } = req.body as { level: SessionView['killSwitch'] };

      const result = await tenant(deps, req, async db => {
        const s = await db.query<{ state: string; restriction_state: string }>(
          'SELECT state, restriction_state FROM wa_sessions WHERE id = $1 FOR UPDATE', [id]);
        if (s.rowCount === 0) throw new HttpError(404, 'not_found', 'session not found');
        await db.query('UPDATE wa_sessions SET kill_switch = $2 WHERE id = $1', [id, level]);

        let cancelled = 0;
        if (level !== 'off') {
          const rows = await db.query<{ message_id: string }>(
            `SELECT o.message_id
               FROM outbox o
               JOIN send_details d ON d.message_id = o.message_id
              WHERE o.session_id = $1 AND o.status = 'pending'
                ${level === 'approve_only' ? "AND d.sent_by = 'autopilot'" : ''}
              ORDER BY o.not_before, o.created_at`, [id]);
          for (const row of rows.rows) if (await cancelSend(db, row.message_id, 'guard')) cancelled++;
        }

        await audit(db, accountId, userId, 'session.kill_switch', { level, cancelled });
        await appendUiEvent(db, accountId, id, { type: 'session.state', sessionId: id, state: s.rows[0].state, restriction: s.rows[0].restriction_state });
        return { cancelled };
      });

      return { sessionId: id, killSwitch: level, cancelledSends: result.cancelled };
    });
  };
}
