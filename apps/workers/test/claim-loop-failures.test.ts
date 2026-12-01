// Tests for the claim loop's failure path and back-pressure (plan 8.2 steps 8-9), off real Redis/BullMQ
// (fake enqueue), with an injectable per-item step and an injectable clock. A throwing item is retried
// with exponential backoff (2^attempts s) and dead-lettered at the 5th attempt, after which the next item
// of the same chat runs again; process gets skipDrafts=true while the account has more than 500 pending
// rows or an oldest pending row older than 10 s. Ids only: nothing prints message text or phone numbers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IngestInput } from '@mr-agent/shared';
import { ingestMessage, withTenant } from '@mr-agent/db';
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
async function put(jids: string[], acc: { accountId: string; sessionId: string } = A) {
  return withTenant(db.app, acc.accountId, async c => {
    const ids: string[] = [];
    for (const jid of jids) {
      const i: IngestInput = {
        sessionId: acc.sessionId, chatJid: jid, chatKind: 'dm', waMessageId: 'WA' + ++n,
        fromMe: false, senderJid: `97150${++n}@s.whatsapp.net`, type: 'text', text: null,
        waTs: new Date(), source: 'live',
      };
      const r = await ingestMessage(c, acc.accountId, i);
      if (r.status !== 'inserted') throw new Error('ingest: ' + r.status);
      ids.push(r.messageId);
    }
    return ids;
  });
}

/**
 * One poll on the test clock; records the skipDrafts each processed item received. Other test files share
 * this Postgres, so a bare pollOnce would also serve their accounts (and their pending rows would count
 * against a poll total): `acc` pins the poll to one account — its items only, and only its count. The
 * enqueue is checked too: a side job of any other account would mean the poll served another tenant.
 */
async function poll(
  skipDrafts: boolean[],
  over: Partial<PollDeps> = {},
  acc: { accountId: string } = A,
): Promise<{ claimed: number; accounts: number }> {
  const now = over.now ?? (() => new Date(clock.t));
  const limit = over.limit ?? 100;
  const process: NonNullable<PollDeps['process']> = over.process ??
    (async (_c, _acc, _item, opts) => { skipDrafts.push(opts.skipDrafts); return []; });
  const mine: PollDeps['process'] = async (c, accountId, item, opts) => {
    if (accountId !== acc.accountId) throw new Error('poll touched another account');
    return process(c, accountId, item, opts);
  };
  const enqueue: PollDeps['enqueue'] = async jobs => {
    for (const j of jobs) {
      const d = j.data as { accountId?: string };
      if (d.accountId !== undefined && d.accountId !== acc.accountId) throw new Error('job of another account');
    }
    await over.enqueue?.(jobs);
  };
  const r = await pollOnce({ pool: db.app, ...over, now, limit, process: mine, enqueue });
  return { claimed: r.claimed, accounts: r.accounts >= 1 ? 1 : 0 }; // only my account's counts
}

/** Polls this account until it claims nothing; returns the total claimed. Bounded, no sleeps. */
async function drain(acc: { accountId: string }, over: Partial<PollDeps> = {}): Promise<number> {
  let total = 0;
  for (let i = 0; i < 50; i++) {
    const r = await poll([], over, acc);
    total += r.claimed;
    if (r.claimed === 0) return total;
  }
  throw new Error('account did not drain');
}

/** A fresh account per footprint-sensitive test, so no other file's rows are in its backlog. */
const freshAccount = (name: string) => seedAccount(db, name);

/** The inbox_work row of one message (ids and counters only), or null once it left the queue. */
const row = (id: string, acc: { accountId: string } = A) => withTenant(db.app, acc.accountId, async c =>
  (await c.query<{ status: string; attempts: number; next_attempt_at: Date }>(
    'SELECT status, attempts, next_attempt_at FROM inbox_work WHERE message_id = $1', [id])).rows[0] ?? null);

/** Pending rows left for this account (a previous test's or another file's queue must not leak in). */
const pendingLeft = (acc: { accountId: string } = A) => withTenant(db.app, acc.accountId, async c =>
  (await c.query<{ n: number }>("SELECT count(*)::int n FROM inbox_work WHERE status = 'pending'")).rows[0].n);

/** Pending rows of this account that a claim could take now: what the first poll will hand out. */
const duePending = (acc: { accountId: string }, now: Date) => withTenant(db.app, acc.accountId, async c =>
  (await c.query<{ n: number }>(
    "SELECT count(*)::int n FROM inbox_work WHERE status = 'pending' AND next_attempt_at <= $1", [now])).rows[0].n);

/** Polls (without processing side effects) until this account has no pending row left at all. */
async function waitDrained(acc: { accountId: string }, now: Date): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (await pendingLeft(acc) === 0) return;
    await drain(acc, { now: () => now });
  }
  if (await pendingLeft(acc) !== 0) throw new Error('account still has pending rows');
}

/** Waits for the condition to hold (bounded retries, no fixed sleep). */
async function until(what: string, cond: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) if (await cond()) return;
  throw new Error('timed out waiting for ' + what);
}

describe('claim loop failures and back-pressure', () => {
  it('a throwing item retries with backoff, dead-letters at the 5th attempt, then the chat continues', async () => {
    const X = await seedAccount(db, 'X');               // own account: no other file's rows in its backlog
    const [bad, good] = await put(['971500000010@s.whatsapp.net', '971500000010@s.whatsapp.net'], X);
    const t0 = Date.now();                              // set after the ingest, so both rows are due
    clock.t = t0;
    const seen: string[] = [];
    /** The failing item throws; every other item just records that it ran. */
    const boom: PollDeps['process'] = async (_c, _acc, item) => {
      if (item.messageId === bad) throw new Error('boom');
      seen.push(item.messageId);                        // the next item only, never the failing one
      return [];
    };
    /** Fixed clock pinned to `t`, so a poll here never depends on when it happens to run. */
    const at = (t: number): Partial<PollDeps> => ({ now: () => new Date(t) });
    // Attempt 1 fails and is re-queued with a 2 s backoff (2^attempts), off the queue head until then.
    expect(await poll([], { ...at(t0), process: boom }, X)).toEqual({ claimed: 1, accounts: 1 });
    const after1 = await row(bad, X);
    expect(after1).toMatchObject({ status: 'pending', attempts: 1 });
    expect(new Date(after1!.next_attempt_at).getTime()).toBeGreaterThan(t0);
    // The backoff is respected: before it is due nothing is claimed and the chat keeps its order.
    expect(await poll([], { ...at(t0 + 1_000), process: boom }, X)).toEqual({ claimed: 0, accounts: 1 });
    expect(seen).toEqual([]);
    // Attempts 2-5: each retry is claimed only once the backoff of the attempt before it has passed.
    const times = [2_500, 7_000, 16_000, 33_000];       // past the 4, 8 and 16 s backoffs before them
    for (let a = 2; a <= 5; a++) {
      const t = t0 + times[a - 2];
      expect(await poll([], { ...at(t), process: boom }, X)).toEqual({ claimed: 1, accounts: 1 });
      if (a < 5) expect((await row(bad, X))?.attempts).toBe(a);
    }
    // The 5th failure dead-letters the item and removes it from the queue.
    expect(await row(bad, X)).toBeNull();
    const dead = await withTenant(db.app, X.accountId, async c => (await c.query<{
      attempts: number; last_error: string; mine: number;
    }>(
      `SELECT d.attempts, d.last_error,
              (SELECT count(*)::int FROM inbox_dead_letters WHERE message_id = $1) AS mine
         FROM inbox_dead_letters d WHERE d.message_id = $1`, [bad])).rows[0] ?? null);
    expect(dead).toMatchObject({ attempts: 5, last_error: 'boom', mine: 1 }); // only its own dead letter
    // With the bad head gone the chat continues: the next item of the same chat runs.
    expect(await poll([], { ...at(t0 + 34_000), process: boom }, X)).toEqual({ claimed: 1, accounts: 1 });
    expect(seen).toEqual([good]);
    expect(await pendingLeft(X)).toBe(0);
  }, 30_000);

  it('back-pressure: over 500 pending rows pauses drafts, a small backlog does not', async () => {
    const X = await freshAccount('X-bp');               // fresh account: only its own rows count
    clock.t = Date.now();
    await put(Array.from({ length: BACKLOG_MAX_PENDING + 1 }, (_, k) => `bp${k}@s.whatsapp.net`), X);
    // Wait for its own 501 rows to be queued here (own transaction committed above).
    await until('501 queued rows', async () => await pendingLeft(X) === BACKLOG_MAX_PENDING + 1);
    clock.t = Date.now();                               // set after the ingest, so all rows are due
    expect(await duePending(X, new Date(clock.t))).toBe(BACKLOG_MAX_PENDING + 1);
    const skipDrafts: boolean[] = [];
    // 501 pending rows when the poll starts: skipDrafts=true for every item claimed by that poll ...
    expect(await poll(skipDrafts, { limit: BACKLOG_MAX_PENDING }, X))
      .toEqual({ claimed: BACKLOG_MAX_PENDING, accounts: 1 });
    expect(skipDrafts).toHaveLength(BACKLOG_MAX_PENDING);
    expect(skipDrafts.every(Boolean)).toBe(true);
    // ... and with one row left the account is no longer catching up: skipDrafts=false again.
    await until('one row left', async () => await pendingLeft(X) === 1);
    expect(await poll(skipDrafts, { limit: BACKLOG_MAX_PENDING }, X)).toEqual({ claimed: 1, accounts: 1 });
    expect(skipDrafts).toHaveLength(BACKLOG_MAX_PENDING + 1);
    expect(skipDrafts[skipDrafts.length - 1]).toBe(false);
    await until('queue drained', async () => await pendingLeft(X) === 0);
  }, 60_000);

  it('back-pressure: an oldest pending row older than 10 s pauses drafts but the item still runs', async () => {
    const X = await freshAccount('X-age');              // fresh account: only its own rows count
    const [id] = await put(['971500000011@s.whatsapp.net'], X);
    await until('one queued row', async () => await pendingLeft(X) === 1);
    const late = new Date(Date.now() + BACKLOG_MAX_AGE_MS + 1_000); // the row is ~11 s old for the worker
    const skipDrafts: boolean[] = [];
    expect(await poll(skipDrafts, { now: () => late }, X)).toEqual({ claimed: 1, accounts: 1 });
    expect(skipDrafts).toEqual([true]);
    expect(await row(id, X)).toMatchObject({ status: 'done' }); // still processed: only drafting pauses
    await until('queue drained', async () => await pendingLeft(X) === 0);
  }, 15_000);
});
