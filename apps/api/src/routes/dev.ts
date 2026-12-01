// Dev-only helper for the smoke test (scripts/smoke.mjs): hand one inbound message to the account's session
// host, which runs the FakeEngine (WA_ENGINE=fake) and emits it as a live message, exactly like a socket
// message. The session host's own POST /dev/inject needs INTERNAL_TOKEN (service to service); this route
// keeps that token inside the API and needs a normal signed-in access token instead, and only for a session
// of the caller's own account. It exists only when DEV_INJECT=1 is set (scripts/dev-all.mjs sets it), so a
// real deployment never has it.
import type { FastifyInstance } from 'fastify';
import type { ApiDeps, DevInjectClient } from '../deps';
import { HttpError, tenant } from '../app';
import { authOf } from '../auth/plugin';

const JID = /^[^\s/?#]{1,128}$/;

/** True when the dev inject route must be mounted (DEV_INJECT=1). */
export const devInjectEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.DEV_INJECT === '1';

export function devRoutes(deps: ApiDeps, client: DevInjectClient) {
  return async (app: FastifyInstance) => {
    app.post('/v1/dev/inject', {
      schema: {
        body: {
          type: 'object', required: ['chatJid', 'text'], additionalProperties: false,
          properties: {
            chatJid: { type: 'string', maxLength: 128 }, text: { type: 'string', maxLength: 4096 },
            waId: { type: 'string', maxLength: 128 }, fromMe: { type: 'boolean' },
          },
        },
      },
    }, async req => {
      const { accountId } = authOf(req);
      const b = req.body as { chatJid: string; text: string; waId?: string; fromMe?: boolean };
      const chatJid = b.chatJid.trim();
      if (!JID.test(chatJid)) throw new HttpError(400, 'invalid_request', 'chatJid is not a jid');
      const row = await tenant(deps, req, db => db.query<{ id: string }>(
        'SELECT id FROM wa_sessions WHERE account_id = $1 ORDER BY created_at LIMIT 1', [accountId]));
      const sessionId = row.rows[0]?.id;
      if (!sessionId) throw new HttpError(404, 'not_found', 'no session for this account');
      try {
        return await client.devInject(sessionId, { chatJid, text: b.text, ...(b.waId ? { waId: b.waId } : {}), ...(b.fromMe ? { fromMe: b.fromMe } : {}) });
      } catch {
        // The host is down or in another mode: a clean 503, never its answer or the message text.
        throw new HttpError(503, 'host_unavailable', 'session host did not accept the dev message');
      }
    });
  };
}
