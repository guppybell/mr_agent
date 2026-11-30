// Lead-written (security). Request authentication and per-account rate limits for signed-in routes.
// Register signed-in routes inside a scope that calls `app.addHook('onRequest', requireAuth(deps))`.
// Handlers read the tenant ONLY from req.auth (set here from the verified token), never from the client.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { overLimit } from '../kv';
import { DEFAULT_LIMITS, type ApiDeps } from '../deps';
import { verifyAccess, type AccessClaims } from './tokens';

declare module 'fastify' {
  interface FastifyRequest { auth: AccessClaims | null }
}

export function sendError(reply: FastifyReply, status: number, code: string, message = code) {
  return reply.code(status).send({ error: { code, message } });
}

export function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return undefined;
  return h.slice(7).trim();
}

export function requireAuth(deps: ApiDeps) {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const claims = await verifyAccess(deps.jwtKey, bearer(req), deps.now?.() ?? new Date());
    if (!claims) return sendError(reply, 401, 'unauthorized', 'sign in again');
    req.auth = claims;
    const wait = await overLimit(deps.kv, `acct:${claims.accountId}`, limits.requestsPerMinute, 60);
    if (wait !== null) {
      reply.header('retry-after', String(wait));
      return sendError(reply, 429, 'rate_limited', 'too many requests');
    }
  };
}

/** The signed-in claims; throws if a route forgot the auth hook (fails closed). */
export function authOf(req: FastifyRequest): AccessClaims {
  if (!req.auth) throw new Error('route is missing requireAuth');
  return req.auth;
}

/** Per-account limit for one action (e.g. sends: 30 a minute). Returns true if the reply was sent. */
export async function limitAction(deps: ApiDeps, req: FastifyRequest, reply: FastifyReply, action: string, max: number, windowSec = 60): Promise<boolean> {
  const wait = await overLimit(deps.kv, `${action}:${authOf(req).accountId}`, max, windowSec);
  if (wait === null) return false;
  reply.header('retry-after', String(wait));
  sendError(reply, 429, 'rate_limited', 'too many requests');
  return true;
}
