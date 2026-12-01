// Tests for the claim loop's failure path and back-pressure (plan 8.2 steps 8-9), off real Redis/BullMQ
// (fake enqueue), with an injectable per-item step and an injectable clock. A throwing item is retried
// with exponential backoff (2^attempts s) and dead-lettered at the 5th attempt, after which the next item
// of the same chat runs again; process gets skipDrafts=true while the account has more than 500 pending
// rows or an oldest pending row older than 10 s. Ids only: nothing prints message text or phone numbers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IngestInput } from '@mr-agent/shared';
import { countDeadLetters, ingestMessage, withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { pollOnce } from '../src/claim-loop';
import type { PollDeps } from '../src/claim-loop';
import { BACKLOG_MAX_AGE_MS, BACKLOG_MAX_PENDING } from '../src/back-pressure';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let n = 0;
const clock = { t: 0 };                                 // the worker's clock; every poll reads it

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
}, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);

/** Ingests one live message per jid (a jid twice = two messages of one chat); returns ids in order. */
async function put(jids: string[]) {
  return withTenant(db.app, A.accountId, async c => {
    const ids: string[] = [];
    for (const jid of jids) {
      const i: IngestInput = {
        sessionId: A.sessionId, chatJid: jid, chatKind: 'dm', waMessageId: 'WA' + ++n,
        fromMe: false, senderJid: `97150${++n}@s.whatsapp.net`, type: 'text', text: null,
        waTs: new Date(), source: 'live',
      };
      const r = await ingestMessage(c, A.accountId, i);
      if (r.status !== 'inserted') throw new Error('ingest: ' + r.status);
      ids.push(r.messageId);
    }
    return ids;
  });
}

/** One poll on the test clock; records the skipDrafts each processed item received. */
async function poll(skipDrafts: boolean[], over: Partial<PollDeps> = {}) {
  return pollOnce({
    pool: db.app,
    now: () => new Date(clock.t),
    enqueue: async () => undefined,
    process: async (_c, _acc, _item, opts) => { skipDrafts.push(opts.skipDrafts); return []; },
    ...over,
  });
}

/** The inbox_work row of one message (ids and counters only), or null once it left the queue. */
const row = (id: string) => withTenant(db.app, A.accountId, async c =>
  (await c.query<{ status: string; attempts: number; next_attempt_at: Date }>(
    'SELECT status, attempts, next_attempt_at FROM inbox_work WHERE message_id = $1', [id])).rows[0] ?? null);

/** Pending rows left for A (a previous test's queue must not leak into the next). */
const pendingLeft = () => withTenant(db.app, A.accountId, async c =>
  (await c.query<{ n: number }>("SELECT count(*)::int n FROM inbox_work WHERE status = 'pending'")).rows[0].n);

describe('claim loop failures and back-pressure', () => {
  it('a throwing item retries with backoff, dead-letters at the 5th attempt, then the chat continues', async () => {
    const [bad, good] = await put(['971500000010@s.whatsapp.net', '971500000010@s.whatsapp.net']);
    const t0 = Date.now();                              // set after the ingest, so both rows are due
    clock.t = t0;
    const seen: string[] = [];
    const boom: PollDeps['process'] = async (_c, _acc, item) => {
      if (item.messageId === bad) throw new Error('boom');
      seen.push(item.messageId);                        // the next item only, never the failing one
      return [];
    };
    // Attempt 1 fails and is re-queued with a 2 s backoff (2^attempts), off the queue head until then.
    expect(await poll([], { process: boom })).toEqual({ claimed: 1, accounts: 1 });
    const after1 = await row(bad);
    expect(after1).toMatchObject({ status: 'pending', attempts: 1 });
    expect(new Date(after1!.next_attempt_at).getTime()).toBeGreaterThan(clock.t);
    // The backoff is respected: before it is due nothing is claimed and the chat keeps its order.
    clock.t = t0 + 1_000;
    expect(await poll([], { process: boom })).toEqual({ claimed: 0, accounts: 1 });
    expect(seen).toEqual([]);
    // Attempts 2-5: each retry is claimed only once the backoff of the attempt before it has passed.
    const at = [2_500, 7_000, 16_000, 33_000];          // past the 4, 8 and 16 s backoffs before them
    for (let a = 2; a <= 5; a++) {
      clock.t = t0 + at[a - 2];
      expect(await poll([], { process: boom })).toEqual({ claimed: 1, accounts: 1 });
      if (a < 5) expect((await row(bad))?.attempts).toBe(a);
    }
    // The 5th failure dead-letters the item and removes it from the queue.
    expect(await row(bad)).toBeNull();
    const dead = await withTenant(db.app, A.accountId, async c => ({
      n: await countDeadLetters(c),
      r: (await c.query<{ attempts: number; last_error: string }>(
        'SELECT attempts, last_error FROM inbox_dead_letters WHERE message_id = $1', [bad])).rows[0],
    }));
    expect(dead.n).toBe(1);
    expect(dead.r).toMatchObject({ attempts: 5, last_error: 'boom' });
    // With the bad head gone the chat continues: the next item of the same chat runs.
    clock.t = t0 + 34_000;
    expect(await poll([], { process: boom })).toEqual({ claimed: 1, accounts: 1 });
    expect(seen).toEqual([good]);
    expect(await pendingLeft()).toBe(0);
  }, 30_000);

  it('back-pressure: over 500 pending rows pauses drafts, a small backlog does not', async () => {
    await put(Array.from({ length: BACKLOG_MAX_PENDING + 1 }, (_, k) => `bp${k}@s.whatsapp.net`));
    clock.t = Date.now();
    const skipDrafts: boolean[] = [];
    // 501 pending rows when the poll starts: skipDrafts=true for every item claimed by that poll ...
    expect(await poll(skipDrafts, { limit: BACKLOG_MAX_PENDING }))
      .toEqual({ claimed: BACKLOG_MAX_PENDING, accounts: 1 });
    expect(skipDrafts.every(Boolean)).toBe(true);
    // ... and with one row left the account is no longer catching up: skipDrafts=false again.
    expect(await poll(skipDrafts, { limit: BACKLOG_MAX_PENDING })).toEqual({ claimed: 1, accounts: 1 });
    expect(skipDrafts).toHaveLength(BACKLOG_MAX_PENDING + 1);
    expect(skipDrafts[skipDrafts.length - 1]).toBe(false);
    expect(await pendingLeft()).toBe(0);
  }, 60_000);

  it('back-pressure: an oldest pending row older than 10 s pauses drafts but the item still runs', async () => {
    const [id] = await put(['971500000011@s.whatsapp.net']);
    clock.t = Date.now() + BACKLOG_MAX_AGE_MS + 1_000;  // the row is ~11 s old for the worker
    const skipDrafts: boolean[] = [];
    expect(await poll(skipDrafts)).toEqual({ claimed: 1, accounts: 1 });
    expect(skipDrafts).toEqual([true]);
    expect(await row(id)).toMatchObject({ status: 'done' }); // still processed: only drafting pauses
    expect(await pendingLeft()).toBe(0);
  }, 15_000);
});
