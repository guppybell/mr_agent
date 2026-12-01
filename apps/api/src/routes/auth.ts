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
    app.setErrorHandler((err: Error, _req, reply) => {
      if (err instanceof AuthError) return sendError(reply, err.status, err.code, err.code === 'locked' ? 'too many wrong codes, try again later' : 'sign-in failed');
      if ((err as { validation?: unknown }).validation) return sendError(reply, 400, 'invalid_request', 'invalid request');
      // The message and stack only: an auth error never carries a secret value (no email, code or token).
      app.log.error({ err: { name: err.name, message: err.message, stack: err.stack } }, 'auth route error');
      return sendError(reply, 500, 'internal', 'internal error');
    });

    // Public sign-in routes live in their own encapsulated scope so the per-IP limit covers only
    // these (not the signed-in routes below, which rely on requireAuth's per-account limit).
    app.register(async function publicAuth(pub) {
      // Per-IP limit on the public sign-in routes only; per-email limit on code attempts.
      pub.addHook('onRequest', async (req, reply) => {
        const wait = await overLimit(deps.kv, `auth-ip:${req.ip}`, limits.loginPerMinutePerIp, 60);
        if (wait !== null) { reply.header('retry-after', String(wait)); return sendError(reply, 429, 'rate_limited', 'too many attempts'); }
      });

      pub.post('/v1/auth/login', {
        schema: { body: { type: 'object', required: ['email'], properties: { email }, additionalProperties: false } },
      }, async req => deps.auth.startLogin((req.body as { email: string }).email));

      pub.post('/v1/auth/verify', {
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

      pub.post('/v1/auth/refresh', {
        schema: { body: { type: 'object', required: ['refreshToken'], properties: { refreshToken: { type: 'string', maxLength: 200 } }, additionalProperties: false } },
      }, async req => deps.auth.refresh((req.body as { refreshToken: string }).refreshToken));
    });

    // Signed-in sign-out: the current sign-in (refresh family) is revoked and its live sockets are cut at once
    // (plan 7/11: never wait for the access token to expire).
    app.register(async signed => {
      signed.addHook('onRequest', requireAuth(deps));
      signed.post('/v1/auth/logout', async (req, reply) => {
        const a = authOf(req);
        await deps.auth.revokeSignIn(a.accountId, a.userId, a.familyId);
        return reply.code(204).send();
      });
      // Sign-out of another signed-in device of this user: its refresh families and sockets are revoked.
      signed.post('/v1/auth/logout/device', {
        schema: { body: { type: 'object', required: ['deviceId'], properties: { deviceId: { type: 'string', maxLength: 64 } }, additionalProperties: false } },
      }, async (req, reply) => {
        const a = authOf(req);
        await deps.auth.revokeDevice(a.accountId, a.userId, (req.body as { deviceId: string }).deviceId);
        return reply.code(204).send();
      });
    });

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
