// CORS for the web app (docs/BACKEND-REMAINING.md "screens: CORS, web app against the real API"; this job).
// The web app (apps/web, Next.js on PORTS.web = 3000, packages/shared/src/config.ts) calls the real API
// (PORTS.api = 4000) from the browser: REST through fetch and live updates through the Socket.IO handshake.
// Origins come from the WEB_ORIGINS env list (default http://localhost:3000, apps/api/src/config.ts).
// Auth design (apps/web/src/lib/api.ts, live.ts): the access token travels in the `authorization` header
// (fetch) and in `auth.token` (Socket.IO) - never cookies - so the answers carry no
// Access-Control-Allow-Credentials, and requests from other origins fail closed (the browser refuses to
// read a response whose Allow-Origin does not match its origin). Implemented without a CORS dependency:
// two small headers helpers below (one for Fastify hooks, one for engine.io's `cors` option).
import type { IncomingHttpHeaders } from 'node:http';

/** Headers the browser may send on a real request (engine.io/Socket.IO adds its own on top). */
const SAFELISTED_HEADERS = ['authorization', 'content-type', 'idempotency-key'] as const;

/** The origin fallback when WEB_ORIGINS is unset or empty: the web app's dev origin (PORTS.web). */
export const DEFAULT_WEB_ORIGIN = 'http://localhost:3000';

/**
 * Validates the WEB_ORIGINS list: one message per bad entry, values are never echoed
 * (CONTRACTS rule 1.7). A valid origin is scheme://host[:port] and nothing else.
 */
export function originProblems(values: readonly unknown[]): string[] {
  const problems: string[] = [];
  for (const v of values) {
    if (typeof v !== 'string' || !v) { problems.push('WEB_ORIGINS contains an entry that is not a non-empty origin URL'); continue; }
    let u: URL;
    try { u = new URL(v); } catch { problems.push('WEB_ORIGINS contains an origin that is not a valid URL'); continue; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') problems.push('WEB_ORIGINS must use http: or https:');
    // A real origin is scheme + host (+ port): path, query, hash or embedded credentials are wrong.
    if ((u.pathname && u.pathname !== '/') || u.search || u.hash || u.username || u.password) {
      problems.push('WEB_ORIGINS must be plain origins (no path, query or credentials)');
    }
  }
  return problems;
}

/** The origin list both CORS setups use: WEB_ORIGINS, falling back to the default web origin. */
export function corsOrigins(origins: readonly string[]): string[] {
  return origins.length ? [...origins] : [DEFAULT_WEB_ORIGIN];
}

/** True when this request may be answered for: no Origin header (not a browser) or an allowed one. */
export function originAllowed(headers: IncomingHttpHeaders, allowed: readonly string[]): boolean {
  const h = headers.origin;
  const origin = Array.isArray(h) ? h[0] : h;
  if (origin === undefined) return true;   // curl, server-side fetch, our own services: no CORS at all
  return allowed.includes(origin);
}

/** The headers a CORS answer carries when the origin is allowed (empty array = refuse silently). */
export function corsHeaders(headers: IncomingHttpHeaders, origins: readonly string[]): [string, string][] {
  const h = headers.origin;
  const origin = Array.isArray(h) ? h[0] : h;
  if (origin === undefined) return [];                       // not a browser request: nothing to add
  if (!corsOrigins(origins).includes(origin)) return [];     // foreign origin: no Allow-Origin at all
  return [
    ['access-control-allow-origin', origin],
    ['access-control-allow-methods', 'GET,HEAD,POST,PATCH,DELETE,OPTIONS'],
    ['access-control-allow-headers', SAFELISTED_HEADERS.join(',')],
    ['access-control-max-age', '600'],
    ['vary', 'Origin'],
  ];
}

/** Answers a CORS preflight (OPTIONS with Origin + Access-Control-Request-*) from the hook below. */
export function isPreflight(req: { method?: string; headers: IncomingHttpHeaders }): boolean {
  const m = (req.method ?? '').toUpperCase();
  return m === 'OPTIONS' && req.headers.origin !== undefined && req.headers['access-control-request-method'] !== undefined;
}

/**
 * Fastify onRequest hook implementing the same behaviour as @fastify/cors for exactly this rule set:
 * preflights are answered here (204, ends the request before any route runs), real responses get the
 * Allow-Origin headers only for allowed origins. No credentials header: the auth token never rides on
 * cookies. `done` is called without an error so the rest of the pipeline continues.
 */
export function corsHook(origins: readonly string[]) {
  const allowed = corsOrigins(origins);
  return (req: { method?: string; headers: IncomingHttpHeaders }, reply: {
    header(name: string, value: string): unknown; code(status: number): { send(body?: unknown): void };
  }, done: () => void): void => {
    for (const [k, v] of corsHeaders(req.headers, allowed)) reply.header(k, v);
    if (isPreflight(req)) {
      reply.code(204).send();
      return;   // preflight ends the request; done() is not needed (reply already sent)
    }
    done();
  };
}

/** Socket.IO / engine.io `cors` option for the handshake (polling preflight + client file serving). */
export function buildSocketCorsOptions(origins: readonly string[]) {
  return {
    origin: corsOrigins(origins),
    methods: 'GET,HEAD,POST,OPTIONS',
    allowedHeaders: SAFELISTED_HEADERS.join(','),
    maxAge: 600,
  };
}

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
import { devRoutes } from './routes/dev';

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

export async function buildApp(deps: ApiDeps, opts: { logger?: boolean; webOrigins?: readonly string[] } = {}): Promise<FastifyInstance> {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const app = Fastify({
    // Logs carry ids only: request bodies and the authorization header are never logged (CONTRACTS rule 7).
    logger: opts.logger ? { level: 'info', redact: ['req.headers.authorization'] } : false,
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });
  app.decorateRequest('auth', null);
  await app.register(multipart, { limits: { fileSize: limits.uploadMaxBytes, files: 1 } });
  // The web app (apps/web on PORTS.web) calls the API from the browser: preflights are answered here and
  // real responses carry the Allow-Origin headers only for the WEB_ORIGINS list; every other origin gets
  // none and the browser blocks it. Auth is a bearer token in the header (never cookies), so no
  // credentials header is sent. Registered first so it runs before the route handlers.
  app.addHook('onRequest', (req, reply, done) => { corsHook(opts.webOrigins ?? [])(req, reply, done); });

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
    // Dev only (DEV_INJECT=1, set by scripts/dev-all.mjs): the smoke test injects a live message through the
    // API, which forwards it to the account's session host with INTERNAL_TOKEN (the token never leaves here).
    if (deps.devInject) await signed.register(devRoutes(deps, deps.devInject));
  });
  return app;
}
