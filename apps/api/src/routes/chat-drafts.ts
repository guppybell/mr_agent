// Chat draft routes (list, request and approve/reject AI drafts): registered by chatRoutes.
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
// Only these verdicts still wait for the agent; anything else already had its decision.
const OPEN = new Set(['pending', 'held']);

/** A uuid from the path, or a 400. Anything valid but unknown becomes a 404 further down. */
function idParam(req: FastifyRequest): string {
  const id = (req.params as { id?: unknown }).id;
  if (typeof id !== 'string' || !UUID.test(id)) throw new HttpError(400, 'invalid_request', 'id must be a uuid');
  return id;
}

/**
 * Human wins (plan 4.10 step 2): an agent send pauses autopilot for this chat for two hours and cancels
 * the pending autopilot sends (send_details.sent_by = 'autopilot'). The agent's own sends stay.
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

export function chatDraftRoutes(deps: ApiDeps) {
  const now = () => deps.now?.() ?? new Date();
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };

  return async (app: FastifyInstance) => {
    // GET /v1/chats/:id/drafts: drafts still waiting for the agent in one chat (plan 4.11).
    app.get('/v1/chats/:id/drafts', async req => {
      const id = idParam(req);
      return tenant(deps, req, async db => {
        // The chat must be ours (RLS); private chats answer 404 (never read).
        const c = await db.query<{ privacy: string }>('SELECT privacy FROM chats WHERE id = $1', [id]);
        if (c.rowCount === 0 || c.rows[0].privacy === 'private') throw new HttpError(404, 'not_found', 'chat not found');
        return deps.drafts.listForChat(db, id);
      });
    });

    // POST /v1/drafts/:id/send: send a draft as the agent, edited if text differs (plan 4.10, 4.11).
    const sendSchema = {
      body: {
        type: 'object', required: ['idempotencyKey'], additionalProperties: false,
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 4096, pattern: '\\S' },
          idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    };

    app.post('/v1/drafts/:id/send', { schema: sendSchema }, async (req, reply) => {
      const id = idParam(req);
      const { accountId } = authOf(req);
      const { text, idempotencyKey } = req.body as { text?: string; idempotencyKey: string };
      const at = now();
      // One outbox key per draft: the tail is the client key, so two drafts may share one client key.
      const key = `${idempotencyKey}:draft:${id}`;

      // A repeated key returns the same message id and is never blocked by the rate guard, even after the
      // first attempt moved the draft to approved/edited.
      const replay = await tenant(deps, req, async db => (await db.query<{ message_id: string }>(
        'SELECT message_id FROM outbox WHERE account_id = $1 AND idempotency_key = $2', [accountId, key]))
        .rows[0]?.message_id ?? null);
      if (replay !== null) return { messageId: replay };

      if (await limitAction(deps, req, reply, 'send', limits.sendsPerMinute)) return reply;

      return tenant(deps, req, async db => {
        // get() locks the draft row until commit, so two sends of one draft cannot both go through.
        const d = await deps.drafts.get(db, id);
        if (d === null) throw new HttpError(404, 'not_found', 'draft not found');
        if (!OPEN.has(d.verdict)) throw new HttpError(409, 'draft_not_pending', 'draft_not_pending');

        // Same send rules as POST /v1/chats/:id/messages: no private chats, and a draft needs text.
        const c = await db.query<{ privacy: string }>('SELECT privacy FROM chats WHERE id = $1', [d.chatId]);
        if (c.rowCount === 0 || c.rows[0].privacy === 'private') throw new HttpError(404, 'not_found', 'chat not found');
        const finalText = text ?? d.text;
        if (finalText === null) throw new HttpError(422, 'no_text', 'draft has no text');

        let notBefore: Date | undefined;
        const guard = await checkAgentSend(db, d.chatId, at);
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

        await humanWins(db, d.chatId, at);
        const sent = await enqueueSend(db, accountId, { chatId: d.chatId, text: finalText, idempotencyKey: key, by: 'agent', notBefore });
        if (sent.created) {
          // Which draft this send answers, then the agent's decision on the draft (plan 4.11).
          await db.query('UPDATE send_details SET draft_id = $2 WHERE message_id = $1', [sent.messageId, id]);
          await deps.drafts.setVerdict(db, id, text !== undefined && text !== d.text ? 'edited' : 'approved', sent.messageId);
        }
        return { messageId: sent.messageId };
      });
    });

    // POST /v1/drafts/:id/discard: reject a draft that still waits for the agent ("no, I'll handle it").
    app.post('/v1/drafts/:id/discard', {
      schema: { body: { type: 'object', additionalProperties: false, properties: {} } },
    }, async req => {
      const id = idParam(req);
      return tenant(deps, req, async db => {
        const d = await deps.drafts.get(db, id);
        if (d === null) throw new HttpError(404, 'not_found', 'draft not found');
        if (!OPEN.has(d.verdict)) throw new HttpError(409, 'draft_not_pending', 'draft_not_pending');
        await deps.drafts.setVerdict(db, id, 'discarded');
        return { ok: true as const };
      });
    });
  };
}
