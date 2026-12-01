// Hardening tests for sign-in (job: the mutation probe found the login body schema flag and the
// 15-minute email rate-limit window untested): if /v1/auth/login stops rejecting unknown fields, or
// the per-email attempt window stops being 15 minutes, these tests must fail. Plus a full passkey
// (WebAuthn) registration + sign-in round-trip with a real assertion generated here: the credential
// key pair is a fresh P-256 key from node:crypto, the attestation/assertion structures are CBOR and
// DER encoded in this file, and the API verifies them with @simplewebauthn/server (no test helpers
// ship with it).
import type { FastifyInstance } from 'fastify';
import type { MemoryKv } from '../src/kv';
import { createHash, createPrivateKey, generateKeyPair, randomBytes, sign } from 'node:crypto';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service';
import { createHarness, type Harness } from './harness';

const genKeyPair = promisify(generateKeyPair) as unknown as (
  type: 'ec', options: { namedCurve: string },
) => Promise<{ publicKey: import('node:crypto').KeyObject; privateKey: import('node:crypto').KeyObject }>;

const signP = promisify(sign) as unknown as (
  algorithm: string | null, data: Buffer, key: { key: import('node:crypto').KeyObject; dsaEncoding: 'der' },
) => Promise<Buffer>;

/** Base64url (no padding), matching how the API moves WebAuthn bytes around. */
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');

function cborHead(major: number, n: number): Buffer {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n < 0x100) return Buffer.from([m | 24, n]);
  if (n < 0x10000) return Buffer.from([m | 25, n >> 8, n & 0xff]);
  return Buffer.from([m | 26, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}

/** Minimal CBOR encoder: exactly the shapes the WebAuthn structures in this file need. */
function cbor(value: unknown): Buffer {
  if (typeof value === 'number') return cborHead(value < 0 ? 1 : 0, value < 0 ? -1 - value : value);
  if (typeof value === 'bigint') return cbor(value < 0n ? Number(-1n - value) : Number(value));
  if (typeof value === 'string') return Buffer.concat([cborHead(3, value.length), Buffer.from(value, 'utf8')]);
  if (value instanceof Buffer || value instanceof Uint8Array) {
    const b = Buffer.from(value);
    return Buffer.concat([cborHead(2, b.length), b]);
  }
  if (value instanceof Map) {
    const parts = [...value.entries()].map(([k, v]) => Buffer.concat([cbor(k), cbor(v)]));
    return Buffer.concat([cborHead(5, value.size), ...parts]);
  }
  throw new Error(`cbor: unsupported value ${String(value)}`);
}

interface Device {
  credId: string;       // base64url credential id (what the API stores in user_devices.credential_id)
  credIdBuf: Buffer;    // the same id as bytes (what goes into the attestation's authData)
  pkcs8: Buffer;        // private key (PKCS#8 DER) used to sign assertions
  pubBuf: Buffer;       // COSE public key (CBOR) as stored by the API
  signCount: number;
}

/** A fresh P-256 key pair: the "public" half as JWK, the private half as PKCS#8 DER. */
async function newKeyPair(): Promise<{ x: Buffer; y: Buffer; pkcs8: Buffer }> {
  const kp = await genKeyPair('ec', { namedCurve: 'P-256' });
  const jwk = kp.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  return {
    x: Buffer.from(jwk.x, 'base64url'),
    y: Buffer.from(jwk.y, 'base64url'),
    pkcs8: kp.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer,
  };
}

/**
 * A fake authenticator: creates the credential key pair (P-256 via node:crypto), builds the
 * attestation / assertion structures itself (CBOR), and signs real assertions over
 * authenticatorData || SHA-256(clientDataJSON) with the credential's private key.
 */
class Authenticator {
  constructor(readonly rpId: string, readonly origin: string) {}

  /** The navigator.credentials.create() result for the challenge from /v1/auth/passkeys/options. */
  async register(challenge: string, uv = true): Promise<{ response: object; device: Device }> {
    const kp = await newKeyPair();
    const credId = randomBytes(32).toString('base64url');
    const credIdBuf = Buffer.from(credId, 'base64url');
    // COSE public key: kty=2 (EC2), alg=-7 (ES256), crv=1 (P-256), x, y.
    const cosePub = cbor(new Map<number, number | Buffer>([
      [1, 2], [3, -7], [-1, 1], [-2, kp.x], [-3, kp.y],
    ]));
    const authData = this.authData(challenge, uv, Buffer.concat([Buffer.alloc(16), Buffer.from([0, credIdBuf.length]), credIdBuf, cosePub]));
    const attestation = cbor(new Map<string, unknown>([
      ['fmt', 'none'], ['attStmt', new Map()], ['authData', authData],
    ]));
    return {
      response: {
        id: credId, rawId: credId, type: 'public-key',
        response: {
          clientDataJSON: b64u(Buffer.from(JSON.stringify({
            type: 'webauthn.create', challenge, origin: this.origin,
          }))),
          attestationObject: b64u(attestation), transports: ['internal'],
        },
      },
      device: { credId, credIdBuf, pkcs8: kp.pkcs8, pubBuf: cosePub, signCount: 0 },
    };
  }

  /** The navigator.credentials.get() result for the challenge from /v1/auth/login. */
  async assert(challenge: string, d: Device, uv = true): Promise<object> {
    // A real authenticator bumps its signature counter on every use; the API refuses counters
    // that do not advance (cloned-authenticator detection).
    d.signCount += 1;
    const authData = this.authData(challenge, uv, undefined, d.signCount);
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.get', challenge, origin: this.origin,
    }));
    const sigInput = Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]);
    const signature = await signP(null, sigInput, { key: createPrivateKey({ key: d.pkcs8, format: 'der', type: 'pkcs8' }), dsaEncoding: 'der' });
    return {
      id: d.credId, rawId: d.credId, type: 'public-key',
      response: {
        clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature),
      },
    };
  }

  /** authData = rpIdHash || flags || signCount [| attested credential data] (no extensions). */
  private authData(_challenge: string, uv: boolean, attested?: Buffer, signCount = 0): Buffer {
    const rpIdHash = createHash('sha256').update(this.rpId).digest();
    let flags = 0x01 | (uv ? 0x04 : 0); // UP (+ UV when the user verified)
    if (attested) flags |= 0x40;        // AT: attested credential data present
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount);
    return attested
      ? Buffer.concat([rpIdHash, Buffer.from([flags]), counter, attested])
      : Buffer.concat([rpIdHash, Buffer.from([flags]), counter]);
  }
}

let h: Harness;
let app: FastifyInstance;
let auth: AuthService;
let kv: MemoryKv;
/** Body the login handler actually receives (a root preHandler sees the post-validation value). */
const loginBodies: unknown[] = [];
beforeAll(async () => {
  h = await createHarness();
  app = h.app;
  auth = h.deps.auth;
  kv = h.kv;
  // The schema is supposed to strip anything outside { email } before the handler runs; this hook
  // watches from the outside and is filled by the schema test below.
  app.addHook('preHandler', async req => {
    if (req.method === 'POST' && req.url === '/v1/auth/login') loginBodies.push(req.body);
  });
}, 60_000);
afterAll(async () => { await h?.close(); });

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload, headers });

const IP = '203.0.113.41';

describe('login body schema', () => {
  it('a missing email is a 400 invalid_request', async () => {
    const r = await post('/v1/auth/login', { email: 12 });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('invalid_request');
  });

  // Fastify's default Ajv options include removeAdditional, so a body schema with
  // additionalProperties: false silently strips unknown fields instead of answering 400.
  // The security property is the same: nothing outside the schema may reach the sign-in logic.
  // The root preHandler registered in beforeAll sees exactly what the handler sees, so this
  // fails if the flag is flipped, the property is dropped or the schema is removed entirely.
  it('unknown fields are stripped from the login body before the handler sees them', async () => {
    const t = await h.tenant();
    expect(await post('/v1/auth/login', { email: t.email, extra: 'x' })).toMatchObject({ statusCode: 200 });
    expect(loginBodies.at(-1)).toEqual({ email: t.email });
  });
});

describe('per-email verify rate limit', () => {
  it('10 wrong codes lock the account for about 15 minutes (429 locked)', async () => {
    const t = await h.tenant();
    let sawLocked = false;
    for (let i = 0; i < 12; i++) {
      const r = await app.inject({
        method: 'POST', url: '/v1/auth/verify', payload: { email: t.email, code: '000000' },
        remoteAddress: `203.0.113.${i + 1}`,
      });
      if (r.statusCode === 429) {
        expect(r.json().error.code).toBe('locked');
        sawLocked = true;
        break;
      }
    }
    expect(sawLocked).toBe(true);
    // The lock window itself, straight from where it is stored: locked_until must sit about
    // 15 minutes ahead (the rate limiter only reports seconds left when the reply is built).
    const m = await h.db.owner.query<{ locked_until: Date | null }>(
      'SELECT locked_until FROM user_mfa WHERE user_id = $1', [t.userId]);
    const left = (m.rows[0].locked_until as Date).getTime() - Date.now();
    expect(left).toBeGreaterThan(14 * 60_000);
    expect(left).toBeLessThanOrEqual(16 * 60_000);
  });

  // The per-email attempt limit lives on the route (overLimit(kv, auth-email:…, 10, 15*60)), so its
  // window shows up only as the retry-after of the first refused answer. A nonexistent email never
  // touches the lock above, so eleven attempts land exactly on this limiter: ten 401s, then 429.
  it('the per-email attempt window lasts 15 minutes (retry-after ≈ 900s on the refusal)', async () => {
    const email = `nobody-${randomBytes(4).toString('hex')}@example.com`;
    let res: Awaited<ReturnType<typeof app.inject>> | undefined;
    for (let i = 0; i < 11; i++) {
      res = await app.inject({
        method: 'POST', url: '/v1/auth/verify', payload: { email, code: '000000' },
        remoteAddress: `203.0.114.${i + 1}`, // fresh IPs: the per-IP limiter must not interfere
      });
      if (res.statusCode === 429) break;
    }
    if (!res) throw new Error('no reply');
    expect(res.statusCode).toBe(429);
    expect((res.json() as { error: { code: string } }).error.code).toBe('rate_limited');
    const left = Number(res.headers['retry-after']);
    expect(left).toBeGreaterThan(850);          // not a 1-, 5- or 14-minute window
    expect(left).toBeLessThanOrEqual(905);      // not a 16-minute window either
  });
});

describe('passkey registration and sign-in', () => {
  it('registers a passkey while signed in, then signs in with a real assertion', async () => {
    const t = await h.tenant();
    const authn = new Authenticator('localhost', 'http://localhost:3000');

    // Signed-in step 1: registration options; the challenge must be stored for the verify step.
    const opts = await post('/v1/auth/passkeys/options', {}, t.h);
    expect(opts.statusCode).toBe(200);
    const o = opts.json() as {
      rp: { id: string; name: string }; challenge: string; user: { id: string; name: string };
      pubKeyCredParams: { alg: number; type: string }[];
    };
    expect(o.rp.id).toBe('localhost');
    expect(o.user.name).toBe(t.email);
    expect(o.pubKeyCredParams.some(p => p.alg === -7)).toBe(true);
    expect(await kv.get(`wa-reg:${t.userId}`)).toBe(o.challenge);

    // Signed-in step 2: the browser returns a real attestation; the API stores the public key.
    const { response, device } = await authn.register(o.challenge);
    const done = await post('/v1/auth/passkeys', { response, name: 'Test key' }, t.h);
    expect(done.statusCode).toBe(200);
    const { deviceId } = done.json() as { deviceId: string };
    expect(deviceId).toMatch(/^[0-9a-f-]{36}$/);
    const row = await h.db.owner.query<{ credential_id: string; public_key: Buffer; sign_count: string; name: string | null; transports: string[] | null }>(
      'SELECT credential_id, public_key, sign_count, name, transports FROM user_devices WHERE id = $1', [deviceId]);
    expect(row.rows[0].credential_id).toBe(device.credId);
    expect(Buffer.from(row.rows[0].public_key).equals(device.pubBuf)).toBe(true);
    expect(row.rows[0].sign_count).toBe('0');
    expect(row.rows[0].name).toBe('Test key');
    expect(row.rows[0].transports).toEqual(['internal']);
    // The challenge is single-use.
    expect(await kv.get(`wa-reg:${t.userId}`)).toBeNull();

    // Sign-in step 1: login hands out a passkey challenge.
    const login = await post('/v1/auth/login', { email: t.email });
    expect(login.statusCode).toBe(200);
    const l = login.json() as { challengeId: string; passkey: { challenge: string } };
    expect(typeof l.challengeId).toBe('string');
    expect(await kv.get(`wa-auth:${l.challengeId}`)).toBe(l.passkey.challenge);

    // Sign-in step 2: the authenticator signs authData || SHA-256(clientDataJSON); tokens come back.
    // The assertion carries signCount 1: the API must persist it (a counter below the stored one
    // fails verification, so a real sign-in is proof the stored counter advanced).
    const assertion = await authn.assert(l.passkey.challenge, device);
    const verify = await app.inject({
      method: 'POST', url: '/v1/auth/verify', payload: { challengeId: l.challengeId, assertion },
      remoteAddress: IP,
    });
    expect(verify.statusCode).toBe(200);
    const tokens = verify.json() as { accessToken: string; refreshToken: string };
    expect(typeof tokens.accessToken).toBe('string');
    expect(typeof tokens.refreshToken).toBe('string');
    expect(await kv.get(`wa-auth:${l.challengeId}`)).toBeNull(); // the challenge is single-use
    // The counter advanced from 0 to 1 and /v1/me answers with the new bearer token.
    const dev = await h.db.owner.query<{ sign_count: string }>('SELECT sign_count FROM user_devices WHERE id = $1', [deviceId]);
    expect(dev.rows[0].sign_count).toBe('1');
    const me = await h.app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${tokens.accessToken}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ userId: t.userId, email: t.email });

    // A replayed assertion fails: its challenge was consumed.
    const replay = await app.inject({
      method: 'POST', url: '/v1/auth/verify', payload: { challengeId: l.challengeId, assertion },
      remoteAddress: IP,
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe('invalid_credentials');
  });

  it('an assertion signed with another key is refused even though the challenge is valid', async () => {
    const t = await h.tenant();
    const authn = new Authenticator('localhost', 'http://localhost:3000');
    const opts = await post('/v1/auth/passkeys/options', {}, t.h);
    expect(opts.statusCode).toBe(200);
    const { response, device } = await authn.register((opts.json() as { challenge: string }).challenge);
    expect((await post('/v1/auth/passkeys', { response }, t.h)).statusCode).toBe(200);

    const login = await post('/v1/auth/login', { email: t.email });
    const { challengeId, passkey } = login.json() as { challengeId: string; passkey: { challenge: string } };

    // Same challenge and credential id, but a foreign key pair: the signature must not verify.
    const impostor = await new Authenticator('localhost', 'http://localhost:3000')
      .assert(passkey.challenge, { ...device, pkcs8: (await newKeyPair()).pkcs8 });
    const r = await app.inject({
      method: 'POST', url: '/v1/auth/verify', payload: { challengeId, assertion: impostor },
      remoteAddress: IP,
    });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe('invalid_credentials');
    // The challenge is single-use for every attempt: the failed one consumed it, so a later
    // replay with the genuine assertion is refused too (challenges can't be farmed by guessing).
    const genuine = await authn.assert(passkey.challenge, device);
    const ok = await app.inject({
      method: 'POST', url: '/v1/auth/verify', payload: { challengeId, assertion: genuine },
      remoteAddress: IP,
    });
    expect(ok.statusCode).toBe(401);
  });

  it('an assertion with a wrong origin or rpId, or without user verification, is refused', async () => {
    const t = await h.tenant();
    const authn = new Authenticator('localhost', 'http://localhost:3000');
    const opts = await post('/v1/auth/passkeys/options', {}, t.h);
    const { response, device } = await authn.register((opts.json() as { challenge: string }).challenge);
    expect((await post('/v1/auth/passkeys', { response }, t.h)).statusCode).toBe(200);
    const login = await post('/v1/auth/login', { email: t.email });
    const { challengeId, passkey } = login.json() as { challengeId: string; passkey: { challenge: string } };

    const evil = new Authenticator('localhost', 'https://evil.example');
    const badOrigin = await evil.assert(passkey.challenge, device);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/verify', payload: { challengeId, assertion: badOrigin }, remoteAddress: IP })).statusCode).toBe(401);

    const other = new Authenticator('other.example', 'http://localhost:3000');
    const badRp = await other.assert(passkey.challenge, device);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/verify', payload: { challengeId, assertion: badRp }, remoteAddress: IP })).statusCode).toBe(401);

    const noUv = await authn.assert(passkey.challenge, device, false);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/verify', payload: { challengeId, assertion: noUv }, remoteAddress: IP })).statusCode).toBe(401);

    // A fresh login (a new challenge) still signs in: the failures above refused the assertion,
    // they did not lock the account.
    const fresh = await post('/v1/auth/login', { email: t.email });
    expect(fresh.statusCode).toBe(200);
    const f = fresh.json() as { challengeId: string; passkey: { challenge: string } };
    const ok = await app.inject({
      method: 'POST', url: '/v1/auth/verify',
      payload: { challengeId: f.challengeId, assertion: await authn.assert(f.passkey.challenge, device) },
      remoteAddress: IP,
    });
    expect(ok.statusCode).toBe(200);
  });
});

// The service-level checks below pin WebAuthn sign-in rules the HTTP round-trip cannot catch (each
// of its tests mints a fresh challenge): a second login must not invalidate the first one's
// challenge, and a registration without a stored challenge must fail closed.
describe('passkey service hardening', () => {
  it('two open logins keep both challenges (a second login does not invalidate the first)', async () => {
    const t = await h.tenant();
    const a = await post('/v1/auth/login', { email: t.email });
    const b = await post('/v1/auth/login', { email: t.email });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    const A = a.json() as { challengeId: string; passkey: { challenge: string } };
    const B = b.json() as { challengeId: string; passkey: { challenge: string } };
    expect(A.challengeId).not.toBe(B.challengeId);
    expect(await kv.get(`wa-auth:${A.challengeId}`)).toBe(A.passkey.challenge);
    expect(await kv.get(`wa-auth:${B.challengeId}`)).toBe(B.passkey.challenge);
  });

  it('a registration verify without a stored challenge fails closed', async () => {
    const t = await h.tenant();
    const authn = new Authenticator('localhost', 'http://localhost:3000');
    const { response } = await authn.register(randomBytes(32).toString('base64url'));
    await expect(auth.passkeyRegisterVerify(t.accountId, t.userId, response, 'x'))
      .rejects.toMatchObject({ code: 'invalid_request' });
  });
});