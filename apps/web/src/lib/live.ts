// Live updates: the Socket.IO client (contract packages/shared/src/events.ts).
// Connects to the API with auth { token }, listens for 'ui' envelopes, and on every (re)connect asks
// 'catchup' { sessionId, sinceSeq } from the last seq we persisted for each session, so a screen that
// was offline gets the missed events in order. Duplicates (seq <= lastSeq) are dropped.
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { SOCKET_CATCHUP, SOCKET_EVENT } from '@mr-agent/shared';
import type { UiEvent, UiEventEnvelope } from '@mr-agent/shared';
import type { KV } from './offline-queue';

export const SEQ_KEY = 'mr-agent.live.seq';

export interface LiveOptions {
  url: string;
  /** Access token (or a getter), read at connect time. null = not signed in: no connection. */
  token: string | null | (() => string | null);
  /** Where lastSeq per session is persisted; localStorage-like. */
  storage: KV;
}

export interface Live {
  /** Listens for envelopes. Returns an unsubscribe function. */
  subscribe(fn: (e: UiEventEnvelope) => void): () => void;
  /** Listens for connection state. Calls fn(connected()). Returns an unsubscribe function. */
  onStatus(fn: (up: boolean) => void): () => void;
  connected(): boolean;
  /** Last seq delivered (or requested) for a session; 0 when unknown. */
  lastSeq(sessionId: string): number;
  /** Starts following a session from `since` (its persisted seq when omitted) and sends catchup if connected. */
  track(sessionId: string, since?: number): void;
  /** Feeds an envelope to local state/subscribers as if it arrived (drops duplicates and stale seqs). */
  receive(env: UiEventEnvelope): void;
  close(): void;
}

type SeqMap = Record<string, number>;

function readMap(kv: KV): SeqMap {
  try {
    const raw = kv.getItem(SEQ_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: SeqMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function isEnvelope(v: unknown): v is UiEventEnvelope {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Partial<UiEventEnvelope>;
  return typeof e.sessionId === 'string' && typeof e.seq === 'number'
    && typeof e.event === 'object' && e.event !== null && typeof (e.event as UiEvent).type === 'string';
}

export function createLive(opts: LiveOptions): Live {
  const seqs: SeqMap = readMap(opts.storage);
  const subs = new Set<(e: UiEventEnvelope) => void>();
  const statusSubs = new Set<(up: boolean) => void>();
  // Sessions we follow; catchup is sent for each on (re)connect.
  const tracked = new Set<string>();
  let up = false;
  let closed = false;
  let socket: Socket | null = null;

  const tokenOf = (): string | null => {
    try { return typeof opts.token === 'function' ? opts.token() : opts.token; } catch { return null; }
  };

  function persist(): void {
    try { opts.storage.setItem(SEQ_KEY, JSON.stringify(seqs)); } catch { /* storage full or blocked: keep in memory */ }
  }

  function setStatus(next: boolean): void {
    if (up === next) return;
    up = next;
    for (const fn of [...statusSubs]) {
      try { fn(next); } catch (err) { console.error(err); }
    }
  }

  function receive(env: UiEventEnvelope): void {
    if (closed) return;
    const last = seqs[env.sessionId] ?? 0;
    if (env.seq <= last) return; // duplicate or stale
    seqs[env.sessionId] = env.seq;
    tracked.add(env.sessionId);
    persist();
    for (const fn of [...subs]) {
      try { fn(env); } catch (err) { console.error(err); } // one bad subscriber must not stop the others
    }
  }

  function sendCatchup(sessionId: string): void {
    if (!socket || !up) return;
    socket.emit(SOCKET_CATCHUP, { sessionId, sinceSeq: seqs[sessionId] ?? 0 });
  }

  function sendAllCatchup(): void {
    // A cursor in storage means "catch up everything after it" for that session, even if this screen
    // has not called track() yet (fresh page load, browser restart).
    for (const id of Object.keys(seqs)) tracked.add(id);
    for (const id of tracked) sendCatchup(id);
  }

  /** Follows a session from `since` (its persisted seq when omitted) and asks for catchup if connected. */
  function track(sessionId: string, since?: number): void {
    tracked.add(sessionId);
    if (since !== undefined && since < (seqs[sessionId] ?? 0)) {
      // Explicitly ask from earlier than what we hold: lower the cursor so the replay is not dropped.
      seqs[sessionId] = Math.max(0, since);
      persist();
    }
    if (up) sendCatchup(sessionId);
  }

  function connect(): void {
    if (closed || socket) return;
    const token = tokenOf();
    if (!token) return; // not signed in yet: subscribe()/onStatus()/track() retries when a token appears
    const s: Socket = io(opts.url, { auth: { token }, reconnection: true, transports: ['websocket', 'polling'] });
    socket = s;
    s.on('connect', () => {
      setStatus(true);
      sendAllCatchup();
    });
    s.on('disconnect', () => setStatus(false));
    s.on(SOCKET_EVENT, (env: unknown) => { if (isEnvelope(env)) receive(env); });
  }

  // Connect right away when a token is available; otherwise the first subscribe/track retries.
  const start = (): void => {
    if (!socket) {
      if (tokenOf()) connect();
    }
  };

  return {
    subscribe(fn) {
      subs.add(fn);
      start();
      return () => { subs.delete(fn); };
    },
    onStatus(fn) {
      statusSubs.add(fn);
      start();
      try { fn(up); } catch (err) { console.error(err); }
      return () => { statusSubs.delete(fn); };
    },
    connected: () => up,
    lastSeq: (sessionId) => seqs[sessionId] ?? 0,
    track(sessionId, since) {
      track(sessionId, since);
      // Connected but never followed anything: make sure a socket exists for later catchups.
      if (!socket && tokenOf()) connect();
    },
    receive,
    close() {
      closed = true;
      const s = socket;
      socket = null;
      if (s) {
        s.removeAllListeners();
        s.disconnect();
        s.close();
      }
      setStatus(false);
      subs.clear();
      statusSubs.clear();
    },
  };
}
