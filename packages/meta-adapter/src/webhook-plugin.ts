// Meta Cloud API webhook receiver (plan 5; CONTRACTS 5: webhook signatures are security-sensitive).
// A plain Fastify plugin on purpose: NOT wrapped in fastify-plugin, so the prefix and the raw-body
// content type parser stay inside the mounted scope (apps/api mounts it at /v1/webhooks/meta).
//
// Order for a POST is fixed by CONTRACTS 5:
//   raw bytes -> verifySignature (signature.ts) -> only then JSON.parse -> splitWebhook -> store.
// Nothing here logs or puts in an error any message text, phone number or token.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { splitWebhook } from './map';
import { SIGNATURE_HEADER, verifySignature } from './signature';
import { ownersOfChange, storeChange } from './store';

export interface WebhookPluginOptions {
  /** app_user pool: RLS applies inside withTenant */
  pool: Pool;
  /** Meta app secret (the HMAC key); when empty every POST is rejected (fail closed) */
  appSecret: string;
  /** hub.verify_token for the GET subscription handshake; empty means no handshake is accepted */
  verifyToken: string;
  /** called once per newly stored event; its failure or slowness never affects the 200 */
  onStored?: (e: { accountId: string; eventId: string }) => void | Promise<void>;
}

/** Meta may deliver bodies up to this size; larger ones are refused before being buffered. */
export const WEBHOOK_BODY_LIMIT = 5 * 1024 * 1024;

/** Only JSON is accepted on this route; the parser keeps the bytes, it does not parse them. */
const RAW_CONTENT_TYPE = 'application/json';

/** Constant-time compare that also hides the length (both sides are hashed first). */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** One query parameter as a string (first value), else null. */
function param(query: unknown, name: string): string | null {
  if (typeof query !== 'object' || query === null) return null;
  const v = (query as Record<string, unknown>)[name];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return null;
}

/**
 * Runs the callback for a new event without ever blocking or failing the 200: it is not awaited and
 * every synchronous throw and rejection is swallowed (the event is already stored, so it is safe).
 */
function notify(options: WebhookPluginOptions, e: { accountId: string; eventId: string }): void {
  const onStored = options.onStored;
  if (!onStored) return;
  try {
    Promise.resolve(onStored(e)).catch(() => undefined);
  } catch {
    // treated like a rejected callback
  }
}

/** GET subscription handshake: 200 with hub.challenge on a matching non-empty token, else 403. */
async function handleGet(req: FastifyRequest, reply: FastifyReply, options: WebhookPluginOptions): Promise<void> {
  const mode = param(req.query, 'hub.mode');
  const token = param(req.query, 'hub.verify_token');
  const challenge = param(req.query, 'hub.challenge');
  const expected = typeof options.verifyToken === 'string' ? options.verifyToken : '';
  // An empty configured token never matches: a missing config must not open the handshake.
  if (mode === 'subscribe' && token !== null && expected !== '' && safeEqual(token, expected)) {
    await reply.code(200).type('text/plain').send(challenge ?? '');
    return;
  }
  await reply.code(403).type('text/plain').send('forbidden');
}

async function handlePost(req: FastifyRequest, reply: FastifyReply, options: WebhookPluginOptions): Promise<void> {
  const raw = req.body;
  const body = Buffer.isBuffer(raw) ? raw : null;   // not JSON: some other content type reached us
  // The signature is checked over the raw bytes BEFORE any parsing (CONTRACTS 5).
  if (!body || !verifySignature(body, req.headers[SIGNATURE_HEADER], options.appSecret)) {
    await reply.code(401).type('text/plain').send('invalid signature');
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    // Correctly signed but not JSON: nothing to store and there is nothing else to retry.
    await reply.code(200).type('text/plain').send('OK');
    return;
  }
  const changes = splitWebhook(parsed);
  for (const change of changes) {
    // A number or WABA that is not ours: skip it and still answer 200 (it may be another app's).
    const owners = await ownersOfChange(options.pool, change);
    for (const owner of owners) {
      // A storage failure throws: the catch answers 500 so Meta retries the whole delivery.
      const stored = await storeChange(options.pool, owner, change);
      // Meta retries re-send the same bytes; the event key makes them idempotent, so callback once.
      if (!stored.duplicate) notify(options, { accountId: owner.accountId, eventId: stored.id });
    }
  }
  await reply.code(200).type('text/plain').send('OK');
}

/**
 * Mount with `app.register(metaWebhookPlugin, { prefix: '/v1/webhooks/meta', pool, appSecret, verifyToken,
 * onStored })`. Plain plugin: without fastify-plugin the prefix and the parser below stay in this scope.
 */
export const metaWebhookPlugin: FastifyPluginAsync<WebhookPluginOptions> = async (app: FastifyInstance, options: WebhookPluginOptions) => {
  // Keep the raw bytes: the HMAC is computed over exactly what Meta sent, never over re-serialised JSON.
  app.addContentTypeParser(RAW_CONTENT_TYPE, { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, buf, done) => done(null, buf));
  app.get('/', (req, reply) => handleGet(req, reply, options));
  app.post('/', async (req, reply) => {
    try {
      await handlePost(req, reply, options);
    } catch {
      // Storage failure (500): Meta retries. The body is never echoed, so nothing leaks.
      if (!reply.sent) await reply.code(500).type('text/plain').send('storage error');
    }
  });
};

export default metaWebhookPlugin;
