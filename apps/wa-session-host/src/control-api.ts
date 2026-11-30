// Internal control API of one session host (plan 4.2 pairing code, 4.5 privacy picker, 4.8 group media on
// demand, 8.1 "no public port"). Contract: docs/sessions/S1-connector.md.
//
// - Bound to 127.0.0.1 ONLY; the supervisor is the only caller (apps/api is the public entry point).
// - Every request needs `Authorization: Bearer <INTERNAL_TOKEN>`, compared with crypto.timingSafeEqual on
//   equal lengths. A token shorter than MIN_TOKEN_LEN characters refuses to start (a token we cannot check).
// - Any request carrying an Origin header, or a Host that is not 127.0.0.1 / localhost (with a port), is
//   refused: browsers send Origin cross-origin, and a foreign Host defeats DNS rebinding. Our
//   service-to-service calls send neither.
// - Bodies are capped at BODY_LIMIT and must be JSON; error replies are generic codes so nothing internal
//   leaks back, and nothing here logs at all (ids and codes only if it ever does).
// - The host is an injected interface (ControlHost) that SessionHost satisfies.
import type { IncomingMessage, Server } from 'node:http';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { PORTS } from '@mr-agent/shared';
import type { ReleaseResult, PickerChat } from './quarantine-store';
import { devRoute } from './dev-routes';
import type { DevEngine, DevRouteResult } from './dev-routes';

/** Identical to control-api.test.ts: a shorter token refuses to start. */
export const MIN_TOKEN_LEN = 16;
/** Bodies above 64 KiB are refused before they are read. */
export const BODY_LIMIT = 64 * 1024;

/** What the API needs from the session host (SessionHost satisfies it; tests inject a stub). */
export interface ControlHost {
  /** Takes the lease and connects; false when another host owns the session. */
  start(): Promise<boolean>;
  /** Stops the socket and every timer, gives the lease back. */
  stop(): Promise<void>;
  /** Requests the 8-digit pairing code once (plan 4.2 step 3). */
  requestPairingCode(phoneE164Digits: string): Promise<string>;
  /** The privacy picker's chat list: ids and names only, never message text (plan 4.5). */
  listQuarantineChats(): Promise<PickerChat[]>;
  /** Files quarantine with the agent's choices, then closes the picker (plan 4.5). */
  releaseQuarantine(privateJids: string[], aiOffJids: string[]): Promise<ReleaseResult>;
  /** Downloads one group/history message's media on demand (plan 4.8); null when there is none. */
  downloadGroupMedia(messageId: string): Promise<{ s3Key: string } | null>;
  /** Ids, states and flags only. */
  health(): Promise<{ state: string; privacyDone: boolean; releasing: boolean }>;
}

export interface ControlApiOptions {
  host: ControlHost;
  /** The shared INTERNAL_TOKEN (ENV.INTERNAL_TOKEN). Short or blank throws. */
  token: string;
  /** Default PORTS.sessionHostBase (4300); pass 0 in tests for a free port. */
  port?: number;
  /**
   * Dev mode ONLY (WA_ENGINE=fake): the FakeEngine behind POST /dev/inject and GET /dev/sent. When it is
   * absent those routes do not exist (the API answers 404 like any unknown path).
   */
  dev?: DevEngine;
}

export interface ControlApi {
  /** The node http server; binds 127.0.0.1 only (call listen()). */
  server: Server;
  /** Starts listening and resolves with the bound port. */
  listen(): Promise<number>;
  port(): number | null;
  close(): Promise<void>;
}

/** Constant-time bearer check; equal lengths are required before timingSafeEqual (it throws otherwise). */
export function tokenMatches(expected: string, header: string | string[] | undefined): boolean {
  if (!expected || typeof header !== 'string') return false;
  const m = /^Bearer ([^\s]+)$/.exec(header.trim());
  if (!m) return false;
  const given = Buffer.from(m[1], 'utf8');
  const want = Buffer.from(expected, 'utf8');
  return given.length === want.length && timingSafeEqual(given, want);
}

/** Host names the API may be addressed as: 127.0.0.1 or localhost, optionally with a port. */
export function hostAllowed(header: string | string[] | undefined): boolean {
  if (typeof header !== 'string' || !header) return false;
  const m = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i.exec(header.trim());
  return m !== null;
}

const PHONE = /^\d{6,15}$/;   // digits with the country code, no '+' (plan 4.2 step 2)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The jid list of a picker request: unique strings only, bounded. */
const jids = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 128))].slice(0, 500) : [];

/** Builds the API (not yet listening). Throws on a token shorter than MIN_TOKEN_LEN (never on its value). */
export function createControlApi(opts: ControlApiOptions): ControlApi {
  const token = typeof opts.token === 'string' ? opts.token.trim() : '';
  if (token.length < MIN_TOKEN_LEN) {
    // The token itself is never echoed.
    throw new Error(`INTERNAL_TOKEN must be at least ${MIN_TOKEN_LEN} characters (refusing to start)`);
  }
  const port = opts.port ?? PORTS.sessionHostBase;
  let bound: number | null = null;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Origin and Host are refused first, whatever the route and whatever the token.
    if (req.headers.origin !== undefined) return send(res, 403, { ok: false, error: 'forbidden' });
    if (!hostAllowed(req.headers.host)) return send(res, 403, { ok: false, error: 'forbidden' });
    const auth = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
    if (!tokenMatches(token, auth)) return send(res, 401, { ok: false, error: 'unauthorized' });
    const path = (req.url ?? '/').split('?')[0].replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    if (path === '/health') {
      if (method !== 'GET') return notAllowed(res);
      return send(res, 200, { ok: true, ...(await opts.host.health()) });
    }

    if (path === '/v1/internal/start') {
      if (method !== 'POST') return notAllowed(res);
      const owned = await opts.host.start();
      if (!owned) return send(res, 409, { ok: false, error: 'lease_held' });
      return send(res, 200, { ok: true, started: true });
    }

    if (path === '/v1/internal/pairing-code') {
      if (method !== 'POST') return notAllowed(res);
      const body = await readJson(req, res);
      if (body === undefined) return;
      const phone = typeof body.phone === 'string' ? body.phone.replace(/[\s+\-()]/g, '') : '';
      if (!PHONE.test(phone)) return send(res, 400, { ok: false, error: 'invalid_phone' });
      try {
        const code = await opts.host.requestPairingCode(phone);
        return send(res, 200, { ok: true, code });
      } catch {
        return send(res, 503, { ok: false, error: 'not_connected' });
      }
    }

    if (path === '/v1/internal/privacy/chats') {
      if (method !== 'GET') return notAllowed(res);
      return send(res, 200, { ok: true, chats: await opts.host.listQuarantineChats() });
    }

    if (path === '/v1/internal/privacy/release') {
      if (method !== 'POST') return notAllowed(res);
      const body = await readJson(req, res);
      if (body === undefined) return;
      const result = await opts.host.releaseQuarantine(jids(body.private), jids(body.aiOff));
      return send(res, 200, { ok: true, result });
    }

    if (path === '/v1/internal/media') {
      if (method !== 'POST') return notAllowed(res);
      const body = await readJson(req, res);
      if (body === undefined) return;
      const messageId = typeof body.messageId === 'string' ? body.messageId : '';
      if (!UUID.test(messageId)) return send(res, 400, { ok: false, error: 'bad_request' });
      const media = await opts.host.downloadGroupMedia(messageId);
      if (!media) return send(res, 404, { ok: false, error: 'not_found' });
      return send(res, 200, { ok: true, media: { s3Key: media.s3Key } });
    }

    if (path === '/v1/internal/stop') {
      if (method !== 'POST') return notAllowed(res);
      await opts.host.stop();
      return send(res, 200, { ok: true, stopped: true });
    }

    // Dev routes exist only in fake mode; without opts.dev the path falls through to the 404 below.
    if (opts.dev && (path === '/dev/inject' || path === '/dev/sent')) {
      let body: Record<string, unknown> | undefined;
      if (path === '/dev/inject' && method === 'POST') {
        body = await readJson(req, res);
        if (body === undefined) return;
      }
      const result = devRoute(method, path, opts.dev, body);
      if (!result) return send(res, 404, { ok: false, error: 'not_found' });
      let reply: { status: number; body: unknown };
      try { reply = result(); } catch { reply = { status: 500, body: { ok: false, error: 'internal' } }; }
      return send(res, reply.status, reply.body);
    }

    return send(res, 404, { ok: false, error: 'not_found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      // Never echo the error text: a driver error could carry a token or a phone number.
      if (!res.headersSent) send(res, 500, { ok: false, error: 'internal' });
    });
  });

  return {
    server,
    port: () => bound,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        // '127.0.0.1' literally: the control API never listens on a public interface.
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', onError);
          const addr = server.address();
          bound = typeof addr === 'object' && addr ? addr.port : port;
          resolve(bound);
        });
      }),
    close: async () => {
      if (bound === null) return;
      const p = new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
      server.closeAllConnections();   // a kept-alive client socket would hold close() open
      bound = null;
      await p;
    },
  };
}

/** Reads a JSON object body within BODY_LIMIT; answers and returns undefined when it is unusable. */
async function readJson(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json\b/i.test(type)) {
    send(res, 415, { ok: false, error: 'json_required' });
    return undefined;
  }
  const tooLarge = () => { send(res, 413, { ok: false, error: 'too_large' }); };
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > BODY_LIMIT) {
    tooLarge();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      const b = chunk as Buffer;
      size += b.length;
      if (size > BODY_LIMIT) {
        tooLarge();
        req.destroy();
        return undefined;
      }
      chunks.push(b);
    }
  } catch {
    return undefined;   // the client went away: nothing to answer
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    send(res, 400, { ok: false, error: 'bad_request' });
    return undefined;
  }
}

const notAllowed = (res: ServerResponse): void => send(res, 405, { ok: false, error: 'method_not_allowed' });

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}
