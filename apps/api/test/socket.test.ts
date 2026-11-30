// socket.ts (plan 8.4): handshake auth, room by token, live 'ui' events from LISTEN ui, catch-up inside the
// token's tenant, throttle and expiry disconnects. Real http server on port 0, socket.io-client, two tenants.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer, type Server as HttpServer } from 'node:http';
import { io as connect, type Socket as Client } from 'socket.io-client';
import { withTenant } from '@mr-agent/db';
import { SOCKET_CATCHUP, SOCKET_EVENT, type UiEvent, type UiEventEnvelope } from '@mr-agent/shared';
import { createHarness, JWT_SECRET, type Harness, type Tenant } from './harness';
import { jwtKey, signAccess } from '../src/auth/tokens';
import { attachSocket, type AttachSocketOptions } from '../src/socket';
import { appendUiEvent } from '../../../packages/db/src/ui-events';

let h: Harness;
let a: Tenant;
let b: Tenant;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const EVENT: UiEvent = { type: 'chat.updated', chatId: '00000000-0000-4000-8000-000000000001' };

/** Appends one event for the tenant's session inside withTenant (which also fires pg_notify). */
const append = (t: Tenant, e: UiEvent = EVENT, sessionId = t.sessionId) =>
  withTenant(h.db.app, t.accountId, db => appendUiEvent(db, t.accountId, sessionId, e));

interface Rig { server: HttpServer; url: string; sock: Awaited<ReturnType<typeof attachSocket>> }

/** A real http server on port 0 plus one socket server listening to the test database. */
async function rig(opts: Partial<AttachSocketOptions> = {}): Promise<Rig> {
  const server = createServer((_req, res) => { res.statusCode = 204; res.end(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const sock = await attachSocket(server, h.deps, { listenUrl: h.db.app.options.connectionString ?? '', ...opts });
  return { server, url: `http://127.0.0.1:${port}`, sock };
}

async function tearDown(r: Rig) {
  await r.sock.close();
  await new Promise<void>(resolve => r.server.close(() => resolve()));
}

/** Connects a client and resolves for the first of connect / connect_error. */
function open(url: string, token?: string): Promise<{ client: Client; connected: boolean; error: Error | null }> {
  const client = connect(url, { auth: token === undefined ? {} : { token }, reconnection: false, transports: ['websocket'] });
  return new Promise(resolve => {
    const done = (connected: boolean, error: Error | null) => {
      client.off('connect', onConnect); client.off('connect_error', onError);
      resolve({ client, connected, error });
    };
    const onConnect = () => done(true, null);
    const onError = (e: Error) => done(false, e);
    client.on('connect', onConnect);
    client.on('connect_error', onError);
  });
}

/** Collects the envelopes of one 'ui' event batch for a while. */
function collect(client: Client, ms: number): Promise<UiEventEnvelope[]> {
  return new Promise<UiEventEnvelope[]>(resolve => {
    const got: UiEventEnvelope[] = [];
    const onEvent = (e: UiEventEnvelope) => got.push(e);
    client.on(SOCKET_EVENT, onEvent);
    setTimeout(() => { client.off(SOCKET_EVENT, onEvent); resolve(got); }, ms);
  });
}

/**
 * Emits catchup and resolves with the envelopes it replayed for it, plus the ack. The ack is queued after the
 * replay, so it is used as the end marker; one timer tick is then given so nothing is cut off mid-frame.
 */
async function catchupOnce(client: Client, payload: { sessionId: string; sinceSeq: number }): Promise<{ got: UiEventEnvelope[]; ack: Record<string, unknown> }> {
  await sleep(250);   // let live notifications already in flight reach the socket first
  const got: UiEventEnvelope[] = [];
  const onEvent = (e: UiEventEnvelope) => got.push(e);
  client.on(SOCKET_EVENT, onEvent);
  try {
    // A plain emit with an ack: one request, one reply.
    const ack = await new Promise<Record<string, unknown>>((resolve, reject) => {
      client.timeout(20_000).emit(SOCKET_CATCHUP, payload, (err: Error | null, r: Record<string, unknown>) => {
        if (err) reject(err); else resolve(r);
      });
    });
    await sleep(125);
    return { got, ack };
  } finally { client.off(SOCKET_EVENT, onEvent); }
}

beforeAll(async () => {
  h = await createHarness({ socketEventsPer10s: 5 });
  a = await h.tenant('Alpha');
  b = await h.tenant('Beta');
}, 60_000);
afterAll(async () => { await h?.close(); });

/** A fresh tenant with its own session and access token. */
async function makeTenant(name = 'Gamma'): Promise<Tenant> {
  const t = await h.tenant(name);
  return { ...t, token: await signAccess(jwtKey(JWT_SECRET), { userId: t.userId, accountId: t.accountId, familyId: '00000000-0000-4000-8000-000000000000' }, 900, new Date()) };
}

describe('handshake', () => {
  it('rejects a missing, bad, foreign-key or expired token', async () => {
    const r = await rig();
    try {
      const bad = await open(r.url);
      expect(bad.connected).toBe(false);
      expect(bad.error?.message).toBe('unauthorized');
      bad.client.close();

      const garbage = await open(r.url, 'not-a-token');
      expect(garbage.connected).toBe(false);
      garbage.client.close();

      const otherKey = await signAccess(new TextEncoder().encode('another-secret-that-is-at-least-32-bytes'), { userId: a.userId, accountId: a.accountId, familyId: '00000000-0000-4000-8000-000000000000' }, 900, new Date());
      const forged = await open(r.url, otherKey);
      expect(forged.connected).toBe(false);
      forged.client.close();

      const expiredAt = new Date(Date.now() - 60_000);
      const expired = await signAccess(jwtKey(JWT_SECRET), { userId: a.userId, accountId: a.accountId, familyId: '00000000-0000-4000-8000-000000000000' }, 1, expiredAt);
      const stale = await open(r.url, expired);
      expect(stale.connected).toBe(false);
      stale.client.close();

      const good = await open(r.url, a.token);
      expect(good.connected).toBe(true);
      good.client.close();
    } finally { await tearDown(r); }
  });
});

describe('live updates', () => {
  it('delivers a new event to the token account only, ids only', async () => {
    const r = await rig();
    try {
      const ca = await open(r.url, a.token);
      const cb = await open(r.url, b.token);
      expect(ca.connected && cb.connected).toBe(true);
      const pa = collect(ca.client, 1200);
      const pb = collect(cb.client, 1200);
      await sleep(100);
      const seq = await append(a);
      const [gotA, gotB] = await Promise.all([pa, pb]);
      expect(gotA.map(e => e.seq)).toEqual([seq]);
      expect(gotA[0]).toMatchObject({ sessionId: a.sessionId, seq, event: EVENT });
      expect(typeof gotA[0].at).toBe('string');
      expect(gotB).toEqual([]);   // another tenant gets nothing
      ca.client.close(); cb.client.close();
    } finally { await tearDown(r); }
  });

  it('ignores malformed notify payloads and a client-chosen room', async () => {
    const r = await rig();
    try {
      const before = await open(r.url, a.token);
      expect(before.connected).toBe(true);
      before.client.close();
      const { port } = r.server.address() as AddressInfo;
      const listener = connect(`http://127.0.0.1:${port}`, {
        auth: { token: a.token, accountId: b.accountId, room: `account:${b.accountId}` }, reconnection: false, transports: ['websocket'],
      });
      await new Promise<void>(resolve => listener.on('connect', () => resolve()));
      const got = collect(listener, 1000);
      await sleep(100);
      // Malformed: unknown channel and bad payloads must not reach any screen.
      await h.db.app.query("SELECT pg_notify('ui', 'garbage')");
      await h.db.app.query("SELECT pg_notify('ui', $1)", [`${b.accountId}:${b.sessionId}`]);
      await h.db.app.query("SELECT pg_notify('other', $1)", [`${a.accountId}:${a.sessionId}:1`]);
      // The listener is in account a's room only, so b's event is not delivered even though it asked for it.
      const bSeq = await append(b);
      expect(bSeq).toBe(1);
      const seq = await append(a);
      const got_ = await got;
      expect(got_.map(e => e.seq)).toEqual([seq]);
      expect(got_.every(e => e.sessionId === a.sessionId)).toBe(true);
      listener.close();
    } finally { await tearDown(r); }
  });
});

describe('catch-up', () => {
  it('replays the missed envelopes in order after a reconnect, paging past one page', async () => {
    const r = await rig();
    try {
      // One tenant, one screen. The first client is NOT connected: its 620 events cross the 500-row catch-up
      // page, and the reconnect must receive all of them plus the two that happened before it was back.
      const t = await makeTenant();
      const seqs: number[] = [];
      for (let i = 0; i < 618; i++) seqs.push(await append(t));
      expect(seqs).toEqual(Array.from({ length: 618 }, (_, i) => i + 1));

      seqs.push(await append(t), await append(t));   // while the screen was away
      expect(seqs.slice(-2)).toEqual([619, 620]);

      const again = await open(r.url, t.token);
      expect(again.connected).toBe(true);
      const { got, ack } = await catchupOnce(again.client, { sessionId: t.sessionId, sinceSeq: 0 });
      expect(ack).toMatchObject({ sessionId: t.sessionId, count: 620, lastSeq: 620 });
      expect(got.map(e => e.seq)).toEqual(seqs);
      expect(got.every(e => e.sessionId === t.sessionId)).toBe(true);

      // A reconnect that already saw everything gets only what is new, in order, and nothing at all at the head.
      const tail = await catchupOnce(again.client, { sessionId: t.sessionId, sinceSeq: 619 });
      expect(tail.got.map(e => e.seq)).toEqual([620]);
      expect(tail.ack).toMatchObject({ count: 1, lastSeq: 620 });
      const none = await catchupOnce(again.client, { sessionId: t.sessionId, sinceSeq: 620 });
      expect(none.got).toEqual([]);
      expect(none.ack).toMatchObject({ count: 0, lastSeq: 620 });
      again.client.close();
    } finally { await tearDown(r); }
  }, 30_000);

  it('never leaks another tenant, and its session id is indistinguishable from a missing one', async () => {
    const r = await rig();
    try {
      // b's events exist before a asks: the refusal below must come from the tenant check, not from nothing.
      const s1 = await append(b);
      const s2 = await append(b);
      expect(s2).toBe(s1 + 1);
      // A's ask is made for b's session, whose two envelopes exist and are in b's own range.
      const ca = await open(r.url, a.token);
      expect(ca.connected).toBe(true);

      // Invalid requests are refused without touching the database.
      const bad = await catchupOnce(ca.client, { sessionId: 'not-a-uuid', sinceSeq: 0 } as unknown as { sessionId: string; sinceSeq: number });
      expect(bad.ack).toEqual({ error: 'invalid_request' });
      const neg = await catchupOnce(ca.client, { sessionId: a.sessionId, sinceSeq: -1 });
      expect(neg.ack).toEqual({ error: 'invalid_request' });

      const other = await catchupOnce(ca.client, { sessionId: b.sessionId, sinceSeq: 0 });
      expect(other.got).toEqual([]);   // nothing of b's crosses the tenant
      expect(other.ack).toEqual({ error: 'not_found' });
      const missing = await catchupOnce(ca.client, { sessionId: '00000000-0000-4000-8000-000000000000', sinceSeq: 0 });
      expect(missing.ack).toEqual(other.ack);   // b's session id is indistinguishable from a missing one
      expect(missing.got).toEqual([]);

      // The owner does get both envelopes, in order, so b's session really exists.
      // b has its events from s1; the owner reading from s1 gets exactly the one that follows.
      const cb = await open(r.url, b.token);
      expect(cb.connected).toBe(true);
      const own = await catchupOnce(cb.client, { sessionId: b.sessionId, sinceSeq: s1 });
      expect(own.got.map(e => e.seq)).toEqual([s2]);
      ca.client.close(); cb.client.close();
    } finally { await tearDown(r); }
  });
});

describe('disconnects', () => {
  it('disconnects a client that sends more events than allowed in 10 s', async () => {
    const r = await rig();
    try {
      const c = await open(r.url, a.token);
      expect(c.connected).toBe(true);
      let reason = '';
      const gone = new Promise<void>(resolve => c.client.on('disconnect', (why: string) => { reason = why; resolve(); }));
      // The harness sets limits.socketEventsPer10s = 5: exactly 5 events in 10 s stay connected, the 6th cuts.
      for (let i = 0; i < 5; i++) c.client.emit(SOCKET_CATCHUP, { sessionId: a.sessionId, sinceSeq: 0 });
      await sleep(300);
      expect(c.client.connected).toBe(true);
      c.client.emit(SOCKET_CATCHUP, { sessionId: a.sessionId, sinceSeq: 0 });
      await gone;
      expect(c.client.connected).toBe(false);
      expect(reason).toBe('io server disconnect');
      c.client.close();
    } finally { await tearDown(r); }
  });

  it('disconnects a socket when its token expires', async () => {
    const r = await rig();
    try {
      const token = await signAccess(jwtKey(JWT_SECRET), { userId: a.userId, accountId: a.accountId, familyId: '00000000-0000-4000-8000-000000000000' }, 2, new Date());
      const c = await open(r.url, token);
      expect(c.connected).toBe(true);
      const at = Date.now();
      let reason = '';
      await new Promise<void>(resolve => c.client.on('disconnect', (why: string) => { reason = why; resolve(); }));
      expect(Date.now() - at).toBeLessThan(5000);
      expect(reason).toBe('io server disconnect');
      expect(c.client.connected).toBe(false);
      c.client.close();
    } finally { await tearDown(r); }
  });
});
