// Internal HTTP service of the brain (plan stage 3, docs/sessions/S3-brain.md item 4, CONTRACTS section 3).
//
// One route: POST /internal/drafts with a DraftRequest in the body and DraftResult out. Every other path is
// 404. node:http only, bound to 127.0.0.1 (only our own services call it), on PORTS.brain by default.
//
// Rules this file enforces (and test/server.test.ts checks):
// - auth: the `x-internal-token` header must equal INTERNAL_TOKEN, compared in constant time
//   (crypto.timingSafeEqual, after hashing so lengths never leak). The server refuses to start with an empty
//   token, so a missing env var can never mean "open door".
// - body: application/json only, at most maxBodyBytes; a bigger declared or received body is refused.
// - the three uuids (accountId, chatId, triggerMessageId) must be present and well-formed, exactly those keys;
// - 401 bad token, 400 bad request, 404 unknown route, 500 for anything else - every error response and log
//   carries a fixed code and ids only: never error text, message text, phone numbers or tokens (CONTRACTS 1.7).

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { PORTS } from '@mr-agent/shared';
import type { DraftRequest, DraftResult } from '@mr-agent/shared';

export const DRAFTS_PATH = '/internal/drafts';
export const TOKEN_HEADER = 'x-internal-token';
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
export const DEFAULT_MAX_CONCURRENT = 8;

/** Redacts a token for logs: the last 4 characters of a long one only, so it is never printed in full. */
export function redactToken(token: string): string {
  return token.length > 8 ? `…${token.slice(-4)}` : '…';
}

export interface BrainLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/** JSON lines to stderr. Callers pass ids and codes only; this writes exactly the fields it is given. */
export function consoleLogger(): BrainLogger {
  const write = (level: 'info' | 'error') => (event: string, fields: Record<string, unknown> = {}) => {
    process.stderr.write(JSON.stringify({ at: new Date().toISOString(), level, event, ...fields }) + '\n');
  };
  return { info: write('info'), error: write('error') };
}

export interface BrainServerOptions {
  /** INTERNAL_TOKEN: a shared secret between our services. Empty = refuse to start. */
  token: string;
  /** The draft pipeline (draftReply from @mr-agent/brain, or a fake in tests). */
  draft: (req: DraftRequest) => Promise<DraftResult>;
  host?: string;   // default 127.0.0.1: internal only
  port?: number;   // default PORTS.brain; 0 = any free port (tests)
  maxBodyBytes?: number;
  /** Refuse new drafts beyond this many in flight (each one calls the models). */
  maxConcurrent?: number;
  /** Milliseconds a slow client may take to send the body (default 30 s). */
  bodyTimeoutMs?: number;
  logger?: BrainLogger;
}

export interface BrainServer {
  server: Server;
  listen(): Promise<{ port: number }>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------- helpers

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** Constant-time token check. Both sides are hashed first, so a length difference cannot short-circuit. */
export function tokenMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== 'string' || expected === '') return false;
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** Parses and validates the body. Returns the request or a short reason code (never echoes the input). */
export function parseDraftRequest(raw: unknown): { ok: true; req: DraftRequest } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'body_not_object' };
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).filter(k => !['accountId', 'chatId', 'triggerMessageId'].includes(k));
  if (extra.length > 0) return { ok: false, error: 'unknown_fields' };
  for (const key of ['accountId', 'chatId', 'triggerMessageId'] as const) {
    if (!isUuid(o[key])) return { ok: false, error: `invalid_${key}` };
  }
  return { ok: true, req: { accountId: o.accountId as string, chatId: o.chatId as string, triggerMessageId: o.triggerMessageId as string } };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

/** Error body: a code and the field it concerns. No error text, no stack, no echoed input. */
function sendError(res: ServerResponse, status: number, code: string, field?: string): void {
  sendJson(res, status, field ? { error: code, field } : { error: code });
}

function mediaType(header: string | undefined): string {
  return (header ?? '').split(';')[0]!.trim().toLowerCase();
}

// ---------------------------------------------------------------- body reading

type BodyResult = { ok: true; text: string } | { ok: false; status: number; code: string };

function readBody(req: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<BodyResult> {
  return new Promise(resolve => {
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > maxBytes) {
      resolve({ ok: false, status: 413, code: 'body_too_large' });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (r: BodyResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, status: 408, code: 'body_timeout' }), timeoutMs);
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        // Stop buffering as soon as the limit is crossed; the rest is discarded.
        finish({ ok: false, status: 413, code: 'body_too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => finish({ ok: false, status: 400, code: 'body_read_failed' }));
    req.on('aborted', () => finish({ ok: false, status: 400, code: 'body_read_failed' }));
  });
}

// ---------------------------------------------------------------- the server

export function createBrainServer(opts: BrainServerOptions): BrainServer {
  // Fail loudly and before any socket opens: an empty INTERNAL_TOKEN is a misconfiguration, not a mode.
  if (typeof opts.token !== 'string' || opts.token.trim() === '') {
    throw new Error('brain: INTERNAL_TOKEN is empty; refusing to start the internal HTTP service');
  }
  if (typeof opts.draft !== 'function') throw new Error('brain: a draft function is required; refusing to start');

  const token = opts.token;
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? PORTS.brain;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxConcurrent = opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const bodyTimeoutMs = opts.bodyTimeoutMs ?? 30_000;
  const log = opts.logger ?? consoleLogger();
  const sockets = new Set<import('node:net').Socket>();
  let inFlight = 0;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 404 first: an unknown route reveals nothing, and costs no auth work.
    const url = (req.url ?? '').split('?')[0];
    if (url !== DRAFTS_PATH) {
      sendError(res, 404, 'not_found');
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      sendError(res, 405, 'method_not_allowed');
      return;
    }
    // 401: the token is checked before the body is read at all.
    if (!tokenMatches(req.headers[TOKEN_HEADER], token)) {
      log.info('drafts.unauthorized', { remote: req.socket.remoteAddress });
      sendError(res, 401, 'unauthorized');
      return;
    }
    if (mediaType(req.headers['content-type']) !== 'application/json') {
      sendError(res, 400, 'bad_content_type');
      return;
    }
    if (inFlight >= maxConcurrent) {
      res.setHeader('retry-after', '5');
      sendError(res, 503, 'busy');
      return;
    }

    const body = await readBody(req, maxBodyBytes, bodyTimeoutMs);
    if (!body.ok) {
      sendError(res, body.status, body.code);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(body.text);
    } catch {
      sendError(res, 400, 'invalid_json');
      return;
    }
    const parsed = parseDraftRequest(raw);
    if (!parsed.ok) {
      log.info('drafts.bad_request', { code: parsed.error });
      sendError(res, 400, parsed.error, parsed.error.startsWith('invalid_') ? parsed.error.slice('invalid_'.length) : undefined);
      return;
    }
    const draftReq = parsed.req;
    const ids = { accountId: draftReq.accountId, chatId: draftReq.chatId, triggerMessageId: draftReq.triggerMessageId };

    inFlight += 1;
    const started = Date.now();
    try {
      const result = await opts.draft(draftReq);
      if (!result || typeof result !== 'object' || typeof result.draftId !== 'string') {
        log.error('drafts.bad_result', ids);
        sendError(res, 500, 'draft_failed');
        return;
      }
      log.info('drafts.ok', { ...ids, draftId: result.draftId, needed: result.needed, gatePassed: result.gate?.passed === true, latencyMs: Date.now() - started });
      sendJson(res, 200, result);
    } catch (err) {
      // The error's message may hold text or ids: log the failure class only (DraftError has a code).
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'draft_failed';
      log.error('drafts.failed', { ...ids, code, latencyMs: Date.now() - started });
      sendError(res, 500, 'draft_failed');
    } finally {
      inFlight -= 1;
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      // Last resort: any unexpected throw ends the request with a generic 500 (never error text).
      try { sendError(res, 500, 'internal_error'); } catch { /* socket already gone */ }
    });
  });
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  // Track sockets so close() can end keep-alive connections instead of waiting for them.
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          const addr = server.address();
          const bound = typeof addr === 'object' && addr !== null ? addr.port : port;
          // Logs never carry the token; redactToken exists so a host can say which token is in use.
          log.info('brain.listen', { host, port: bound, token: redactToken(token) });
          resolve({ port: bound });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()));
        for (const s of sockets) s.destroy();
        sockets.clear();
      });
    },
  };
}

