// Lead-written (security). Short-lived access tokens (JWT, HS256, 15 min) and rotating refresh tokens.
// accountId in every request comes ONLY from a verified access token (plan 8.4, r17).
// Refresh tokens: 32 random bytes; only the SHA-256 hash is stored. Each use rotates it; presenting an
// already-used token revokes the whole family (a stolen copy was used, so both copies stop working).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';

const ISSUER = 'mr-agent';
const AUDIENCE = 'mr-agent-api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AccessClaims { userId: string; accountId: string; familyId: string; deviceId?: string }
export interface TokenPair { accessToken: string; refreshToken: string; expiresIn: number }

export function jwtKey(secret: string | undefined): Uint8Array {
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('JWT_SECRET must be at least 32 bytes');
  return new TextEncoder().encode(secret);
}

export async function signAccess(key: Uint8Array, c: AccessClaims, ttlSec: number, now: Date): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  const claims: Record<string, string> = { acc: c.accountId, fam: c.familyId };
  if (c.deviceId) claims.dev = c.deviceId;   // a sign-in made from a device can be revoked per device
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(c.userId).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setIssuedAt(iat).setExpirationTime(iat + ttlSec)
    .sign(key);
}

/** Returns the claims of a valid, unexpired token, or null. Never throws on bad input. */
export async function verifyAccess(key: Uint8Array, token: string | undefined, now: Date = new Date()): Promise<AccessClaims | null> {
  if (!token || token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE, currentDate: now,
    });
    const userId = payload.sub, accountId = payload.acc, familyId = payload.fam, deviceId = payload.dev;
    if (typeof userId !== 'string' || typeof accountId !== 'string' || typeof familyId !== 'string') return null;
    if (!UUID.test(userId) || !UUID.test(accountId) || !UUID.test(familyId)) return null;
    if (deviceId !== undefined && (typeof deviceId !== 'string' || !UUID.test(deviceId))) return null;
    return { userId, accountId, familyId, ...(deviceId ? { deviceId } : {}) };
  } catch {
    return null;
  }
}

export const hashToken = (t: string) => createHash('sha256').update(t, 'utf8').digest();

/** Inside withTenant(accountId). Starts a new family unless familyId is given. */
export async function insertRefresh(db: PoolClient, a: { accountId: string; userId: string; familyId?: string; deviceId?: string | null },
  ttlDays: number, now: Date): Promise<{ token: string; familyId: string }> {
  const token = randomBytes(32).toString('base64url');
  const familyId = a.familyId ?? randomUUID();
  await db.query(
    `INSERT INTO refresh_tokens (account_id, user_id, family_id, device_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [a.accountId, a.userId, familyId, a.deviceId ?? null, hashToken(token), new Date(now.getTime() + ttlDays * 86400_000)]);
  return { token, familyId };
}

export interface TokenSettings { key: Uint8Array; accessTtlSec: number; refreshTtlDays: number }

/** Issues a fresh pair (new family) inside the caller's tenant transaction. */
export async function issueTokens(db: PoolClient, s: TokenSettings, a: { accountId: string; userId: string; deviceId?: string | null }, now: Date): Promise<TokenPair> {
  const { token, familyId } = await insertRefresh(db, a, s.refreshTtlDays, now);
  const accessToken = await signAccess(s.key, { userId: a.userId, accountId: a.accountId, familyId }, s.accessTtlSec, now);
  return { accessToken, refreshToken: token, expiresIn: s.accessTtlSec };
}

/** Rotates a refresh token. null = invalid, expired, revoked or reused (reuse revokes the family). */
export async function rotateRefresh(pool: Pool, s: TokenSettings, token: string | undefined, now: Date = new Date(),
  onRevoke?: (r: { accountId: string; familyId: string; deviceId: string | null }) => void): Promise<TokenPair | null> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const hash = hashToken(token);
  const found = await pool.query<{ token_id: string; account_id: string }>('SELECT * FROM auth_find_refresh($1)', [hash]);
  if (found.rows.length !== 1) return null;
  const { token_id, account_id } = found.rows[0];
  return withTenant(pool, account_id, async db => {
    const r = await db.query<{ user_id: string; family_id: string; device_id: string | null; expires_at: Date; used_at: Date | null; revoked_at: Date | null }>(
      'SELECT user_id, family_id, device_id, expires_at, used_at, revoked_at FROM refresh_tokens WHERE id = $1 FOR UPDATE', [token_id]);
    const row = r.rows[0];
    if (!row || row.revoked_at) return null;
    if (row.used_at) {   // reuse: someone holds a copy. Stop the whole family (and its live sockets at once).
      await revokeFamily(db, row.family_id, now);
      // The revoke bookkeeping must never turn this refusal into an error: the family is already revoked above.
      try { onRevoke?.({ accountId: account_id, familyId: row.family_id, deviceId: row.device_id }); } catch { /* refusal stands */ }
      return null;
    }
    if (row.expires_at.getTime() <= now.getTime()) return null;
    await db.query('UPDATE refresh_tokens SET used_at = $2 WHERE id = $1', [token_id, now]);
    const next = await insertRefresh(db, { accountId: account_id, userId: row.user_id, familyId: row.family_id, deviceId: row.device_id }, s.refreshTtlDays, now);
    const accessToken = await signAccess(s.key, { userId: row.user_id, accountId: account_id, familyId: row.family_id, deviceId: row.device_id ?? undefined }, s.accessTtlSec, now);
    return { accessToken, refreshToken: next.token, expiresIn: s.accessTtlSec };
  });
}

export async function revokeFamily(db: PoolClient, familyId: string, now: Date = new Date()): Promise<void> {
  await db.query('UPDATE refresh_tokens SET revoked_at = $2 WHERE family_id = $1 AND revoked_at IS NULL', [familyId, now]);
}
