// Redis-backed Baileys cache stores (plan 4.3, 4.6). Uses node-redis v6.
// - RedisCacheStore satisfies Baileys' PossiblyExtendedCacheStore (get/set/del + mget/mset/mdel/flushAll).
// - GroupMetadataCache backs Baileys' cachedGroupMetadata with a 5-minute default expiry.
// Redis errors always propagate (we never catch them).
import { BufferJSON } from 'baileys';
import type { GroupMetadata } from 'baileys';
import type { createClient } from 'redis';

export type RedisClient = ReturnType<typeof createClient>;

/** JSON encode/decode where Buffers survive (BufferJSON). */
function encode(value: unknown): string {
  return JSON.stringify(value, BufferJSON.replacer);
}

function decode<T>(raw: string | null | undefined): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  return JSON.parse(raw, BufferJSON.reviver) as T;
}

/**
 * Iterate keys matching a pattern using SCAN (never FLUSHDB), one batch at a time.
 */
async function* scanKeys(redis: RedisClient, match: string): AsyncGenerator<string[]> {
  for await (const batch of redis.scanIterator({ MATCH: match, COUNT: 100 })) {
    const list = Array.isArray(batch) ? batch : [batch];
    if (list.length) yield list;
  }
}

/** Namespaced JSON cache with TTL, used for Baileys credentials/session caches. */
export class RedisCacheStore {
  private readonly redis: RedisClient;
  private readonly prefix: string;
  private readonly ttlSec: number;

  constructor(redis: RedisClient, prefix: string, ttlSec: number) {
    this.redis = redis;
    this.prefix = prefix;
    this.ttlSec = ttlSec;
  }

  private key(key: string): string {
    return `${this.prefix}:${key}`;
  }

  private setArgs(key: string, value: unknown): [string, string, { EX: number }] {
    return [this.key(key), encode(value), { EX: this.ttlSec }];
  }

  async get<T>(key: string): Promise<T | undefined> {
    return decode<T>(await this.redis.get(this.key(key)));
  }

  async set<T>(key: string, value: T): Promise<void> {
    const [k, payload, opts] = this.setArgs(key, value);
    await this.redis.set(k, payload, opts);
  }

  async del(key: string): Promise<void> {
    await this.redis.del(this.key(key));
  }

  /** Deletes only keys under `${prefix}:`, via SCAN + DEL. */
  async flushAll(): Promise<void> {
    for await (const keys of scanKeys(this.redis, `${this.prefix}:*`)) {
      await this.redis.del(keys);
    }
  }

  async mget<T>(keys: string[]): Promise<Record<string, T | undefined>> {
    const out: Record<string, T | undefined> = {};
    if (keys.length === 0) return out;
    const values = await this.redis.mGet(keys.map((k) => this.key(k)));
    keys.forEach((k, i) => {
      out[k] = decode<T>(values[i]);
    });
    return out;
  }

  async mset<T>(entries: { key: string; value: T }[]): Promise<void> {
    for (const e of entries) {
      await this.set(e.key, e.value);
    }
  }

  async mdel(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.redis.del(keys.map((k) => this.key(k)));
  }
}

/** Group metadata cache keyed per session; get/set are drop-in for Baileys' cachedGroupMetadata. */
export class GroupMetadataCache {
  private readonly redis: RedisClient;
  private readonly sessionId: string;
  private readonly ttlSec: number;
  private hitCount = 0;
  private missCount = 0;

  constructor(redis: RedisClient, sessionId: string, ttlSec = 300) {
    this.redis = redis;
    this.sessionId = sessionId;
    this.ttlSec = ttlSec;
  }

  private key(jid: string): string {
    return `wa:gmeta:${this.sessionId}:${jid}`;
  }

  get hits(): number {
    return this.hitCount;
  }

  get misses(): number {
    return this.missCount;
  }

  async get(jid: string): Promise<GroupMetadata | undefined> {
    const meta = decode<GroupMetadata>(await this.redis.get(this.key(jid)));
    if (meta === undefined) this.missCount += 1;
    else this.hitCount += 1;
    return meta;
  }

  async set(meta: GroupMetadata): Promise<void> {
    await this.redis.set(this.key(meta.id), encode(meta), { EX: this.ttlSec });
  }

  async setMany(list: GroupMetadata[]): Promise<void> {
    for (const meta of list) {
      await this.set(meta);
    }
  }

  async del(jid: string): Promise<void> {
    await this.redis.del(this.key(jid));
  }
}
