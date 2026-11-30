// Contract: apps/wa-session-host/test/session-host.test.ts. Plan 4.3, 4.6, 4.11, 4.12 with FakeEngine:
// nothing connects without the lease and a lost lease stops the socket; a restart loses nothing, repeats
// nothing and keeps the order; a logout gives needs_relink without exiting the process; while
// privacy_done is false history and live messages are held in quarantine only, and release files them;
// groups are bootstrapped after catch-up and reconciled daily; the daily recycle lands in a quiet hour.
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
import type { NormalizedMessage } from '@mr-agent/core';
import { checkSendGuard } from '@mr-agent/core';
import type { GroupInfo } from '@mr-agent/shared';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { createQuarantineS3 } from '../src/quarantine-s3';
import { SessionHost } from '../src/session-host';
import { nextRecycleAt } from '../src/watchdog';

const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

const PREFIX = `test-session-host-${Date.now()}`;
// One S3 client for the whole file; every host's object prefix is unique to the run.
let s3client: S3Client;

const MASTER = 'c'.repeat(64);
const DM = '971505556677@s.whatsapp.net';
const DM2 = '971505558899@s.whatsapp.net';
const GROUP = '120363077777@g.us';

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

/**
 * The host's control events are handled asynchronously: `start()` resolves as soon as the engine is up,
 * while its own 'connecting'/'open' events may still be in flight and leave the host 'busy'. Every test
 * here waits for the settled state before calling tick() (a tick on a 'busy' host does nothing).
 */
const settled = async (h: SessionHost): Promise<void> => {
  await waitFor(() => h.state !== 'busy', 3_000);
  await waitFor(() => h.state === 'running', 3_000);
};

/** Seeds one account with one session; privacy_done and the state are the caller's choice. */
async function seed(name: string, privacyDone: boolean): Promise<{ accountId: string; sessionId: string }> {
  const A = await seedAccount(db, name);
  const c = await db.owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.account_id', $1, true)", [A.accountId]);
    await c.query('UPDATE wa_sessions SET privacy_done = $2 WHERE id = $1', [A.sessionId, privacyDone]);
    await c.query('COMMIT');
  } finally { c.release(); }
  return A;
}

const tx = <T>(A: { accountId: string }, fn: (c: PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

const EMPTY: number[] = [];
// 09:00 Dubai: outside the quiet hours of the core send guard, so a send is not merely deferred.
let clockMs = Date.UTC(2026, 10, 30, 5, 0, 0);
const engine = (): FakeEngine => new FakeEngine({ echoSends: false });
const group = (jid: string, subject: string): GroupInfo => ({
  jid, subject, size: 2, announce: false, agentIsAdmin: false,
  participants: [{ jid: DM, altJid: null, admin: 'admin' }], ephemeralSec: null, parentJid: null,
});

function make(A: { accountId: string; sessionId: string }, eng: FakeEngine, extra?: Partial<ConstructorParameters<typeof SessionHost>[0]>) {
  const quarantines3 = createQuarantineS3({ prefix: PREFIX, now: () => new Date(clockMs), client: s3client });
  const host = new SessionHost({
    pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys,
    pipeline: sqlPipeline, engine: eng, quarantines3, cachePrefix: PREFIX,
    retryDelaysMs: EMPTY, sleep: async () => {}, now: () => clockMs, rand: () => 0.5,
    ...extra,
  });
  hosts.push(host);
  return host;
}

const base = (waId: string, chatJid: string, tsSec: number, extra: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  waId, chatJid, isGroup: chatJid.endsWith('@g.us'), fromMe: false, senderJid: chatJid, senderAltJid: null,
  tsSec, pushName: 'Sender', type: 'text', text: `text ${waId}`, quotedId: null, mentions: [],
  media: null, viewOnce: false, ephemeral: false, targetId: null, expirationSec: null, ...extra,
});
const historyMessage = (waId: string, chatJid: string, tsSec: number) => base(waId, chatJid, tsSec);
const liveMessage = (waId: string, chatJid: string, tsSec: number) => base(waId, chatJid, tsSec);

const messageCount = async (A: { accountId: string; sessionId: string }): Promise<number> =>
  (await tx(A, c => c.query<{ n: number }>('SELECT count(*)::int AS n FROM messages WHERE session_id = $1', [A.sessionId]))).rows[0].n;

const stateOf = async (A: { accountId: string; sessionId: string }): Promise<string> =>
  (await tx(A, c => c.query<{ state: string }>('SELECT state FROM wa_sessions WHERE id = $1', [A.sessionId]))).rows[0].state;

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

describe('session host: lease (4.3)', () => {
  it('never connects without the lease, and a lost lease stops the socket at once', async () => {
    const A = await seed('Lease', true);
    await redis.del(`wa:lock:${A.sessionId}`);
    await redis.set(`wa:lock:${A.sessionId}`, 'other-host-width-long-id', { PX: 30_000 });
    const e1 = engine();
    const h1 = make(A, e1);
    expect(await h1.start()).toBe(false);
    expect(e1.startCount).toBe(0);
    await h1.stop();

    await redis.del(`wa:lock:${A.sessionId}`);
    const e2 = engine();
    const h2 = make(A, e2);
    expect(await h2.start()).toBe(true);
    expect(e2.startCount).toBe(1);
    expect(h2.state).toBe('running');

    // The lease is taken from us (or lost): one tick notices and closes the socket.
    await settled(h2);
    await redis.del(`wa:lock:${A.sessionId}`);
    await h2.tick();
    await waitFor(() => e2.stopCount >= 1, 3_000);
    // Nothing reconnects without the lease; the release only deletes a lock that is still ours.
    expect(e2.startCount).toBe(1);
    await h2.stop();
  });
});

describe('session host: restart (8.2 never miss, never repeat, keep order)', () => {
  it('files offline messages once, in arrival order, and dedupes a redelivery', async () => {
    const A = await seed('Restart', true);
    await redis.del(`wa:lock:${A.sessionId}`);
    const e = engine();
    const h = make(A, e);
    const t = Math.floor(clockMs / 1000) - 60;
    // Three messages arrived while the socket was down.
    ['R-1', 'R-2', 'R-3'].forEach((id, i) => e.queueOffline({ waId: id, chatJid: DM, tsSec: t + i }));
    expect(await h.start()).toBe(true);
    await waitFor(async () => (await messageCount(A)) === 3);

    // Our echo of an already stored message and a redelivery of one are no-ops.
    e.receive({ waId: 'R-2', chatJid: DM, tsSec: t + 1 });
    await h.inbound.drainMessages();
    expect(await messageCount(A)).toBe(3);

    // A new live message takes the next seq.
    e.receive({ waId: 'R-4', chatJid: DM, tsSec: t + 10 });
    await h.inbound.drainMessages();
    const rows = await tx(A, c => c.query<{ wa_message_id: string; seq: string | null }>(
      'SELECT wa_message_id, seq FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.jid = $1 ORDER BY seq NULLS LAST',
      [DM]));
    expect(rows.rows.map(r => r.wa_message_id)).toEqual(['R-1', 'R-2', 'R-3', 'R-4']);
    // Live seqs are consecutive and in arrival order (the first is 0 or 1), never repeated or swapped.
    const seqs = rows.rows.map(r => Number(r.seq));
    expect(seqs).toEqual(seqs.map((s, i) => seqs[0] + i));
    await h.stop();
  });
});

describe('session host: logout (4.11)', () => {
  it('goes to needs_relink without exiting and stops reconnecting', async () => {
    const A = await seed('Logout', true);
    await redis.del(`wa:lock:${A.sessionId}`);
    const e = engine();
    let wiped = 0;
    const h = make(A, e, { wipe: async () => { wiped += 1; } });
    expect(await h.start()).toBe(true);
    await e.logout();
    await waitFor(() => h.state === 'needs_relink');
    expect(await stateOf(A)).toBe('needs_relink');
    expect(wiped).toBe(1);
    expect(e.startCount).toBe(1);   // no reconnect after a 401
    await h.stop();
  });
});

describe('session host: quarantine (4.5)', () => {
  it('holds history and live messages until the picker is released', async () => {
    const A = await seed('Privacy', false);
    await redis.del(`wa:lock:${A.sessionId}`);
    const e = engine();
    const h = make(A, e);
    const t = Math.floor(clockMs / 1000) - 300;
    expect(await h.start()).toBe(true);
    // History and live messages reach the host ONLY as engine events; while the picker is not finished
    // the gate holds every one of them and the inbox stays empty.
    e.receive({ waId: 'H-2', chatJid: DM2, tsSec: t + 1 }, 'history');
    e.receive({ waId: 'L-1', chatJid: DM2, tsSec: t + 2 });
    e.receive({ waId: 'L-3', chatJid: GROUP, tsSec: t + 3 });
    // One read at a time: a polling read must never overlap the release transaction (they would deadlock).
    const heldCount = async (): Promise<number> => {
      const r = await tx(A, c => c.query<{ n: number }>('SELECT coalesce(sum(msg_count), 0)::int AS n FROM quarantine_batches WHERE session_id = $1', [A.sessionId]));
      return r.rows[0].n;
    };
    const stored = async (): Promise<string[]> => {
      const r = await tx(A, c => c.query<{ wa_message_id: string }>('SELECT wa_message_id FROM messages WHERE session_id = $1 ORDER BY wa_message_id', [A.sessionId]));
      return r.rows.map(x => x.wa_message_id);
    };
    await waitFor(async () => (await heldCount()) === 3);
    expect(await stored()).toEqual([]);
    const picker = await tx(A, c => h.quarantine.list(<T>(fn: (x: PoolClient) => Promise<T>) => tx(A, fn), A));
    expect(picker.map(p => p.jid).sort()).toEqual([DM2, GROUP].sort());

    // Release with DM2 private: only the group's message is filed, DM2's history is dropped.
    const r = await h.releaseQuarantine([DM2]);
    expect(r.failed).toBe(0);
    await waitFor(async () => (await stored()).length === 1);
    expect(await stored()).toEqual(['L-3']);

    // From now on live messages are filed normally, and a private chat's message is still dropped.
    e.receive({ waId: 'L-2', chatJid: GROUP, tsSec: t + 4 });
    await waitFor(async () => (await stored()).length === 2);
    expect(await stored()).toEqual(['L-2', 'L-3']);
    e.receive({ waId: 'L-4', chatJid: DM2, tsSec: t + 5 });
    await h.inbound.drainMessages();
    await new Promise(r => setTimeout(r, 100));
    expect(await stored()).toEqual(['L-2', 'L-3']);
    await h.stop();
  });
});

describe('session host: groups (4.6)', () => {
  it('bootstraps groups after catch-up and reconciles them daily', async () => {
    const A = await seed('Groups', true);
    await redis.del(`wa:lock:${A.sessionId}`);
    const e = engine();
    e.groups = [group(GROUP, 'Listing group')];
    const h = make(A, e);
    expect(await h.start()).toBe(true);
    await settled(h);
    e.emit({ type: 'history_progress', percent: 100, done: true });
    await waitFor(async () => e.fetchGroupsCalls === 1);
    await waitFor(async () => (await tx(A, c => c.query('SELECT 1 FROM groups WHERE session_id = $1', [A.sessionId]))).rowCount === 1);
    expect(await h.inbound.group(GROUP)).not.toBeNull();

    // The group was left on the phone: the daily reconciliation marks it left.
    e.groups = [];
    await h.reconcileGroupsNow();   // the daily timer's work
    expect(e.fetchGroupsCalls).toBe(2);
    expect((await h.inbound.group(GROUP))?.left).toBe(true);
    await h.stop();
  });
});

describe('session host: daily recycle (4.3)', () => {
  it('rebuilds the socket at the jittered quiet hour with the same login', async () => {
    const A = await seed('Recycle', true);
    await redis.del(`wa:lock:${A.sessionId}`);
    const e = engine();
    const h = make(A, e);
    expect(await h.start()).toBe(true);
    await settled(h);
    // The recycle lands in the 02:00-05:00 Dubai window, more than an hour after now.
    const at = h.nextRecycleAt!;
    const dubai = new Date(at + 4 * 3600_000);
    expect(dubai.getUTCHours()).toBeGreaterThanOrEqual(2);
    expect(dubai.getUTCHours()).toBeLessThan(5);
    expect(at).toBeGreaterThan(clockMs + 3600_000);
    expect(at).toBe(nextRecycleAt(clockMs, () => 0.5));

    await h.tick();
    expect(e.startCount).toBe(1);
    clockMs = at + 1;
    await h.tick();
    expect(e.startCount).toBe(2);
    expect(e.loggedOut).toBe(false);
    expect(h.lease.held).toBe(true);
    expect(h.nextRecycleAt!).toBeGreaterThan(clockMs);
    await h.stop();
  });
});
