// The single-owner lock (plan 4.3): Redis key `wa:lock:<sessionId>`, value = owner id, set only if
// absent (SET NX PX ttlMs) and renewed with an atomic compare-and-PEXPIRE. Two hosts holding one
// session makes WhatsApp kick one off with code 440, so losing the lease closes the socket.
import type { createClient } from 'redis';

export type RedisClient = ReturnType<typeof createClient>;

export interface LeaseOptions {
  redis: RedisClient;
  sessionId: string;
  owner: string;
  ttlMs?: number;        // default 60_000
  renewEveryMs?: number; // default 20_000
  onLost: (reason: 'stolen' | 'renew_failed') => void; // called at most once per start()
}

// Renew only if the value is still our owner id (plan 4.3: an expired lease taken by another host is
// never extended); Redis returns 0 when the key is gone or someone else owns it.
const RENEW = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
// Delete only our own lock: a stale host must never delete the new owner's lease.
const RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

// The one running lease task per Lease (see Lease.run): a hook allows one task at a time.
const leases = new WeakMap<Lease, Promise<void>>();
const taskOf = (l: Lease): Promise<void> | undefined => leases.get(l);

export class Lease {
  readonly key: string;
  private readonly redis: RedisClient;
  private readonly ownerId: string;
  private readonly ttlMs: number;
  private readonly renewEveryMs: number;
  private readonly onLost: (reason: 'stolen' | 'renew_failed') => void;
  private _held = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  // One-shot guard per start(): a lost lease is reported exactly once.
  private lostNotified = false;

  constructor(o: LeaseOptions) {
    this.redis = o.redis;
    this.ownerId = o.owner;
    this.key = `wa:lock:${o.sessionId}`;
    this.ttlMs = o.ttlMs ?? 60_000;
    this.renewEveryMs = o.renewEveryMs ?? 20_000;
    this.onLost = o.onLost;
  }

  get held(): boolean {
    return this._held;
  }

  /** The value this lease writes into the lock; a reader compares it to know who owns the session. */
  get owner(): string {
    return this.ownerId;
  }

  /**
   * Runs fn while this lease is held (SessionHost's onLost drains engine.idle before closing). A hook
   * allows exactly one task at a time; a session has one socket, so that is the whole lifecycle.
   */
  static run<T>(lease: Lease, fn: () => T): Promise<T> {
    let acquire!: () => void;
    const prev = taskOf(lease) ?? Promise.resolve();
    const settled = new Promise<void>(r => { acquire = r; });
    const held = prev.then(() => settled);
    leases.set(lease, held);
    held.then(() => { if (leases.get(lease) === held) leases.delete(lease); }, () => {});
    return prev.then(async () => {
      try { return await fn(); } finally { acquire(); }
    });
  }

  /** Takes the lease; true also when we already hold it (TTL refreshed). */
  async acquire(): Promise<boolean> {
    if (this._held) {
      // Already ours: just refresh the TTL; if it was lost meanwhile, report it and lose it.
      const ok = await this.renew();
      if (!ok) return false;
      return true;
    }
    // NX keeps the `set` overload that returns null when the key exists (not the JWT string).
    const ok = await this.redis.set(this.key, this.ownerId, { NX: true, PX: this.ttlMs });
    if (ok === null) {
      this._held = false;
      return false;
    }
    this._held = true;
    this.lostNotified = false;
    return true;
  }

  /**
   * Checks one renewal now (the start of a host tick): a renewal that fails reports the loss through
   * onLost at once, so the socket is closed without waiting for the timer. True while still ours.
   */
  async check(): Promise<boolean> {
    if (!this._held) return false;
    try {
      const ok = await this.renew();
      if (!ok) this.lose('stolen');
      return ok;
    } catch {
      this.lose('renew_failed');
      return false;
    }
  }

  /** Begins renewing the lease on a timer (unref'd so it never keeps the process alive). */
  start(): void {
    if (this.timer) return;
    this.lostNotified = false;
    this.timer = setInterval(() => { void this.renewTick(); }, this.renewEveryMs);
    this.timer.unref?.();
  }

  /** Stops renewing and deletes our lock (never another owner's). Safe twice; never throws. */
  async release(): Promise<void> {
    this.stopTimer();
    this._held = false;
    try {
      await this.redis.eval(RELEASE, { keys: [this.key], arguments: [this.ownerId] });
    } catch {
      // Redis down: the key expires on its own.
    }
  }

  /** The owner id stored in the lock, or null when nobody holds it. Throws if Redis is unreachable. */
  static async holder(redis: RedisClient, sessionId: string): Promise<string | null> {
    return await redis.get(`wa:lock:${sessionId}`);
  }

  private async renewTick(): Promise<void> {
    if (!this._held) {
      this.stopTimer();
      return;
    }
    try {
      const ok = await this.renew();
      if (!ok) {
        // Key gone or someone else's: stop renewing and report once.
        this.lose('stolen');
      }
    } catch {
      this.lose('renew_failed');
    }
  }

  /** Atomic compare-and-PEXPIRE; false when the key is missing or held by another owner. */
  private async renew(): Promise<boolean> {
    const r = await this.redis.eval(RENEW, { keys: [this.key], arguments: [this.ownerId, String(this.ttlMs)] });
    return typeof r === 'number' && r > 0;
  }

  private lose(reason: 'stolen' | 'renew_failed'): void {
    this.stopTimer();
    this._held = false;
    if (this.lostNotified) return;
    this.lostNotified = true;
    this.onLost(reason);
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
