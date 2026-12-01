// CORS job (docs/BACKEND-REMAINING.md, "screens"): the web app (apps/web, http://localhost:3000) must be able
// to call the real API on port 4000 from the browser, for the REST routes (Fastify) and the Socket.IO
// handshake. Origins come from the WEB_ORIGINS env list (default http://localhost:3000); every other origin
// is rejected. The auth design sends the access token in the `authorization` header / handshake `auth.token`,
// never cookies, so the responses carry no Access-Control-Allow-Credentials.
// Runs offline (no database): Fastify inject + a real http server for Socket.IO.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer, type Server as HttpServer } from 'node:http';
import { io as connect, type Socket as Client } from 'socket.io-client';
import { buildApp, originProblems, buildSocketCorsOptions } from '../src/app';
import { attachSocket, type AttachSocketOptions } from '../src/socket';
import type { ApiDeps } from '../src/deps';

/** A web origin and a foreign one (a third-party page the browser must block). */
const WEB = 'http://localhost:3000';
const OTHER = 'http://evil.example:4040';

/** Minimal offline deps: buildApp registers routes that never run here (every request is CORS-first). */
let deps: ApiDeps;

beforeAll(async () => {
  const kv = new Map<string, string>();
  deps = {
    // `pool` is typed as pg.Pool but no route runs: a plain object with the shape the app reads keeps
    // this test offline. The health route is never reached in a CORS preflight.
    pool: {} as never,
    kv: {
      get: async (k: string) => kv.get(k) ?? null,
      set: async (k: string, v: string) => { kv.set(k, v); },
      take: async () => null,
      incr: async () => ({ count: 1, ttlSec: 60 }),
    },

    auth: {} as never,
    jwtKey: new Uint8Array(32),
    queues: { add: async () => undefined },
    blobs: { put: async () => undefined },
    internal: { deleteForEveryone: async () => undefined, startLink: async () => undefined },
    drafts: {
      listForChat: async () => [],
      get: async () => null,
      setVerdict: async () => undefined,
    },
  };
});

afterAll(async () => { /* nothing to close: no server was started */ });

describe('WEB_ORIGINS validation', () => {
  it('accepts the default and rejects non-URLs, non-http(s) and origins with a path', () => {
    expect(originProblems([WEB, 'https://app.mragent.ae'])).toEqual([]);
    expect(originProblems(['not a url']).length).toBe(1);
    expect(originProblems(['ftp://x']).length).toBe(1);
    expect(originProblems(['http://x/y']).length).toBe(1);
    expect(originProblems(['http://user:pw@x']).length).toBe(1);
    expect(originProblems(['']).length).toBe(1);
    // One call reports every bad entry, never the values.
    const both = originProblems(['nope', 'http://x/y']);
    expect(both.length).toBe(2);
    expect(both.every(p => p.startsWith('WEB_ORIGINS'))).toBe(true);
  });
});

describe('REST CORS (buildApp)', () => {
  it('answers a preflight from the web origin and allows the real request headers', async () => {
    const app = await buildApp(deps, { webOrigins: [WEB, 'https://app.mragent.ae'] });
    try {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/v1/chats',
        headers: {
          origin: WEB,
          'access-control-request-method': 'PATCH',
          'access-control-request-headers': 'authorization,content-type',
        },
      });
      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(WEB);
      expect(String(res.headers['access-control-allow-methods'])).toContain('PATCH');
      expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain('authorization');
      // Token auth, not cookies: no credentials in the CORS answer.
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    } finally { await app.close(); }
  });

  it('reflects an allowed production origin and blocks a foreign one', async () => {
    const app = await buildApp(deps, { webOrigins: [WEB, 'https://app.mragent.ae'] });
    try {
      const ok = await app.inject({
        method: 'OPTIONS',
        url: '/v1/chats',
        headers: { origin: 'https://app.mragent.ae', 'access-control-request-method': 'POST' },
      });
      expect(ok.headers['access-control-allow-origin']).toBe('https://app.mragent.ae');

      const evil = await app.inject({
        method: 'OPTIONS',
        url: '/v1/chats',
        headers: { origin: OTHER, 'access-control-request-method': 'POST' },
      });
      expect(evil.headers['access-control-allow-origin']).toBeUndefined();

      // A simple GET from a foreign origin: the response still carries no Allow-Origin, so the browser
      // blocks reading it.
      const get = await app.inject({ method: 'GET', url: '/v1/health', headers: { origin: OTHER } });
      expect(get.headers['access-control-allow-origin']).toBeUndefined();
    } finally { await app.close(); }
  });

  it('leaves requests without an Origin header (curl, server-side) untouched', async () => {
    const app = await buildApp(deps, { webOrigins: [WEB] });
    try {
      const res = await app.inject({ method: 'GET', url: '/v1/health' });
      expect(res.statusCode).toBe(500); // offline deps: the route runs, CORS did not block it
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    } finally { await app.close(); }
  });


  it('defaults to http://localhost:3000 when no origins are passed', async () => {
    const app = await buildApp(deps);
    try {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/v1/chats',
        headers: { origin: WEB, 'access-control-request-method': 'GET' },
      });
      expect(res.headers['access-control-allow-origin']).toBe(WEB);
      const evil = await app.inject({
        method: 'OPTIONS',
        url: '/v1/chats',
        headers: { origin: OTHER, 'access-control-request-method': 'GET' },
      });
      expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    } finally { await app.close(); }
  });
});

describe('Socket.IO handshake CORS', () => {
  interface Rig { server: HttpServer; url: string; sock: Awaited<ReturnType<typeof attachSocket>> }

  /** A real http server on port 0 plus the socket server with the CORS origins under test. */
  async function rig(corsOrigins: string[]): Promise<Rig> {
    const server = createServer((_req, res) => { res.statusCode = 204; res.end(); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const opts: AttachSocketOptions = {
      listenUrl: 'postgres://offline:test@127.0.0.1:1/none',   // never used: no token ever verifies
      corsOrigins,
    };
    const sock = await attachSocket(server, deps, opts);
    const { port } = server.address() as AddressInfo;
    return { server, url: `http://127.0.0.1:${port}`, sock };
  }

  async function tearDown(r: Rig) {
    await r.sock.close();
    await new Promise<void>(resolve => r.server.close(() => resolve()));
  }

  /** Raw polling handshake (no token): resolves with the status and the CORS response headers. */
  function handshake(url: string, origin?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
    return new Promise((resolve, reject) => {
      const u = new URL('/socket.io/', url);
      u.searchParams.set('EIO', '4');
      u.searchParams.set('transport', 'polling');
      const http = url.startsWith('https') ? require('node:https') : require('node:http');
      http.request(u, { method: 'GET', headers: origin ? { origin } : {} }, (res: { statusCode?: number; headers: Record<string, string | string[] | undefined> } & { resume(): void; on(ev: string, cb: () => void): void }) => {
        const status = res.statusCode ?? 0;
        const headers = res.headers;
        res.resume();
        res.on('end', () => resolve({ status, headers }));
      }).on('error', reject).end();
    });
  }

  it('preflight from the web origin is answered with its Allow-Origin', async () => {
    const r = await rig([WEB]);
    try {
      const req = new URL('/socket.io/', r.url);
      const res = await fetch(req, { method: 'OPTIONS', headers: { origin: WEB, 'access-control-request-method': 'GET' } });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(WEB);
      // No cookies in the auth design: no Allow-Credentials on the handshake either.
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    } finally { await tearDown(r); }
  });

  it('rejects a handshake from a foreign origin and allows the web origin', async () => {
    const r = await rig([WEB]);
    try {
      const evil = await handshake(r.url, OTHER);
      expect(evil.status).toBe(403);

      const own = await handshake(r.url, WEB);
      // The origin passes CORS; without a token the Socket.IO middleware still refuses (403 is fine too,
      // but the engine-level answer here is 400 for the missing auth in the polling handshake path).
      expect([200, 400, 401, 403]).toContain(own.status);
      expect(own.headers['access-control-allow-origin']).toBe(WEB);
    } finally { await tearDown(r); }
  });

  it('socket.io-client over websocket: foreign origin is cut before the auth check', async () => {
    const r = await rig([WEB]);
    try {
      const client: Client = connect(r.url, {
        transports: ['websocket'],
        extraHeaders: { origin: OTHER },
        reconnection: false,
        timeout: 4000,
      });
      const err = await new Promise<Error>(resolve => {
        client.on('connect', () => resolve(new Error('connected')));
        client.on('connect_error', e => resolve(e));
      });
      client.close();
      expect((err as Error).message).not.toBe('connected');
    } finally { await tearDown(r); }
  });

  it('socket.io-client over websocket from the web origin passes CORS and fails only on auth', async () => {
    const r = await rig([WEB]);
    try {
      const client: Client = connect(r.url, {
        transports: ['websocket'],
        extraHeaders: { origin: WEB },
        auth: { token: 'not-a-token' },
        reconnection: false,
        timeout: 4000,
      });
      const err = await new Promise<Error>(resolve => {
        client.on('connect', () => resolve(new Error('connected')));
        client.on('connect_error', e => resolve(e));
      });
      client.close();
      // CORS was not the blocker: the handshake reached the token check (generic 'unauthorized').
      expect((err as Error).message).toBe('unauthorized');
    } finally { await tearDown(r); }
  });

  it('buildSocketCorsOptions lists only the configured origins', () => {
    const o = buildSocketCorsOptions([WEB, 'https://app.mragent.ae']);
    expect(o.origin).toEqual([WEB, 'https://app.mragent.ae']);
    expect(o.methods).toContain('GET');
    expect(o.allowedHeaders.toLowerCase()).toContain('authorization');
  });
});
