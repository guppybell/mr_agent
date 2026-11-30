// Contract for apps/wa-supervisor/src/registry.ts and src/relink-queue.ts (plan 4.3, 4.11, 4.12, 8.1).
//
// export interface SessionToRun { sessionId: string; accountId: string; state: string }
// export interface HostChild { pid: number | undefined; kill(signal?): boolean; on('exit', (code) => void): unknown }
// export type Spawner = (command: string, args: string[], env: NodeJS.ProcessEnv) => HostChild
// export interface RegistryOptions { pool; redis?: LeaseRedis; spawn?: Spawner; command?; args?; env?;
//   leaseTtlMs?; renewEveryMs?; maxCrashes?; now?; log? }
// export interface SessionStatus { sessionId; accountId; state; owner: boolean; pid: number | null;
//   controlPort: number; restarts: number; lastExit: number | null; nextStartInMs: number | null;
//   needsAttention: boolean }
// export class SessionRegistry {
//   constructor(o: RegistryOptions)
//   register(s: SessionToRun): void            // idempotent, one control-port slot per session
//   start(): Promise<SessionToRun[]>          // wa_sessions_to_run() -> one leased host per session
//   ensureRunning(sessionId): Promise<boolean> // lease NX first; false when another owner holds it
//   stopSession(sessionId, reason?): Promise<void>
//   stopAll(reason?): Promise<void>
//   status(): SessionStatus[]
// }
//   - control port = PORTS.sessionHostBase + n; host env = SESSION_ID, ACCOUNT_ID, CONTROL_PORT
//   - Redis lease at wa:lock:<sessionId>, SET NX PX leaseTtlMs, renewed compare-and-PEXPIRE, released
//     compare-and-DEL; a lost/denied renewal kills the host (4.12)
//   - every lease acquire/release is logged to session_leases through withTenant
//   - crashed host -> restart with full-jitter backoff (core backoffMs), 5 min after 5 failures
//   - needs_relink / restricted / stopped sessions are stopped and never restarted (4.11: 401, 403)
// export class RelinkQueue { constructor({ pool }); list(); clear(sessionId, accountId);
//   markNeedsRelink(sessionId, accountId, reason?) }
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { createClient } from 'redis';
import { withTenant } from '@mr-agent/db';
import { PORTS } from '@mr-agent/shared';
import { SessionRegistry, leaseKey, type HostChild, type LeaseRedis, type Spawner } from '../src/registry';
import { RelinkQueue, RELINK_ACCOUNTS_KEY } from '../src/relink-queue';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

/** Records what the registry spawned and lets the test kill a host the way an OS crash would. */
interface Spawned {
  pid: number;
  env: NodeJS.ProcessEnv;
  args: string[];
  killed: (NodeJS.Signals | undefined)[];
  exit(code: number | null): void;
}

function fakeSpawner(): { spawn: Spawner; spawned: Spawned[] } {
  const spawned: Spawned[] = [];
  let nextPid = 1000;
  const spawn: Spawner = (command, args, env) => {
    const handlers: ((code: number | null) => void)[] = [];
    const rec: Spawned = {
      pid: ++nextPid,
      env,
      args: [...args],
      killed: [],
      exit(code) {
        for (const h of [...handlers]) h(code);
      },
    };
    spawned.push(rec);
    const child: HostChild = {
      pid: rec.pid,
      kill: (signal) => {
        rec.killed.push(signal);
        return true;
      },
      on: (event, handler) => {
        if (event === 'exit') handlers.push(handler);
        return child;
      },
    };
    return child;
  };
  return { spawn, spawned };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Removes any leftover lock before a test starts, so a crashed earlier run can never poison this one. */
async function clearLocks(redis: { del(keys: string[]): Promise<unknown> }): Promise<void> {
  await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
}
const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
const log = (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, fields });

async function setState(sessionId: string, accountId: string, state: string): Promise<void> {
  await withTenant(db.app, accountId, c => c.query('UPDATE wa_sessions SET state = $2 WHERE id = $1', [sessionId, state]));
}

async function leaseRows(sessionId: string, accountId: string) {
  return withTenant(db.app, accountId, c =>
    c.query<{ owner: string; reason: string | null; released_at: Date | null; acquired_at: Date }>(
      'SELECT owner, reason, released_at, acquired_at FROM session_leases WHERE session_id = $1 ORDER BY id',
      [sessionId],
    ),
  );
}

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

describe('registry: discovery and leases', () => {
  it('starts one leased host per session from wa_sessions_to_run(), with the documented env', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log, renewEveryMs: 60_000 });
    try {
      const sessions = await reg.start();
      const ids = sessions.map(s => s.sessionId).sort();
      expect(ids).toEqual([A.sessionId, B.sessionId].sort());
      expect(spawned.length).toBe(2);
      for (const s of spawned) {
        expect(s.env.SESSION_ID === A.sessionId || s.env.SESSION_ID === B.sessionId).toBe(true);
        const account = s.env.SESSION_ID === A.sessionId ? A.accountId : B.accountId;
        expect(s.env.ACCOUNT_ID).toBe(account);
        const port = Number(s.env.CONTROL_PORT);
        expect(port).toBeGreaterThan(PORTS.sessionHostBase);
        expect(port).toBeLessThanOrEqual(PORTS.sessionHostBase + 2);
        // The lease is held in Redis under the documented key while the host runs.
        expect(await redis.get(leaseKey(s.env.SESSION_ID as string))).toContain(reg.owner());
      }
      // Two sessions get two different control ports.
      expect(new Set(spawned.map(s => s.env.CONTROL_PORT)).size).toBe(2);
      // A second pass does not start a second host for the same session.
      await reg.start();
      expect(spawned.length).toBe(2);
      // Acquires are mirrored into session_leases inside withTenant (RLS).
      const rows = await leaseRows(A.sessionId, A.accountId);
      expect(rows.rows.length).toBe(1);
      expect(rows.rows[0].owner).toContain('supervisor:');
      expect(rows.rows[0].released_at).toBeNull();
      expect(reg.status().find(s => s.sessionId === A.sessionId)?.owner).toBe(true);
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });

  it('never starts a session whose lease another owner holds', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    await redis.set(leaseKey(A.sessionId), 'other-host|1', { PX: 30_000 });
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log });
    try {
      expect(await reg.ensureRunning(A.sessionId)).toBe(false);
      expect(spawned.length).toBe(0);
      await redis.del(leaseKey(A.sessionId));
      expect(await reg.ensureRunning(A.sessionId)).toBe(true);
      expect(spawned.length).toBe(1);
      expect(await redis.get(leaseKey(A.sessionId))).toContain(reg.owner());
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });

  it('stops a host, releases only its own lock and logs the release', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log });
    try {
      expect(await reg.ensureRunning(A.sessionId)).toBe(true);
      await reg.stopSession(A.sessionId, 'stopped');
      expect(spawned[0].killed).toEqual(['SIGTERM']);
      expect(await redis.get(leaseKey(A.sessionId))).toBeNull();
      const rows = await leaseRows(A.sessionId, A.accountId);
      const last = rows.rows[rows.rows.length - 1];
      expect(last.released_at).not.toBeNull();
      expect(last.reason).toBe('stopped');
      await reg.stopSession(A.sessionId, 'stopped'); // safe twice
      // A lock belonging to someone else is never deleted by our stop.
      await redis.set(leaseKey(B.sessionId), 'intruder', { PX: 30_000 });
      await reg.stopSession(B.sessionId, 'stopped');
      expect(await redis.get(leaseKey(B.sessionId))).toBe('intruder');
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });

  it('stops hosts for sessions that left the run set (needs_relink, restricted) and never restarts them', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log });
    try {
      await reg.start();
      expect(spawned.length).toBe(2);
      await setState(A.sessionId, A.accountId, 'needs_relink'); // 401 logged out (4.11)
      await setState(B.sessionId, B.accountId, 'restricted'); // 403 forbidden (4.11)
      await reg.start();
      expect(reg.status().find(s => s.sessionId === A.sessionId)?.owner).toBe(false);
      expect(reg.status().find(s => s.sessionId === B.sessionId)?.owner).toBe(false);
      expect(await redis.get(leaseKey(A.sessionId))).toBeNull();
      expect(await redis.get(leaseKey(B.sessionId))).toBeNull();
      expect(spawned.length).toBe(2); // no respawn
      // Coming back: a session that re-enters the run set gets a host again.
      await setState(A.sessionId, A.accountId, 'connecting');
      await reg.start();
      expect(spawned.length).toBe(3);
      expect(spawned[2].env.SESSION_ID).toBe(A.sessionId);
      // The control port slot is stable per session.
      expect(spawned[2].env.CONTROL_PORT).toBe(spawned[0].env.CONTROL_PORT);
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });
});

describe('registry: crashes and backoff', () => {
  it('a direct start() reports the crash instead of respawning in the background', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log });
    try {
      expect(await reg.ensureRunning(A.sessionId)).toBe(true);
      reg.onHostHealth(A.sessionId, { state: 'connected' }); // one healthy moment
      spawned[0].exit(1);
      await sleep(100);
      expect(spawned.length).toBe(1);
      const st = reg.status().find(s => s.sessionId === A.sessionId)!;
      expect(st.pid).toBeNull();
      expect(st.restarts).toBe(1);
      expect(st.lastExit).toBe(1);
      expect(st.nextStartInMs).toBeNull();
      // The lock was given back, so a later operator start can take it.
      expect(await redis.get(leaseKey(A.sessionId))).toBeNull();
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });

  it('a crash does not reset the streak, but a healthy report does', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log, maxCrashes: 2 });
    try {
      await reg.ensureRunning(A.sessionId);
      const st = () => reg.status().find(s => s.sessionId === A.sessionId)!;
      spawned[0].exit(1);
      await sleep(80);
      expect(st().restarts).toBe(1);
      await reg.ensureRunning(A.sessionId);
      spawned[1].exit(1);
      await sleep(80);
      expect(st().restarts).toBe(2); // still the same streak: two crashers in a row
      await reg.ensureRunning(A.sessionId);
      reg.onHostHealth(A.sessionId, { state: 'linked' }); // up and healthy: streak ends
      spawned[2].exit(1);
      await sleep(80);
      expect(st().restarts).toBe(1);
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });
});

describe('registry: lease loss closes the host (4.12)', () => {
  it('kills the host when its lock is replaced, without touching the new owner', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log, renewEveryMs: 50 });
    try {
      expect(await reg.ensureRunning(A.sessionId)).toBe(true);
      await redis.set(leaseKey(A.sessionId), 'intruder'); // stolen
      await sleep(250);
      expect(spawned[0].killed).toEqual(['SIGTERM']);
      expect(reg.status().find(s => s.sessionId === A.sessionId)?.owner).toBe(false);
      expect(await redis.get(leaseKey(A.sessionId))).toBe('intruder');
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });

  it('renews its lock and keeps a host alive past the TTL', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({
      pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log, leaseTtlMs: 600, renewEveryMs: 100,
    });
    try {
      expect(await reg.ensureRunning(A.sessionId)).toBe(true);
      const p1 = await redis.pTTL(leaseKey(A.sessionId));
      expect(p1).toBeGreaterThan(300);
      expect(p1).toBeLessThanOrEqual(600);
      await sleep(900); // longer than the TTL
      expect(await redis.get(leaseKey(A.sessionId))).toContain(reg.owner());
      expect(spawned[0].killed).toEqual([]);
      expect(reg.status().find(s => s.sessionId === A.sessionId)?.owner).toBe(true);
      // Shutdown hands over: every lock is gone.
      await reg.close();
      expect(await redis.get(leaseKey(A.sessionId))).toBeNull();
      expect(spawned[0].killed).toEqual(['SIGTERM']);
    } finally {
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
    }
  });

  it('refuses to start without a Redis client (the lease is mandatory)', async () => {
    const reg = new SessionRegistry({ pool: db.app, spawn: fakeSpawner().spawn, log });
    reg.register({ sessionId: A.sessionId, accountId: A.accountId, state: 'connected' });
    await expect(reg.ensureRunning(A.sessionId)).rejects.toThrow(/redis/);
  });
});

describe('registry: crash backoff (reconciliation loop)', () => {
  it('restarts a crashed supervised host with full-jitter backoff and ends the streak on health', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    // A frozen clock lets the test read the exact backoff state before the jittered timer is due.
    let clock = Date.now();
    const reg = new SessionRegistry({
      pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log, maxCrashes: 3, now: () => clock,
    });
    try {
      // start() marks the entry supervised, exactly like the reconciliation loop does.
      await setState(A.sessionId, A.accountId, 'connecting');
      await setState(B.sessionId, B.accountId, 'stopped');
      await reg.start();
      expect(spawned.length).toBe(1);
      expect(spawned[0].env.SESSION_ID).toBe(A.sessionId);
      expect(reg.status().find(s => s.sessionId === A.sessionId)?.owner).toBe(true);

      spawned[0].exit(1);
      await sleep(120);
      const backingOff = reg.status().find(s => s.sessionId === A.sessionId)!;
      expect(backingOff.pid).toBeNull();
      expect(backingOff.owner).toBe(false); // the lease is released while backing off
      expect(backingOff.restarts).toBe(1);
      // 1 s cap at this attempt, full jitter: a delay in [0, 1000] and the lock is free.
      expect(backingOff.nextStartInMs).not.toBeNull();
      expect(backingOff.nextStartInMs!).toBeLessThanOrEqual(1000);
      expect(await redis.get(leaseKey(A.sessionId))).toBeNull();

      // Jump the clock past the jittered moment and drive the same call the timer makes.
      clock += 1001;
      expect(await reg.ensureRunning(A.sessionId, { respawn: true })).toBe(true);
      expect(spawned.length).toBe(2);
      const back = reg.status().find(s => s.sessionId === A.sessionId)!;
      expect(back.pid).not.toBeNull();
      expect(back.controlPort).toBe(backingOff.controlPort);
      expect(back.restarts).toBe(1);

      reg.onHostHealth(A.sessionId, { state: 'connected' });
      expect(reg.status().find(s => s.sessionId === A.sessionId)?.restarts).toBe(0);
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
      await setState(A.sessionId, A.accountId, 'connected');
      await setState(B.sessionId, B.accountId, 'connected');
    }
  }, 20_000);

  it('gives up after repeated crashes with no healthy moment: needs attention, no respawn', async () => {
    const redis = createClient({ url: redisUrl });
    await redis.connect();
    await clearLocks(redis);
    const { spawn, spawned } = fakeSpawner();
    const reg = new SessionRegistry({ pool: db.app, redis: redis as unknown as LeaseRedis, spawn, log, maxCrashes: 1 });
    try {
      await setState(A.sessionId, A.accountId, 'connecting');
      await setState(B.sessionId, B.accountId, 'stopped');
      await reg.start();
      expect(spawned.length).toBe(1);
      spawned[0].exit(1); // crash number 1: allowed, schedules a restart
      await sleep(80);
      // A second crash before any healthy report spends the budget.
      await reg.ensureRunning(A.sessionId, { respawn: true });
      await sleep(1800);
      expect(spawned.length).toBe(2);
      spawned[1].exit(1);
      await sleep(120);
      const st = reg.status().find(s => s.sessionId === A.sessionId)!;
      expect(st.restarts).toBe(2);
      expect(st.needsAttention).toBe(true);
      expect(st.nextStartInMs).toBeNull();
      expect(st.pid).toBeNull();
      await sleep(1800);
      expect(spawned.length).toBe(2); // gave up: no third start
      expect(logs.some(l => l.msg.includes('ALERT session host keeps crashing'))).toBe(true);
    } finally {
      await reg.close();
      await redis.del([leaseKey(A.sessionId), leaseKey(B.sessionId)]);
      await redis.quit();
      await setState(A.sessionId, A.accountId, 'connected');
      await setState(B.sessionId, B.accountId, 'connected');
    }
  }, 20_000);
});

describe('relink queue', () => {
  /** One Redis client for the queue index; cleared per test so no earlier run can poison this one. */
  let redis: ReturnType<typeof createClient> = createClient({ url: redisUrl });
  async function cleanup() {
    await redis.del(RELINK_ACCOUNTS_KEY);
    for (const s of [A, B]) {
      await setState(s.sessionId, s.accountId, 'connected');
      await withTenant(db.app, s.accountId, c => c.query('DELETE FROM session_leases WHERE session_id = $1', [s.sessionId]));
    }
  }
  beforeEach(async () => {
    if (!redis.isOpen) await redis.connect();
  });

  it('lists sessions in needs_relink, clears one tenant without touching the other', async () => {
    await cleanup();
    const q = new RelinkQueue({ pool: db.app, redis });
    expect(await q.list()).toEqual([]);
    // A host reports a 401 for each session: each one is queued and its account indexed (ids only).
    expect(await q.markNeedsRelink(A.sessionId, A.accountId)).toBe(true);
    expect(await q.markNeedsRelink(B.sessionId, B.accountId)).toBe(true);
    const items = await q.list();
    expect(items.map(i => i.sessionId).sort()).toEqual([A.sessionId, B.sessionId].sort());
    expect(items.find(i => i.sessionId === A.sessionId)?.accountId).toBe(A.accountId);

    expect(await q.clear(A.sessionId, A.accountId)).toBe(true);
    const after = await q.list();
    expect(after.map(i => i.sessionId)).toEqual([B.sessionId]);
    // Cleared sessions go back to 'connecting' so wa_sessions_to_run() can hand them to a host.
    const st = await withTenant(db.app, A.accountId, c =>
      c.query<{ state: string }>('SELECT state FROM wa_sessions WHERE id = $1', [A.sessionId]),
    );
    expect(st.rows[0].state).toBe('connecting');
    // A session of another account cannot be cleared with the wrong account id.
    expect(await q.clear(B.sessionId, A.accountId)).toBe(false);
    expect(await q.clear('00000000-0000-0000-0000-000000000000', A.accountId)).toBe(false);
    await cleanup();
  });

  it('a session marked needs_relink directly (no host report) is listed once its account is indexed', async () => {
    await cleanup();
    const q = new RelinkQueue({ pool: db.app, redis });
    await setState(A.sessionId, A.accountId, 'needs_relink');
    expect(await q.list()).toEqual([]); // FORCE RLS: no account to read under until the index has one
    await q.noteAccount(A.accountId);
    expect((await q.list()).map(i => i.sessionId)).toEqual([A.sessionId]);
    expect(await q.clear(A.sessionId, A.accountId)).toBe(true);
    // Nothing queued for A any more: the index entry is dropped.
    expect(await q.accounts()).toEqual([]);
    await cleanup();
  });

  it('marks a 401 logout needs_relink once and records it on the lease row', async () => {
    await cleanup();
    const q = new RelinkQueue({ pool: db.app, redis });
    // A lease row such as the registry writes, so the reason breadcrumb has a row to land on.
    await withTenant(db.app, A.accountId, c =>
      c.query('INSERT INTO session_leases (account_id, session_id, owner, reason) VALUES ($1, $2, $3, $4)', [
        A.accountId, A.sessionId, 'supervisor:test', 'acquired',
      ]),
    );
    expect(await q.markNeedsRelink(A.sessionId, A.accountId)).toBe(true);
    expect((await q.list()).map(i => i.sessionId)).toEqual([A.sessionId]);
    expect(await q.markNeedsRelink(A.sessionId, A.accountId)).toBe(false); // idempotent
    const lease = await leaseRows(A.sessionId, A.accountId);
    expect(lease.rows[lease.rows.length - 1].reason).toBe('logged_out_401');
    expect(await q.markNeedsRelink(A.sessionId, 'not-a-uuid')).toBe(false);
    await cleanup();
  });

  it('never logs tokens, phone numbers or message text', async () => {
    const text = JSON.stringify(logs);
    expect(text).not.toMatch(/971500000000/); // the seeded phone number
    expect(text).not.toMatch(/Bearer|token/i);
  });

  afterAll(async () => {
    await redis.quit().catch(() => {});
  });
});
