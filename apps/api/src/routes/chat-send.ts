// Chat send routes (send text/attachments, cancel pending sends): registered by chatRoutes.
// Rules (CONTRACTS rule 1): every database call runs inside tenant(deps, req, fn); the account id comes
// only from authOf(req). Never log message text, phone numbers or tokens.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { ApiDeps } from '../deps';
import { DEFAULT_LIMITS } from '../deps';
import { HttpError, tenant } from '../app';
import { authOf, limitAction } from '../auth/plugin';
import { checkAgentSend } from '../send-check';
import { enqueueSend, cancelSend } from '../../../../packages/db/src/outbox';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Plan 4.13: a human send pauses autopilot for this long.
const PAUSE_MS = 2 * 3_600_000;

/** A uuid from the path, or a 400. Anything valid but unknown becomes a 404 further down. */
function idParam(req: FastifyRequest): string {
  const id = (req.params as { id?: unknown }).id;
  if (typeof id !== 'string' || !UUID.test(id)) throw new HttpError(400, 'invalid_request', 'id must be a uuid');
  return id;
}

/** Same key already queued for this account -> its message id (idempotent replay). */
async function existingSend(db: PoolClient, accountId: string, idempotencyKey: string): Promise<string | null> {
  const r = await db.query<{ message_id: string }>(
    'SELECT message_id FROM outbox WHERE account_id = $1 AND idempotency_key = $2', [accountId, idempotencyKey]);
  return r.rowCount === 0 ? null : r.rows[0].message_id;
}

/**
 * Human wins (plan 4.10 step 2): a person sending pauses autopilot for this chat for two hours and
 * cancels the pending autopilot sends (send_details.sent_by = 'autopilot'). The agent's own sends stay.
 */
async function humanWins(db: PoolClient, chatId: string, now: Date): Promise<void> {
  await db.query('UPDATE chats SET autopilot_paused_until = $2 WHERE id = $1',
    [chatId, new Date(now.getTime() + PAUSE_MS)]);
  const rows = await db.query<{ message_id: string }>(
    `SELECT o.message_id
       FROM outbox o
       JOIN messages m ON m.id = o.message_id
       JOIN send_details d ON d.message_id = o.message_id
      WHERE m.chat_id = $1 AND o.status = 'pending' AND d.sent_by = 'autopilot'
      ORDER BY o.not_before, o.created_at`, [chatId]);
  for (const row of rows.rows) await cancelSend(db, row.message_id, 'human_wins');
}

export function chatSendRoutes(deps: ApiDeps) {
  const now = () => deps.now?.() ?? new Date();
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };

  return async (app: FastifyInstance) => {
    // POST /v1/chats/:id/messages: queue one text sent by the agent (plan 4.10).
    const sendSchema = {
      body: {
        type: 'object', required: ['text', 'idempotencyKey'], additionalProperties: false,
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 4096, pattern: '\\S' },
          idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
          quotedId: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    };

    app.post('/v1/chats/:id/messages', { schema: sendSchema }, async (req, reply) => {
      const id = idParam(req);
      const { accountId } = authOf(req);
      const { text, idempotencyKey, quotedId } = req.body as { text: string; idempotencyKey: string; quotedId?: string };
      const at = now();

      // A repeated key returns the same message id and is never blocked by the rate guard.
      const replay = await tenant(deps, req, db => existingSend(db, accountId, idempotencyKey));
      if (replay !== null) return { messageId: replay };

      if (await limitAction(deps, req, reply, 'send', limits.sendsPerMinute)) return reply;

      return tenant(deps, req, async db => {
        // The chat must be ours (RLS) and not private: private chats answer 404.
        const c = await db.query<{ id: string; privacy: string }>(
          'SELECT id, privacy FROM chats WHERE id = $1', [id]);
        if (c.rowCount === 0 || c.rows[0].privacy === 'private') throw new HttpError(404, 'not_found', 'chat not found');

        let notBefore: Date | undefined;
        const guard = await checkAgentSend(db, id, at);
        if (!guard.ok) {
          if (guard.reasons.length === 1 && guard.reasons[0] === 'quiet_hours') {
            // Quiet hours alone: queue for 08:00 Dubai instead of blocking.
            notBefore = new Date(at.getTime() + guard.waitMs);
          } else {
            throw new HttpError(422, 'send_blocked', 'send blocked', { reasons: guard.reasons });
          }
        } else if (guard.waitMs > 0) {
          // Pacing (spacing rules): queue for the moment the guard allows it.
          notBefore = new Date(at.getTime() + guard.waitMs);
        }

        await humanWins(db, id, at);
        const sent = await enqueueSend(db, accountId, { chatId: id, text, idempotencyKey, by: 'agent', quotedId, notBefore });
        return { messageId: sent.messageId };
      });
    });
  };
}
