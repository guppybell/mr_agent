// Tests for the consumer registration (src/queues.ts startConsumers, as wired by src/main.ts
// startWorkers): ONE BullMQ Worker per queue in QUEUES - the claim-loop side jobs draft and notify plus
// the four wave-2 handlers (export-import, library-parse, meta-webhook, promise-due) - and a close() that
// closes all six. A fake Worker constructor stands in for BullMQ, so no Redis is needed; the fake Worker
// also closes any connection its options carry (a plain { url } object opens one on construction).
// Ids only: nothing here prints message text, phone numbers or tokens.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { QUEUES } from '@mr-agent/shared';
import type { Pool } from 'pg';
import { createTestDb, type TestDb } from '../../../packages/db/test/helpers';
import { localMaskVault } from '../../../packages/importer/src/index';
import type { RawStore } from '../../../packages/importer/src/index';
import { memoryDocStore } from '@mr-agent/library';
import type { DocStore } from '@mr-agent/library';
import { startConsumers } from '../src/queues';
import type { LibraryParseDeps } from '../src/consumers/library-parse';
import type { ExportImportDeps } from '../src/consumers/export-import';
import type { MetaWebhookDeps } from '../src/consumers/meta-webhook';
import type { PromiseDueDeps } from '../src/consumers/promise-due';
import type { WorkerCtor } from '../src/queues';
import { readEnv, startJobConsumers, startWorkers } from '../src/main';

/** Every queue of the contract: all six must get a consumer. */
const ALL = [
  QUEUES.draft, QUEUES.notify, QUEUES.exportImport, QUEUES.libraryParse, QUEUES.metaWebhook, QUEUES.promiseDue,
];

interface FakeWorker {
  name: string;
  processor: unknown;
  opts: Record<string, unknown>;
  close: () => Promise<void>;
  closed: boolean;
}

/**
 * Fake Worker constructor: records the queue name, the processor and the options. close() closes the
 * connection object it was handed (BullMQ never closes an object it was given) once per connection.
 */
function fakeWorkers(): { factory: WorkerCtor; made: FakeWorker[]; closeConnection: ReturnType<typeof vi.fn> } {
  const made: FakeWorker[] = [];
  const closedConnections = new WeakSet<object>();
  const closeConnection = vi.fn(async () => {});
  const factory = ((name: string, processor: unknown, opts: Record<string, unknown>) => {
    const w: FakeWorker = {
      name, processor, opts, closed: false,
      close: async () => {
        if (w.closed) return;
        w.closed = true;
        const c = opts.connection;
        if (c && typeof c === 'object' && !closedConnections.has(c)) {
          closedConnections.add(c);
          await closeConnection();
        }
      },
    };
    made.push(w);
    return w;
  }) as unknown as WorkerCtor;
  return { factory, made, closeConnection };
}

/** Fake producer: no Redis; records what is closed. */
const queueLike = (closed: string[]): { add: () => Promise<string>; close: () => Promise<void> } => ({
  add: async () => 'ok',
  close: async () => { closed.push('producer'); },
});

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);
afterAll(async () => { await db?.drop(); }, 120_000);

/** The connection string of the app_user pool. */
const appUrl = (): string => (db.app as unknown as { options: { connectionString: string } }).options.connectionString;

/** The base env for the test database; Redis is only needed when a real BullMQ producer is built. */
function baseEnv(): NodeJS.ProcessEnv {
  return {
    APP_DATABASE_URL: appUrl(),
    DIRECT_DATABASE_URL: appUrl(),
    REDIS_URL: 'redis://localhost:6379',
    BRAIN_URL: 'http://localhost:4100',
    INTERNAL_TOKEN: 'test',
  };
}

/** Deps of the four wave-2 consumers for startConsumers tests: fakes, no S3 / vault / doc parser. */
function wave2Deps(): {
  exportImport: Omit<ExportImportDeps, 'pool'>;
  libraryParse: Omit<LibraryParseDeps, 'pool'>;
  metaWebhook: Omit<MetaWebhookDeps, 'pool'>;
  promiseDue: Omit<PromiseDueDeps, 'pool'>;
} {
  const raw: RawStore = { put: async () => {}, get: async () => null, delete: async () => {} };
  const vault = localMaskVault('ab'.repeat(32));
  const store: DocStore = memoryDocStore();
  return {
    exportImport: { raw, vault, agentNames: [] },
    libraryParse: { store },
    metaWebhook: {},
    promiseDue: {},
  };
}

describe('startConsumers', () => {
  it('starts exactly one Worker per queue, with the shared options and job defaults', () => {
    const fake = fakeWorkers();
    const workers = startConsumers({
      pool: db.app,
      brainUrl: 'http://localhost:4100',
      internalToken: 'test',
      send: async () => 'sent',
      connection: { host: '127.0.0.1', port: 6379 },
      concurrency: 2,
      ...wave2Deps(),
      workerFactory: fake.factory,
    });
    expect(workers).toHaveLength(ALL.length);
    expect(fake.made.map(w => w.name).sort()).toEqual([...ALL].sort());
    for (const w of fake.made) {
      // Same options as the draft/notify consumers: the connection, the concurrency, 5 attempts.
      expect(w.opts.connection).toEqual({ host: '127.0.0.1', port: 6379 });
      expect(w.opts.concurrency).toBe(2);
      expect(w.opts.attempts).toBe(5);
      expect(w.opts.backoff).toMatchObject({ type: 'exponential', delay: 2000 });
      expect(typeof w.processor).toBe('function');
    }
  });

  it('close() of every worker closes the plain-object connection (one shared Redis connection)', async () => {
    const fake = fakeWorkers();
    const workers = startConsumers({
      pool: db.app,
      brainUrl: 'http://localhost:4100',
      internalToken: 'test',
      send: async () => 'sent',
      connection: { host: '127.0.0.1', port: 6379 },      // BullMQ would open its own connection here
      ...wave2Deps(),
      workerFactory: fake.factory,
    });
    // startWorkers awaits close() on every worker: each fake closes the one object it was handed once.
    const closing = workers.map(w => w.close());
    await Promise.all(closing);
    expect(fake.made.every(w => w.closed)).toBe(true);
    expect(fake.closeConnection).toHaveBeenCalledTimes(1);
  });
});

describe('startWorkers', () => {
  it('registers all six consumers and close() closes all six (fake producers and workers, no Redis)', async () => {
    const fake = fakeWorkers();
    const closed: string[] = [];
    const producer = queueLike(closed);
    const env = readEnv(baseEnv());
    const deps = {
      pool: null as unknown as Pool, brainUrl: env.BRAIN_URL, internalToken: env.INTERNAL_TOKEN,
      send: async () => 'sent' as const, connection: { url: env.REDIS_URL }, workerFactory: fake.factory,
    };
    // The four job-queue consumers start with their env-built deps, as the process entry does; the fake
    // Worker factory keeps Redis out (the draft/notify pair also uses it through the same deps).
    const jobConsumers = startJobConsumers(env, deps, producer);
    const running = await startWorkers(env, { enqueue: async () => {} }, {
      factory: () => producer, side: () => producer, workerFactory: fake.factory,
    }, jobConsumers);
    try {
      const names = new Set(fake.made.map(w => w.name));
      expect([...names].sort()).toEqual([...ALL].sort());
    } finally {
      await running.close();
      await running.close();                                 // idempotent: nothing closes twice
    }
    // close() closes every started consumer: the draft/notify pair plus the four job consumers.
    expect(fake.made).toHaveLength(ALL.length);
    for (const w of fake.made) expect(w.closed).toBe(true);
    // The claim-loop producers (draft, notify, and the media producer the claim loop asks for) are
    // closed with the running workers.
    expect(closed.length).toBeGreaterThan(0);
  }, 60_000);
});
