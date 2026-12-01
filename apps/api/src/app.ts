// Lead-written. Builds the Fastify app: public routes (auth, health) and one signed-in scope where every
// route runs after requireAuth. Route modules get the tenant only through `tenant(deps, req, fn)`.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { QUEUES } from '@mr-agent/shared';
import { metaWebhookPlugin } from '@mr-agent/meta-adapter';
import { DEFAULT_LIMITS, type ApiDeps } from './deps';
import { authOf, requireAuth, sendError } from './auth/plugin';
import { authRoutes } from './routes/auth';
import { sessionRoutes } from './routes/sessions';
import { chatRoutes } from './routes/chats';
import { miscRoutes } from './routes/misc';

/**
 * Queue for stored Meta webhook events (plan 5): QUEUES.metaWebhook when shared/queues.ts defines it,
 * else the literal name. The job carries ids only and is added only AFTER the event row is committed.
 */
export const META_WEBHOOK_QUEUE: string =
  (QUEUES as Record<string, string | undefined>).metaWebhook ?? 'meta-webhook';

/** The Meta webhook is a public, unauthenticated route (Meta's own signature check guards it). */
export const META_WEBHOOK_PREFIX = '/v1/webhooks/meta';

/** Runs fn in a tenant transaction for the signed-in account. The only way routes reach the database. */
export function tenant<T>(deps: ApiDeps, req: FastifyRequest, fn: (db: PoolClient) => Promise<T>): Promise<T> {
  return withTenant(deps.pool, authOf(req).accountId, fn);
}

/** Thrown by route code for a clean JSON error. */
export class HttpError extends Error {
  constructor(public status: number, public code: string, message = code, public details?: unknown) { super(message); }
}

export async function buildApp(deps: ApiDeps, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const app = Fastify({
    // Logs carry ids only: request bodies and the authorization header are never logged (CONTRACTS rule 7).
    logger: opts.logger ? { level: 'info', redact: ['req.headers.authorization'] } : false,
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });
  app.decorateRequest('auth', null);
  await app.register(multipart, { limits: { fileSize: limits.uploadMaxBytes, files: 1 } });

  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    if ((err as { validation?: unknown }).validation) return sendError(reply, 400, 'invalid_request', err.message);
    if ((err as { statusCode?: number }).statusCode === 413) return sendError(reply, 413, 'too_large', 'file too large');
    if (err.message === 'chat_not_found' || err.message === 'session_not_found') return sendError(reply, 404, 'not_found', 'not found');
    app.log.error({ err: { name: err.name, code: (err as { code?: string }).code } }, 'request failed');
    return sendError(reply, 500, 'internal', 'internal error');
  });

  app.get('/v1/health', async () => {
    await deps.pool.query('SELECT 1');
    return { ok: true };
  });

  await app.register(authRoutes(deps));

  // Meta Cloud API webhook (plan 5): public route; the plugin's own signature check is the guard, and its
  // raw-body parser stays inside this scope, so every other route keeps the normal JSON body parser.
  if (deps.meta) {
    const meta = deps.meta;
    await app.register(metaWebhookPlugin, {
      prefix: META_WEBHOOK_PREFIX,
      pool: deps.pool,
      appSecret: meta.appSecret,
      verifyToken: meta.verifyToken,
      // Runs after the event row is committed; a queue failure never turns the 200 into an error.
      onStored: async ({ accountId, eventId }) => {
        await deps.queues.add(META_WEBHOOK_QUEUE, { accountId, eventId }, `meta-${eventId}`);
      },
    });
  }

  await app.register(async signed => {
    signed.addHook('onRequest', requireAuth(deps));
    await signed.register(sessionRoutes(deps));
    await signed.register(chatRoutes(deps));
    await signed.register(miscRoutes(deps));
  });
  return app;
}
