// Lead-written: encrypted login store (plan 4.4).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { BufferJSON, initAuthCreds } from 'baileys';
import { DecryptCommand, EncryptCommand } from '@aws-sdk/client-kms';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import { aad, open, seal } from '../src/crypto';
import { AwsKeyWrapper, DataKeys, LocalKeyWrapper, keyWrapperFromEnv, type KmsLike } from '../src/kms';
import { usePgAuthState } from '../src/auth-store';

const MASTER = randomBytes(32).toString('hex');
let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };

beforeAll(async () => { db = await createTestDb(); A = await seedAccount(db, 'A'); B = await seedAccount(db, 'B'); }, 60_000);
afterAll(async () => { await db?.drop(); });

describe('crypto', () => {
  it('round-trips and rejects a wrong AAD or tampering', () => {
    const k = randomBytes(32);
    const blob = seal(k, Buffer.from('secret'), aad('a', 'b'));
    expect(open(k, blob, aad('a', 'b')).toString()).toBe('secret');
    expect(() => open(k, blob, aad('a', 'c'))).toThrow('authentication failed');
    const bad = Buffer.from(blob); bad[bad.length - 1] ^= 1;
    expect(() => open(k, bad, aad('a', 'b'))).toThrow();
    expect(() => open(randomBytes(32), blob, aad('a', 'b'))).toThrow();
    expect(() => aad('x\x1fy')).toThrow();
  });
});

describe('key wrappers', () => {
  it('local wrapper binds the DEK to account and session', async () => {
    const w = new LocalKeyWrapper(MASTER);
    const dek = randomBytes(32);
    const wrapped = await w.wrap(dek, { accountId: 'a', sessionId: 's' });
    expect((await w.unwrap(wrapped, { accountId: 'a', sessionId: 's' })).equals(dek)).toBe(true);
    await expect(w.unwrap(wrapped, { accountId: 'a', sessionId: 'other' })).rejects.toThrow();
    expect(() => new LocalKeyWrapper('short')).toThrow();
  });

  it('aws wrapper sends the encryption context', async () => {
    const calls: unknown[] = [];
    const client: KmsLike = {
      async send(cmd) {
        calls.push(cmd.input);
        if (cmd instanceof EncryptCommand) return { CiphertextBlob: Buffer.concat([Buffer.from('W'), Buffer.from(cmd.input.Plaintext!)]) };
        if (cmd instanceof DecryptCommand) return { Plaintext: Buffer.from(cmd.input.CiphertextBlob!).subarray(1) };
        throw new Error('unexpected');
      },
    };
    const w = new AwsKeyWrapper({ keyId: 'alias/mr-agent', client });
    const dek = randomBytes(32);
    const ctx = { accountId: A.accountId, sessionId: A.sessionId };
    const back = await w.unwrap(await w.wrap(dek, ctx), ctx);
    expect(back.equals(dek)).toBe(true);
    expect(calls).toEqual([
      expect.objectContaining({ KeyId: 'alias/mr-agent', EncryptionContext: ctx }),
      expect.objectContaining({ KeyId: 'alias/mr-agent', EncryptionContext: ctx }),
    ]);
  });

  it('env selection refuses local mode in production and unknown modes', () => {
    expect(keyWrapperFromEnv({ KMS_MODE: 'local', LOCAL_MASTER_KEY: MASTER }).mode).toBe('local');
    expect(() => keyWrapperFromEnv({ KMS_MODE: 'local', LOCAL_MASTER_KEY: MASTER, NODE_ENV: 'production' })).toThrow();
    expect(() => keyWrapperFromEnv({ KMS_MODE: 'aws' })).toThrow();
    expect(() => keyWrapperFromEnv({ KMS_MODE: 'gcp' })).toThrow();
  });
});

describe('DataKeys', () => {
  it('creates one key, reuses it, rotates, and keeps old versions readable', async () => {
    const keys = new DataKeys(new LocalKeyWrapper(MASTER));
    const ctx = { accountId: A.accountId, sessionId: A.sessionId };
    const k1 = await withTenant(db.app, A.accountId, c => keys.current(c, ctx));
    const again = await withTenant(db.app, A.accountId, c => new DataKeys(new LocalKeyWrapper(MASTER)).current(c, ctx));
    expect(k1.version).toBe(1);
    expect(again.dek.equals(k1.dek)).toBe(true);
    const k2 = await withTenant(db.app, A.accountId, c => keys.rotate(c, ctx));
    expect(k2.version).toBe(2);
    const old = await withTenant(db.app, A.accountId, c => new DataKeys(new LocalKeyWrapper(MASTER)).get(c, ctx, 1));
    expect(old.equals(k1.dek)).toBe(true);
    const stored = await withTenant(db.app, A.accountId, c => c.query('SELECT wrapped_dek FROM tenant_keys WHERE session_id = $1', [A.sessionId]));
    for (const r of stored.rows) expect((r.wrapped_dek as Buffer).includes(k1.dek)).toBe(false);
  });
});

describe('usePgAuthState', () => {
  it('stores creds and keys encrypted, reloads them, deletes on null, and wipes', async () => {
    const keys = new DataKeys(new LocalKeyWrapper(MASTER));
    const s = await usePgAuthState({ pool: db.app, accountId: B.accountId, sessionId: B.sessionId, keys });
    expect(s.existing).toBe(false);
    await s.saveCreds();
    const preKey = { public: randomBytes(32), private: randomBytes(32) };
    await s.state.keys.set({ 'pre-key': { '1': preKey, '2': preKey }, 'lid-mapping': { '9715': '123@lid' }, tctoken: { x: { token: Buffer.from('t') } } });

    const raw = await withTenant(db.app, B.accountId, c => c.query('SELECT ciphertext FROM wa_signal_keys'));
    expect(raw.rows.length).toBe(4);
    for (const r of raw.rows) expect((r.ciphertext as Buffer).includes(preKey.private)).toBe(false);

    const s2 = await usePgAuthState({ pool: db.app, accountId: B.accountId, sessionId: B.sessionId, keys: new DataKeys(new LocalKeyWrapper(MASTER)) });
    expect(s2.existing).toBe(true);
    expect(JSON.stringify(s2.state.creds, BufferJSON.replacer)).toBe(JSON.stringify(s.state.creds, BufferJSON.replacer));
    const got = await s2.state.keys.get('pre-key', ['1', '3']);
    expect(Object.keys(got)).toEqual(['1']);
    expect(Buffer.from(got['1'].private).equals(preKey.private)).toBe(true);
    expect(await s2.state.keys.get('lid-mapping', ['9715'])).toEqual({ '9715': '123@lid' });
    expect((await s2.state.keys.get('tctoken', ['x'])).x.token.toString()).toBe('t');

    await s2.state.keys.set({ 'pre-key': { '1': null } });
    expect(await s2.state.keys.get('pre-key', ['1'])).toEqual({});

    await s2.wipe('logged_out');
    const left = await withTenant(db.app, B.accountId, c => c.query(
      "SELECT (SELECT count(*)::int FROM wa_signal_keys) k, (SELECT count(*)::int FROM wa_auth_creds) c, (SELECT count(*)::int FROM audit_log WHERE action = 'wa_login_wiped') a"));
    expect(left.rows[0]).toEqual({ k: 0, c: 0, a: 1 });
  });

  it('a row moved into another session cannot be opened', async () => {
    const keys = new DataKeys(new LocalKeyWrapper(MASTER));
    const s = await usePgAuthState({ pool: db.app, accountId: A.accountId, sessionId: A.sessionId, keys });
    await s.state.keys.set({ session: { 'p1': Buffer.from('sess') } });
    await withTenant(db.app, A.accountId, c => c.query("UPDATE wa_signal_keys SET key_id = 'p2' WHERE key_id = 'p1'"));
    await expect(s.state.keys.get('session', ['p2'])).rejects.toThrow();
  });

  it('another tenant sees none of the rows', async () => {
    const r = await withTenant(db.app, B.accountId, c => c.query('SELECT count(*)::int n FROM tenant_keys WHERE session_id = $1', [A.sessionId]));
    expect(r.rows[0].n).toBe(0);
    expect(initAuthCreds().registered).toBe(false);
  });
});
