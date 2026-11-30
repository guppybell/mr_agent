// Contract: apps/wa-session-host/test/quarantine-crypto.test.ts (header comment). Plan 4.5 (history quarantine
// until the privacy picker, encrypted), 8.2 (never miss / never duplicate). Contract docs/sessions/S1-connector.md.
// Offline: local Postgres 55432 and Redis 6379 (both closed here). The code is the encrypted login store's own
// envelope encryption; the AAD binds account, session, 'quarantine' and the batch number.
// Never logs message text; this test writes no files.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient } from 'redis';
import type { NormalizedMessage } from '@mr-agent/core';
import { LocalKeyWrapper, DataKeys, seal, open, aad } from '@mr-agent/wa-engine';
import type { KeyContext } from '@mr-agent/wa-engine';
import type { PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { encryptQuarantineBatch, decryptQuarantineBatch } from '../src/quarantine-crypto';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const MASTER = 'a'.repeat(63) + 'b';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let keys: DataKeys;

const tx = <T>(fn: (c: PoolClient) => Promise<T>, s = A) => withTenant(db.app, s.accountId, fn);

const msg = (n: number): NormalizedMessage => ({
  waId: `WQ-${n}`,
  chatJid: '971501234567@s.whatsapp.net',
  isGroup: false,
  fromMe: false,
  senderJid: '971501234567@s.whatsapp.net',
  senderAltJid: null,
  tsSec: 1_700_000_000 + n,
  pushName: 'Sender',
  type: 'text',
  text: `text ${n}`,
  quotedId: null,
  mentions: [],
  media: null,
  viewOnce: false,
  ephemeral: false,
  targetId: null,
  expirationSec: null,
});

// Dates, Buffers and nested arrays must survive the round trip (history carries binary and time values).
const oddMsg: NormalizedMessage = { ...msg(9), text: null, mentions: ['971500000000@s.whatsapp.net'] };
const odd = { at: new Date('2026-11-30T10:00:00.000Z'), bytes: Buffer.from([0, 1, 2, 255]), list: [oddMsg] };
type Odd = typeof odd;

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  redis = createClient({ url: REDIS_URL });
  await redis.connect();
  keys = new DataKeys(new LocalKeyWrapper(MASTER));
}, 90_000);

afterAll(async () => {
  await redis?.quit().catch(() => {});
  await db?.drop();
});

describe('quarantine batch encryption (4.5)', () => {
  it('round-trips one history batch and returns the key version', async () => {
    const batch = [msg(1), msg(2)];
    const res = await tx(c => encryptQuarantineBatch(c, keys, { accountId: A.accountId, sessionId: A.sessionId }, 1, 'history', batch));
    expect(res.keyVersion).toBe(1);
    expect(res.ciphertext.length).toBeGreaterThan(16 + 2);
    // The ciphertext holds no message text (AES-256-GCM; the AAD content never appears either).
    expect(res.ciphertext.includes(Buffer.from('text 1'))).toBe(false);
    const back = await tx(c => decryptQuarantineBatch(c, keys, { accountId: A.accountId, sessionId: A.sessionId }, 1, 'history', res.ciphertext, res.keyVersion));
    expect(back).toEqual(batch);
  });

  it('keeps Dates, Buffers and nested arrays intact, and an empty live batch too', async () => {
    const ctx: KeyContext = { accountId: A.accountId, sessionId: A.sessionId };
    const res = await tx(c => encryptQuarantineBatch<Odd[]>(c, keys, ctx, 7, 'live', [odd]));
    const back = await tx(c => decryptQuarantineBatch<Odd[]>(c, keys, ctx, 7, 'live', res.ciphertext, res.keyVersion));
    expect(back).toEqual([odd]);
    expect(back[0].at).toBeInstanceOf(Date);
    expect(Buffer.isBuffer(back[0].bytes)).toBe(true);
    expect(back[0].list[0]).toEqual(oddMsg);
    const empty = await tx(c => encryptQuarantineBatch(c, keys, ctx, 8, 'live', []));
    const none = await tx(c => decryptQuarantineBatch(c, keys, ctx, 8, 'live', empty.ciphertext, empty.keyVersion));
    expect(none).toEqual([]);
  });

  it('refuses a ciphertext under another batch number, kind, session or account', async () => {
    const ctx: KeyContext = { accountId: A.accountId, sessionId: A.sessionId };
    const res = await tx(c => encryptQuarantineBatch(c, keys, ctx, 3, 'history', [msg(3)]));
    await expect(tx(c => decryptQuarantineBatch(c, keys, ctx, 4, 'history', res.ciphertext, res.keyVersion))).rejects.toThrow();
    await expect(tx(c => decryptQuarantineBatch(c, keys, ctx, 3, 'live', res.ciphertext, res.keyVersion))).rejects.toThrow();
    // Another session/account cannot read the key row (RLS) and so cannot open the batch either.
    const other: KeyContext = { accountId: B.accountId, sessionId: B.sessionId };
    await expect(tx(c => decryptQuarantineBatch(c, keys, other, 3, 'history', res.ciphertext, res.keyVersion), B)).rejects.toThrow();
    // The AAD is the login store's own binding: exactly aad('quarantine', account, session, '<batch>:<kind>').
    const dek = await tx(c => keys.get(c, ctx, res.keyVersion));
    expect(() => open(dek, res.ciphertext, aad('quarantine', A.accountId, A.sessionId, '3'))).toThrow();
    expect(open(dek, res.ciphertext, aad('quarantine', A.accountId, A.sessionId, '3:history')).length).toBeGreaterThan(0);
  });

  it('rejects a corrupted ciphertext', async () => {
    const ctx: KeyContext = { accountId: A.accountId, sessionId: A.sessionId };
    const res = await tx(c => encryptQuarantineBatch(c, keys, ctx, 5, 'live', [msg(5)]));
    const bad = Buffer.from(res.ciphertext);
    bad[bad.length - 1] ^= 0x01;
    await expect(tx(c => decryptQuarantineBatch(c, keys, ctx, 5, 'live', bad, res.keyVersion))).rejects.toThrow();
    // seal/open are the imported primitives: same bytes, same binding.
    const dek = await tx(c => keys.get(c, ctx, res.keyVersion));
    const sealed = seal(dek, Buffer.from('x'), aad('quarantine', A.accountId, A.sessionId, '5:live'));
    expect(open(dek, sealed, aad('quarantine', A.accountId, A.sessionId, '5:live')).toString()).toBe('x');
  });
});
