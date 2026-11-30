// Encryption for export mask maps (plan 10 step 6: "the reversible mask map is stored under a separate
// KMS key"). Lead-written: security-sensitive.
//
// A MaskVault seals bytes with AES-256-GCM. The associated data binds a ciphertext to its account and
// export, so a map copied onto another row (or another tenant) fails to open.
// Output layout: iv (12 bytes) || tag (16 bytes) || ciphertext.
//
// localMaskVault derives its key from LOCAL_MASTER_KEY with HKDF-SHA256 under its own label, so the key
// is never the master key itself and never the same as any other derived key. In production a KMS-backed
// vault implements the same interface (the data key is unwrapped by KMS; key_version selects it).
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export interface MaskVault {
  readonly keyVersion: number;
  seal(plain: Uint8Array, aad: string): Buffer;
  open(sealed: Uint8Array, aad: string, keyVersion: number): Buffer;
}

const LABEL = 'mr-agent/export-mask-map/v1';

export function maskMapAad(accountId: string, exportId: string): string {
  return `export-mask-map:${accountId}:${exportId}`;
}

export function localMaskVault(masterKeyHex: string, keyVersion = 1): MaskVault {
  if (!/^[0-9a-fA-F]{64}$/.test(masterKeyHex)) throw new Error('localMaskVault: master key must be 32 bytes of hex');
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(masterKeyHex, 'hex'), Buffer.from('mr-agent'), Buffer.from(LABEL), 32));
  return {
    keyVersion,
    seal(plain, aad) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(Buffer.from(aad, 'utf8'));
      const body = Buffer.concat([c.update(plain), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    open(sealed, aad, version) {
      if (version !== keyVersion) throw new Error(`localMaskVault: unknown key version ${version}`);
      const buf = Buffer.from(sealed);
      if (buf.length < 28) throw new Error('localMaskVault: ciphertext too short');
      const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAAD(Buffer.from(aad, 'utf8'));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
    },
  };
}
