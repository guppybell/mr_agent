// Lead-written (security). Public sign-in routes: login, verify, refresh. Plus signed-in passkey
// registration (contract request: these two routes are not in shared ROUTES yet).
import type { FastifyInstance } from 'fastify';
import { overLimit } from '../kv';
import { DEFAULT_LIMITS, type ApiDeps } from '../deps';
import { AuthError } from '../auth/service';
import { authOf, requireAuth, sendError } from '../auth/plugin';

const email = { type: 'string', minLength: 3, maxLength: 320 } as const;

export function authRoutes(deps: ApiDeps) {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  return async (app: FastifyInstance) => {
    // Per-IP limit on every public auth route; per-email limit on code attempts.
    app.addHook('onRequest', async (req, reply) => {
      const wait = await overLimit(deps.kv, `auth-ip:${req.ip}`, limits.loginPerMinutePerIp, 60);
      if (wait !== null) { reply.header('retry-after', String(wait)); return sendError(reply, 429, 'rate_limited', 'too many attempts'); }
    });
    app.setErrorHandler((err: Error, _req, reply) => {
      if (err instanceof AuthError) return sendError(reply, err.status, err.code, err.code === 'locked' ? 'too many wrong codes, try again later' : 'sign-in failed');
      if ((err as { validation?: unknown }).validation) return sendError(reply, 400, 'invalid_request', 'invalid request');
      app.log.error({ err: { name: err.name } }, 'auth route error');
      return sendError(reply, 500, 'internal', 'internal error');
    });

    app.post('/v1/auth/login', {
      schema: { body: { type: 'object', required: ['email'], properties: { email }, additionalProperties: false } },
    }, async req => deps.auth.startLogin((req.body as { email: string }).email));

    app.post('/v1/auth/verify', {
      schema: {
        body: {
          type: 'object', additionalProperties: false,
          properties: { email, code: { type: 'string', pattern: '^[0-9]{6}$' }, challengeId: { type: 'string', maxLength: 64 }, assertion: { type: 'object' } },
        },
      },
    }, async (req, reply) => {
      const b = req.body as { email?: string; code?: string; challengeId?: string; assertion?: object };
      if (b.code !== undefined) {
        if (!b.email) return sendError(reply, 400, 'invalid_request', 'email required');
        const wait = await overLimit(deps.kv, `auth-email:${b.email.trim().toLowerCase()}`, 10, 15 * 60);
        if (wait !== null) { reply.header('retry-after', String(wait)); return sendError(reply, 429, 'rate_limited', 'too many attempts'); }
        return deps.auth.verifyCode(b.email, b.code);
      }
      if (b.assertion && b.challengeId) return deps.auth.verifyPasskey(b.challengeId, b.assertion);
      return sendError(reply, 400, 'invalid_request', 'code or passkey required');
    });

    app.post('/v1/auth/refresh', {
      schema: { body: { type: 'object', required: ['refreshToken'], properties: { refreshToken: { type: 'string', maxLength: 200 } }, additionalProperties: false } },
    }, async req => deps.auth.refresh((req.body as { refreshToken: string }).refreshToken));

    // Signed-in passkey registration.
    app.register(async signed => {
      signed.addHook('onRequest', requireAuth(deps));
      signed.post('/v1/auth/passkeys/options', async req => {
        const a = authOf(req);
        return deps.auth.passkeyRegisterOptions(a.accountId, a.userId);
      });
      signed.post('/v1/auth/passkeys', {
        schema: { body: { type: 'object', required: ['response'], properties: { response: { type: 'object' }, name: { type: 'string', maxLength: 80 } } } },
      }, async req => {
        const a = authOf(req);
        const b = req.body as { response: object; name?: string };
        return deps.auth.passkeyRegisterVerify(a.accountId, a.userId, b.response, b.name);
      });
    });
  };
}
