// SessionHost: one ChannelAdapter wired to every session rule of plan 4 (section 4.3 session host).
//
// - Lease first (4.3): nothing connects without the Redis lease, and a lost or failed renewal stops the
//   adapter at once (the lease's onLost only calls stopSocket); nothing reconnects without the lease.
// - Privacy gate (4.5): while wa_sessions.privacy_done is false, history and live messages go ONLY to
//   quarantine (QuarantineStore.storeLive); releaseQuarantine() runs the picker, then ingest resumes.
// - Messages go through Inbound (gate, dedupe on message_keys, per-chat order); groups are the stored
//   cache, bootstrapped after catch-up and reconciled daily (4.6).
// - Connection events go through ConnectionPolicy (4.11); logout -> needs_relink, never a process exit.
// - Watchdog (4.12) ticks on an injected timer, and nextRecycleAt() rebuilds the socket once a day at a
//   jittered quiet hour.
// - The outbox is drained by Sender, only while the lease is held.
// The session-scoped reads live in SessionQueries; this class only routes.
// Clock, timers and sleeps are injectable. Ids only in logs; message text is never logged.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withTenant } from '@mr-agent/db';
import type { Pool, PoolClient } from 'pg';
import type { NormalizedMessage } from '@mr-agent/core';
import type { DataKeys } from '@mr-agent/wa-engine';
import type { ChannelAdapter, EngineEvent } from '@mr-agent/shared';
import { Inbound } from './inbound';
import type { InboundEngine } from './inbound';
import { ConnectionPolicy } from './connection-policy';
import type { SessionSnapshot } from './connection-policy';
import { Lease } from './lease';
import type { RedisClient } from './private-list';
import { Watchdog, nextRecycleAt } from './watchdog';
import { createQuarantineStore } from './quarantine-store';
import type { QuarantineStore, ReleaseResult } from './quarantine-store';
import type { QuarantineS3 } from './quarantine-s3';
import { Sender } from './sender';
import type { DrainResult, SenderOptions } from './sender';
import type { PipelineFns } from './pipeline-port';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** 'busy': a connection event is being handled; the host is between two settled states. */
export type SessionState = 'idle' | 'busy' | 'running' | 'needs_relink' | 'restricted' | 'stopped' | 'lease_lost';

export interface SessionHostOptions {
  pool: Pool;
  accountId: string;
  sessionId: string;
  redis: RedisClient;
  keys: DataKeys;
  pipeline: PipelineFns;
  engine: ChannelAdapter;
  quarantines3: QuarantineS3;
  /** Runs the pipeline stores with retries; tests pass [] and an immediate sleep. */
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  /** Deletes the login's keys on a 401 (plan 4.11). */
  wipe?: () => Promise<void>;
  /** Watchdog config (plan 4.12 defaults). */
  watchdog?: ConstructorParameters<typeof Watchdog>[0];
  /** How often watchdog.tick() runs; default 30 s. */
  watchdogEveryMs?: number;
  /** Outbox drain pause when it was idle; default 2 s. */
  sendEveryMs?: number;
  /** Daily group reconciliation; default 24 h. */
  reconcileEveryMs?: number;
  /** Test prefix for Redis keys and S3 objects ('' in production). */
  cachePrefix?: string;
  now?: () => number;
  rand?: () => number;
  /** The outbox drain settings that belong to the agent/chat, not the session mechanics. */
  sendDefaults?: Partial<Pick<SenderOptions, 'nightAllowed' | 'baseline' | 'typingEnabled' | 'typingMs' | 'onRestriction'>>;
}

/** Reads the session-scoped facts the host needs (all inside withTenant; RLS applies). */
export const SessionQueries = {
  /** Whether the privacy picker is finished and the pair runs normally. */
  async privacyDone(o: { pool: Pool; accountId: string; sessionId: string }): Promise<boolean> {
    return await withTenant(o.pool, o.accountId, async db => {
      const r = await db.query<{ done: boolean }>('SELECT privacy_done AS done FROM wa_sessions WHERE id = $1', [o.sessionId]);
      // A row that cannot be read fails closed: everything is held (4.5).
      return r.rows[0]?.done === true;
    });
  },
};

/** The message gate used inside Inbound's engine wrapper: true = file it, false = hold it (4.5). */
export interface PrivacyGate {
  /** Reads privacy_done; a read that fails is a reply of false or a throw, never true. */
  done(): Promise<boolean>;
  /** Writes one message to quarantine, in its own tenant transaction. */
  hold(m: NormalizedMessage): Promise<void>;
}

/** Gap between the retries of one quarantine write; the caller supplies [] in tests. */
const HOLD_RETRY_DELAYS_MS = [100, 500, 2000];

/**
 * The engine Inbound subscribes to (plan 4.5). Inbound is the one subscriber of the engine, so the
 * privacy gate has to live here: every event is passed through ONE promise chain, so arrival order is
 * kept. A message is read against privacy_done first:
 *   - true: handler(e) is called at once and NOT awaited inside the chain (the per-chat store queues it);
 *   - anything else (false, or a read that failed): handler is never called and the message is held in
 *     quarantine with bounded retries, then dropped with its wa id as the only log line.
 * Every other event type (connection, history_progress, groups, ...) goes to handler unchanged; history
 * messages are 'message' events with source 'history', so they take the same gate.
 *
 * Never miss (8.2): the chain also keeps a count of queued/running events; idle() resolves only when it
 * is zero, so a graceful stop can wait for a message that is still inside the gate.
 */
export function gatedEngine(engine: InboundEngine, gate: PrivacyGate, retryDelaysMs: number[] = HOLD_RETRY_DELAYS_MS): InboundEngine & { idle(): Promise<void> } {
  // idle() is wired up by the first on(): it waits for the chain of that subscription.
  const thisState: { idle: () => Promise<void> } = { idle: async () => {} };
  return {
    channel: engine.channel,
    downloadMedia: raw => engine.downloadMedia(raw),
    deleteForEveryone: (chatJid, waMessageId) => engine.deleteForEveryone(chatJid, waMessageId),
    fetchGroups: () => engine.fetchGroups(),
    idle: () => thisState.idle(),
    on(handler: (e: EngineEvent) => void): () => void {
      // One chain for every event: each waits for the previous one's answer, then the next starts.
      let chain: Promise<void> = Promise.resolve();
      // Events queued or inside the gate (gate.done / quarantine hold): idle() waits while this is above
      // zero (8.2 never miss: nothing is drained while one is in flight).
      let inFlight = 0;
      // A host may in() again after stop(): an event queued after the first one waits for the whole
      // session's earlier events (see allIdle), so idle() of the newest subscription covers every one.
      let allIdle: Promise<void> = Promise.resolve();
      let lastChain: Promise<void> = Promise.resolve();
      // Upper bound for one wait slice, so a lost wake-up cannot hang a stop (a handler may await idle).
      const MAX_SLICE_MS = 1000;
      // Counts one event that is queued or inside the gate (inFlight) and hands it to the chain in order.
      const settle = (): void => {
        // The chain counts the event's question only (gate.done, quarantine hold): a drain never waits on
        // itself, the stores it frees are awaited by Inbound's #pending loop (8.2 never miss).
        inFlight--;
      };
      /** Resolves only when no event is queued or inside the gate (8.2 never miss). */
      const waitIdle = async (): Promise<void> => {
        // Wait for the newest chain, then for every earlier one: an event that queued behind this drain's
        // chain is awaited next. The timer slice keeps a handler that awaits idle (a stop inside an event)
        // from deadlocking and only bounds the wait if a wake-up were lost.
        while (inFlight > 0) await Promise.race([lastChain, new Promise<void>(r => setTimeout(r, MAX_SLICE_MS))]);
        await allIdle;
      };
      thisState.idle = waitIdle;
      return engine.on((e: EngineEvent) => {
        inFlight++;
        // The first event of a new chain drains what is still in flight elsewhere; later ones queue on it.
        const prev = chain;
        chain = allIdle.then(() => prev).then(async () => {
          if (e.type !== 'message') { handler(e); return; }
          const done = await gate.done().catch(() => false);
          // Anything but an explicit true never reaches the inbox (fail closed).
          if (done === true) { void handler(e); return; }
          let last: unknown;
          for (let i = 0; i <= retryDelaysMs.length; i++) {
            if (i > 0) await delay(retryDelaysMs[i - 1]);
            try { await gate.hold(e.message); return; } catch (err) { last = err; }
          }
          // Ids only: message text and phone numbers never reach a log line.
          console.warn('session-host: quarantine write failed, message held nowhere', e.message.waId, last instanceof Error ? last.name : 'error');
        }).then(() => settle(), () => settle());
        allIdle = chain.then(() => {}, () => {});
        lastChain = chain;
        // The chain is never rejected; a chain that fails anyway must not surface as an unhandled rejection.
        void chain.catch(() => {});
      });
    },
  };
}

/** The last chain of the session's gated engine, even after a restart left the Inbound on an older one. */
export interface IdleGate {
  /** The engine Inbound subscribes to; a new gated engine per state() of the host. */
  current(): InboundEngine;
  /** Resolves when the current chain and every older one is empty (8.2 never miss). */
  idle(): Promise<void>;
}

/** Remembers the session's current gated engine (and the older ones the IdleGate keeps for idle()). */
type EngineSlot = IdleGate & InboundEngine & { set(next: InboundEngine & { idle?(): Promise<void> }): void };

/** Wraps one InboundEngine and remembers every chain it had (see gatedEngine idle). */
export function idleGate(initial: InboundEngine & { idle?(): Promise<void> }): IdleGate & InboundEngine {
  const seen: (InboundEngine & { idle?(): Promise<void> })[] = [initial];
  let cur: InboundEngine & { idle?(): Promise<void> } = initial;
  return {
    channel: initial.channel,
    downloadMedia: raw => cur.downloadMedia(raw),
    deleteForEveryone: (chatJid, waMessageId) => cur.deleteForEveryone(chatJid, waMessageId),
    fetchGroups: () => cur.fetchGroups(),
    // The subscription of Inbound is this engine's; after set() the next start() uses the new chain.
    on: handler => cur.on(handler),
    current: () => cur,
    set(next: InboundEngine & { idle?(): Promise<void> }): void { seen.push(next); cur = next; },
    async idle(): Promise<void> {
      for (const e of seen) await e.idle?.();
    },
  } as EngineSlot;
}

export class SessionHost {
  readonly o: SessionHostOptions;
  readonly lease: Lease;
  readonly inbound: Inbound;
  readonly policy: ConnectionPolicy;
  readonly watchdog: Watchdog;
  readonly quarantine: QuarantineStore;
  readonly sender: Sender;

  #state: SessionState = 'idle';
  #timers: ReturnType<typeof setInterval>[] = [];
  #nextRecycleAt: number | null = null;
  #release: Promise<ReleaseResult> | null = null;
  #stopping = false;
  #busy = new Set<string>();
  /** The socket subscription (made on first start), so stop() detaches before draining. */
  #unsub: Promise<() => void> | null = null;
  /** The last quiet point: every engine chain created before it is settled when it resolves. */
  #quiet: Promise<unknown> | null = null;

  constructor(o: SessionHostOptions) {
    this.o = o;
    const now = (): number => (o.now ? o.now() : Date.now());
    const sleep = (ms: number): Promise<void> => (o.sleep ? o.sleep(ms) : delay(ms));
    const tenant = <T>(fn: (db: import('pg').PoolClient) => Promise<T>) => withTenant(o.pool, o.accountId, fn);
    this.#tenant = tenant;
    this.#sleepFn = sleep;
    this.lease = this.#newLease();
    this.inbound = new Inbound({
      pool: o.pool, accountId: o.accountId, sessionId: o.sessionId, redis: o.redis, keys: o.keys,
      pipeline: o.pipeline, sleep, cachePrefix: o.cachePrefix,
      // Inbound subscribes to the GATED engine: every message is read against privacy_done before the
      // inbox sees it and is held in quarantine otherwise (4.5). The subscription is made on first
      // start() (#rootHook), never from this constructor: a stop() that runs before start() must not
      // leave a stale subscription behind (start() after stop() subscribes again).
      engine: idleGate(gatedEngine({
        channel: o.engine.channel,
        on: h => this.#rootHook(h),
        downloadMedia: raw => o.engine.downloadMedia(raw),
        deleteForEveryone: (chatJid, waMessageId) => o.engine.deleteForEveryone(chatJid, waMessageId),
        fetchGroups: () => o.engine.fetchGroups(),
      }, {
        done: () => SessionQueries.privacyDone(o),
        hold: m => tenant(db => this.quarantine.storeLive(db, { accountId: o.accountId, sessionId: o.sessionId }, [m]))
          .then(() => undefined),
      }, o.retryDelaysMs ?? HOLD_RETRY_DELAYS_MS)),
      retryDelaysMs: o.retryDelaysMs,
      // Inbound owns the engine subscription for every event; messages it stores itself, the rest here.
      onEngineEvent: e => { void this.#onControl(e).catch(() => {}); },
    });
    // Never miss (8.2): the gate chain is drained before the pools/lease go (see #drain).
    this.#gated = this.inbound.opts.engine as EngineSlot;
    this.policy = new ConnectionPolicy({
      pool: o.pool, accountId: o.accountId, sessionId: o.sessionId, engine: o.engine, pipeline: o.pipeline,
      wipe: o.wipe ?? (async () => {}), now, rand: o.rand,
      loadSession: () => this.#snapshot(),
    });
    this.watchdog = new Watchdog(o.watchdog);
    this.quarantine = createQuarantineStore({
      redis: o.redis, keys: o.keys, s3: o.quarantines3, pipeline: o.pipeline,
      now: () => new Date(now()), cachePrefix: o.cachePrefix,
    });
    this.sender = new Sender({
      pool: o.pool, accountId: o.accountId, sessionId: o.sessionId, pipeline: o.pipeline, engine: o.engine,
      now: () => new Date(now()), sleep, leaseHeld: () => this.lease.held,
      typingMs: o.sendDefaults?.typingMs ?? (chars => Math.min(20_000, Math.max(2_000, chars * 30))),
      nightAllowed: o.sendDefaults?.nightAllowed ?? false,
      baseline: o.sendDefaults?.baseline ?? null,
      typingEnabled: o.sendDefaults?.typingEnabled ?? false,
      tenant,
      onRestriction: o.sendDefaults?.onRestriction,
    });
  }

  #tenant: <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>;
  #sleepFn: (ms: number) => Promise<void>;
  /** The gated engine Inbound subscribes to; idle() waits for its chain (8.2 never miss). */
  #gated: IdleGate & InboundEngine;

  /** Waits until no engine event is queued in the gate chain and no message store is pending. */
  async #drain(): Promise<void> {
    // The session's chains (the IdleGate keeps the older ones a restart orphaned) plus the store queue;
    // repeated, because a gated message enters #pending after idle resolves (8.2 never miss).
    await this.inbound.drainMessages().catch(() => {});
    await this.#gated.idle().catch(() => {});
    await this.inbound.drainMessages().catch(() => {});
  }

  /**
   * Subscribes to the engine under Lease.run: no onLost drain (4.3, loss closes the socket at once) can run
   * while an engine event chain is in flight for this host, so every message is filed or held first. The
   * subscription is made on first start(), then on every start() after a stop().
   */
  #rootHook(h: (e: EngineEvent) => void): () => void {
    if (!this.#unsub) {
      // Subscribe now, then open the quiet point and unblock start() in the background: the quiet point
      // waits for every chain an earlier state() orphaned (under Lease.run, so no onLost drains meanwhile).
      const unsub = this.o.engine.on(h);
      // An older quiet point is still open (a start/stop raced one): wait for it before draining again.
      const prev = this.#quiet ?? Promise.resolve();
      // The quiet point is the drain itself (8.2 never miss: after it, no older chain still holds an event).
      const quiet: Promise<void> = prev.then(async () => {
        await Lease.run(this.lease, async () => { await this.#drain(); });
      });
      this.#quiet = quiet.then(() => {}, () => {});
      this.#unsub = quiet.then(() => unsub);
    }
    return () => { void this.#unsub?.then(u => u()); };
  }

  /** Holds one message in quarantine (its own tenant transaction). Shared by onMessage and the engine gate. */
  #hold(m: NormalizedMessage): Promise<void> {
    return this.#tenant(db => this.quarantine.storeLive(db, { accountId: this.o.accountId, sessionId: this.o.sessionId }, [m]))
      .then(() => undefined);
  }

  get state(): SessionState {
    return this.#state;
  }

  get nextRecycleAt(): number | null {
    return this.#nextRecycleAt;
  }

  /** True while the quarantine release has not finished. */
  get releasing(): boolean {
    return this.#release !== null;
  }

  /** Takes the lease, then connects; false when another host owns the session (nothing connects). */
  async start(): Promise<boolean> {
    if (!(await this.lease.acquire())) return false;
    await this.#connect();
    return true;
  }

  /** Stops the socket, drains every in-flight event, stops every timer and gives the lease back; never throws. */
  async stop(): Promise<void> {
    this.#stopping = true;
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    // Never miss (8.2): stop the engine/timers first so no new event arrives, unsubscribe, then drain the
    // gate chain AND the pending stores before the lease goes (a release stops the host from reading them).
    await this.#stopSocket();
    await this.inbound.stop().catch(() => {});
    await this.#drain();
    if (this.#state === 'running') this.#state = 'stopped';
    await this.lease.release();
  }

  /** Drains the outbox once (the caller's timer decides how often). */
  async drainOutbox(): Promise<DrainResult> {
    if (this.#state !== 'running' || !this.lease.held) return { status: 'idle' };
    return await this.sender.drainOnce();
  }

  /** The privacy picker's choices; messages are filed only after this returns. */
  async releaseQuarantine(privateJids: string[], aiOffJids: string[] = []): Promise<ReleaseResult> {
    if (this.#release) return await this.#release;
    const run = this.quarantine.release(this.#tenant, { accountId: this.o.accountId, sessionId: this.o.sessionId }, privateJids, aiOffJids)
      .finally(() => { this.#release = null; });
    this.#release = run;
    // Never miss (8.2): the release holds the tenant rows a live store may wait on, so the messages
    // already in flight in the gate are filed first; then none stay behind a release that has returned.
    await this.#drain();
    const result = await run;
    // The gate's cached private list changed: nothing stale may answer for it.
    await this.inbound.invalidatePrivateList().catch(() => {});
    return result;
  }

  /** One watchdog tick (exposed so tests need no timer). Rebuilds, alerts and recycles as it says. */
  async tick(): Promise<ReturnType<Watchdog['tick']>> {
    const now = this.#now();
    // Checked on every tick: when the lease is gone (stolen, or its renewal failed) the socket is closed
    // at once and nothing reconnects (4.3, 4.12). The verdict is kept across the awaits below.
    const wasAlive = this.#state === 'running' || this.#state === 'stopped';
    if (wasAlive && !(await this.lease.check())) {
      this.#state = 'lease_lost';
      await this.#stopSocket();
      return [];
    }
    if (this.#state === 'lease_lost') return [];
    const actions = this.watchdog.tick(now);
    for (const a of actions) {
      if (a.kind === 'rebuild') await this.rebuild(a.reason);
      else await this.#alert('warn', 'suspected_deaf');
    }
    if (this.#state === 'running' && this.#nextRecycleAt !== null && now >= this.#nextRecycleAt) {
      await this.rebuild('daily');
    }
    return actions;
  }

  /** Rebuilds the socket, keeping the login and the lease (4.3 daily recycle, 4.12 rebuilds). */
  async rebuild(_reason?: 'silent' | 'stuck_connecting' | 'daily'): Promise<void> {
    const state: SessionState = this.#state;
    if (!this.lease.held || state !== 'running') return;
    // Never miss (8.2): the events of the old socket are stored before the new socket replays history.
    await this.#stopSocket();
    await this.#connect();
  }

  // --- internals -----------------------------------------------------------------------------------

  #now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  /** The state a connection event left behind; 'busy' means nothing else changed it meanwhile. */
  private stateAfterPolicy(): SessionState {
    return this.#state;
  }

  /** The injected wait; nothing is awaited for a zero-delay restart. */
  async sleep(ms: number): Promise<void> {
    if (ms <= 0) return;
    await this.#sleepFn(ms);
  }

  #newLease(): Lease {
    return new Lease({
      // Unique per instance: two overlapped hosts of one session must never read as one owner (4.3).
      redis: this.o.redis, sessionId: this.o.sessionId, owner: `host-${this.o.sessionId}-${randomUUID()}`,
      // A lost lease stops the socket at once; the lease itself never connects or retries (4.3).
      // Never miss (8.2): the events already in flight are drained first, then the socket is closed
      // (run under Lease.run, so no engine event chain is open while this runs).
      onLost: () => {
        if (this.#state !== 'idle' && this.#state !== 'needs_relink') this.#state = 'lease_lost';
        // Judged now, not on a later promise: a new socket never opens without the lease (4.3).
        void Lease.run(this.lease, async () => { await this.#drain(); await this.#stopSocket(); })
          .catch(() => {});
      },
    });
  }

  async #stopSocket(): Promise<void> {
    try { await this.o.engine.stop(); } catch { /* already gone */ }
  }

  async #connect(): Promise<void> {
    if (this.#stopping) return;
    if (!this.lease.held) return;
    this.inbound.start();
    // Never miss (8.2): the quiet point is awaited before the socket replays offline messages, so no
    // persona chain orphaned by an earlier state() is still being drained when new events arrive.
    await this.#quiet;
    this.lease.start();
    this.#state = 'running';
    const rnd = this.o.rand ?? Math.random;
    this.#nextRecycleAt = nextRecycleAt(this.#now(), rnd);
    if (!this.#timers.length) this.#startTimers();
    await this.o.engine.start();
    // A disconnect during start() is already handled and may have said stop: keep that verdict.
    if ((this.#state as SessionState) === 'busy') this.#state = 'running';
  }

  #startTimers(): void {
    const every = (ms: number, name: string, fn: () => Promise<unknown>): void => {
      // One work tick of each kind at a time: a slow drain never overlaps the next one.
      const t = setInterval(() => {
        if (this.#busy.has(name)) return;
        this.#busy.add(name);
        void fn().catch(() => {}).finally(() => { this.#busy.delete(name); });
      }, ms);
      t.unref?.();
      this.#timers.push(t);
    };
    every(this.o.watchdogEveryMs ?? 30_000, 'tick', () => this.tick());
    every(this.o.sendEveryMs ?? 2_000, 'send', () => this.drainOutbox());
    every(this.o.reconcileEveryMs ?? DAY, 'groups', () => this.reconcileGroupsNow());
  }

  /** The daily group reconciliation (4.6), as its timer runs it: it finishes when the cache is written. */
  async reconcileGroupsNow(): Promise<void> {
    if (this.#state !== 'running' || !this.lease.held) return;
    await this.inbound.refreshGroups();
  }

  /** Connection, restriction, groups and history; messages stay with Inbound. */
  async #onControl(e: EngineEvent): Promise<void> {
    switch (e.type) {
      case 'connection': {
        if (e.state !== 'close') this.watchdog.onState(e.state, this.#now());
        this.#state = 'busy';
        const action = await this.policy.handle(e);
        // A stop said meanwhile wins over this event's verdict (an idle socket closing after the lease
        // was lost must not reopen the session).
        const after = this.stateAfterPolicy();
        if (after === 'lease_lost') return;
        // Watchdog hears open only once the policy has written the row (a stuck connect is the server's).
        if (e.state === 'open') this.watchdog.onState('open', this.#now());
        // After a 401 stop the host stays needs_relink: the socket's own 'close' writes nothing more.
        if (e.state !== 'close' && after !== 'needs_relink') this.#state = 'running';
        // Watchdog hears close only after the policy: a 401 stop is not a stuck connect (4.11, 4.12).
        if (e.state === 'close') this.watchdog.onState('close', this.#now());
        if (action?.kind === 'stop' && action.reason === 'needs_relink') {
          this.#state = 'needs_relink';
          await this.inbound.stop().catch(() => {});
        }
        if (action?.kind === 'stop' && action.reason === 'banned') this.#state = 'restricted';
        // A reconnect never runs without the lease (4.3); the engine start replays the offline messages.
        if (action?.kind === 'reconnect' && this.lease.held && (this.#state as SessionState) !== 'lease_lost') {
          this.#state = 'running';
          await this.sleep(action.delayMs);
          if (!this.lease.held) return;
          await this.o.engine.start();
        }
        return;
      }
      case 'restriction': {
        await this.policy.handle(e);
        if (e.restriction === 'none') this.watchdog.onState('open', this.#now());
        return;
      }
      case 'history_progress': {
        this.watchdog.onHistoryProgress(this.#now(), e.done);
        if (e.done) {
          this.watchdog.onCaughtUp(this.#now());
          await this.#bootstrapGroups();
        }
        return;
      }
      case 'groups':
        // The group cache is written by Inbound's own serialised write (4.6).
        return;
      default:
        return;
    }
  }

  /** First group bootstrap after the history catch-up (4.6); failures wait for the daily reconcile. */
  async #bootstrapGroups(): Promise<void> {
    if (this.#state !== 'running' || !this.lease.held) return;
    await this.inbound.refreshGroups().catch(() => {});
  }

  async #alert(level: 'info' | 'warn' | 'urgent', code: string): Promise<void> {
    try {
      await this.#tenant(db => this.o.pipeline.appendUiEvent(db, this.o.accountId, this.o.sessionId, {
        type: 'alert', level, code, sessionId: this.o.sessionId,
      }));
    } catch { /* an alert never stops the host */ }
  }

  async #snapshot(): Promise<SessionSnapshot> {
    try {
      return await this.#tenant(async db => {
        const r = await db.query<{ state: string; restriction_state: string }>(
          'SELECT state, restriction_state FROM wa_sessions WHERE id = $1', [this.o.sessionId]);
        const row = r.rows[0];
        return { state: row?.state ?? 'new', restriction: row?.restriction_state ?? 'none', leaseHeld: this.lease.held };
      });
    } catch {
      return { state: 'new', restriction: 'none', leaseHeld: this.lease.held };
    }
  }

  /** Live/history message entry for callers that feed the engine by hand: holds it when privacy is not done. */
  async onMessage(m: NormalizedMessage, source: 'live' | 'history'): Promise<'held' | 'inserted' | 'duplicate' | 'dropped_private' | 'error'> {
    if (this.#state !== 'running' || !this.lease.held) return 'error';
    // The same rule as the engine gate: only an explicit true files the message; a failed read holds it.
    const done = await SessionQueries.privacyDone(this.o).catch(() => false);
    if (done !== true) {
      await this.#hold(m);
      return 'held';
    }
    const r = await this.inbound.handleMessage(m, { source });
    // Lifecycle markers (revoke, edit) report 'handled': the message row they act on already exists.
    if (r.status === 'handled' || r.status === 'ignored') return 'inserted';
    return r.status;
  }
}
