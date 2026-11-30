// Lead-written-adjacent (security). Socket.IO live updates (plan 8.4): every screen joins the room
// `account:<accountId>` taken ONLY from a verified access token, receives 'ui' envelopes, and catches up
// with 'catchup' { sessionId, sinceSeq } inside its own tenant.
// Rules implemented here:
//  - handshake auth.token is verified with verifyAccess; no token, bad token or expired token -> rejected;
//  - the account id comes from the token only; clients cannot join or leave any room;
//  - a socket is disconnected when its token expires;
//  - one dedicated pg Client LISTENs on the `ui` channel. Payload 'accountId:sessionId:seq'. The envelope is
//    loaded inside withTenant(pool, accountId) (RLS) and emitted through io.local (each API instance listens
//    itself, so local-only routing avoids duplicates behind a shared adapter);
//  - malformed payloads are ignored; a lost listener connection is re-established with backoff;
//  - more than limits.socketEventsPer10s incoming events in 10 s disconnects the client;
//  - catchup is paged (cap 5000 envelopes), oldest first, only for a session the token's tenant can see.
// Never log message text, phone numbers or tokens: logs carry ids only (CONTRACTS rule 7).
import type { Server as HttpServer } from 'node:http';
import pg from 'pg';
import { Server, type Socket } from 'socket.io';
import { withTenant } from '@mr-agent/db';
import { SOCKET_CATCHUP, SOCKET_EVENT, type UiEventEnvelope } from '@mr-agent/shared';
import { DEFAULT_LIMITS, type ApiDeps } from './deps';
import { verifyAccess } from './auth/tokens';
import { UI_NOTIFY_CHANNEL, listUiEvents } from '../../../packages/db/src/ui-events';

/** Must match withTenant: any account id that is not a uuid is never used in a query. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ROOM = (accountId: string) => `account:${accountId}`;
const PAGE = 500;
const CATCHUP_CAP = 5000;
const THROTTLE_WINDOW_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface SocketHandshake { userId: string; accountId: string; tokenExpMs: number }

/** Reads `exp` (seconds) from an already-verified token. null if absent. */
function tokenExpiryMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Pure: verifies the handshake token and returns what the connection may use. null = reject. */
export async function checkHandshake(deps: ApiDeps, token: unknown, now: Date): Promise<SocketHandshake | null> {
  if (typeof token !== 'string') return null;
  const claims = await verifyAccess(deps.jwtKey, token, now);
  if (!claims) return null;
  const exp = tokenExpiryMs(token);
  if (exp === null || exp <= now.getTime()) return null;
  // Clients may only supply the token; an accountId in the handshake is ignored (token wins).
  return { userId: claims.userId, accountId: claims.accountId, tokenExpMs: exp };
}

/** 'accountId:sessionId:seq' -> parts, or null when malformed (ignored by the listener). */
export function parsePayload(payload: unknown): { accountId: string; sessionId: string; seq: number } | null {
  if (typeof payload !== 'string' || payload.length > 256) return null;
  const parts = payload.split(':');
  if (parts.length !== 3) return null;
  const [accountId, sessionId, seqText] = parts;
  if (!UUID.test(accountId) || !UUID.test(sessionId) || !/^\d{1,9}$/.test(seqText)) return null;
  const seq = Number(seqText);
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  return { accountId, sessionId, seq };
}

/** Validity of a catchup request. Only this shape is accepted. */
export function parseCatchup(input: unknown): { sessionId: string; sinceSeq: number } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { sessionId, sinceSeq } = input as { sessionId?: unknown; sinceSeq?: unknown };
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
  if (typeof sinceSeq !== 'number' || !Number.isSafeInteger(sinceSeq) || sinceSeq < 0) return null;
  return { sessionId, sinceSeq };
}

/** Sliding-window throttle: hit() returns true when this event is over the limit. */
export class EventThrottle {
  private times: number[] = [];
  constructor(private max: number, private windowMs = THROTTLE_WINDOW_MS) {}
  hit(nowMs: number): boolean {
    const from = nowMs - this.windowMs;
    this.times = this.times.filter(t => t > from);
    // Record even a refused event: a client that keeps spamming stays over the limit.
    this.times.push(nowMs);
    return this.times.length > this.max;
  }
}

/**
 * Paged catch-up inside the token's tenant. Returns null when this tenant cannot see the session (the caller
 * must not reveal whether another tenant's session exists). Throws on a database failure.
 */
export async function catchupEnvelopes(deps: ApiDeps, accountId: string, sessionId: string, sinceSeq: number): Promise<UiEventEnvelope[] | null> {
  return withTenant(deps.pool, accountId, async db => {
    const visible = await db.query('SELECT 1 FROM wa_sessions WHERE id = $1', [sessionId]);
    if (visible.rowCount === 0) return null;
    const out: UiEventEnvelope[] = [];
    let cursor = sinceSeq;
    while (out.length < CATCHUP_CAP) {
      const limit = Math.min(PAGE, CATCHUP_CAP - out.length);
      const page = await listUiEvents(db, sessionId, cursor, limit);
      out.push(...page);
      if (page.length < limit) break;   // no more rows right now
      cursor = page[page.length - 1].seq;   // page until done, strictly increasing
    }
    return out;
  });
}

export interface AttachSocketOptions { listenUrl: string; adapter?: any; corsOrigins?: string[] }

export async function attachSocket(httpServer: HttpServer, deps: ApiDeps, opts: AttachSocketOptions): Promise<{ io: Server; close(): Promise<void> }> {
  if (!opts || typeof opts.listenUrl !== 'string' || !opts.listenUrl) throw new Error('attachSocket: listenUrl is required');
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const now = () => deps.now?.() ?? new Date();

  const serverOpts: Record<string, unknown> = {};
  if (opts.corsOrigins && opts.corsOrigins.length) serverOpts.cors = { origin: opts.corsOrigins };
  if (opts.adapter) serverOpts.adapter = opts.adapter;
  // Fastify's http server satisfies Socket.IO's expectations; the cast is only the type seam.
  const io = new Server(httpServer as unknown as ConstructorParameters<typeof Server>[0], serverOpts as never);

  // --- handshake: token only, never the client's word --------------------------------------------------
  io.use(async (socket, next) => {
    try {
      const hs = await checkHandshake(deps, socket.handshake.auth?.token, now());
      if (!hs) return next(new Error('unauthorized'));
      socket.data.accountId = hs.accountId;
      socket.data.userId = hs.userId;
      socket.data.tokenExpMs = hs.tokenExpMs;
      socket.data.throttle = new EventThrottle(limits.socketEventsPer10s);
      next();
    } catch {
      next(new Error('unauthorized'));   // one generic reason: never echo why a token failed
    }
  });

  io.on('connection', (socket: Socket) => {
    const accountId = socket.data.accountId as string;
    // The room comes from the token. A client-sent room name is ignored.
    void socket.join(ACCOUNT_ROOM(accountId));

    // Token expiry: disconnect when the access token runs out (no refresh over the socket).
    const expiresIn = (socket.data.tokenExpMs as number) - now().getTime();
    const timer = setTimeout(() => socket.disconnect(true), Math.min(Math.max(expiresIn, 0), MAX_TIMER_MS));
    socket.on('disconnect', () => clearTimeout(timer));

    socket.on(SOCKET_CATCHUP, (input: unknown, ack?: unknown) => {
      const reply = typeof ack === 'function' ? ack as (r: unknown) => void : () => undefined;
      if (!socket.connected) return;
      const req = parseCatchup(input);
      if (!req) return reply({ error: 'invalid_request' });
      catchupEnvelopes(deps, accountId, req.sessionId, req.sinceSeq).then(
        envs => {
          // not_found for an invisible session: never reveal whether another tenant's session exists.
          if (!envs) return reply({ error: 'not_found' });
          // In order, to this socket only: the reconnect resumes exactly where the screen left off. The screen
          // already has everything up to its cursor, so anything at or below it is not stale-replayed.
          const missed = envs.filter(e => e.seq > req.sinceSeq);
          for (const e of missed) if (socket.connected) socket.emit(SOCKET_EVENT, e);
          reply({ sessionId: req.sessionId, count: missed.length, lastSeq: missed.length ? missed[missed.length - 1].seq : req.sinceSeq });
        },
        () => reply({ error: 'unavailable' }),
      );
    });

    // Plan 8.4: more than limits.socketEventsPer10s events in 10 s disconnects the client. onAny sees every
    // incoming event before the handlers above, so nothing more is processed once the limit is passed.
    socket.onAny(() => {
      const throttle = socket.data.throttle as EventThrottle;
      if (throttle.hit(now().getTime())) socket.disconnect(true);
    });
  });

  // --- LISTEN ui on one dedicated connection, reconnect with backoff ------------------------------------
  let stopped = false;
  let client: pg.Client | null = null;
  let backoff = 250;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let connecting: Promise<void> | null = null;

  /** Loads the envelope for a notify payload inside the tenant and emits it locally. Ids only in logs. */
  async function forward(payload: unknown): Promise<void> {
    const p = parsePayload(payload);
    if (!p) return;   // malformed payload: ignore
    try {
      const envs = await withTenant(deps.pool, p.accountId, db => listUiEvents(db, p.sessionId, p.seq - 1, 1));
      const env = envs.find(e => e.seq === p.seq);
      if (!env) return;   // not visible (yet): the client's catchup cursor covers it
      io.local.to(ACCOUNT_ROOM(p.accountId)).emit(SOCKET_EVENT, env);
    } catch {
      // DB hiccup: no gap is lost, the client's catchup cursor repairs it. Nothing sensitive is logged.
    }
  }

  function schedule() {
    if (stopped || retryTimer) return;
    const wait = backoff;
    backoff = Math.min(backoff * 2, 10_000);
    retryTimer = setTimeout(() => { retryTimer = null; void connect(); }, wait);
  }

  function connect(): Promise<void> {
    if (connecting) return connecting;
    connecting = (async () => {
      if (stopped) return;
      const c = new pg.Client({ connectionString: opts.listenUrl });
      // A broken listener connection ends up in 'end'/'error'; the handler below schedules a retry.
      c.on('error', () => { if (client === c) { client = null; schedule(); } });
      c.on('end', () => { if (client === c) { client = null; schedule(); } });
      c.on('notification', (msg: { channel: string; payload?: string }) => {
        if (msg.channel !== UI_NOTIFY_CHANNEL) return;
        void forward(msg.payload);
      });
      try {
        await c.connect();
        await c.query(`LISTEN "${UI_NOTIFY_CHANNEL}"`);
        if (stopped) { await c.end().catch(() => undefined); return; }
        client = c;
        backoff = 250;   // connected again: reset the backoff
      } catch {
        await c.end().catch(() => undefined);
        schedule();      // could not listen: retry with backoff, never spin
      }
    })().finally(() => { connecting = null; });
    return connecting;
  }

  await connect();

  let closed = false;
  return {
    io,
    async close() {
      if (closed) return;
      closed = true;
      stopped = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      const c = client;
      client = null;
      // Close Socket.IO first so no client keeps a half-open session, then release the listener connection.
      await new Promise<void>(resolve => io.close(() => resolve()));
      if (c) { await c.query('UNLISTEN *').catch(() => undefined); await c.end().catch(() => undefined); }
      await connecting?.catch(() => undefined);
    },
  };
}

