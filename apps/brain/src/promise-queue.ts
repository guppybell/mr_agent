// The brain's promise-due queue (plan 8.2 step 7): brain -> workers, a reminder when a promise
// is due. CONTRACT (packages/shared/src/queues.ts): queue QUEUES.promiseDue, job id
// promise-<promiseId> so a retry can never create a second job, JOB_DEFAULTS for the rest, and a
// Redis connection with enableOfflineQueue: false -- so we wait until the connection is ready
// before the first add instead of silently buffering adds while offline.
//
// Ids only in logs: never message text, phone numbers or tokens (CONTRACTS 1.7).

import { Queue } from 'bullmq';
import { createClient, type RedisClientOptions } from 'redis';
import { QUEUES, JOB_DEFAULTS, type PromiseJob } from '@mr-agent/shared';

export interface PromiseQueue {
  /** Schedules the promise-due job for `delayMs` from now (clamped to >= 0). */
  enqueuePromiseDue(job: PromiseJob, delayMs: number): Promise<void>;
  /** Closes the Redis connection. */
  close(): Promise<void>;
}

export interface PromiseQueueOpts {
  /** Prefix for all queue keys (BullMQ default is `bull`). */
  prefix?: string;
}

export async function createPromiseQueue(redisUrl: string, opts?: PromiseQueueOpts): Promise<PromiseQueue> {
  // One connection per queue. enableOfflineQueue: false: with ioredis this makes adds fail
  // while offline (no silent buffering); with node-redis the equivalent guarantee comes from
  // the offline queue being disabled by default plus the ready wait below, and there is no
  // reconnect loop, so an unreachable Redis fails this call.
  const client = createClient({
    url: redisUrl,
    socket: { reconnectStrategy: false },
    disableOfflineQueue: true,
  } satisfies RedisClientOptions);
  await client.connect();
  try {
    const queue = new Queue<PromiseJob>(QUEUES.promiseDue, {
      ...(opts?.prefix ? { prefix: opts.prefix } : {}),
      connection: client,
    });
    // BullMQ waits for the connection on construction; be explicit: the first add comes after ready.
    await queue.waitUntilReady();
    return {
      async enqueuePromiseDue(job: PromiseJob, delayMs: number): Promise<void> {
        // A reminder is never before now.
        const delay = Math.max(0, delayMs);
        await queue.add(QUEUES.promiseDue, { accountId: job.accountId, promiseId: job.promiseId }, {
          ...JOB_DEFAULTS,
          jobId: `promise-${job.promiseId}`, // deterministic id: a retry re-adds nothing (queues.ts contract)
          delay,
        });
      },
      async close(): Promise<void> {
        // BullMQ only closes clients it created itself; this one is ours.
        await queue.close().catch(() => undefined);
        await client.quit();
      },
    };
  } catch (err) {
    await client.quit().catch(() => undefined);
    throw err;
  }
}
