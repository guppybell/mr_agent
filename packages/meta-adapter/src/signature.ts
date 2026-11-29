// Lead-written, security-sensitive (CONTRACTS 5: webhook signatures).
// Meta signs every webhook POST with `X-Hub-Signature-256: sha256=<hex HMAC-SHA256(rawBody, APP_SECRET)>`.
// The HMAC MUST be computed over the raw bytes as received: re-serialised JSON gives a different hash.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-hub-signature-256';

const HEX64 = /^[0-9a-f]{64}$/;

/** Returns the expected header value for a body. Used by tests and fixtures only. */
export function signBody(rawBody: Buffer | string, appSecret: string): string {
  return 'sha256=' + createHmac('sha256', appSecret).update(rawBody).digest('hex');
}

/**
 * True only when `header` is a well-formed `sha256=<64 hex>` value that matches the HMAC of `rawBody`.
 * Constant-time comparison. Never throws; an empty secret always fails (a missing config must not
 * turn the check off).
 */
export function verifySignature(rawBody: Buffer | string | null | undefined, header: string | string[] | null | undefined, appSecret: string | null | undefined): boolean {
  if (!appSecret || rawBody === null || rawBody === undefined) return false;
  if (typeof header !== 'string') return false;          // missing, or sent twice (array)
  const value = header.trim();
  if (!value.toLowerCase().startsWith('sha256=')) return false;
  const given = value.slice(7).toLowerCase();
  if (!HEX64.test(given)) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const givenBuf = Buffer.from(given, 'hex');
  if (givenBuf.length !== expected.length) return false;
  return timingSafeEqual(givenBuf, expected);
}
