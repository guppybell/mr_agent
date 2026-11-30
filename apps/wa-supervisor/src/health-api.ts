// Internal health API of the supervisor (plan 4.12 "Watchdogs and health", plan 8.1).
//
// - Bound to 127.0.0.1 ONLY: the supervisor is internal; apps/api is the only public backend entry point.
// - Every request needs `Authorization: Bearer <INTERNAL_TOKEN>`, compared with timingSafeEqual on equal
//   lengths (a token of a different length is refused without a comparison).
// - Any request carrying an `Origin` header is refused: browsers send Origin on cross-origin requests, so
//   this blocks a web page from driving the internal API through a user's machine (DNS rebinding, or
//   poking localhost). Our service-to-service calls never send Origin.
// - Routes return ids, states and counters only; never message text, phone numbers, tokens or keys.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { PORTS } from '@mr-agent/shared';
import type { SessionStatus } from './registry';
import type { RelinkItem } from './relink-queue';
import type { SessionRegistry } from './registry';
import type { RelinkQueue } from './relink-queue';

/** What the API needs from the registry and the re-link queue (the real objects, or fakes in tests). */
export interface HealthApiDeps {
  status(): SessionStatus[];
  /** Reconcile once (start the sessions that should run). */
  start(): Promise<unknown>;
  /** Agent finished re-linking: sessionId, accountId, then a 'connecting' state again. */
  clearRelink(sessionId: string, accountId: string): Promise<boolean>;
  relinkList(): Promise<RelinkItem[]>;
}

export interface HealthApiOptions {
  deps: HealthApiDeps;
  /** The shared INTERNAL_TOKEN (ENV.INTERNAL_TOKEN). An empty token refuses every request. */
  token: string;
  /** Default PORTS.supervisor (4200). */
  port?: number;
  now?: () => number;
}

export interface HealthSnapshot {
  ok: boolean;
  at: string;
  sessions: SessionStatus[];
  relink: RelinkItem[];
}

export interface HealthApi {
  /** The node http server; binds 127.0.0.1 only (call listen()). */
  server: Server;
  /** Starts listening and resolves with the bound port (pass port 0 in tests for a free port). */
  listen(): Promise<number>;
  port(): number | null;
  snapshot(): Promise<HealthSnapshot>;
  close(): Promise<void>;
}

/** Constant-time bearer check. Lengths must match before timingSafeEqual (it throws otherwise). */
export function tokenMatches(expected: string, header: string | string[] | undefined): boolean {
  if (!expected || typeof header !== 'string') return false;
  if (!header.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const want = Buffer.from(expected, 'utf8');
  if (given.length !== want.length) return false;
  return timingSafeEqual(given, want);
}

/** Builds the API (not yet listening). */
export function createHealthApi(opts: HealthApiOptions): HealthApi {
  const port = opts.port ?? PORTS.supervisor;
  const now = opts.now ?? (() => Date.now());
  let bound: number | null = null;

  const snapshot = async (): Promise<HealthSnapshot> => ({
    ok: true,
    at: new Date(now()).toISOString(),
    sessions: opts.deps.status(),
    relink: await opts.deps.relinkList(),
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Origin is refused first, whatever the route and whatever the token.
    if (req.headers.origin !== undefined) return send(res, 403, { error: 'origin_not_allowed' });
    if (!tokenMatches(opts.token, req.headers.authorization)) return send(res, 401, { error: 'unauthorized' });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/health') return send(res, 200, await snapshot());
    if (method === 'GET' && path === '/v1/internal/sessions') return send(res, 200, { sessions: opts.deps.status() });
    if (method === 'GET' && path === '/v1/internal/relink') return send(res, 200, { relink: await opts.deps.relinkList() });

    const m = /^\/v1\/internal\/relink\/([0-9a-fA-F-]{36})\/(start|clear)$/.exec(path);
    if (method === 'POST' && m) {
      const sessionId = m[1];
      const item = (await opts.deps.relinkList()).find(r => r.sessionId === sessionId);
      if (!item) return send(res, 404, { error: 'not_queued' });
      if (m[2] === 'start') {
        await opts.deps.start();
        const owned = opts.deps.status().some(s => s.sessionId === sessionId && s.owner);
        return send(res, 200, { sessionId, owner: owned });
      }
      const cleared = await opts.deps.clearRelink(sessionId, item.accountId);
      return send(res, 200, { sessionId, cleared });
    }
    return send(res, 404, { error: 'not_found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      // Never echo the error text: a driver error could carry a token or a phone number.
      if (!res.headersSent) send(res, 500, { error: 'internal' });
    });
  });

  return {
    server,
    port: () => bound,
    snapshot,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        // '127.0.0.1' literally: the internal API never listens on a public interface.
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
      // Keep-alive sockets from a test client would otherwise hold close() open.
      server.closeAllConnections();
      bound = null;
      await p;
    },
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

/** Wires the real registry and re-link queue into the API (type-only imports keep the modules apart). */
export function healthApiDeps(
  registry: Pick<SessionRegistry, 'status' | 'start'>,
  relink: Pick<RelinkQueue, 'listOrEmpty' | 'clear'>,
): HealthApiDeps {
  return {
    status: () => registry.status(),
    start: () => registry.start(),
    clearRelink: (sessionId, accountId) => relink.clear(sessionId, accountId),
    relinkList: () => relink.listOrEmpty(),
  };
}
