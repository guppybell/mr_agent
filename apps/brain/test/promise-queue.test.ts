// Tests for the promise-due queue (apps/brain/src/promise-queue.ts): real local Redis
// (redis://localhost:6379) with a random prefix per test, cleaned up afterwards. Covers the
// contract in packages/shared/src/queues.ts: queue name, job name, payload, delay, deterministic
// id dedupe (a retry must not create a second job), and failing clearly when Redis is unreachable.
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { createClient } from 'redis';
import { QUEUES, type PromiseJob } from '@mr-agent/shared';
import { createPromiseQueue } from '../src/promise-queue';

const REDIS_URL = 'redis://localhost:6379';

const job = (): PromiseJob => ({ accountId: randomUUID(), promiseId: randomUUID() });

// A fresh prefix per test: counts and ids never leak between cases.
const prefix = (): string => `promise-queue-test-${randomUUID()}`;

// A probe queue with the same prefix: read back what enqueuePromiseDue stored.
const withProbe = async <T>(p: string, fn: (probe: Queue) => Promise<T>): Promise<T> => {
  const client = createClient({ url: REDIS_URL });
  await client.connect();
  const probe = new Queue(QUEUES.promiseDue, { prefix: p, connection: client });
  await probe.waitUntilReady();
  try {
    return await fn(probe);
  } finally {
    // Clean up: remove everything under the random prefix, then close.
    await probe.obliterate({ force: true }).catch(() => undefined);
    await probe.close().catch(() => undefined);
    await client.quit().catch(() => undefined);
  }
};

// Test bodies run inside withProbe so they can inspect the stored jobs.
const withQueue = async <T>(p: string, fn: (q: Awaited<ReturnType<typeof createPromiseQueue>>, probe: Queue) => Promise<T>): Promise<T> =>
  withProbe(p, async (probe) => {
    const q = await createPromiseQueue(REDIS_URL, { prefix: p });
    try {
      return await fn(q, probe);
    } finally {
      await q.close();
    }
  });

describe('createPromiseQueue', () => {
  it('enqueues with the contract job name, payload and delay', () =>
    withQueue(prefix(), async (q, probe) => {
      const j = job();
      await q.enqueuePromiseDue(j, 50_000);
      const stored = await probe.getJob(`promise-${j.promiseId}`);
      expect(stored).toBeTruthy();
      expect(stored!.name).toBe(QUEUES.promiseDue); // job name
      expect(stored!.data).toEqual({ accountId: j.accountId, promiseId: j.promiseId }); // payload
      expect(stored!.delay).toBe(50_000); // delay
      expect(await stored!.getState()).toBe('delayed');
    }));

  it('clamps a negative delay to 0', () =>
    withQueue(prefix(), async (q, probe) => {
      const j = job();
      await q.enqueuePromiseDue(j, -5_000);
      const stored = await probe.getJob(`promise-${j.promiseId}`);
      expect(stored).toBeTruthy();
      expect(stored!.delay).toBe(0);
    }));

  it('never creates a second job for the same promise (retry dedupe)', () =>
    withQueue(prefix(), async (q, probe) => {
      const j = job();
      await q.enqueuePromiseDue(j, 60_000);
      await q.enqueuePromiseDue(j, 60_000); // a retry of the same enqueue
      const count = await probe.getJobCountByTypes('delayed', 'waiting', 'completed', 'failed', 'active', 'prioritized');
      expect(count).toBe(1);
      const stored = await probe.getJob(`promise-${j.promiseId}`);
      expect(stored).toBeTruthy();
      expect(stored!.data.promiseId).toBe(j.promiseId);
    }));

  it('rejects when Redis is unreachable', async () => {
    // Nothing listens on this port; connect must fail instead of queueing offline.
    await expect(createPromiseQueue('redis://localhost:6390', { prefix: prefix() }))
      .rejects.toThrow();
  });
});

