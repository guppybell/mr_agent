// Lead-written (security). Authenticator-app codes: RFC 6238 TOTP (HMAC-SHA1, 30 s steps, 6 digits),
// accepting one step of clock drift either side. The caller stores the matched step and passes it back
// as lastStep, so a code can never be used twice.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOTP_STEP_SEC = 30;
const DIGITS = 6;

export function newTotpSecret(): Buffer { return randomBytes(20); }

export function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

export function stepAt(now: Date): number { return Math.floor(now.getTime() / 1000 / TOTP_STEP_SEC); }

export function totpAt(secret: Buffer, now: Date): string { return hotp(secret, stepAt(now)); }

/** Returns the matched step (always > lastStep), or null. Constant-time comparison per candidate. */
export function verifyTotp(secret: Buffer, code: string, now: Date, lastStep: number, window = 1): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const given = Buffer.from(code);
  const cur = stepAt(now);
  let matched: number | null = null;
  for (let s = cur - window; s <= cur + window; s++) {
    const ok = timingSafeEqual(Buffer.from(hotp(secret, s)), given);
    if (ok && s > lastStep && matched === null) matched = s;
  }
  return matched;
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function otpauthUri(email: string, secret: Buffer): string {
  const label = encodeURIComponent(`Mr. Agent:${email}`);
  return `otpauth://totp/${label}?secret=${base32(secret)}&issuer=${encodeURIComponent('Mr. Agent')}&period=${TOTP_STEP_SEC}&digits=${DIGITS}`;
}
