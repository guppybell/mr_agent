import { describe, it, expect } from 'vitest';
import { localMaskVault, maskMapAad } from '../src/vault';

const KEY = 'a'.repeat(64);

describe('localMaskVault', () => {
  it('round-trips and hides the plaintext', () => {
    const v = localMaskVault(KEY);
    const aad = maskMapAad('acc', 'exp');
    const sealed = v.seal(Buffer.from('{"[PHONE_1]":"+971501234567"}'), aad);
    expect(sealed.toString('utf8')).not.toContain('971501234567');
    expect(v.open(sealed, aad, v.keyVersion).toString()).toBe('{"[PHONE_1]":"+971501234567"}');
  });

  it('uses a fresh iv each time', () => {
    const v = localMaskVault(KEY);
    expect(v.seal(Buffer.from('x'), 'a').equals(v.seal(Buffer.from('x'), 'a'))).toBe(false);
  });

  it('refuses a wrong aad, a tampered ciphertext, another key or another version', () => {
    const v = localMaskVault(KEY);
    const sealed = v.seal(Buffer.from('secret'), maskMapAad('acc', 'exp'));
    expect(() => v.open(sealed, maskMapAad('acc', 'other'), 1)).toThrow();
    const t = Buffer.from(sealed); t[t.length - 1] ^= 1;
    expect(() => v.open(t, maskMapAad('acc', 'exp'), 1)).toThrow();
    expect(() => localMaskVault('b'.repeat(64)).open(sealed, maskMapAad('acc', 'exp'), 1)).toThrow();
    expect(() => v.open(sealed, maskMapAad('acc', 'exp'), 2)).toThrow(/version/);
  });

  it('rejects a malformed master key', () => {
    expect(() => localMaskVault('abc')).toThrow(/32 bytes/);
  });
});
