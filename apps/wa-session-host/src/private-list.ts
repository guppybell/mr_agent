// The privacy gate's list of Private chats (plan 8.2 step 1, 11). Backed by chats.privacy in Postgres,
// cached in Redis per session so the event handler can decide before it reads, parses, logs or stores a
// message. Fail closed: the first answer for a session is always read from Postgres; when that fails the
// error propagates and the message is dropped, never stored. A chat is private when its privacy is
// 'private' (its person's other id, the alt, counts too); an unknown chat is not private.
// A cache entry carries no content: chat ids and flags only.
// Callers pass a PoolClient already inside withTenant(pool, accountId) (RLS applies).
import type { PoolClient } from 'pg';
import type { createClient } from 'redis';

export type RedisClient = ReturnType<typeof createClient>;

/** One stored chat of the session, as the Redis list holds it. */
export interface PrivateChatEntry {
  jid: string;
  kind: 'dm' | 'group';
  private: boolean;
}

interface Cached { have: boolean; list: PrivateChatEntry[] }

export const PRIVATE_LIST_TTL_SEC = 60;

/** Live instances per session in this process, so an invalidation reaches every one of them. */
const instances = new Map<string, Set<PrivateChatList>>();

/** Separator between the instance prefix (tests) and the production key. */
const SEP = ':';

export class PrivateChatList {
  readonly redis: RedisClient;
  readonly sessionId: string;
  readonly ttlSec: number;
  /** Instance key for the Redis entry ('' in production, a unique string in tests). */
  readonly prefix: string;

  /** This process's answer for the session; only ever built from Postgres. */
  #local: Cached | null = null;

  constructor(redis: RedisClient, sessionId: string, ttlSec: number = PRIVATE_LIST_TTL_SEC, prefix = '') {
    this.redis = redis;
    this.sessionId = sessionId;
    this.ttlSec = ttlSec;
    this.prefix = prefix;
    let set = instances.get(sessionId);
    if (!set) { set = new Set(); instances.set(sessionId, set); }
    set.add(this);
  }

  /** True when the session's list has been read already (Redis or Postgres) in this process. */
  get loaded(): boolean {
    return this.#local !== null;
  }

  get key(): string {
    return PrivateChatList.keyFor(this.sessionId, this.prefix);
  }

  /** The Redis key of one session's list; the prefix (empty in production) isolates test runs. */
  static keyFor(sessionId: string, prefix = ''): string {
    return (prefix ? prefix + SEP : '') + 'wa:private' + SEP + sessionId;
  }

  /**
   * Re-reads the whole list from Postgres and replaces the Redis entry. Returns the entries.
   */
  async refresh(db: PoolClient): Promise<PrivateChatEntry[]> {
    const r = await db.query<{ jid: string; kind: 'dm' | 'group'; privacy: string }>(
      'SELECT jid, kind, privacy FROM chats WHERE session_id = $1',
      [this.sessionId]);
    const list = r.rows.map(x => ({ jid: x.jid, kind: x.kind, private: x.privacy === 'private' }));
    await this.#write(list);
    return list;
  }

  /** Drops the Redis entry for this session (and this process's copy), so the next check re-reads from
   *  Postgres. Whoever changes chats.privacy (API, picker, agent) must call this. */
  async invalidate(): Promise<void> {
    PrivateChatList.invalidateInProcess(this.sessionId);
    await this.redis.del(this.key);
  }

  /** Invalidates the session's list from anywhere holding only a Redis client (e.g. the API). */
  static async invalidateIn(redis: RedisClient, sessionId: string, prefix = ''): Promise<void> {
    PrivateChatList.invalidateInProcess(sessionId);
    await redis.del(PrivateChatList.keyFor(sessionId, prefix));
  }

  /** Every instance of this process forgets its copy of the session's list. */
  static invalidateInProcess(sessionId: string): void {
    for (const list of instances.get(sessionId) ?? []) list.#clear();
  }

  #clear(): void {
    this.#local = null;
  }

  async #write(list: PrivateChatEntry[]): Promise<void> {
    const payload: Cached = { have: true, list };
    this.#local = payload;
    await this.redis.set(this.key, JSON.stringify(payload), { EX: this.ttlSec });
  }

  async #load(db: PoolClient): Promise<PrivateChatEntry[]> {
    if (this.#local) return this.#local.list;
    const raw = await this.redis.get(this.key);
    if (raw !== null) {
      try {
        const cached = JSON.parse(raw) as Cached;
        if (cached && cached.have === true && Array.isArray(cached.list)) {
          this.#local = cached;
          return cached.list;
        }
      } catch {
        // Corrupt entry: fall through to Postgres.
      }
    }
    return await this.refresh(db);
  }

  /**
   * Decides the chat's privacy. A chat already stored under `jid` uses its own flag; a chat not stored
   * yet is private when `altJid` (the person's other id) has a stored private chat.
   */
  async isPrivate(db: PoolClient, jid: string, altJid?: string | null): Promise<boolean> {
    const list = await this.#load(db);
    const own = list.find(e => e.jid === jid);
    if (own) return own.private;
    if (altJid && altJid !== jid) {
      const alt = list.find(e => e.jid === altJid);
      if (alt) return alt.private;
    }
    return false;
  }

  /** The whole list (e.g. for the privacy picker's chat names). */
  async entries(db: PoolClient): Promise<PrivateChatEntry[]> {
    return await this.#load(db);
  }
}
