// Lead-written (security). Sign-in flows (plan 7, 11): authenticator-app code (TOTP) or passkey (WebAuthn).
// Rules:
// - login never reveals whether an email exists: the answer is the same shape for everyone, and passkeys
//   are discoverable (no allowCredentials list that would differ per user);
// - every failure is the same generic 'invalid_credentials';
// - TOTP: 5 wrong codes lock the user for 15 minutes; a code is single-use (last_step);
// - WebAuthn challenges are single-use and expire after 5 minutes;
// - sign-in lookups use the three SECURITY DEFINER functions from migration 200 (ids only); everything
//   else runs inside withTenant for the account found.
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { withTenant } from '@mr-agent/db';
import type { KeyValue } from '../kv';
import { isSignInRevoked, revokeSignInSockets } from '../socket';
import { openSecret, sealSecret } from './crypto';
import { issueTokens, revokeFamily, rotateRefresh, type TokenPair, type TokenSettings } from './tokens';
import { newTotpSecret, otpauthUri, verifyTotp } from './totp';

const CHALLENGE_TTL_SEC = 300;
const MAX_FAILED = 5;
const LOCK_MS = 15 * 60_000;
const MFA_PURPOSE = 'user_mfa';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuthSettings extends TokenSettings {
  masterKey: Buffer;
  rpId: string;          // e.g. 'localhost' or 'app.mragent.ae'
  rpName: string;
  origins: string[];     // expected WebAuthn origins
}

export class AuthError extends Error {
  constructor(public code: 'invalid_credentials' | 'locked' | 'invalid_request', public status = 401) { super(code); }
}

const mfaAad = (accountId: string, userId: string) => `${accountId}:${userId}`;
const normEmail = (e: unknown) => (typeof e === 'string' ? e.trim().toLowerCase() : '');

export class AuthService {
  constructor(private pool: Pool, private kv: KeyValue, private s: AuthSettings, private clock: () => Date = () => new Date()) {}

  /** Test seam: moves the service clock (single-use codes need distinct steps in a fast test). */
  setClock(clock: () => Date): void { this.clock = clock; }

  private async findUser(email: string) {
    if (!email || email.length > 320) return null;
    const r = await this.pool.query<{ user_id: string; account_id: string }>('SELECT * FROM auth_find_user($1)', [email]);
    return r.rows[0] ?? null;
  }

  /** Step 1. Same answer for every email. */
  async startLogin(_email: unknown) {
    const challengeId = randomUUID();
    const passkey = await generateAuthenticationOptions({ rpID: this.s.rpId, userVerification: 'required', timeout: CHALLENGE_TTL_SEC * 1000 });
    await this.kv.set(`wa-auth:${challengeId}`, passkey.challenge, CHALLENGE_TTL_SEC);
    return { methods: ['code', 'passkey'] as const, challengeId, passkey };
  }

  /** Step 2a: authenticator-app code. */
  async verifyCode(emailIn: unknown, code: unknown): Promise<TokenPair> {
    const email = normEmail(emailIn);
    if (typeof code !== 'string') throw new AuthError('invalid_credentials');
    const u = await this.findUser(email);
    if (!u) throw new AuthError('invalid_credentials');
    const now = this.clock();
    const out = await withTenant(this.pool, u.account_id, async db => {
      const r = await db.query<{ totp_secret_enc: Buffer; last_step: string; failed_count: number; locked_until: Date | null }>(
        'SELECT totp_secret_enc, last_step, failed_count, locked_until FROM user_mfa WHERE user_id = $1 FOR UPDATE', [u.user_id]);
      const m = r.rows[0];
      if (!m) return 'invalid' as const;
      if (m.locked_until && m.locked_until.getTime() > now.getTime()) return 'locked' as const;
      const secret = openSecret(this.s.masterKey, MFA_PURPOSE, mfaAad(u.account_id, u.user_id), m.totp_secret_enc);
      const step = verifyTotp(secret, code, now, Number(m.last_step));
      secret.fill(0);
      if (step === null) {
        const failed = m.failed_count + 1;
        await db.query('UPDATE user_mfa SET failed_count = $2, locked_until = $3 WHERE user_id = $1',
          [u.user_id, failed >= MAX_FAILED ? 0 : failed, failed >= MAX_FAILED ? new Date(now.getTime() + LOCK_MS) : null]);
        return 'invalid' as const;
      }
      await db.query('UPDATE user_mfa SET last_step = $2, failed_count = 0, locked_until = NULL WHERE user_id = $1', [u.user_id, step]);
      await this.audit(db, u.account_id, u.user_id, 'sign_in', { method: 'code' });
      return issueTokens(db, this.s, { accountId: u.account_id, userId: u.user_id }, now);
    });
    if (out === 'locked') throw new AuthError('locked', 429);
    if (out === 'invalid') throw new AuthError('invalid_credentials');
    return out;
  }

  /** Step 2b: passkey assertion for the challenge from startLogin. */
  async verifyPasskey(challengeId: unknown, response: unknown): Promise<TokenPair> {
    if (typeof challengeId !== 'string' || !response || typeof response !== 'object') throw new AuthError('invalid_credentials');
    const challenge = await this.kv.take(`wa-auth:${challengeId}`);
    const resp = response as AuthenticationResponseJSON;
    if (!challenge || typeof resp.id !== 'string') throw new AuthError('invalid_credentials');
    const f = await this.pool.query<{ device_id: string; user_id: string; account_id: string }>('SELECT * FROM auth_find_passkey($1)', [resp.id]);
    const dev = f.rows[0];
    if (!dev) throw new AuthError('invalid_credentials');
    const now = this.clock();
    const out = await withTenant(this.pool, dev.account_id, async db => {
      const r = await db.query<{ credential_id: string; public_key: Buffer; sign_count: string; transports: string[] | null }>(
        'SELECT credential_id, public_key, sign_count, transports FROM user_devices WHERE id = $1 AND revoked_at IS NULL FOR UPDATE', [dev.device_id]);
      const d = r.rows[0];
      if (!d) return null;
      let verified;
      try {
        verified = await verifyAuthenticationResponse({
          response: resp, expectedChallenge: challenge, expectedOrigin: this.s.origins, expectedRPID: this.s.rpId,
          requireUserVerification: true,
          credential: { id: d.credential_id, publicKey: new Uint8Array(d.public_key), counter: Number(d.sign_count), transports: (d.transports ?? undefined) as never },
        });
      } catch { return null; }
      if (!verified.verified) return null;
      await db.query('UPDATE user_devices SET sign_count = $2, last_seen_at = $3 WHERE id = $1',
        [dev.device_id, verified.authenticationInfo.newCounter, now]);
      await this.audit(db, dev.account_id, dev.user_id, 'sign_in', { method: 'passkey', deviceId: dev.device_id });
      return issueTokens(db, this.s, { accountId: dev.account_id, userId: dev.user_id, deviceId: dev.device_id }, now);
    });
    if (!out) throw new AuthError('invalid_credentials');
    return out;
  }

  async refresh(token: unknown): Promise<TokenPair> {
    // Reuse of a rotated token revokes the family; revokeSignInSockets cuts its live sockets in the same tick.
    const out = await rotateRefresh(this.pool, this.s, typeof token === 'string' ? token : undefined, this.clock(),
      r => { revokeSignInSockets(r.accountId, r.familyId, r.deviceId); });
    if (!out) throw new AuthError('invalid_credentials');
    return out;
  }

  /** Handshake check: true once this sign-in (refresh family) or its device was revoked. */
  isSignInRevoked(accountId: string, familyId: string, deviceId?: string | null): boolean {
    return isSignInRevoked(accountId, familyId, deviceId);
  }

  /** Signs every sign-in of this device out at once: its refresh families are revoked, their sockets cut. */
  async revokeDevice(accountId: string, userId: string, deviceId: string, reason = 'device_revoked'): Promise<void> {
    if (typeof deviceId !== 'string' || !UUID.test(deviceId)) throw new AuthError('invalid_request', 400);
    const now = this.clock();
    await withTenant(this.pool, accountId, async db => {
      const r = await db.query<{ family_id: string }>('SELECT DISTINCT family_id FROM refresh_tokens WHERE device_id = $1', [deviceId]);
      await db.query('UPDATE refresh_tokens SET revoked_at = $2 WHERE device_id = $1 AND revoked_at IS NULL', [deviceId, now]);
      await db.query('UPDATE user_devices SET revoked_at = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [deviceId, userId, now]);
      let cut = 0;
      for (const familyId of new Set(r.rows.map(x => x.family_id))) cut += revokeSignInSockets(accountId, familyId, deviceId);
      await this.audit(db, accountId, userId, reason, { deviceId, families: r.rows.length, sockets: cut });
    });
  }

  /**
   * Signs one refresh-token family out everywhere: rows revoked, every live socket of it disconnected at once,
   * and the family remembered as revoked so a reconnect with a still-valid access token is refused until it expires.
   */
  async revokeSignIn(accountId: string, userId: string, familyId: string, reason = 'signed_out'): Promise<void> {
    if (typeof familyId !== 'string' || !UUID.test(familyId)) throw new AuthError('invalid_request', 400);
    await withTenant(this.pool, accountId, async db => {
      const r = await db.query<{ device_id: string | null }>('SELECT device_id FROM refresh_tokens WHERE family_id = $1', [familyId]);
      await revokeFamily(db, familyId, this.clock());
      const cut = revokeSignInSockets(accountId, familyId);
      await this.audit(db, accountId, userId, reason, { familyId, sockets: cut, deviceId: r.rows[0]?.device_id ?? null });
    });
  }

  /** Signed-in: options to add a passkey to this user. */
  async passkeyRegisterOptions(accountId: string, userId: string) {
    const { email, existing } = await withTenant(this.pool, accountId, async db => {
      const u = await db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [userId]);
      const ex = await db.query<{ credential_id: string }>(
        "SELECT credential_id FROM user_devices WHERE user_id = $1 AND kind = 'passkey' AND revoked_at IS NULL", [userId]);
      return { email: u.rows[0]?.email, existing: ex.rows.map(r => r.credential_id) };
    });
    if (!email) throw new AuthError('invalid_credentials');
    const opts = await generateRegistrationOptions({
      rpName: this.s.rpName, rpID: this.s.rpId, userName: email, userID: Buffer.from(userId.replace(/-/g, ''), 'hex'),
      attestationType: 'none', timeout: CHALLENGE_TTL_SEC * 1000,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: existing.map(id => ({ id })),
    });
    await this.kv.set(`wa-reg:${userId}`, opts.challenge, CHALLENGE_TTL_SEC);
    return opts;
  }

  /** Signed-in: store the new passkey. */
  async passkeyRegisterVerify(accountId: string, userId: string, response: unknown, name: unknown): Promise<{ deviceId: string }> {
    const challenge = await this.kv.take(`wa-reg:${userId}`);
    if (!challenge || !response || typeof response !== 'object') throw new AuthError('invalid_request', 400);
    let v;
    try {
      v = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON, expectedChallenge: challenge,
        expectedOrigin: this.s.origins, expectedRPID: this.s.rpId, requireUserVerification: true,
      });
    } catch { throw new AuthError('invalid_request', 400); }
    if (!v.verified) throw new AuthError('invalid_request', 400);
    const cred = v.registrationInfo.credential;
    return withTenant(this.pool, accountId, async db => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO user_devices (account_id, user_id, kind, name, credential_id, public_key, sign_count, transports)
         VALUES ($1, $2, 'passkey', $3, $4, $5, $6, $7) RETURNING id`,
        [accountId, userId, typeof name === 'string' ? name.slice(0, 80) : null, cred.id, Buffer.from(cred.publicKey), cred.counter, cred.transports ?? null]);
      await this.audit(db, accountId, userId, 'passkey_added', { deviceId: r.rows[0].id });
      return { deviceId: r.rows[0].id };
    });
  }

  private async audit(db: import('pg').PoolClient, accountId: string, userId: string, action: string, detail: Record<string, unknown>) {
    await db.query('INSERT INTO audit_log (account_id, actor, action, detail) VALUES ($1, $2, $3, $4)', [accountId, `user:${userId}`, action, detail]);
  }
}

/**
 * Creates an account, its owner user and an authenticator-app secret (sign-up / dev CLI / tests).
 * Runs as app_user: the new account id is chosen first and set as the tenant, so the RLS
 * WITH CHECK on accounts accepts exactly that one row.
 */
export async function createAccountWithUser(pool: Pool, masterKey: Buffer, a: { accountName: string; email: string; name?: string }) {
  const accountId = randomUUID();
  const secret = newTotpSecret();
  const email = normEmail(a.email);
  const userId = await withTenant(pool, accountId, async db => {
    await db.query('INSERT INTO accounts (id, name) VALUES ($1, $2)', [accountId, a.accountName]);
    const u = await db.query<{ id: string }>('INSERT INTO users (account_id, email, name) VALUES ($1, $2, $3) RETURNING id', [accountId, email, a.name ?? null]);
    const uid = u.rows[0].id;
    await db.query("INSERT INTO memberships (account_id, user_id, role) VALUES ($1, $2, 'owner')", [accountId, uid]);
    await db.query('INSERT INTO user_mfa (user_id, account_id, totp_secret_enc) VALUES ($1, $2, $3)',
      [uid, accountId, sealSecret(masterKey, MFA_PURPOSE, mfaAad(accountId, uid), secret)]);
    return uid;
  });
  return { accountId, userId, totpSecret: secret, otpauthUri: otpauthUri(email, secret) };
}

export const randomToken = () => randomBytes(32).toString('base64url');
