// Session registry (plan 4.3 "The connector service", 4.11 disconnect rules, 4.12 health, 8.1).
//
// The registry is the only thing that decides which agent's session runs where:
// - it asks Postgres which sessions should run (`wa_sessions_to_run()`, a SECURITY DEFINER function that
//   returns ids and state only, never content; packages/db/migrations/100_connector.sql);
// - it starts ONE session host child process per session through an injectable spawner (one session per
//   process at beta: a bug in one agent's session cannot take down another);
// - it respects the Redis single-owner lease `wa:lock:<sessionId>` (SET NX PX, renewed every 10-30 s): a
//   session is started only while this supervisor holds the lease, so two hosts can never own one login
//   (that makes WhatsApp kick one off with code 440);
// - it logs every lease (acquire and release) to `session_leases` inside withTenant (RLS);
// - it restarts a host whose process dies, with exponential full-jitter backoff (1 s doubling to 60 s,
//   5 minutes after 5 straight crashes: core `backoffMs`);
// - it stops hosts for sessions that are gone, needs_relink, restricted or stopped, and never restarts
//   those (401 logged out / 403 forbidden are judged by the host, which marks the session; 4.11: never
//   exit the supervisor on them, just stop that one host);
// - a host that keeps dying without a healthy moment is given up on after `maxCrashes`, and an alert is
//   raised for a human instead of respawning forever.
//
// Privacy: logs carry ids, states and durations only. Never message text, phone numbers, invite codes,
// tokens or keys.
import type { Pool, PoolClient } from 'pg';
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTS } from '@mr-agent/shared';
import { backoffMs } from '@mr-agent/core';
import { withTenant } from '@mr-agent/db';
import { RELINK_ACCOUNTS_KEY } from './relink-queue';

/** Sessions that should be running (one row per session; ids and state only). */
export interface SessionToRun {
  sessionId: string;
  accountId: string;
  state: string;
}

/** The Redis commands the lease needs (node-redis v6 promises API; a fake in tests). */
export interface LeaseRedis {
  set(key: string, value: string, opts: { NX: true; PX: number }): Promise<string | null>;
  get(key: string): Promise<string | null>;
  eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown>;
  /** Optional: records each session's account in the re-link queue's index (ids only). */
  sAdd?(key: string, member: string): Promise<unknown>;
}

/** A child process as the registry needs to see it. */
export interface HostChild {
  pid: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', handler: (code: number | null) => void): unknown;
}

/** Runs `command args` with `env`: the only moment the registry touches the OS. Injectable for tests. */
export type Spawner = (command: string, args: string[], env: NodeJS.ProcessEnv) => HostChild;

export interface RegistryOptions {
  /** app_user pool: every write goes through withTenant (RLS). */
  pool: Pick<Pool, 'connect'>;
  /** Redis for the leases. Required for ensureRunning()/start(). */
  redis?: LeaseRedis;
  spawn?: Spawner;
  /** Default: this node binary. */
  command?: string;
  /** Default: ['--import', 'tsx', '<repo>/apps/wa-session-host/src/main.ts']. */
  args?: string[];
  /** Extra environment for every host (DATABASE_URL, REDIS_URL, INTERNAL_TOKEN, ...). */
  env?: NodeJS.ProcessEnv;
  /** Lease TTL; default 60_000 (plan 4.3). */
  leaseTtlMs?: number;
  /** Lease renewal period; default 20_000 (plan 4.3: renewed every 10-30 s). */
  renewEveryMs?: number;
  /** Give up after this many crashes in a row without a healthy period; default 8. */
  maxCrashes?: number;
  now?: () => number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

/** What the health API and the ops list can see about one session (ids and states only). */
export interface SessionStatus {
  sessionId: string;
  accountId: string;
  state: string;
  /** True while this registry takes, starts or holds the lease for the session. */
  owner: boolean;
  pid: number | null;
  controlPort: number;
  /** Crash attempts in the current streak. */
  restarts: number;
  /** Exit code of the last host process (null = none yet or killed by a signal). */
  lastExit: number | null;
  /** Milliseconds until the next start while backing off, else null. */
  nextStartInMs: number | null;
  /** True once the crash budget is spent and an operator must look. */
  needsAttention: boolean;
}

/** Why a stop happened; recorded as `reason` on the session_leases rows. Fixed set, never free text. */
export type StopReason = 'stopped' | 'lease_lost' | 'session_gone' | 'shutdown' | 'crashed_and_blocked';

interface Entry {
  accountId: string;
  state: string;
  child: HostChild | null;
  pid: number | null;
  controlPort: number;
  /** The exact value of our lock in Redis while we hold it; null when we do not. */
  leaseValue: string | null;
  starting: boolean;
  stopping: boolean;
  /** Set by start(): later stops/respawns belong to the reconciliation loop. */
  supervised: boolean;
  /** Started by a direct ensureRunning() (not by start()): never respawned automatically. */
  /** Exit code of the last host process of this session (null = none or a signal). */
  lastExit: number | null;
  crashes: number;
  /** Epoch ms of the healthy report that ended the current crash streak, if any. */
  healthySince: number | null;
  timer: NodeJS.Timeout | null;
  nextStartAt: number | null;
  needsAttention: boolean;
  consecutive411: number;
}

/**
 * Renew / release only act when the key still holds OUR value, so another owner's lock is never touched
 * (plan 4.3). `return 0` tells the caller the lock is not ours any more.
 */
const RENEW_SCRIPT = [
  "if redis.call('GET', KEYS[1]) == ARGV[1] then",
  "  return redis.call('PEXPIRE', KEYS[1], ARGV[2])",
  'end',
  'return 0',
].join('\n');
const RELEASE_SCRIPT = [
  "if redis.call('GET', KEYS[1]) == ARGV[1] then",
  "  return redis.call('DEL', KEYS[1])",
  'end',
  'return 0',
].join('\n');

/** The Redis key of the single-owner lease (plan 4.3). */
export function leaseKey(sessionId: string): string {
  return `wa:lock:${sessionId}`;
}

/** The control port of the session in slot n (1-based): PORTS.sessionHostBase + n (plan 8.1). */
export function controlPort(n: number): number {
  return PORTS.sessionHostBase + n;
}

/** States that must never be restarted (plan 4.11: 401 -> needs_relink, 403 -> restricted). */
export function isTerminalState(state: string): boolean {
  return state === 'needs_relink' || state === 'restricted' || state === 'stopped';
}

export class SessionRegistry {
  private readonly pool: Pick<Pool, 'connect'>;
  private readonly redis: LeaseRedis | null;
  private readonly extraEnv: NodeJS.ProcessEnv;
  private readonly leaseTtlMs: number;
  private readonly renewEveryMs: number;
  private readonly maxCrashes: number;
  private readonly now: () => number;
  private readonly log: (msg: string, fields?: Record<string, unknown>) => void;
  private readonly hostName: string;
  private readonly spawnHost: Spawner;
  private readonly command: string;
  private readonly args: string[];
  private readonly entries = new Map<string, Entry>();
  private renewTimer: NodeJS.Timeout | null = null;
  /** Slot numbers are never reused: an old port can never collide with a newer session. */
  private nextPortSlot = 0;
  private leaseEpoch = 0;
  /** True from the first start() until close(): the registry supervises sessions across passes. */
  private running = false;

  constructor(opts: RegistryOptions) {
    this.pool = opts.pool;
    this.redis = opts.redis ?? null;
    this.extraEnv = opts.env ?? {};
    this.leaseTtlMs = opts.leaseTtlMs ?? 60_000;
    this.renewEveryMs = opts.renewEveryMs ?? 20_000;
    this.maxCrashes = opts.maxCrashes ?? 8;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? ((msg, fields) => console.log(msg, fields ? JSON.stringify(fields) : ''));
    this.hostName = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    this.spawnHost = opts.spawn ?? defaultSpawner;
    this.command = opts.command ?? process.execPath;
    this.args = opts.args ?? defaultArgs();
  }

  /** Owner id of this supervisor process; recorded verbatim in session_leases. */
  owner(): string {
    return `supervisor:${this.hostName}`;
  }

  /** Adds (or refreshes) a session to supervise. Idempotent: the same id twice is one entry, one slot. */
  register(s: SessionToRun): void {
    const existing = this.entries.get(s.sessionId);
    if (existing) {
      existing.accountId = s.accountId;
      existing.state = s.state;
      // Once the registry supervises (after its first start()), every entry it serves is supervised.
      if (this.running) existing.supervised = true;
      return;
    }
    this.entries.set(s.sessionId, {
      accountId: s.accountId,
      state: s.state,
      child: null,
      pid: null,
      controlPort: controlPort(++this.nextPortSlot),
      leaseValue: null,
      starting: false,
      stopping: false,
      // Once the registry supervises (after its first start()), every entry is supervised.
      supervised: this.running,
      lastExit: null,
      crashes: 0,
      healthySince: null,
      timer: null,
      nextStartAt: null,
      needsAttention: false,
      consecutive411: 0,
    });
    this.log('session registered', { sessionId: s.sessionId, state: s.state });
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  /** Sessions this registry supervises. */
  sessions(): SessionToRun[] {
    return [...this.entries.entries()].map(([sessionId, e]) => ({ sessionId, accountId: e.accountId, state: e.state }));
  }

  /**
   * Reconciliation pass: asks `wa_sessions_to_run()` which sessions should run, starts a host for each one
   * it can lease, and stops hosts whose session left the set (gone, needs_relink, restricted, stopped).
   */
  async start(): Promise<SessionToRun[]> {
    this.running = true;
    const rows = await this.sessionsToRun();
    const want = new Set(rows.map(r => r.sessionId));
    for (const row of rows) {
      this.register(row);
      const e = this.entries.get(row.sessionId);
      if (e) e.supervised = true;
      await this.ensureRunning(row.sessionId);
    }
    for (const [id, e] of this.entries) {
      if (want.has(id)) continue;
      const row = await this.sessionState(id, e.accountId).catch(() => null);
      if (row) e.state = row.state;
      const reason: StopReason =
        row && (row.state === 'restricted' || row.state === 'stopped') ? 'stopped' : 'session_gone';
      await this.stopSession(id, reason);
    }
    this.ensureRenewTimer();
    return this.sessions();
  }

  /**
   * Starts the host for one session if (and only if) the Redis lease can be taken. Returns true when this
   * registry now owns the session (or already did). Never starts a second host for one session. A session
   * this registry does not know yet is looked up (ids only) and supervised from now on.
   *
   * `opts.respawn: true` is the reconciliation timer's own restart: it applies the backoff schedule and the
   * crash budget. Any other call starts the host once; a crash is then reported through status().
   */
  async ensureRunning(sessionId: string, opts: { respawn?: boolean } = {}): Promise<boolean> {
    let e = this.entries.get(sessionId);
    if (!e) {
      // A session this registry does not know yet (a direct start, or the health API driving one): look
      // its account up through the ids-only function and supervise it from now on.
      const row = (await this.sessionsToRun()).find(r => r.sessionId === sessionId);
      if (!row) return false;
      this.register(row);
      e = this.entries.get(sessionId);
      if (!e) return false;
    }
    if (e.child) return true;
    if (e.starting || e.stopping) return false;
    if (opts.respawn) {
      if (e.needsAttention) return false;
      if (e.nextStartAt !== null && e.nextStartAt > this.now()) return false; // still backing off
    } else {
      if (e.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      e.nextStartAt = null;
      e.needsAttention = false;
    }
    const redis = this.redis;
    if (!redis) throw new Error('registry: redis not configured');
    e.starting = true;
    try {
      const value = `${this.owner()}|${sessionId}|${++this.leaseEpoch}`;
      const ok = await redis.set(leaseKey(sessionId), value, { NX: true, PX: this.leaseTtlMs });
      if (ok === null) {
        // Another host owns this login (a draining old process, or a second supervisor): never double-run.
        this.log('session skipped: lease held by another owner', { sessionId });
        return false;
      }
      e.leaseValue = value;
      await this.logLease(sessionId, e.accountId, 'acquired');
      // The re-link queue reads per account under RLS; every session this registry serves is indexed there.
      await this.redis?.sAdd?.(RELINK_ACCOUNTS_KEY, e.accountId).catch(() => undefined);
      try {
        this.spawnOne(sessionId, e);
      } catch (err) {
        // The process could not start at all: give the lease back and back off like a crash.
        await this.releaseLease(sessionId, e, 'crashed_and_blocked');
        this.scheduleRestart(sessionId, e, 'spawn failed', (err as Error).message);
        return false;
      }
      this.ensureRenewTimer();
      return true;
    } finally {
      e.starting = false;
    }
  }

  /**
   * Stops the host of one session and releases its lease. Safe on an unknown session and safe twice. The
   * entry (and its control-port slot) is kept, so the same session returning re-uses it.
   */
  async stopSession(sessionId: string, reason: StopReason = 'stopped'): Promise<void> {
    const e = this.entries.get(sessionId);
    if (!e) return;
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
    const child = e.child;
    e.nextStartAt = null;
    e.needsAttention = false;
    e.child = null;
    e.pid = null;
    e.stopping = true;
    try {
      if (child) {
        try {
          child.kill('SIGTERM');
        } catch {
          // already gone
        }
      }
      await this.releaseLease(sessionId, e, reason);
      e.crashes = 0;
      e.healthySince = null;
      e.consecutive411 = 0;
      // Back to manual handling: a later direct start() is not respawned behind an operator's back.
      e.supervised = false;
      this.log('session stopped', { sessionId, reason, hadPid: child?.pid ?? null });
    } finally {
      e.stopping = false;
    }
  }

  /** Stops every host: shutdown, and deploy hand-over (release each lease, the new host takes it). */
  async stopAll(reason: StopReason = 'shutdown'): Promise<void> {
    this.running = false;
    for (const id of [...this.entries.keys()]) await this.stopSession(id, reason);
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }

  /**
   * Close one host because this supervisor no longer owns its lease (plan 4.3, 4.12: if a lease renewal
   * fails, close immediately). The host is killed but the session is not "stopped" by us, so the next
   * reconciliation pass may start it again if the lease can be taken.
   */
  private async killForLeaseLoss(sessionId: string, reason: StopReason): Promise<void> {
    const e = this.entries.get(sessionId);
    if (!e) return;
    const child = e.child;
    e.leaseValue = null;
    e.child = null;
    e.pid = null;
    e.stopping = true;
    try {
      if (child) {
        try {
          child.kill('SIGTERM');
        } catch {
          // already gone
        }
      }
      this.log('host closed: lease lost', { sessionId, reason });
    } finally {
      e.stopping = false;
    }
  }

  /** A host reported itself healthy (state and pid only). Ends the crash streak. */
  onHostHealth(sessionId: string, h: { state: string; pid?: number | null }): void {
    const e = this.entries.get(sessionId);
    if (!e) return;
    e.state = h.state;
    if (e.healthySince === null) {
      e.healthySince = this.now();
      e.crashes = 0;
      e.nextStartAt = null;
      e.needsAttention = false;
      this.log('host healthy', { sessionId, pid: h.pid ?? e.pid, state: h.state });
    }
  }

  /**
   * The host saw disconnect 411 (multidevice mismatch). Plan 4.11: retry twice with backoff, then ask a
   * human; never auto-wipe the login and never exit the supervisor.
   */
  async onHostMultideviceMismatch(sessionId: string): Promise<void> {
    const e = this.entries.get(sessionId);
    if (!e) return;
    e.consecutive411 += 1;
    this.log('host reported multidevice mismatch', { sessionId, attempt: e.consecutive411 });
    if (e.consecutive411 > 2) {
      await this.stopSession(sessionId, 'crashed_and_blocked');
      e.needsAttention = true;
      this.log('ALERT session needs a human: multidevice mismatch persists', { sessionId });
    }
  }

  status(): SessionStatus[] {
    return [...this.entries.entries()].map(([sessionId, e]) => ({
      sessionId,
      accountId: e.accountId,
      state: e.state,
      owner: e.starting || e.leaseValue !== null,
      pid: e.pid,
      controlPort: e.controlPort,
      restarts: e.crashes,
      lastExit: e.lastExit,
      nextStartInMs: e.nextStartAt === null ? null : Math.max(0, e.nextStartAt - this.now()),
      needsAttention: e.needsAttention,
    }));
  }

  /** Stops every host and clears the renewal timer. A Redis client passed in stays the caller's. */
  async close(): Promise<void> {
    await this.stopAll('shutdown');
  }

  // ---- internals ---------------------------------------------------------------------------------

  private async sessionsToRun(): Promise<SessionToRun[]> {
    const db = await this.pool.connect();
    try {
      const res = await db.query<{ session_id: string; account_id: string; state: string }>(
        'SELECT session_id, account_id, state FROM wa_sessions_to_run()',
      );
      return res.rows.map(r => ({ sessionId: r.session_id, accountId: r.account_id, state: r.state }));
    } finally {
      db.release();
    }
  }

  private async sessionState(sessionId: string, accountId: string): Promise<{ state: string } | null> {
    return withTenant(this.pool as Pool, accountId, async (db: PoolClient) => {
      const r = await db.query<{ state: string }>('SELECT state FROM wa_sessions WHERE id = $1', [sessionId]);
      return r.rows[0] ?? null;
    });
  }

  private spawnOne(sessionId: string, e: Entry): void {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.extraEnv,
      SESSION_ID: sessionId,
      ACCOUNT_ID: e.accountId,
      CONTROL_PORT: String(e.controlPort),
    };
    const child = this.spawnHost(this.command, this.args, env);
    if (child.pid === undefined) throw new Error('spawner returned no pid');
    e.child = child;
    e.pid = child.pid;
    this.log('host started', { sessionId, pid: child.pid, controlPort: e.controlPort });
    child.on('exit', code => {
      void this.onExit(sessionId, e, child, code);
    });
  }

  private async onExit(sessionId: string, e: Entry, child: HostChild, code: number | null): Promise<void> {
    if (e.child !== child) return; // a deliberate replacement already forgot it
    e.child = null;
    e.pid = null;
    if (e.stopping) return;
    await this.releaseLease(sessionId, e, 'crashed_and_blocked');
    const row = await this.sessionState(sessionId, e.accountId).catch(() => null);
    if (row) e.state = row.state;
    e.lastExit = code;
    if (!row || isTerminalState(row.state)) {
      // 401 needs_relink, 403 restricted, stopped: one host gone, the supervisor stays up (4.11).
      this.log('host exited; session not restarted', { sessionId, state: e.state, code });
      return;
    }
    this.scheduleRestart(sessionId, e, `exit code ${code}`);
  }

  private scheduleRestart(sessionId: string, e: Entry, why: string, detail?: string): void {
    // A healthy report since the last crash ended that streak, so this counts as failure number 1 again.
    if (e.healthySince !== null) {
      e.crashes = 0;
      e.healthySince = null;
    }
    e.crashes += 1;
    if (e.crashes > this.maxCrashes) {
      e.needsAttention = true;
      e.nextStartAt = null;
      this.log('ALERT session host keeps crashing; giving up', { sessionId, crashes: e.crashes, why, detail });
      return;
    }
    if (!this.running) {
      // Not supervised (no start() yet): count the failure but never respawn behind an operator's back.
      this.log('host exited; registry not supervising, no restart', { sessionId, crashes: e.crashes, why });
      return;
    }
    const delay = backoffMs(e.crashes - 1);
    e.nextStartAt = this.now() + delay;
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => {
      e.timer = null;
      void this.ensureRunning(sessionId, { respawn: true }).catch(err =>
        this.log('restart failed', { sessionId, error: (err as Error).message }),
      );
    }, delay);
    e.timer.unref?.();
    this.log('host exited; restarting with backoff', { sessionId, attempt: e.crashes, delayMs: delay, why });
  }

  private async releaseLease(sessionId: string, e: Entry, reason: StopReason): Promise<void> {
    const value = e.leaseValue;
    if (value === null) return;
    e.leaseValue = null;
    if (this.redis) {
      // Atomic compare-and-DEL: never deletes another owner's lock.
      await this.redis.eval(RELEASE_SCRIPT, { keys: [leaseKey(sessionId)], arguments: [value] }).catch(() => undefined);
    }
    await this.logLease(sessionId, e.accountId, 'released', reason);
  }

  private async logLease(
    sessionId: string,
    accountId: string,
    kind: 'acquired' | 'released',
    reason?: StopReason,
  ): Promise<void> {
    try {
      await withTenant(this.pool as Pool, accountId, async (db: PoolClient) => {
        if (kind === 'acquired') {
          await db.query('INSERT INTO session_leases (account_id, session_id, owner, reason) VALUES ($1, $2, $3, $4)', [
            accountId,
            sessionId,
            this.owner(),
            'acquired',
          ]);
        } else {
          // Close this owner's open row for the session; a no-op when there is none.
          await db.query(
            `UPDATE session_leases SET released_at = now(), reason = $3
              WHERE id = (SELECT id FROM session_leases
                           WHERE session_id = $1 AND owner = $2 AND released_at IS NULL
                           ORDER BY acquired_at DESC LIMIT 1)`,
            [sessionId, this.owner(), reason ?? 'released'],
          );
        }
      });
    } catch (err) {
      // The lease log is an audit mirror: a failed write must never stop a session from running.
      this.log('lease log write failed', { sessionId, kind, error: (err as Error).message });
    }
  }

  private ensureRenewTimer(): void {
    if (this.renewTimer) return;
    this.renewTimer = setInterval(() => {
      void this.renewAll();
    }, this.renewEveryMs);
    this.renewTimer.unref?.();
  }

  /** Renews every lease we hold. A failed renewal means a lost lease: close the host at once (4.3, 4.12). */
  private async renewAll(): Promise<void> {
    const redis = this.redis;
    if (!redis) return;
    for (const [sessionId, e] of this.entries) {
      const value = e.leaseValue;
      if (value === null) continue;
      try {
        const current = await redis.get(leaseKey(sessionId));
        if (current !== value) {
          this.log('ALERT lease stolen; closing host', { sessionId });
          await this.killForLeaseLoss(sessionId, 'lease_lost');
          continue;
        }
        const ok = await redis.eval(RENEW_SCRIPT, {
          keys: [leaseKey(sessionId)],
          arguments: [value, String(this.leaseTtlMs)],
        });
        if (Number(ok) !== 1) {
          this.log('ALERT lease renewal failed; closing host', { sessionId });
          await this.killForLeaseLoss(sessionId, 'lease_lost');
        }
      } catch (err) {
        this.log('ALERT lease renewal error; closing host', { sessionId, error: (err as Error).message });
        await this.killForLeaseLoss(sessionId, 'lease_lost');
      }
    }
  }
}

/** Default host recipe: the session-host entry point, run with tsx (no build step yet). */
function defaultArgs(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return ['--import', 'tsx', resolve(here, '../../wa-session-host/src/main.ts')];
}

/** Default spawner: a child process whose output goes to a log file (or nowhere), never the console. */
function defaultSpawner(command: string, args: string[], env: NodeJS.ProcessEnv): HostChild {
  const logPath =
    env.HOST_LOG_FILE ?? (env.SESSION_LOG_DIR ? resolve(env.SESSION_LOG_DIR, `${env.SESSION_ID}.log`) : undefined);
  const out = logPath ? openSync(logPath, 'a') : 'ignore';
  const child = spawn(command, args, { env, stdio: ['ignore', out, out], windowsHide: true });
  return child as unknown as HostChild;
}
