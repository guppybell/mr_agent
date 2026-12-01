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
import { buildSocketCorsOptions } from './app';
import { UI_NOTIFY_CHANNEL, listUiEvents } from '../../../packages/db/src/ui-events';

/** Must match withTenant: any account id that is not a uuid is never used in a query. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ROOM = (accountId: string) => `account:${accountId}`;
const PAGE = 500;
const CATCHUP_CAP = 5000;
const THROTTLE_WINDOW_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface SocketHandshake { userId: string; accountId: string; familyId: string; tokenExpMs: number }

/** The sign-in behind one live socket: the token's family. A revoked family cuts every socket holding it. */
export interface SocketSignIn { accountId: string; familyId: string }

/**
 * Live sockets keyed by `accountId:familyId`, in-process. Socket.IO's local adapter keeps every socket in the
 * instance that holds it, so a revoke only has to reach the sockets of this process (one worker per instance).
 * Module state on purpose: the auth service (which runs inside Fastify) disconnects them without a circular
 * import of the HTTP server.
 */
const LIVE = new Map<string, Set<Socket>>();
const signInKey = (accountId: string, familyId: string) => `${accountId}:${familyId}`;
const deviceKey = (accountId: string, deviceId: string) => `${accountId}:device:${deviceId}`;
/**
 * Sign-ins revoked by this process while their access tokens may still be valid. In memory only, on purpose: a
 * socket lives in the process that holds it, so only that process has to remember the revoke. Nothing here is
 * logged or persisted: ids of sign-ins are enough and must not be written to Redis or disk.
 */
const REVOKED_SIGN_INS = new Set<string>();

function remember(s: SocketSignIn, socket: Socket) {
  const key = signInKey(s.accountId, s.familyId);
  const set = LIVE.get(key);
  if (set) set.add(socket); else LIVE.set(key, new Set([socket]));
}

function forget(s: SocketSignIn, socket: Socket) {
  const key = signInKey(s.accountId, s.familyId);
  const set = LIVE.get(key);
  if (!set) return;
  set.delete(socket);
  if (!set.size) LIVE.delete(key);
}

const liveSocketsFor = (accountId: string, familyId: string) => LIVE.get(signInKey(accountId, familyId))?.size ?? 0;

/**
 * Disconnects every socket authenticated with this sign-in (revoked refresh family, revoked device). Returns
 * how many sockets were cut, so callers can audit it. A client that reconnects gets a fresh handshake: the
 * token is verified and the revoked family is refused there.
 */
export function disconnectSignIn(accountId: string, familyId: string): number {
  const key = signInKey(accountId, familyId);
  const set = LIVE.get(key);
  if (!set) return 0;
  const victims = [...set];
  LIVE.delete(key);
  for (const s of victims) {
    try { s.disconnect(true); } catch { /* already gone: nothing left to cut */ }   // 'io server disconnect'
  }
  return victims.length;
}

/**
 * Cuts every live socket of this sign-in and remembers it as revoked, so a reconnect with a still-valid access
 * token is refused until it expires. Called by the auth service from inside its own transaction on the
 * connection that triggered the revoke (token reuse), so nothing here may throw or await: the caller's row
 * update must not be rolled back by a socket-side problem.
 */
export function revokeSignInSockets(accountId: string, familyId: string, deviceId?: string | null): number {
  REVOKED_SIGN_INS.add(signInKey(accountId, familyId));
  if (deviceId) REVOKED_SIGN_INS.add(deviceKey(accountId, deviceId));
  return disconnectSignIn(accountId, familyId);
}

/** Handshake check: true once this sign-in (refresh family) or its device was revoked on this process. */
export function isSignInRevoked(accountId: string, familyId: string, deviceId?: string | null): boolean {
  return REVOKED_SIGN_INS.has(signInKey(accountId, familyId)) || (!!deviceId && REVOKED_SIGN_INS.has(deviceKey(accountId, deviceId)));
}

/** Test helper: how many sockets this process still holds for a sign-in. */
export function liveSockets(accountId: string, familyId: string): number {
  return liveSocketsFor(accountId, familyId);
}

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
  // A revoked sign-in never gets a (re)connection, even while its access token is still valid.
  try { if (deps.auth.isSignInRevoked(claims.accountId, claims.familyId, claims.deviceId)) return null; } catch { return null; }
  // Clients may only supply the token; an accountId in the handshake is ignored (token wins).
  return { userId: claims.userId, accountId: claims.accountId, familyId: claims.familyId, tokenExpMs: exp };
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
  // Handshake CORS (plan 8.4 + the CORS job): polling preflights get the WEB_ORIGINS headers, every
  // non-allowed origin's request is rejected (403) by engine.io. Allowed origins are also enforced
  // below as allowRequest, so a WebSocket upgrade from a foreign origin never reaches a handshake.
  if (opts.corsOrigins && opts.corsOrigins.length) {
    const corsOpts = buildSocketCorsOptions(opts.corsOrigins);
    serverOpts.cors = corsOpts;
    const allowed = new Set(corsOpts.origin);
    serverOpts.allowRequest = (req: { headers: { origin?: string | string[] } }, cb: (err: Error | null, ok?: boolean) => void) => {
      const h = req.headers?.origin;
      const origin = Array.isArray(h) ? h[0] : h;
      // No origin header = a non-browser client (curl, our own services): same rule as the REST app.
      if (origin === undefined) return cb(null, true);
      return cb(null, allowed.has(origin));
    };
  }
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
      socket.data.familyId = hs.familyId;
      socket.data.tokenExpMs = hs.tokenExpMs;
      socket.data.throttle = new EventThrottle(limits.socketEventsPer10s);
      next();
    } catch {
      next(new Error('unauthorized'));   // one generic reason: never echo why a token failed
    }
  });

  io.on('connection', (socket: Socket) => {
    const accountId = socket.data.accountId as string;
    // The sign-in this socket belongs to: a revoke of the family (or its device) disconnects it at once.
    const signIn: SocketSignIn = { accountId, familyId: socket.data.familyId as string };
    remember(signIn, socket);
    socket.on('disconnect', () => forget(signIn, socket));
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

