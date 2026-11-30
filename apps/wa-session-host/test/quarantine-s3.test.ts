// Contract: apps/wa-session-host/test/quarantine-s3.test.ts. Plan 4.5 (history quarantine, encrypted, to the
// S3 bucket 'quarantine'; only chat ids and names in quarantine_batches), 8.2 step 6. Contract
// docs/sessions/S1-connector.md. Offline: local Postgres 55432 and S3 :9000 (bucket created here, unique
// prefix per run), Redis 6379 as required by the task (connected and closed here but unused).
// Every query runs through withTenant (RLS). Never logs message text; this test writes no files.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import { S3Client } from '@aws-sdk/client-s3';
import type { NormalizedMessage } from '@mr-agent/core';
import { LocalKeyWrapper, DataKeys } from '@mr-agent/wa-engine';
import type { KeyContext } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import type { PoolClient } from 'pg';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { createQuarantineS3, chatIndex, type QuarantineS3 } from '../src/quarantine-s3';

// The local Object Storage (SeaweedFS) needs path style and the dev credentials from infra/s3/s3.json.
const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

const PREFIX = `test-quarantine-s3-${Date.now()}`;
const MASTER = 'a'.repeat(63) + 'b';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let keys: DataKeys;
let q: QuarantineS3;

const tx = <T>(fn: (c: PoolClient) => Promise<T>, s = A) => withTenant(db.app, s.accountId, fn);
const ctxOf = (s: { accountId: string; sessionId: string }): KeyContext => ({ accountId: s.accountId, sessionId: s.sessionId });

const msg = (n: number, chat = '971501234567@s.whatsapp.net', isGroup = false): NormalizedMessage => ({
  waId: `WQ-${n}`, chatJid: chat, isGroup, fromMe: false, senderJid: chat, senderAltJid: null,
  tsSec: 1_700_000_000 + n, pushName: 'Sender', type: 'text', text: `secret text ${n}`,
  quotedId: null, mentions: [], media: null, viewOnce: false, ephemeral: false, targetId: null, expirationSec: null,
});

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  redis = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' });
  await redis.connect();
  const creds = s3Creds();
  q = createQuarantineS3({
    prefix: PREFIX,
    client: new S3Client({
      region: 'us-east-1', endpoint: 'http://localhost:9000', forcePathStyle: true,
      credentials: { accessKeyId: creds.accessKey, secretAccessKey: creds.secretKey },
    }),
  });
  await q.store.ensureBucket();   // creates the shared 'quarantine' bucket when missing
  keys = new DataKeys(new LocalKeyWrapper(MASTER));
}, 90_000);

afterAll(async () => {
  await redis?.quit().catch(() => {});
  q?.close();
  await db?.drop();
});

describe('quarantine in S3 (4.5)', () => {
  it('puts one encrypted object plus an ids-and-names index row, and reads it back', async () => {
    const batch = [msg(1), msg(2), msg(3, '120363012345@g.us', true)];
    const { batch: n } = await tx(c => q.put(c, keys, ctxOf(A), 'history', batch));
    expect(n).toBeGreaterThanOrEqual(1);

    const idx = await tx(c => c.query<{ s3_key: string; chats: { jid: string }[]; msg_count: number; kind: string; delete_after: string }>(
      'SELECT s3_key, chats, msg_count, kind, delete_after FROM quarantine_batches WHERE session_id = $1 AND batch = $2',
      [A.sessionId, n]));
    const row = idx.rows[0];
    expect(row.kind).toBe('history');
    expect(row.msg_count).toBe(3);
    expect(row.s3_key).toBe(q.keyFor(A.accountId, A.sessionId, n));
    // Only chat ids and names in the index: never message text.
    const serialized = JSON.stringify(row.chats);
    expect(serialized).not.toContain('secret text');
    expect(row.chats.map(c => c.jid).sort()).toEqual(['120363012345@g.us', '971501234567@s.whatsapp.net']);
    expect(row.chats.every(c => 'name' in c && 'kind' in c)).toBe(true);

    // The object holds ciphertext, not text.
    const raw = await q.store.get(row.s3_key);
    expect(raw.includes(Buffer.from('secret text 1'))).toBe(false);

    const back = await tx(c => q.get(c, keys, ctxOf(A), n));
    expect(back.kind).toBe('history');
    expect(back.messages).toEqual(batch);
    expect(back.msgCount).toBe(3);
  });

  it('gives concurrent writers unique batch numbers', async () => {
    const [r1, r2, r3] = await Promise.all([
      tx(c => q.put(c, keys, ctxOf(A), 'live', [msg(10)])),
      tx(c => q.put(c, keys, ctxOf(A), 'live', [msg(11)])),
      tx(c => q.put(c, keys, ctxOf(A), 'live', [msg(12)])),
    ]);
    const nums = [r1.batch, r2.batch, r3.batch];
    expect(new Set(nums).size).toBe(3);
    const all = await tx(c => c.query<{ batch: number }>('SELECT batch FROM quarantine_batches WHERE session_id = $1', [A.sessionId]));
    expect(new Set(all.rows.map(r => r.batch)).size).toBe(all.rows.length);
    const first = await tx(c => q.get(c, keys, ctxOf(A), r1.batch));
    expect(first.messages).toEqual([msg(10)]);
  });

  it('keeps tenants apart and deletes the object and the row', async () => {
    const { batch: n } = await tx(c => q.put(c, keys, ctxOf(A), 'live', [msg(20)]));
    // Another tenant cannot see A's index row (RLS), so it cannot read the batch.
    await expect(tx(c => q.get(c, keys, ctxOf(B), n), B)).rejects.toThrow();
    const other = await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE batch = $1', [n]), B);
    expect(other.rowCount).toBe(0);

    const key = q.keyFor(A.accountId, A.sessionId, n);
    expect(await tx(c => q.delete(c, ctxOf(A), n))).toBe(true);
    const gone = await tx(c => c.query('SELECT 1 FROM quarantine_batches WHERE session_id = $1 AND batch = $2', [A.sessionId, n]));
    expect(gone.rowCount).toBe(0);
    await expect(q.store.get(key)).rejects.toThrow();          // object removed too
    expect(await tx(c => q.delete(c, ctxOf(A), n))).toBe(false); // idempotent
  });

  it('builds a names-only chat index, most recent first', () => {
    const index = chatIndex([msg(1), msg(5, '120363012345@g.us', true), msg(3)]);
    expect(index).toEqual([
      { jid: '120363012345@g.us', name: 'Sender', kind: 'group', lastTs: 1_700_000_005 },
      { jid: '971501234567@s.whatsapp.net', name: 'Sender', kind: 'dm', lastTs: 1_700_000_003 },
    ]);
  });
});
