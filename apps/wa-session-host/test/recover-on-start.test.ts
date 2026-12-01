// Contract: a crashed host leaves an outbox row in 'sending' (markSent never ran), and the claim only ever
// takes 'pending' rows: the row would be stranded forever (plan 4.10, BACKEND-REMAINING 1.12). The next
// start of the session host recovers it, inside withTenant and before the sender claims anything, so the
// send goes out once. A row claimed recently (another live host) is left alone.
// Offline: local Postgres 55432, Redis 6379, S3 :9000 (unique prefix). Injected clock and sleep; every
// timer is stopped and every client closed in afterAll. Ids only; this test writes no files.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import type { PoolClient } from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
import { withTenant } from '@mr-agent/db';
import { FakeEngine, LocalKeyWrapper, DataKeys } from '@mr-agent/wa-engine';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { createQuarantineS3 } from '../src/quarantine-s3';
import { SessionHost } from '../src/session-host';

const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

const PREFIX = `test-recover-on-start-${Date.now()}`;
let s3client: S3Client;

const MASTER = 'c'.repeat(64);
const DM = '971506667777@s.whatsapp.net';
const STALE_MS = 5 * 60_000; // claimed 5 minutes ago: well past the 2-minute default

let db: TestDb;
const hosts: SessionHost[] = [];

const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await cond()) return; } catch { /* a poll that throws is just not there yet */ }
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('condition not reached');
};

/** seeds one account with one session whose privacy picker is done and whose state is connected. */
async function seed(name: string): Promise<{ accountId: string; sessionId: string }> {
  const A = await seedAccount(db, name);
  const c = await db.owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.account_id', $1, true)", [A.accountId]);
    await c.query('UPDATE wa_sessions SET privacy_done = true WHERE id = $1', [A.sessionId]);
    await c.query("UPDATE wa_sessions SET state = 'connected', restriction_state = 'none', kill_switch = 'off', linked_at = $2 WHERE id = $1",
      [A.sessionId, new Date(clockMs - 30 * 86_400_000).toISOString()]);
    await c.query('COMMIT');
  } finally { c.release(); }
  return A;
}

const tx = <T>(A: { accountId: string }, fn: (c: PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

const EMPTY: number[] = [];
// 09:00 Dubai: outside the quiet hours of the core send guard, so a send is not merely deferred.
let clockMs = Date.UTC(2026, 10, 30, 5, 0, 0);
const engine = (): FakeEngine => new FakeEngine({ echoSends: false });
const now = (): Date => new Date(clockMs);

function make(A: { accountId: string; sessionId: string }, eng: FakeEngine, extra?: Partial<ConstructorParameters<typeof SessionHost>[0]>) {
  const quarantinesS3 = createQuarantineS3({ prefix: PREFIX, now, client: s3client });
  const host = new SessionHost({
    pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys,
    pipeline: sqlPipeline, engine: eng, quarantines3: quarantinesS3, cachePrefix: PREFIX,
    retryDelaysMs: EMPTY, sleep: async () => {}, now: () => clockMs, rand: () => 0.5,
    ...extra,
  });
  hosts.push(host);
  return host;
}

let redis: ReturnType<typeof createClient>;
let keys: DataKeys;

beforeAll(async () => {
  db = await createTestDb();
  redis = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' });
  await redis.connect();
  keys = new DataKeys(new LocalKeyWrapper(MASTER));
  const creds = s3Creds();
  s3client = new S3Client({
    region: 'us-east-1', endpoint: 'http://localhost:9000', forcePathStyle: true,
    credentials: { accessKeyId: creds.accessKey, secretAccessKey: creds.secretKey },
  });
  await createQuarantineS3({ prefix: PREFIX, client: s3client }).store.ensureBucket();
}, 90_000);

afterAll(async () => {
  for (const h of hosts) await h.stop().catch(() => {});
  s3client?.destroy();
  await redis?.quit().catch(() => {});
  await db?.drop();
});

type A = { accountId: string; sessionId: string };

const chatId = async (A: A): Promise<string> =>
  (await tx(A, c => c.query<{ id: string }>(
    "INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, 'dm') RETURNING id",
    [A.accountId, A.sessionId, DM]))).rows[0].id;

/** A fresh inbound in the chat, so the send-time guard is not blocked for lack of one (4.13). */
const freshInbound = async (A: A, jid = DM) =>
  tx(A, c => c.query('UPDATE chats SET last_inbound_at = $2 WHERE jid = $3 AND account_id = $1',
    [A.accountId, now().toISOString(), jid]));

const outboxStatus = async (A: A, messageId: string): Promise<string> =>
  (await tx(A, c => c.query<{ status: string }>('SELECT status FROM outbox WHERE message_id = $1', [messageId]))).rows[0].status;

const messageStatus = async (A: A, messageId: string): Promise<string> =>
  (await tx(A, c => c.query<{ status: string }>('SELECT status FROM messages WHERE id = $1', [messageId]))).rows[0].status;

describe('session host: recover stuck sends on start (4.10, 1.12)', () => {
  it('sends a row a crashed host left in sending once after the next start', async () => {
    const A = await seed('Stuck');
    await redis.del(`wa:lock:${A.sessionId}`);
    const id = await chatId(A);
    // A fresh inbound in the chat: the send-time guard (4.13) needs one.
    await freshInbound(A);
    // The agent queued a reply; a host claimed it (sending, one attempt used) and died before markSent.
    const { messageId } = await tx(A, c => sqlPipeline.enqueueSend(c, A.accountId, {
      chatId: id, text: 'a reply', idempotencyKey: 'stuck-on-crash', by: 'agent', notBefore: now(),
    }));
    await tx(A, c => c.query(
      "UPDATE outbox SET status = 'sending', attempts = 1, claimed_at = $2::timestamptz WHERE message_id = $1",
      [messageId, new Date(clockMs - STALE_MS).toISOString()]));

    const e = engine();
    const h = make(A, e);
    expect(await h.start()).toBe(true);
    // Recovered before the sender claimed anything: back to pending, attempts kept, then sent once.
    expect(await h.drainOutbox()).toEqual({ status: 'sent', messageId });
    expect(e.sent.length).toBe(1);
    expect(await outboxStatus(A, messageId)).toBe('sent');
    expect(await messageStatus(A, messageId)).toBe('sent');
    // A second drain finds nothing: the row was sent exactly once.
    expect(await h.drainOutbox()).toEqual({ status: 'idle' });
    expect(e.sent.length).toBe(1);
    await h.stop();
  }, 30_000);

  it('leaves a row another live host claimed a moment ago alone', async () => {
    const A = await seed('Fresh');
    await redis.del(`wa:lock:${A.sessionId}`);
    const id = await chatId(A);
    await freshInbound(A);
    const { messageId } = await tx(A, c => sqlPipeline.enqueueSend(c, A.accountId, {
      chatId: id, text: 'a reply', idempotencyKey: 'fresh-claim', by: 'agent', notBefore: now(),
    }));
    await tx(A, c => c.query(
      "UPDATE outbox SET status = 'sending', attempts = 1, claimed_at = $2::timestamptz WHERE message_id = $1",
      [messageId, new Date(clockMs - 30_000).toISOString()]));

    const e = engine();
    const h = make(A, e);
    expect(await h.start()).toBe(true);
    await h.drainOutbox();
    expect(await outboxStatus(A, messageId)).toBe('sending');
    expect(e.sent.length).toBe(0);
    await h.stop();
  }, 30_000);
});
