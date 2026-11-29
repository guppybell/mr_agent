// Lead-written (security). Encrypts small secrets at rest (the authenticator-app secret in user_mfa).
// AES-256-GCM with a key derived from the master key by HKDF, per purpose. The account and user ids are
// bound as additional authenticated data, so a ciphertext copied to another user's row fails to open.
// KMS_MODE=aws will replace the master key with a KMS-unwrapped data key (S1's envelope code); the
// format below (version byte | iv | tag | ciphertext) stays the same.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const VERSION = 1;

export function parseMasterKey(hex: string | undefined): Buffer {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('LOCAL_MASTER_KEY must be 32 bytes of hex');
  return Buffer.from(hex, 'hex');
}

function keyFor(master: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `mr-agent:${purpose}`, 32));
}

export function sealSecret(master: Buffer, purpose: string, aad: string, plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyFor(master, purpose), iv);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), body]);
}

export function openSecret(master: Buffer, purpose: string, aad: string, sealed: Buffer): Buffer {
  if (sealed.length < 29 || sealed[0] !== VERSION) throw new Error('sealed secret: bad format');
  const d = createDecipheriv('aes-256-gcm', keyFor(master, purpose), sealed.subarray(1, 13));
  d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(sealed.subarray(13, 29));
  return Buffer.concat([d.update(sealed.subarray(29)), d.final()]);
}
