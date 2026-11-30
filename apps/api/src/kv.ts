// Tiny key-value store for one-time challenges and rate-limit counters.
// RedisKv in production (shared by every API instance); MemoryKv for tests and single-process dev.
import type { Redis } from 'ioredis';

export interface KeyValue {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  /** Atomically read and delete (one-time challenges). */
  take(key: string): Promise<string | null>;
  /** Increment a counter; the TTL starts on first increment. Returns the new value and seconds left. */
  incr(key: string, ttlSec: number): Promise<{ count: number; ttlSec: number }>;
}

export class MemoryKv implements KeyValue {
  private m = new Map<string, { v: string; exp: number }>();
  constructor(private now: () => number = Date.now) {}
  private live(key: string) {
    const e = this.m.get(key);
    if (e && e.exp <= this.now()) { this.m.delete(key); return undefined; }
    return e;
  }
  async get(key: string) { return this.live(key)?.v ?? null; }
  async set(key: string, v: string, ttlSec: number) { this.m.set(key, { v, exp: this.now() + ttlSec * 1000 }); }
  async take(key: string) { const e = this.live(key); this.m.delete(key); return e?.v ?? null; }
  async incr(key: string, ttlSec: number) {
    const e = this.live(key);
    const next = { v: String(Number(e?.v ?? 0) + 1), exp: e?.exp ?? this.now() + ttlSec * 1000 };
    this.m.set(key, next);
    return { count: Number(next.v), ttlSec: Math.max(1, Math.ceil((next.exp - this.now()) / 1000)) };
  }
}

export class RedisKv implements KeyValue {
  constructor(private r: Redis, private prefix = 'mr:') {}
  get(key: string) { return this.r.get(this.prefix + key); }
  async set(key: string, v: string, ttlSec: number) { await this.r.set(this.prefix + key, v, 'EX', ttlSec); }
  take(key: string) { return this.r.getdel(this.prefix + key); }
  async incr(key: string, ttlSec: number) {
    const k = this.prefix + key;
    const res = await this.r.multi().incr(k).expire(k, ttlSec, 'NX').ttl(k).exec();
    const count = Number(res?.[0]?.[1] ?? 0);
    const ttl = Number(res?.[2]?.[1] ?? ttlSec);
    return { count, ttlSec: ttl > 0 ? ttl : ttlSec };
  }
}

/** Fixed-window limiter. Returns null when allowed, else seconds until the window resets. */
export async function overLimit(kv: KeyValue, key: string, max: number, windowSec: number): Promise<number | null> {
  const { count, ttlSec } = await kv.incr(`rl:${key}`, windowSec);
  return count > max ? ttlSec : null;
}
