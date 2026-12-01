// Promise-due side-job consumer (BACKEND-REMAINING wave 2 job 2.1; queue 'promise-due':
// brain -> workers, packages/shared/src/queues.ts). The brain inserts a `promises` row with every
// holding reply and schedules this job for the promise's due_at (apps/brain/src/draft.ts after the
// database commit); the jobId is deterministic (promise-<promiseId>), so a retry never creates a
// second job. This consumer is registered in main.ts by another job - do NOT wire it here.
//
// What one job does (promises table: packages/db/migrations/300_brain.sql):
//   1. loads the promise inside withTenant (RLS; ids only - the `what` text is never read out);
//   2. a resolved promise is done: nothing is notified and nothing changes;
//   3. a still-unresolved promise is marked reminded AND the agent's notify side job is produced
//      (kind 'promise', the NotifyJob shape in packages/shared/src/queues.ts), for the caller to
//      enqueue only after this transaction has committed (plan 8.2 step 7).
//
// The reminder is the promise's last automated step, and 300_brain.sql has no separate reminder
// column, so `resolved_at` doubles as the reminder marker: the marking UPDATE only lands while
// resolved_at is still NULL, so a redelivered job (BullMQ at-least-once, a worker crash mid-job)
// finds the row resolved and notifies nothing a second time. Two concurrent deliveries race on the
// row lock and the loser's UPDATE matches no row, so it also returns without a job.
//
// Never logs anything (CONTRACTS rule 7): the result carries ids and a status only - never the
// promise text, phone numbers or tokens.
import type { Pool } from 'pg';
import { QUEUES } from '@mr-agent/shared';
import type { PromiseJob } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import type { SideJob } from '../process-item';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PromiseDueDeps {
  /** app_user pool: every query runs through withTenant (RLS). */
  pool: Pool;
  /** Clock for the reminder mark; defaults to the wall clock. */
  now?: () => Date;
}

export type PromiseDueStatus =
  | 'notified'   // the promise was marked and the agent's notify side job came back
  | 'resolved'   // already marked (earlier delivery or the agent's own resolution): nothing to do
  | 'missing';   // no such promise in this account (unknown id, or another tenant's: RLS)

export interface PromiseDueResult {
  promiseId: string;
  status: PromiseDueStatus;
  /** The notify side job; present only when status is 'notified'. Enqueue AFTER the commit. */
  job?: SideJob;
}

/**
 * The agent's notify job for one due promise (NotifyJob in packages/shared/src/queues.ts): kind
 * 'promise', refId = the promise id, deterministic id notify-<kind>-<refId> so a retry re-adds
 * nothing. No userId: every device of the account is woken (the agent's own phone and screens).
 */
export function promiseNotifyJob(accountId: string, promiseId: string): SideJob {
  return {
    queue: QUEUES.notify,
    data: { accountId, kind: 'promise', refId: promiseId },
    jobId: `notify-promise-${promiseId}`,
  };
}

/** Handles one promise-due job: mark the reminder, hand back the notify side job. Ids only. */
export async function handlePromiseDue(job: PromiseJob, deps: PromiseDueDeps): Promise<PromiseDueResult> {
  // Job data from Redis is untrusted: both ids must be uuids before they reach the database
  // (same rule as parseDraftJob / parseNotifyJob in src/queues.ts).
  if (!job || !isUuid(job.accountId) || !isUuid(job.promiseId)) throw new Error('invalid_job_data: promise');
  const now = deps.now ? deps.now() : new Date();

  return withTenant(deps.pool, job.accountId, async db => {
    // 1. The promise of this account only (RLS hides every other tenant's rows). Its text stays
    //    in the database; nothing of it is read out.
    const row = await db.query<{ id: string }>(
      'SELECT id FROM promises WHERE id = $1::uuid',
      [job.promiseId],
    );
    if (row.rowCount === 0) return { promiseId: job.promiseId, status: 'missing' };

    // 2. Mark the reminder, atomically: the UPDATE wins only against a still-unresolved row, so a
    //    redelivery (or a concurrent twin) never notifies twice.
    const marked = await db.query<{ id: string }>(
      'UPDATE promises SET resolved_at = $2 WHERE id = $1 AND resolved_at IS NULL RETURNING id',
      [job.promiseId, now],
    );
    if (marked.rowCount === 0) return { promiseId: job.promiseId, status: 'resolved' };

    // 3. The side job for the caller to enqueue once this transaction has committed (8.2 step 7).
    return { promiseId: job.promiseId, status: 'notified', job: promiseNotifyJob(job.accountId, job.promiseId) };
  });
}

function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}
