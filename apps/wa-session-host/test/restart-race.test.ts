// Contract: apps/wa-session-host/test/restart-race.test.ts. Plan 8.2 (never miss), a graceful stop/restart
// race: a message waiting inside gatedEngine's privacy gate (gate.done() not resolved yet) is NOT in
// Inbound's #pending map, so drainMessages() must wait for the gate chain (engine.idle()) as well, and
// SessionHost.stop() must store that message before it releases the lease. Deterministic: gate.done()
// resolves only when the test releases it. Same helpers as session-host.test.ts: local Postgres 55432,
// Redis 6379, S3 :9000 (unique prefix); every host is stopped and every client closed in afterAll.
// Ids only; this test writes no files.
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
import { Inbound } from '../src/inbound';
import { SessionHost, gatedEngine } from '../src/session-host';
import type { PrivacyGate } from '../src/session-host';

const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

const PREFIX = `test-restart-race-${Date.now()}`;
let s3client: S3Client;

const MASTER = 'c'.repeat(64);
const DM = '971505554433@s.whatsapp.net';
const clockMs = Date.UTC(2026, 10, 30, 5, 0, 0);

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

/** Seeds one account with one session, privacy_done true. */
async function seed(name: string): Promise<{ accountId: string; sessionId: string }> {
  const A = await seedAccount(db, name);
  const c = await db.owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.account_id', $1, true)", [A.accountId]);
    await c.query('UPDATE wa_sessions SET privacy_done = true WHERE id = $1', [A.sessionId]);
    await c.query('COMMIT');
  } finally { c.release(); }
  return A;
}

const tx = <T>(A: { accountId: string }, fn: (c: PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

const messageIds = async (A: { accountId: string; sessionId: string }): Promise<string[]> =>
  (await tx(A, c => c.query<{ wa_message_id: string }>(
    'SELECT wa_message_id FROM messages WHERE session_id = $1 ORDER BY wa_message_id', [A.sessionId]))).rows.map((r: { wa_message_id: string }) => r.wa_message_id);

const engine = (): FakeEngine => new FakeEngine({ echoSends: false });

/** A gate whose done() stays unresolved until release(); counts its calls. */
function heldGate(): PrivacyGate & { calls: number; release: () => void } {
  let open!: () => void;
  // The controlled delay: done() resolves only when the test calls release().
  const opened = new Promise<void>((r: () => void) => { open = r; });
  const gate = {
    calls: 0,
    done(): Promise<boolean> { gate.calls++; return opened.then(() => true); },
    hold: async (): Promise<void> => {},
    release: (): void => open(),
  };
  return gate;
}

function make(A: { accountId: string; sessionId: string }, eng: FakeEngine) {
  const quarantines3 = createQuarantineS3({ prefix: PREFIX, now: () => new Date(clockMs), client: s3client });
  const host = new SessionHost({
    pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys,
    pipeline: sqlPipeline, engine: eng, quarantines3, cachePrefix: PREFIX,
    retryDelaysMs: [], sleep: async () => {}, now: () => clockMs, rand: () => 0.5,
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

describe('a message waiting in the gate is never lost (8.2)', () => {
  it('drainMessages waits for the gate chain, then stores the message', async () => {
    const A = await seed('GateDrain');
    const e = engine();
    const gate = heldGate();
    // Inbound on a gated engine: the message waits on gate.done() and is not yet in #pending.
    const ib = new Inbound({
      pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys,
      pipeline: sqlPipeline, retryDelaysMs: [], sleep: async () => {},
      engine: gatedEngine(e, gate, []),
    });
    ib.start();
    e.receive({ waId: 'G-1', chatJid: DM, tsSec: Math.floor(clockMs / 1000) - 5 });
    await waitFor(() => gate.calls === 1);

    // The drain must not resolve while the message is still in the gate.
    let drained = false;
    const drain = ib.drainMessages().then(() => { drained = true; });
    await new Promise(r => setTimeout(r, 100));
    expect(drained).toBe(false);
    expect(await messageIds(A)).toEqual([]);

    gate.release();
    await drain;
    expect(await messageIds(A)).toEqual(['G-1']);
    await ib.stop();
  });

  it('stop() stores a gated message before it releases the lease', async () => {
    const A = await seed('GateStop');
    await redis.del(`wa:lock:${A.sessionId}`);
    const e = engine();
    const gate = heldGate();
    const h = make(A, e);
    // The engine keeps every subscription, so the test can feed the host's Inbound a gate that holds the
    // message exactly as a slow privacy_done read would.
    h.inbound.opts.engine = gatedEngine({
      channel: e.channel, on: f => e.on(f), downloadMedia: r => e.downloadMedia(r),
      deleteForEveryone: (c, i) => e.deleteForEveryone(c, i), fetchGroups: () => e.fetchGroups(),
    }, gate, []);
    expect(await h.start()).toBe(true);
    await waitFor(() => h.state === 'running');

    e.receive({ waId: 'S-1', chatJid: DM, tsSec: Math.floor(clockMs / 1000) - 5 });
    await waitFor(() => gate.calls === 1);
    // stop() cannot return while the gate holds the message: it drains the chain before the lease goes.
    let stopped = false;
    const stop = h.stop().then(() => { stopped = true; });
    await new Promise(r => setTimeout(r, 150));
    expect(stopped).toBe(false);
    expect(h.lease.held).toBe(true);
    expect(await messageIds(A)).toEqual([]);

    gate.release();
    await stop;
    // Stored before the lease was released: nothing is left waiting in the chain.
    expect(h.lease.held).toBe(false);
    expect(await messageIds(A)).toEqual(['S-1']);
  });
});
