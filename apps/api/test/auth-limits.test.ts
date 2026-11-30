// Lead-written (security): the per-IP sign-in limit (auth-ip) covers only the public routes
// (login, verify, refresh); the signed-in passkey routes are limited per account via requireAuth.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpAt } from '../src/auth/totp';
import { createHarness, type Harness } from './harness';

const IP = '203.0.113.7';

describe('auth rate limits', () => {
  let h: Harness;
  let app: FastifyInstance;
  beforeAll(async () => { h = await createHarness({ loginPerMinutePerIp: 3 }); app = h.app; });
  afterAll(async () => { await h.close(); });

  function post(url: string, payload: object, headers: Record<string, string> = {}) {
    return app.inject({ method: 'POST', url, payload, remoteAddress: IP, headers });
  }

  it('public routes answer 429 with retry-after past the per-IP limit', async () => {
    const x = await h.tenant();
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const y = await h.tenant();
      codes.push((await post('/v1/auth/verify', { email: y.email, code: totpAt(y.totpSecret, new Date()) })).statusCode);
    }
    expect(codes).toEqual([200, 200, 200]); // per-email limit is 10, well above this

    // Fourth request from the same IP on any public route is refused by the per-IP counter.
    const y = await h.tenant();
    const blocked = await post('/v1/auth/verify', { email: y.email, code: totpAt(y.totpSecret, new Date()) });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('rate_limited');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    // login and refresh share the same public scope/counter.
    const login = await post('/v1/auth/login', { email: x.email });
    expect(login.statusCode).toBe(429);
    expect(Number(login.headers['retry-after'])).toBeGreaterThan(0);
    const refresh = await post('/v1/auth/refresh', { refreshToken: 'x'.repeat(43) });
    expect(refresh.statusCode).toBe(429);
    expect(Number(refresh.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('signed-in passkey routes are not counted by the per-IP limit and still need a token', async () => {
    const x = await h.tenant();
    // The IP counter above is already past its limit; the signed-in routes must not see it.
    for (let i = 0; i < 5; i++) {
      const r = await post('/v1/auth/passkeys/options', {}, x.h);
      expect(r.statusCode).toBe(200);
      expect(r.json().rp.id).toBe('localhost'); // the handler ran: not a rate-limit answer in disguise
    }
    const bad = await post('/v1/auth/passkeys', { response: {} }, x.h);
    expect(bad.statusCode).toBe(400); // the passkey handler answered (not limited, not 401/429)
    expect(bad.json().error.code).toBe('invalid_request');
    expect(bad.headers['retry-after']).toBeUndefined();

    expect((await post('/v1/auth/passkeys/options', {})).statusCode).toBe(401);
    expect((await post('/v1/auth/passkeys/options', {}, { authorization: 'Bearer garbage' })).statusCode).toBe(401);
    const noTok = await post('/v1/auth/passkeys', { response: {} });
    expect(noTok.statusCode).toBe(401);
    expect(noTok.json().error.code).toBe('unauthorized');

    // Signed-in calls did not touch the per-IP counter: the public routes stay blocked as before.
    const blocked = await post('/v1/auth/login', { email: x.email });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('rate_limited');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await post('/v1/auth/verify', { email: x.email, code: totpAt(x.totpSecret, new Date()) })).statusCode).toBe(429);
  });

  it('the per-IP limit is per address and applies to refresh too', async () => {
    const x = await h.tenant();
    // Another IP is unaffected by the exhausted counter above.
    const other = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: x.email }, remoteAddress: '198.51.100.9' });
    expect(other.statusCode).toBe(200);
    // A fresh app: a single refresh past a limit of 1 is 429 with retry-after.
    const small = await createHarness({ loginPerMinutePerIp: 1 });
    try {
      const a = await small.app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refreshToken: 'x'.repeat(43) }, remoteAddress: IP });
      expect(a.statusCode).toBe(401); // allowed through the limit, refused by the handler
      const b = await small.app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refreshToken: 'x'.repeat(43) }, remoteAddress: IP });
      expect(b.statusCode).toBe(429);
      expect(b.json().error.code).toBe('rate_limited');
      expect(Number(b.headers['retry-after'])).toBeGreaterThan(0);
      // ...while a signed-in passkey call from the same exhausted IP still reaches its handler.
      const t = await small.tenant();
      const ok = await small.app.inject({ method: 'POST', url: '/v1/auth/passkeys/options', remoteAddress: IP, headers: t.h });
      expect(ok.statusCode).toBe(200);
    } finally { await small.close(); }
  });
});
