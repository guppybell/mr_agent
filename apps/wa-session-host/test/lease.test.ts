// Contract for apps/wa-session-host/src/lease.ts: the single-owner lock (plan 4.3).
// Redis key `wa:lock:<sessionId>`, value = owner id, set only if absent (SET NX PX ttlMs).
//
// export type RedisClient = ReturnType<typeof createClient>   (from 'redis'; export it)
// export interface LeaseOptions {
//   redis: RedisClient; sessionId: string; owner: string;
//   ttlMs?: number;        // default 60_000
//   renewEveryMs?: number; // default 20_000
//   onLost: (reason: 'stolen' | 'renew_failed') => void;  // called at most once per start()
// }
// export class Lease {
//   constructor(o: LeaseOptions)
//   readonly key: string
//   get held(): boolean
//   acquire(): Promise<boolean>   // true if we now hold it (also true, and TTL refreshed, if we already held it)
//   start(): void                 // begin renewing every renewEveryMs with an atomic Lua compare-and-PEXPIRE
//                                 // (only if the value is still our owner id). If the key is gone or someone
//                                 // else's: stop renewing, held = false, onLost('stolen'). If Redis errors:
//                                 // stop renewing, held = false, onLost('renew_failed'). The timer is unref()'d.
//   release(): Promise<void>      // stop renewing; atomic Lua compare-and-DEL (never deletes another owner's lock);
//                                 // held = false. Safe to call twice. Never throws if Redis is down (swallow, held=false).
//   static holder(redis: RedisClient, sessionId: string): Promise<string | null>
// }
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient } from 'redis';
import { randomBytes } from 'node:crypto';
import { Lease, type RedisClient } from '../src/lease';

let redis: RedisClient;
const sid = () => 'test-' + randomBytes(6).toString('hex');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

beforeAll(async () => { redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' }); await redis.connect(); });
afterAll(async () => { await redis.quit(); });

describe('Lease', () => {
  it('only one owner at a time; release hands it over', async () => {
    const s = sid();
    const a = new Lease({ redis, sessionId: s, owner: 'host-a', onLost: () => {} });
    const b = new Lease({ redis, sessionId: s, owner: 'host-b', onLost: () => {} });
    expect(a.key).toBe(`wa:lock:${s}`);
    expect(await a.acquire()).toBe(true);
    expect(a.held).toBe(true);
    expect(await a.acquire()).toBe(true);
    expect(await b.acquire()).toBe(false);
    expect(b.held).toBe(false);
    expect(await Lease.holder(redis, s)).toBe('host-a');
    await b.release();                       // must not delete a's lock
    expect(await Lease.holder(redis, s)).toBe('host-a');
    await a.release();
    await a.release();
    expect(a.held).toBe(false);
    expect(await Lease.holder(redis, s)).toBeNull();
    expect(await b.acquire()).toBe(true);
    await b.release();
  });

  it('sets the TTL and renews it', async () => {
    const s = sid();
    const a = new Lease({ redis, sessionId: s, owner: 'host-a', ttlMs: 600, renewEveryMs: 100, onLost: () => {} });
    expect(await a.acquire()).toBe(true);
    const p1 = await redis.pTTL(a.key);
    expect(p1).toBeGreaterThan(400);
    expect(p1).toBeLessThanOrEqual(600);
    a.start();
    await sleep(900);                        // longer than the TTL: renewal must keep it alive
    expect(await Lease.holder(redis, s)).toBe('host-a');
    expect(a.held).toBe(true);
    await a.release();
  });

  it('reports a stolen lock once and stops renewing', async () => {
    const s = sid();
    const lost: string[] = [];
    const a = new Lease({ redis, sessionId: s, owner: 'host-a', ttlMs: 5_000, renewEveryMs: 50, onLost: r => lost.push(r) });
    expect(await a.acquire()).toBe(true);
    a.start();
    await redis.set(a.key, 'intruder');
    await sleep(250);
    expect(lost).toEqual(['stolen']);
    expect(a.held).toBe(false);
    expect(await Lease.holder(redis, s)).toBe('intruder');
    await a.release();
    expect(await Lease.holder(redis, s)).toBe('intruder');
    await redis.del(a.key);
  });

  it('reports renew_failed when Redis is unreachable, and release does not throw', async () => {
    const r2 = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' }) as RedisClient;
    await r2.connect();
    const s = sid();
    const lost: string[] = [];
    const a = new Lease({ redis: r2, sessionId: s, owner: 'host-a', ttlMs: 5_000, renewEveryMs: 50, onLost: r => lost.push(r) });
    expect(await a.acquire()).toBe(true);
    a.start();
    await r2.quit();
    await sleep(250);
    expect(lost).toEqual(['renew_failed']);
    expect(a.held).toBe(false);
    await expect(a.release()).resolves.toBeUndefined();
    await redis.del(`wa:lock:${s}`);
  });
});
