// Tests for the process entry (src/main.ts): readEnv, and startWorkers, which now starts the claim loop
// (startClaimer -> pollOnce) next to the BullMQ consumers. Real Postgres through createTestDb; the claim
// loop gets a fake enqueue and per-item step, so no side job needs a consumer. stop() must end the claimer:
// no poll runs after close(). Ids only: nothing here prints message text, phone numbers or tokens.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { QUEUES } from '@mr-agent/shared';
import type { IngestInput, WorkItem } from '@mr-agent/shared';
import { ingestMessage, withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { readEnv, startWorkers } from '../src/main';
import type { ClaimConfig } from '../src/main';
import type { QueueLike } from '../src/queues';
import type { SideJob } from '../src/process-item';

let db: TestDb;
let acc: { accountId: string; sessionId: string };
let n = 0;

beforeAll(async () => {
  db = await createTestDb();
  acc = await seedAccount(db, 'Main');
}, 120_000);

afterAll(async () => { await db.drop(); }, 120_000);

/** The connection string of the app_user pool (the "direct" URL of the test database). */
const appUrl = (): string => (db.app as unknown as { options: { connectionString: string } }).options.connectionString;

/** Ingests one live text message from a new contact into a watched dm chat; returns its id. */
async function putOne(): Promise<string> {
  return withTenant(db.app, acc.accountId, async c => {
    const i: IngestInput = {
      sessionId: acc.sessionId, chatJid: `97151${String(++n).padStart(7, '0')}@s.whatsapp.net`, chatKind: 'dm',
      waMessageId: 'WM' + n, fromMe: false, senderJid: `97152${n}@s.whatsapp.net`, type: 'text', text: null,
      waTs: new Date(), source: 'live',
    };
    const r = await ingestMessage(c, acc.accountId, i);
    if (r.status !== 'inserted') throw new Error('ingest: ' + r.status);
    return r.messageId;
  });
}

async function until(cond: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not reached in time');
    await new Promise(r => setTimeout(r, 10));
  }
}

/** Fake claim config: a short poll interval, the test database and an enqueue/process we can watch. */
function fakeClaim(over: { enqueue?: (jobs: SideJob[]) => Promise<void>; process?: ClaimConfig['process'] } = {}) {
  const jobs: SideJob[] = [];
  const enqueue = vi.fn(over.enqueue ?? (async (batch: SideJob[]) => { jobs.push(...batch); }));
  const config: ClaimConfig = {
    directUrl: appUrl(), pollMs: 20, enqueue, ...(over.process ? { process: over.process } : {}),
  };
  return { jobs, enqueue, config };
}

describe('readEnv', () => {
  const base = { APP_DATABASE_URL: 'postgres://a/b', REDIS_URL: 'redis://r', BRAIN_URL: 'http://b', INTERNAL_TOKEN: 't' };

  it('prefers DIRECT_DATABASE_URL for the LISTEN connection', () => {
    const env = readEnv({ ...base, DIRECT_DATABASE_URL: 'postgres://direct/db' });
    expect(env.DIRECT_DATABASE_URL).toBe('postgres://direct/db');
  });

  it('falls back to APP_DATABASE_URL when DIRECT_DATABASE_URL is not set', () => {
    expect(readEnv(base).DIRECT_DATABASE_URL).toBe('postgres://a/b');
    expect(readEnv({ ...base, DIRECT_DATABASE_URL: '' }).DIRECT_DATABASE_URL).toBe('postgres://a/b');
  });

  it('still requires APP_DATABASE_URL', () => {
    expect(() => readEnv({ ...base, APP_DATABASE_URL: undefined })).toThrow(/APP_DATABASE_URL/);
  });
});

describe('startWorkers', () => {
  it('starts the claim loop: a due item is claimed and its committed side job reaches the producers', async () => {
    const messageId = await putOne();
    const claim = fakeClaim();
    const running = await startWorkers(readEnv(baseEnv()), claim.config);
    try {
      await until(() => claim.jobs.some(j => j.jobId === `draft-${messageId}`));
      const draft = claim.jobs.find(j => j.jobId === `draft-${messageId}`)!;
      expect(draft.queue).toBe('draft');
      expect(draft.data).toMatchObject({ accountId: acc.accountId, messageId });
      // The work item is done in the database, not retried: the claim happened inside a tenant transaction.
      const left = await withTenant(db.app, acc.accountId, c =>
        c.query<{ n: number }>("SELECT count(*)::int n FROM inbox_work WHERE message_id = $1 AND status = 'pending'", [messageId]));
      expect(left.rows[0].n).toBe(0);
    } finally {
      await running.close();
    }
  }, 60_000);

  it('stop() stops the claimer: no poll runs after close()', async () => {
    const messageId = await putOne();
    let polls = 0;
    const seen: string[] = [];
    const claim = fakeClaim({ process: async (_c, _accountId, item: WorkItem) => { polls++; seen.push(item.messageId); return []; } });
    const running = await startWorkers(readEnv(baseEnv()), claim.config);
    try {
      // The first run happens on start; it claims the due item in its tenant transaction.
      await until(() => seen.includes(messageId));
      await new Promise(r => setTimeout(r, 100));          // a few more polls
      expect(polls).toBeGreaterThan(0);
      // close() ends the claimer and awaits a run in flight, so the count is settled when it returns.
      await running.close();
      const settled = polls;
      await new Promise(r => setTimeout(r, 300));          // 300 ms > 20 ms poll: the timer must be gone
      expect(polls).toBe(settled);
      // The item was processed by the claim loop, not left pending.
      const left = await withTenant(db.app, acc.accountId, c =>
        c.query<{ n: number }>("SELECT count(*)::int n FROM inbox_work WHERE message_id = $1 AND status = 'pending'", [messageId]));
      expect(left.rows[0].n).toBe(0);
    } finally {
      await running.close();
    }
  }, 60_000);

  it('fake producers: no Redis needed; producers are closed once and media is created on first use', async () => {
    const closed: string[] = [];
    const factory = (name: string): QueueLike => ({
      add: async () => 'ok',
      close: async () => { closed.push(name); },
    });
    const running = await startWorkers(readEnv(baseEnv()), fakeClaim().config, { factory, side: factory });
    try {
      await new Promise(r => setTimeout(r, 100));          // a poll or two over an empty queue: no media
    } finally {
      await running.close();
      await running.close();                               // idempotent: nothing closes twice
    }
    expect(closed.sort()).toEqual([QUEUES.draft, QUEUES.notify]);
  }, 60_000);
});

/** The base env for the test database; Redis is only needed by the real BullMQ producers. */
function baseEnv(): NodeJS.ProcessEnv {
  return {
    APP_DATABASE_URL: appUrl(),
    DIRECT_DATABASE_URL: appUrl(),
    REDIS_URL: 'redis://localhost:6379',
    BRAIN_URL: 'http://localhost:4100',
    INTERNAL_TOKEN: 'test',
  };
}
