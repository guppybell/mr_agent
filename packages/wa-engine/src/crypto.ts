// Lead-written (security, plan 4.4). AES-256-GCM sealing with associated data (AAD).
// Blob layout: [version byte = 1][12-byte IV][16-byte tag][ciphertext].
// The AAD binds a ciphertext to where it lives (account, session, type, key id), so a row copied
// into another tenant's or session's slot fails to open instead of decrypting.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;
export const KEY_LEN = 32;

/** Joins AAD parts with a unit separator, so ('a|b','c') and ('a','b|c') never collide. */
export function aad(...parts: string[]): Buffer {
  for (const p of parts) if (p.includes('\x1f')) throw new Error('aad: part contains separator');
  return Buffer.from(parts.join('\x1f'), 'utf8');
}

export function seal(key: Buffer, plaintext: Buffer, associated: Buffer): Buffer {
  if (key.length !== KEY_LEN) throw new Error('seal: key must be 32 bytes');
  const iv = randomBytes(IV_LEN);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(associated);
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), ct]);
}

export function open(key: Buffer, blob: Buffer, associated: Buffer): Buffer {
  if (key.length !== KEY_LEN) throw new Error('open: key must be 32 bytes');
  if (blob.length < 1 + IV_LEN + TAG_LEN || blob[0] !== VERSION) throw new Error('open: bad ciphertext');
  const iv = blob.subarray(1, 1 + IV_LEN);
  const tag = blob.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(associated);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(blob.subarray(1 + IV_LEN + TAG_LEN)), d.final()]);
  } catch {
    throw new Error('open: authentication failed'); // never include key material or plaintext
  }
}

export function newDataKey(): Buffer {
  return randomBytes(KEY_LEN);
}
