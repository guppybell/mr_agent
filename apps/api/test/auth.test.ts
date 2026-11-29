// Lead-written: sign-in, tokens, lockout, refresh rotation and reuse detection, route protection.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHarness, type Harness, type Tenant } from './harness';
import { hotp, stepAt, totpAt, verifyTotp, base32 } from '../src/auth/totp';
import { openSecret, sealSecret } from '../src/auth/crypto';
import { signAccess, verifyAccess, jwtKey } from '../src/auth/tokens';

let h: Harness;
let t: Tenant;
beforeAll(async () => { h = await createHarness(); t = await h.tenant(); }, 60_000);
afterAll(async () => { await h?.close(); });

const post = (url: string, payload: object, headers: Record<string, string> = {}) => h.app.inject({ method: 'POST', url, payload, headers });

describe('totp', () => {
  it('matches the RFC 4226 test vectors', () => {
    const secret = Buffer.from('12345678901234567890');
    expect([0, 1, 2, 9].map(c => hotp(secret, c))).toEqual(['755224', '287082', '359152', '520489']);
  });
  it('accepts one step of drift, never a step at or before lastStep', () => {
    const s = Buffer.from('12345678901234567890');
    const now = new Date('2026-11-29T10:00:10Z');
    const cur = stepAt(now);
    expect(verifyTotp(s, hotp(s, cur - 1), now, 0)).toBe(cur - 1);
    expect(verifyTotp(s, hotp(s, cur + 1), now, 0)).toBe(cur + 1);
    expect(verifyTotp(s, hotp(s, cur + 2), now, 0)).toBeNull();
    expect(verifyTotp(s, hotp(s, cur), now, cur)).toBeNull();
    expect(verifyTotp(s, 'abcdef', now, 0)).toBeNull();
  });
  it('base32 encodes like RFC 4648', () => { expect(base32(Buffer.from('foobar'))).toBe('MZXW6YTBOI'); });
});

describe('sealed secrets', () => {
  it('round-trips and refuses another user\'s binding or a flipped bit', () => {
    const k = Buffer.alloc(32, 7);
    const sealed = sealSecret(k, 'user_mfa', 'a:u1', Buffer.from('secret'));
    expect(openSecret(k, 'user_mfa', 'a:u1', sealed).toString()).toBe('secret');
    expect(() => openSecret(k, 'user_mfa', 'a:u2', sealed)).toThrow();
    const bad = Buffer.from(sealed); bad[bad.length - 1] ^= 1;
    expect(() => openSecret(k, 'user_mfa', 'a:u1', bad)).toThrow();
  });
});

describe('access tokens', () => {
  it('rejects wrong key, expired, tampered and alg=none tokens', async () => {
    const key = jwtKey('k'.repeat(32));
    const c = { userId: t.userId, accountId: t.accountId, familyId: t.userId };
    const tok = await signAccess(key, c, 60, new Date());
    expect(await verifyAccess(key, tok)).toEqual(c);
    expect(await verifyAccess(jwtKey('x'.repeat(32)), tok)).toBeNull();
    expect(await verifyAccess(key, tok, new Date(Date.now() + 120_000))).toBeNull();
    const [hd, , sig] = tok.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: t.userId, acc: '11111111-1111-4111-8111-111111111111', fam: t.userId, iss: 'mr-agent', aud: 'mr-agent-api', exp: 9e9 })).toString('base64url');
    expect(await verifyAccess(key, `${hd}.${forged}.${sig}`)).toBeNull();
    const none = Buffer.from('{"alg":"none"}').toString('base64url');
    expect(await verifyAccess(key, `${none}.${forged}.`)).toBeNull();
    expect(() => jwtKey('short')).toThrow();
  });
});

describe('sign-in routes', () => {
  it('login answers the same shape for known and unknown emails', async () => {
    const a = await post('/v1/auth/login', { email: t.email });
    const b = await post('/v1/auth/login', { email: 'nobody@example.com' });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(Object.keys(a.json()).sort()).toEqual(Object.keys(b.json()).sort());
    expect(a.json().passkey.allowCredentials ?? []).toEqual([]);
  });

  it('a right code gives tokens; the same code cannot be used twice', async () => {
    const code = totpAt(t.totpSecret, new Date());
    const r = await post('/v1/auth/verify', { email: t.email, code });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(typeof body.accessToken).toBe('string');
    expect(typeof body.refreshToken).toBe('string');
    const me = await verifyAccess(h.deps.jwtKey, body.accessToken);
    expect(me).toMatchObject({ userId: t.userId, accountId: t.accountId });
    const again = await post('/v1/auth/verify', { email: t.email, code });
    expect(again.statusCode).toBe(401);
    expect(again.json().error.code).toBe('invalid_credentials');
  });

  it('wrong codes and unknown emails get the same generic error', async () => {
    const x = await h.tenant();
    const wrong = await post('/v1/auth/verify', { email: x.email, code: '000000' });
    const unknown = await post('/v1/auth/verify', { email: 'ghost@example.com', code: '000000' });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
  });

  it('5 wrong codes lock the user even for the right code', async () => {
    const x = await h.tenant();
    for (let i = 0; i < 5; i++) await post('/v1/auth/verify', { email: x.email, code: String(100000 + i) });
    const r = await post('/v1/auth/verify', { email: x.email, code: totpAt(x.totpSecret, new Date()) });
    expect(r.statusCode).toBe(429);
    expect(r.json().error.code).toBe('locked');
  });

  it('refresh rotates; reusing an old refresh token revokes the family', async () => {
    const x = await h.tenant();
    const s = (await post('/v1/auth/verify', { email: x.email, code: totpAt(x.totpSecret, new Date()) })).json();
    const r1 = await post('/v1/auth/refresh', { refreshToken: s.refreshToken });
    expect(r1.statusCode).toBe(200);
    const next = r1.json();
    expect(next.refreshToken).not.toBe(s.refreshToken);
    const reuse = await post('/v1/auth/refresh', { refreshToken: s.refreshToken });
    expect(reuse.statusCode).toBe(401);
    const afterReuse = await post('/v1/auth/refresh', { refreshToken: next.refreshToken });
    expect(afterReuse.statusCode).toBe(401);       // the whole family is revoked
    expect((await post('/v1/auth/refresh', { refreshToken: 'x'.repeat(43) })).statusCode).toBe(401);
  });

  it('a passkey assertion with an unknown challenge is refused', async () => {
    const r = await post('/v1/auth/verify', { challengeId: 'nope', assertion: { id: 'abc', response: {} } });
    expect(r.statusCode).toBe(401);
  });

  it('only the refresh token hash is stored', async () => {
    const x = await h.tenant();
    const s = (await post('/v1/auth/verify', { email: x.email, code: totpAt(x.totpSecret, new Date()) })).json();
    const rows = await h.db.owner.query('SELECT token_hash FROM refresh_tokens WHERE user_id = $1', [x.userId]);
    expect(rows.rows.length).toBe(1);
    expect(Buffer.from(rows.rows[0].token_hash).toString('utf8')).not.toContain(s.refreshToken);
    const mfa = await h.db.owner.query('SELECT totp_secret_enc FROM user_mfa WHERE user_id = $1', [x.userId]);
    expect(Buffer.from(mfa.rows[0].totp_secret_enc).includes(x.totpSecret)).toBe(false);
  });
});

describe('route protection', () => {
  it('signed-in routes need a valid bearer token', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/v1/me' })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer garbage' } })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'POST', url: '/v1/auth/passkeys/options' })).statusCode).toBe(401);
  });
  it('health is public', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/v1/health' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });
  it('passkey registration options work when signed in', async () => {
    const r = await h.app.inject({ method: 'POST', url: '/v1/auth/passkeys/options', headers: t.h });
    expect(r.statusCode).toBe(200);
    expect(r.json().rp.id).toBe('localhost');
  });
  it('the per-account request limit answers 429 with retry-after', async () => {
    const small = await createHarness({ requestsPerMinute: 3 });
    try {
      const x = await small.tenant();
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await small.app.inject({ method: 'POST', url: '/v1/auth/passkeys/options', headers: x.h })).statusCode);
      expect(codes).toEqual([200, 200, 200, 429]);
      const r = await small.app.inject({ method: 'POST', url: '/v1/auth/passkeys/options', headers: x.h });
      expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    } finally { await small.close(); }
  });
});
