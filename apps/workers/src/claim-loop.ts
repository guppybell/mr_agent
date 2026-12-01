// Workers claim loop, one poll (plan 8.2 steps 6-9). Serves every tenant but still goes through RLS:
// accounts_with_due_work() names the accounts with due work (ids only, SECURITY DEFINER), then each
// account's claim and processing runs inside its own withTenant transaction.
// - claimNext hands out the lowest pending seq of each chat, so a chat is processed in order (10);
// - one bad item never blocks its chat: failWork retries with backoff and dead-letters at 5 (8.2 step 8),
//   and the failed row leaves the queue until that attempt is due again (see recordFailure);
// - side jobs are only handed to enqueue AFTER that account's transaction committed (8.2 step 7);
// - back-pressure (8.2 step 9): skipDrafts while the account has more than 500 pending rows or a pending
//   row waiting longer than 10 s, so drafts pause while the backlog is caught up.
// Never logs anything (CONTRACTS rule 7): results are counts only.
import type { Pool, PoolClient } from 'pg';
import { withTenant, claimNext, completeWork, failWork, backlogStats } from '@mr-agent/db';
import type { WorkItem } from '@mr-agent/shared';
import { processItem } from './process-item';
import type { SideJob } from './process-item';
import { BACKLOG_MAX_AGE_MS, BACKLOG_MAX_PENDING } from './back-pressure';

export { BACKLOG_MAX_AGE_MS, BACKLOG_MAX_PENDING } from './back-pressure';

export interface PollDeps {
  pool: Pool;
  /** Clock for due work, retry backoff and backlog age; defaults to the wall clock. */
  now?: () => Date;
  /** Claimed items per account per poll. */
  limit?: number;
  /** Side jobs of committed transactions; called only after COMMIT. */
  enqueue: (jobs: SideJob[]) => Promise<void>;
  /** The per-item step; processItem by default, injectable so a test can make one item fail. */
  process?: typeof processItem;
}

/**
 * The accounts that have due work: ids only, no tenant context needed (8.2). The SQL body of
 * accounts_with_due_work is inlined by PostgreSQL, so its account_id column collides with inbox_work's
 * own account_id and a bare reference compares the column with itself (always empty). The nested
 * sub-select pins the function result down to a single plain column first.
 */
async function dueAccounts(pool: Pool, now: Date): Promise<string[]> {
  const r = await pool.query<{ account_id: string }>(
    'SELECT t.account_id::uuid FROM (SELECT * FROM accounts_with_due_work($1)) AS t(account_id)',
    [now],
  );
  return r.rows.map(row => row.account_id);
}

/**
 * Records a failed attempt. failWork writes the retry (backoff) or, at MAX_WORK_ATTEMPTS, the dead
 * letter and deletes the row; in both cases the row then leaves the queue. It must not stay pending:
 * claimNext only hands out a chat's lowest pending seq, so a failed head that is not due yet would
 * block the whole chat (plan 8.2 step 8: "the chat continues").
 */
async function recordFailure(db: PoolClient, item: WorkItem, err: unknown, now: Date): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  await db.query('SAVEPOINT failure');
  try {
    await failWork(db, item.messageId, message, now);
    await db.query('RELEASE SAVEPOINT failure');
  } catch {
    // failWork itself failed: the row keeps its previous attempts and stays queued for the next poll.
    await db.query('ROLLBACK TO SAVEPOINT failure');
    await db.query('RELEASE SAVEPOINT failure');
  }
}

/**
 * Processes one claimed item inside the account's transaction. Each item gets its own SAVEPOINT, so a
 * failure undoes only that item and the next item continues. The transaction never throws for an item.
 */
async function runItem(
  db: PoolClient,
  accountId: string,
  item: WorkItem,
  opts: { skipDrafts: boolean; now: Date; process: typeof processItem },
): Promise<SideJob[]> {
  await db.query('SAVEPOINT item');
  try {
    const jobs = await opts.process(db, accountId, item, { skipDrafts: opts.skipDrafts, now: opts.now });
    await completeWork(db, item.messageId);
    await db.query('RELEASE SAVEPOINT item');
    return jobs;
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT item');
    await recordFailure(db, item, err, opts.now);
    return [];
  }
}

/** Result of one account's committed transaction: how many items it claimed and their side jobs. */
interface AccountRun { claimed: number; jobs: SideJob[] }

/** Claims and processes this account's due work in one tenant transaction. */
async function processAccount(
  pool: Pool,
  accountId: string,
  now: Date,
  limit: number,
  process: typeof processItem,
): Promise<AccountRun> {
  return withTenant(pool, accountId, async db => {
    // Back-pressure (8.2 step 9): pause drafting while the account is catching up.
    const backlog = await backlogStats(db, now);
    const skipDrafts = backlog.pending > BACKLOG_MAX_PENDING || backlog.oldestAgeMs > BACKLOG_MAX_AGE_MS;
    const items = await claimNext(db, limit, now);
    const jobs: SideJob[] = [];
    // Sequential on purpose: items of one chat are processed in seq order (plan 8.2, 10).
    for (const item of items) jobs.push(...await runItem(db, accountId, item, { skipDrafts, now, process }));
    return { claimed: items.length, jobs };
  });
}

/**
 * One poll of the claim loop: every account with due work is claimed and processed in its own tenant
 * transaction; afterwards the collected side jobs go to enqueue, account by account, only once that
 * account's transaction has committed (8.2 step 7). A throwing enqueue loses nothing: the work rows are
 * already 'done' in the database, so the side job can be re-derived from the inbox on the next run.
 */
export async function pollOnce(deps: PollDeps): Promise<{ claimed: number; accounts: number }> {
  const now = deps.now ? deps.now() : new Date();
  const limit = deps.limit ?? 100;
  const process = deps.process ?? processItem;
  const accounts = await dueAccounts(deps.pool, now);
  let claimed = 0;
  for (const accountId of accounts) {
    const run = await processAccount(deps.pool, accountId, now, limit, process);
    claimed += run.claimed;
    if (run.jobs.length > 0) await deps.enqueue(run.jobs);
  }
  return { claimed, accounts: accounts.length };
}
