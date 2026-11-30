// Re-link queue (plan 4.11: code 401 loggedOut, "the agent removed the device, or WhatsApp revoked it":
// stop, mark the session needs_relink, the login's keys are deleted by the host (4.4), push "Reconnect
// WhatsApp" to the agent and pause drafts. 4.12: one agent's problem goes to THAT agent, not to us).
//
// This module only ever moves a session's state string (and a reason on its lease row); it never touches
// the login, never logs a phone number, and never sends anything itself. Every query runs through
// withTenant, so a re-link for one agent can never see another agent's session.
//
// Finding the queued sessions across tenants: `wa_sessions` is FORCE RLS and the only cross-tenant function
// the connector session owns (`wa_sessions_to_run()`) lists runnable states only, never needs_relink. So the
// queue keeps its own index of account ids in Redis (`wa:relink:accounts`), filled by markNeedsRelink and by
// the registry for every session it serves, and reads each account's rows inside withTenant.
import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';

/** One session waiting for the agent to link WhatsApp again (ids only). */
export interface RelinkItem {
  sessionId: string;
  accountId: string;
  /** When the newest lease row of the session was taken (epoch ms), null when the session has none. */
  since: number | null;
}

/** The queue index in Redis, a set of account ids. node-redis v6 needs the arguments explicit. */
export interface RelinkRedis {
  sAdd(key: string, member: string, opts?: { arguments: string[] }): Promise<unknown>;
  sRem(key: string, members: string[], opts?: { arguments: string[] }): Promise<unknown>;
  sMembers(key: string, opts?: { arguments: string[] }): Promise<string[]>;
}

export interface RelinkQueueOptions {
  /** app_user pool: RLS applies to every query. */
  pool: Pool;
  /** Redis for the account index (ids only). Without it the queue can only answer for known accounts. */
  redis?: RelinkRedis;
}

/** States the queue reports and clears; anything else is left alone. */
const RELINK_STATE = 'needs_relink';
const TARGET_STATE = 'connecting';

/** Redis set of accounts that may have a queued session: ids only, the queue's own index. */
export const RELINK_ACCOUNTS_KEY = 'wa:relink:accounts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RelinkQueue {
  private readonly pool: Pool;
  private readonly redis: RelinkRedis | null;

  constructor(opts: RelinkQueueOptions) {
    this.pool = opts.pool;
    this.redis = opts.redis ?? null;
  }

  /** Adds one account to the index (ids only). Called by the registry for every session it serves. */
  async noteAccount(accountId: string): Promise<void> {
    if (!UUID.test(accountId)) return;
    await this.redis?.sAdd(RELINK_ACCOUNTS_KEY, accountId).catch(() => undefined);
  }

  /** Every session waiting to be re-linked, across all indexed tenants, sorted by session id. */
  async list(): Promise<RelinkItem[]> {
    const items = await this.forEachAccount(async db => {
      const r = await db.query<{ id: string; account_id: string; since: Date | null }>(
        `SELECT s.id, s.account_id, max(l.acquired_at) AS since
           FROM wa_sessions s
           LEFT JOIN session_leases l ON l.session_id = s.id
          WHERE s.state = $1
          GROUP BY s.id, s.account_id`,
        [RELINK_STATE],
      );
      return r.rows.map(row => ({
        sessionId: row.id,
        accountId: row.account_id,
        since: row.since ? new Date(row.since).getTime() : null,
      }));
    });
    return items.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  }

  /**
   * The agent finished linking again: back to 'connecting' so `wa_sessions_to_run()` hands it to a host
   * (the host then takes the lease and links). Returns false when the session is not in the queue. The
   * account comes from the caller (the API knows it from the token), so RLS does the rest.
   */
  async clear(sessionId: string, accountId: string): Promise<boolean> {
    if (!UUID.test(accountId) || !UUID.test(sessionId)) return false;
    const cleared = await withTenant(this.pool, accountId, async (db: PoolClient) => {
      const r = await db.query(`UPDATE wa_sessions SET state = $2 WHERE id = $1 AND state = $3`, [
        sessionId,
        TARGET_STATE,
        RELINK_STATE,
      ]);
      return (r.rowCount ?? 0) > 0;
    });
    if (cleared) await this.forgetIfEmpty(accountId);
    return cleared;
  }

  /**
   * The host reports that the agent logged us out (401 / loggedOut): needs_relink and out of the running
   * set until the agent re-links. Idempotent. Never deletes keys here: that is the host's job (4.4).
   */
  async markNeedsRelink(sessionId: string, accountId: string, reason = 'logged_out_401'): Promise<boolean> {
    if (!UUID.test(accountId)) return false;
    const changed = await withTenant(this.pool, accountId, async (db: PoolClient) => {
      const r = await db.query(`UPDATE wa_sessions SET state = $2 WHERE id = $1 AND state <> $2`, [
        sessionId,
        RELINK_STATE,
      ]);
      // An audit breadcrumb on the current lease row; the owner column already names the host.
      await db.query(
        `UPDATE session_leases SET reason = $2
          WHERE id = (SELECT id FROM session_leases WHERE session_id = $1 ORDER BY acquired_at DESC LIMIT 1)`,
        [sessionId, reason],
      );
      return (r.rowCount ?? 0) > 0;
    });
    // Index the account (ids only) so list() has a tenant to read under RLS.
    await this.noteAccount(accountId);
    return changed;
  }

  /** Accounts the queue can read (ids only). */
  async accounts(): Promise<string[]> {
    const indexed = (await this.redis?.sMembers(RELINK_ACCOUNTS_KEY).catch(() => [] as string[])) ?? [];
    return [...new Set(indexed.filter(a => UUID.test(a)))];
  }

  /** Runs one query per account inside that account's withTenant and collects the rows (CONTRACTS 1.6). */
  private async forEachAccount<T>(fn: (db: PoolClient, accountId: string) => Promise<T[]>): Promise<T[]> {
    const out: T[] = [];
    for (const accountId of await this.accounts()) {
      out.push(...(await withTenant(this.pool, accountId, db => fn(db, accountId))));
    }
    return out;
  }

  /**
   * Sessions waiting for a re-link, or [] when the queue cannot read right now: the health API must answer
   * with what it has, never with a 500 that hides the rest of the picture (plan 4.12).
   */
  async listOrEmpty(): Promise<RelinkItem[]> {
    return this.list().catch(() => []);
  }

  /** Drops an account from the index once none of its sessions is queued any more. */
  private async forgetIfEmpty(accountId: string): Promise<void> {
    if (!this.redis) return;
    const left = await withTenant(this.pool, accountId, async (db: PoolClient) => {
      const r = await db.query<{ n: string }>(`SELECT count(*) AS n FROM wa_sessions WHERE state = $1`, [RELINK_STATE]);
      return Number(r.rows[0]?.n ?? 0);
    }).catch(() => 1);
    if (left === 0) await this.redis.sRem(RELINK_ACCOUNTS_KEY, [accountId]).catch(() => undefined);
  }
}
