// socket.ts + auth: when a sign-in is revoked (sign-out, refresh-token reuse, revoked device) every Socket.IO
// connection authenticated with it is disconnected at once, instead of staying open until its access token
// expires. Real http server on port 0, socket.io-client, the real AuthService over the test database.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer, type Server as HttpServer } from 'node:http';
import { io as connect, type Socket as Client } from 'socket.io-client';
import { SOCKET_CATCHUP, SOCKET_EVENT, type UiEvent, type UiEventEnvelope } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import { createHarness, JWT_SECRET, type Harness, type Tenant } from './harness';
import { jwtKey, signAccess, verifyAccess } from '../src/auth/tokens';
import { attachSocket, checkHandshake, liveSockets, type AttachSocketOptions } from '../src/socket';
import { totpAt } from '../src/auth/totp';
import { appendUiEvent } from '../../../packages/db/src/ui-events';

let h: Harness;
let a: Tenant;
let b: Tenant;

const EVENT: UiEvent = { type: 'chat.updated', chatId: '00000000-0000-4000-8000-000000000001' };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'POST', url, payload, headers });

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

/** Resolves with the disconnect reason when the server cuts this client. */
function gone(client: Client): Promise<string> {
  return new Promise<string>(resolve => client.once('disconnect', (why: string) => resolve(why)));
}

/** Collects the 'ui' envelopes for a while. */
function collect(client: Client, ms: number): Promise<UiEventEnvelope[]> {
  return new Promise<UiEventEnvelope[]>(resolve => {
    const got: UiEventEnvelope[] = [];
    const onEvent = (e: UiEventEnvelope) => got.push(e);
    client.on(SOCKET_EVENT, onEvent);
    setTimeout(() => { client.off(SOCKET_EVENT, onEvent); resolve(got); }, ms);
  });
}

const append = (t: Tenant, sessionId = t.sessionId) =>
  withTenant(h.db.app, t.accountId, db => appendUiEvent(db, t.accountId, sessionId, EVENT));

/**
 * Signs in over the real route and returns the token pair plus its family id (from the access token).
 * A TOTP code is single-use (last_step), so each call presents the step that follows the previous one and the
 * service clock is moved with it.
 */
let step = 0;
async function signIn(t: Tenant): Promise<{ accessToken: string; refreshToken: string; familyId: string }> {
  const at = new Date(Date.now() + ++step * 30_000);
  h.deps.auth.setClock(() => at);
  const r = await post('/v1/auth/verify', { email: t.email, code: totpAt(t.totpSecret, at) });
  expect(r.statusCode).toBe(200);
  const pair = r.json() as { accessToken: string; refreshToken: string };
  const claims = await verifyAccess(jwtKey(JWT_SECRET), pair.accessToken);
  expect(claims).not.toBeNull();
  return { ...pair, familyId: claims!.familyId };
}

/** A device row for the user (passkeys need WebAuthn; a session device is the same revocable sign-in row). */
async function device(t: Tenant, name: string): Promise<string> {
  return withTenant(h.db.app, t.accountId, async db => (await db.query<{ id: string }>(
    "INSERT INTO user_devices (account_id, user_id, kind, name) VALUES ($1, $2, 'session', $3) RETURNING id",
    [t.accountId, t.userId, name])).rows[0].id);
}

beforeAll(async () => {
  h = await createHarness({ loginPerMinutePerIp: 2000 });
  a = await h.tenant();
  b = await h.tenant();
}, 60_000);

afterAll(async () => { await h?.close(); });

describe('sign-out route', () => {
  it('disconnects every live socket of the sign-in at once and revokes the refresh family', async () => {
    const r = await rig();
    try {
      const s = await signIn(a);
      const c1 = await open(r.url, s.accessToken);
      const c2 = await open(r.url, s.accessToken);
      expect([c1.connected, c2.connected]).toEqual([true, true]);
      // Another sign-in of the same account stays untouched.
      const other = await signIn(a);
      const c3 = await open(r.url, other.accessToken);
      expect(c3.connected).toBe(true);
      expect(liveSockets(a.accountId, s.familyId)).toBe(2);

      const d1 = gone(c1.client), d2 = gone(c2.client);
      const at = Date.now();
      // The access token is still valid for 15 minutes: only the revoke can cut these sockets.
      const out = await post('/v1/auth/logout', {}, { authorization: `Bearer ${s.accessToken}` });
      expect(out.statusCode).toBe(204);
      expect(await d1).toBe('io server disconnect');
      expect(await d2).toBe('io server disconnect');
      expect(Date.now() - at).toBeLessThan(2000);
      expect([c1.client.connected, c2.client.connected]).toEqual([false, false]);
      expect(liveSockets(a.accountId, s.familyId)).toBe(0);
      expect(c3.client.connected).toBe(true);

      // The refresh token is dead, and a reconnect with the still-valid access token is refused.
      expect((await post('/v1/auth/refresh', { refreshToken: s.refreshToken })).statusCode).toBe(401);
      const again = await open(r.url, s.accessToken);
      expect(again.connected).toBe(false);
      expect(again.error?.message).toBe('unauthorized');
      again.client.close();

      c1.client.close(); c2.client.close(); c3.client.close();
    } finally { await tearDown(r); }
  });

  it('needs a valid bearer token', async () => {
    expect((await post('/v1/auth/logout', {})).statusCode).toBe(401);
    expect((await post('/v1/auth/logout', {}, { authorization: 'Bearer garbage' })).statusCode).toBe(401);
  });
});

describe('refresh-token reuse', () => {
  it('revokes the family and disconnects its sockets, never another sign-in of the account', async () => {
    const r = await rig();
    try {
      const s = await signIn(a);
      const c = await open(r.url, s.accessToken);
      const keep = await signIn(a);
      const c2 = await open(r.url, keep.accessToken);
      expect([c.connected, c2.connected]).toEqual([true, true]);

      const rotated = await post('/v1/auth/refresh', { refreshToken: s.refreshToken });
      expect(rotated.statusCode).toBe(200);
      expect(c.client.connected).toBe(true);   // a rotation alone is not a revoke

      const cut = gone(c.client);
      const reuse = await post('/v1/auth/refresh', { refreshToken: s.refreshToken });
      expect(reuse.statusCode).toBe(401);
      expect(await cut).toBe('io server disconnect');
      expect(c.client.connected).toBe(false);
      expect(c2.client.connected).toBe(true);
      expect((await post('/v1/auth/refresh', { refreshToken: rotated.json().refreshToken })).statusCode).toBe(401);
      expect((await open(r.url, s.accessToken)).connected).toBe(false);

      c.client.close(); c2.client.close();
    } finally { await tearDown(r); }
  });
});

describe('revoked device', () => {
  it('disconnects the sockets of that device only and refuses its reconnect', async () => {
    const r = await rig();
    try {
      const owner = await h.tenant();
      const dev = await device(owner, 'older phone');
      const s = await signIn(owner);
      await withTenant(h.db.app, owner.accountId, db =>
        db.query('UPDATE refresh_tokens SET device_id = $2 WHERE family_id = $1', [s.familyId, dev]));
      // The access token now carries the device (as one issued for that device would).
      const token = await signAccess(jwtKey(JWT_SECRET), { userId: owner.userId, accountId: owner.accountId, familyId: s.familyId, deviceId: dev }, 900, new Date());

      const c = await open(r.url, token);
      const keep = await open(r.url, owner.token);
      expect([c.connected, keep.connected]).toEqual([true, true]);

      const cut = gone(c.client);
      const out = await post('/v1/auth/logout/device', { deviceId: dev }, owner.h);
      expect(out.statusCode).toBe(204);
      expect(await cut).toBe('io server disconnect');
      expect(c.client.connected).toBe(false);
      expect(keep.client.connected).toBe(true);

      expect((await post('/v1/auth/refresh', { refreshToken: s.refreshToken })).statusCode).toBe(401);
      expect((await open(r.url, token)).connected).toBe(false);
      // The device (and the sign-in made on it) is remembered as revoked.
      expect(h.deps.auth.isSignInRevoked(owner.accountId, s.familyId, dev)).toBe(true);
      const row = await h.db.owner.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM user_devices WHERE id = $1', [dev]);
      expect(row.rows[0].revoked_at).not.toBeNull();

      c.client.close(); keep.client.close();
    } finally { await tearDown(r); }
  });

  it('refuses an unknown device id without touching anything', async () => {
    expect((await post('/v1/auth/logout/device', { deviceId: 'not-a-uuid' }, a.h)).statusCode).toBe(400);
  });
});

describe('handshake and live delivery', () => {
  it('checkHandshake carries the sign-in family and refuses a revoked one', async () => {
    const t = await h.tenant();
    const familyId = '11111111-1111-4111-8111-111111111111';
    const token = await signAccess(jwtKey(JWT_SECRET), { userId: t.userId, accountId: t.accountId, familyId }, 900, new Date());
    const hs = await checkHandshake(h.deps, token, new Date());
    expect(hs).toEqual({ userId: t.userId, accountId: t.accountId, familyId, tokenExpMs: expect.any(Number) });

    await h.deps.auth.revokeSignIn(t.accountId, t.userId, familyId);
    expect(await checkHandshake(h.deps, token, new Date())).toBeNull();
    expect(await h.deps.auth.isSignInRevoked(t.accountId, familyId)).toBe(true);
  });

  it('a signed-in socket still receives its account live events', async () => {
    const r = await rig();
    try {
      const s = await signIn(b);
      const c = await open(r.url, s.accessToken);
      expect(c.connected).toBe(true);
      const got = collect(c.client, 1500);
      await sleep(150);   // let the room join settle
      await append(b);
      const events = await got;
      expect(events.length).toBeGreaterThan(0);
      expect(events[0].event.type).toBe(EVENT.type);
      // Catchup still answers for the same sign-in.
      const ack = await new Promise<{ count: number }>(resolve =>
        c.client.emit(SOCKET_CATCHUP, { sessionId: b.sessionId, sinceSeq: 0 }, (x: { count: number }) => resolve(x)));
      expect(ack.count).toBeGreaterThan(0);
      c.client.close();
    } finally { await tearDown(r); }
  });
});
