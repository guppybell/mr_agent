// Contract for packages/wa-engine/src/redis-cache.ts (plan 4.3, 4.6). Uses the `redis` package (v6),
// client type: `export type RedisClient = ReturnType<typeof createClient>` (export it from this file).
//
// export class RedisCacheStore {            // satisfies Baileys' PossiblyExtendedCacheStore (CacheStore + mget/mset/mdel)
//   constructor(redis: RedisClient, prefix: string, ttlSec: number)
//   get<T>(key): Promise<T | undefined>     // key stored at `${prefix}:${key}`; values JSON with BufferJSON
//   set<T>(key, value: T): Promise<void>    //   (import { BufferJSON } from 'baileys') so Buffers survive; EX ttlSec
//   del(key): Promise<void>
//   flushAll(): Promise<void>               // deletes only keys under `${prefix}:` (SCAN with MATCH, never FLUSHDB)
//   mget<T>(keys: string[]): Promise<Record<string, T | undefined>>
//   mset<T>(entries: { key: string; value: T }[]): Promise<void>
//   mdel(keys: string[]): Promise<void>
// }
// export class GroupMetadataCache {         // backs Baileys' cachedGroupMetadata (5-minute expiry by default)
//   constructor(redis: RedisClient, sessionId: string, ttlSec = 300)
//   get(jid): Promise<GroupMetadata | undefined>   // key `wa:gmeta:${sessionId}:${jid}`; GroupMetadata type from 'baileys'
//   set(meta: GroupMetadata): Promise<void>        // keyed by meta.id
//   setMany(list: GroupMetadata[]): Promise<void>
//   del(jid): Promise<void>
//   readonly hits: number; readonly misses: number // counters for tests and health
// }
// A Redis error must propagate (reject), never be swallowed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient } from 'redis';
import { randomBytes } from 'node:crypto';
import type { GroupMetadata } from 'baileys';
import { RedisCacheStore, GroupMetadataCache, type RedisClient } from '../src/redis-cache';

let redis: RedisClient;
const ns = 'test:' + randomBytes(4).toString('hex');

beforeAll(async () => { redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' }); await redis.connect(); });
afterAll(async () => {
  for await (const keys of redis.scanIterator({ MATCH: `${ns}*`, COUNT: 100 })) {
    const list = Array.isArray(keys) ? keys : [keys];
    if (list.length) await redis.del(list);
  }
  await redis.quit();
});

const meta = (id: string): GroupMetadata => ({ id, subject: 'Listings ' + id, owner: undefined, participants: [{ id: '1@lid', admin: 'admin' }] } as unknown as GroupMetadata);

describe('RedisCacheStore', () => {
  it('get/set/del with expiry and Buffers', async () => {
    const c = new RedisCacheStore(redis, `${ns}:a`, 60);
    expect(await c.get('x')).toBeUndefined();
    await c.set('x', { n: 3, b: Buffer.from('bin') });
    const v = await c.get<{ n: number; b: Buffer }>('x');
    expect(v?.n).toBe(3);
    expect(Buffer.isBuffer(v?.b) && v?.b.toString()).toBe('bin');
    const ttl = await redis.ttl(`${ns}:a:x`);
    expect(ttl).toBeGreaterThan(50);
    expect(ttl).toBeLessThanOrEqual(60);
    await c.del('x');
    expect(await c.get('x')).toBeUndefined();
  });

  it('mget/mset/mdel and a prefix-only flush', async () => {
    const c = new RedisCacheStore(redis, `${ns}:b`, 60);
    const other = new RedisCacheStore(redis, `${ns}:c`, 60);
    await c.mset([{ key: 'u1', value: ['d1'] }, { key: 'u2', value: ['d2', 'd3'] }]);
    await other.set('keep', 1);
    expect(await c.mget(['u1', 'u2', 'u3'])).toEqual({ u1: ['d1'], u2: ['d2', 'd3'], u3: undefined });
    await c.mdel(['u1']);
    expect(await c.get('u1')).toBeUndefined();
    await c.flushAll();
    expect(await c.get('u2')).toBeUndefined();
    expect(await other.get('keep')).toBe(1);
  });

  it('numbers round-trip (retry counters)', async () => {
    const c = new RedisCacheStore(redis, `${ns}:d`, 60);
    await c.set('k', 4);
    expect(await c.get<number>('k')).toBe(4);
  });
});

describe('GroupMetadataCache', () => {
  it('caches group metadata per session with a 5-minute default expiry and counts hits', async () => {
    const sid = `${ns}-s1`;
    const g = new GroupMetadataCache(redis, sid);
    expect(await g.get('1@g.us')).toBeUndefined();
    await g.setMany([meta('1@g.us'), meta('2@g.us')]);
    expect((await g.get('1@g.us'))?.subject).toBe('Listings 1@g.us');
    expect(g.hits).toBe(1);
    expect(g.misses).toBe(1);
    const ttl = await redis.ttl(`wa:gmeta:${sid}:2@g.us`);
    expect(ttl).toBeGreaterThan(290);
    expect(ttl).toBeLessThanOrEqual(300);
    await g.del('2@g.us');
    expect(await g.get('2@g.us')).toBeUndefined();
    const other = new GroupMetadataCache(redis, `${ns}-s2`, 10);
    expect(await other.get('1@g.us')).toBeUndefined();
    await redis.del([`wa:gmeta:${sid}:1@g.us`]);
  });

  it('propagates Redis errors', async () => {
    const dead = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
    await dead.connect();
    await dead.quit();
    const g = new GroupMetadataCache(dead as RedisClient, 'x');
    await expect(g.get('1@g.us')).rejects.toThrow();
  });
});
