// Lead-written, security-sensitive: WAHA webhook signature check (plan 4.15, contracts rule 11).
// WAHA signs the raw request body with HMAC-SHA512 (hex) using the session's webhook hmac key and sends
// it in X-Webhook-Hmac, with X-Webhook-Hmac-Algorithm: sha512 and X-Webhook-Timestamp (ms).
// We compare in constant time, refuse any other algorithm, and refuse stale timestamps (replay guard).
import { createHmac, timingSafeEqual } from 'node:crypto';

export type HeaderBag = Record<string, string | string[] | undefined>;

export function header(h: HeaderBag, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === want) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

export function signBody(rawBody: string | Buffer, key: string): string {
  return createHmac('sha512', key).update(rawBody).digest('hex');
}

export type VerifyResult = { ok: true } | { ok: false; reason: 'no_key' | 'missing' | 'algorithm' | 'mismatch' | 'stale' };

/** maxSkewMs: reject when X-Webhook-Timestamp is present and further than this from now (default 5 minutes). */
export function verifyWebhook(rawBody: string | Buffer, headers: HeaderBag, key: string,
  opts: { now?: number; maxSkewMs?: number } = {}): VerifyResult {
  if (!key) return { ok: false, reason: 'no_key' };
  const got = header(headers, 'x-webhook-hmac');
  if (!got) return { ok: false, reason: 'missing' };
  const alg = header(headers, 'x-webhook-hmac-algorithm');
  if (alg !== undefined && alg.toLowerCase() !== 'sha512') return { ok: false, reason: 'algorithm' };
  const ts = header(headers, 'x-webhook-timestamp');
  if (ts !== undefined) {
    const t = Number(ts);
    const now = opts.now ?? Date.now();
    if (!Number.isFinite(t) || Math.abs(now - t) > (opts.maxSkewMs ?? 5 * 60_000)) return { ok: false, reason: 'stale' };
  }
  const want = Buffer.from(signBody(rawBody, key), 'hex');
  const have = /^[0-9a-f]+$/i.test(got) ? Buffer.from(got, 'hex') : Buffer.alloc(0);
  if (have.length !== want.length || !timingSafeEqual(have, want)) return { ok: false, reason: 'mismatch' };
  return { ok: true };
}
