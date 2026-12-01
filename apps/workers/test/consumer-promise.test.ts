// Tests for the promise-due consumer (apps/workers/src/consumers/promise-due.ts) against real
// Postgres (createTestDb), no Redis and no push sender:
// - the promises row is read inside withTenant (RLS): another account's promise is invisible;
// - an unresolved promise is marked reminded and produces exactly the contract notify side job
//   (kind 'promise', refId = promise id, deterministic jobId notify-<kind>-<refId>);
// - a redelivered job (a second call) does NOT notify again - the mark is already set;
// - a resolved promise does nothing: no mark change, no side job;
// - a missing promise (unknown id) is a no-op, never a retry loop.
// Ids and statuses only: nothing here prints the promise text, phone numbers or tokens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { QUEUES } from '@mr-agent/shared';
import { withTenant } from '../../../packages/db/src/tenant';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { handlePromiseDue, promiseNotifyJob } from '../src/consumers/promise-due';

let dbh: TestDb;
let acc: { accountId: string; sessionId: string };
let other: { accountId: string; sessionId: string };

beforeAll(async () => {
  dbh = await createTestDb();
  acc = await seedAccount(dbh, 'Agent one');
  other = await seedAccount(dbh, 'Agent two');
}, 120_000);

afterAll(async () => { await dbh.drop(); }, 120_000);

/** A chat plus one stored trigger message, so the promises FKs have something to point at. */
async function chatWithMessage(accountId: string, sessionId: string): Promise<{ chatId: string; messageId: string }> {
  const chatId = (await dbh.owner.query<{ id: string }>(
    'INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, $4) RETURNING id',
    [accountId, sessionId, `9715${Math.floor(Math.random() * 1e8)}@s.whatsapp.net`, 'dm'],
  )).rows[0].id;
  const messageId = randomUUID();
  await dbh.owner.query(
    `INSERT INTO messages (id, account_id, session_id, chat_id, wa_message_id, seq, sender_jid,
                           from_me, sent_by_us, source, type, text, status, wa_ts)
     VALUES ($1, $2, $3, $4, $5, 1, $6, false, false, 'live', 'text', 'hello', 'received', now())`,
    [messageId, accountId, sessionId, chatId, `wamid-${messageId}`, `9715${Math.floor(Math.random() * 1e8)}@s.whatsapp.net`],
  );
  return { chatId, messageId };
}

/** One promises row (as the brain's insertPromise leaves it). */
async function addPromise(
  accountId: string, chatId: string, messageId: string,
  opts: { dueAt?: Date; resolvedAt?: Date | null } = {},
): Promise<string> {
  return (await dbh.owner.query<{ id: string }>(
    `INSERT INTO promises (account_id, chat_id, trigger_message_id, what, due_at, resolved_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [accountId, chatId, messageId, 'Client is waiting on the agent', opts.dueAt ?? new Date(), opts.resolvedAt ?? null],
  )).rows[0].id;
}

/** The promise row, read as the owner (test setup only - app code always goes through withTenant). */
async function promiseState(promiseId: string): Promise<{ resolvedAt: Date | null }> {
  const r = await dbh.owner.query<{ resolved_at: Date | null }>(
    'SELECT resolved_at FROM promises WHERE id = $1', [promiseId]);
  return { resolvedAt: r.rows[0].resolved_at };
}

/** How many promises the account has - nothing but the marked row changes. */
async function promiseCount(accountId: string): Promise<number> {
  return Number((await dbh.owner.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM promises WHERE account_id = $1', [accountId])).rows[0].n);
}

const NOW = new Date('2026-12-01T10:00:00Z');

function deps(): { pool: pg.Pool; now: () => Date } {
  return { pool: dbh.app, now: () => NOW };
}

describe('handlePromiseDue', () => {
  it('an unresolved promise is marked and produces the contract notify side job', async () => {
    const { chatId, messageId } = await chatWithMessage(acc.accountId, acc.sessionId);
    const promiseId = await addPromise(acc.accountId, chatId, messageId, { dueAt: NOW });

    const out = await handlePromiseDue({ accountId: acc.accountId, promiseId }, deps());
    expect(out.status).toBe('notified');
    expect(out.job).toEqual({
      queue: QUEUES.notify,
      data: { accountId: acc.accountId, kind: 'promise', refId: promiseId },
      jobId: `notify-promise-${promiseId}`,
    });
    const state = await promiseState(promiseId);
    expect(state.resolvedAt).not.toBeNull();            // the reminder mark landed
    expect((state.resolvedAt as Date).getTime()).toBe(NOW.getTime());
    expect(await promiseCount(acc.accountId)).toBe(1);  // no extra row was created
  });

  it('a redelivered job does not notify twice', async () => {
    const { chatId, messageId } = await chatWithMessage(acc.accountId, acc.sessionId);
    const promiseId = await addPromise(acc.accountId, chatId, messageId, { dueAt: NOW });

    const first = await handlePromiseDue({ accountId: acc.accountId, promiseId }, deps());
    expect(first.status).toBe('notified');
    expect(first.job).toBeDefined();

    const second = await handlePromiseDue({ accountId: acc.accountId, promiseId }, deps());
    expect(second.status).toBe('resolved');
    expect(second.job).toBeUndefined();

    const state = await promiseState(promiseId);
    // The mark keeps the FIRST delivery's time: the retry never touched it.
    expect((state.resolvedAt as Date).getTime()).toBe(NOW.getTime());
  });

  it('a resolved promise does nothing: no second mark, no side job', async () => {
    const { chatId, messageId } = await chatWithMessage(acc.accountId, acc.sessionId);
    const resolvedAt = new Date(NOW.getTime() - 3_600_000);
    const promiseId = await addPromise(acc.accountId, chatId, messageId, { dueAt: NOW, resolvedAt });

    const out = await handlePromiseDue({ accountId: acc.accountId, promiseId }, deps());
    expect(out.status).toBe('resolved');
    expect(out.job).toBeUndefined();
    // The agent's own resolution time is kept; the reminder never overwrites it.
    expect((await promiseState(promiseId)).resolvedAt!.getTime()).toBe(resolvedAt.getTime());
  });

  it('another account promise is invisible (RLS) and an unknown id is a no-op', async () => {
    const { chatId, messageId } = await chatWithMessage(other.accountId, other.sessionId);
    const theirs = await addPromise(other.accountId, chatId, messageId, { dueAt: NOW });

    // Another tenant's promise id: RLS hides the row, so nothing is marked and nothing is notified.
    const leaked = await handlePromiseDue({ accountId: acc.accountId, promiseId: theirs }, deps());
    expect(leaked.status).toBe('missing');
    expect(leaked.job).toBeUndefined();
    expect(await promiseState(theirs)).toEqual({ resolvedAt: null });

    // An unknown id behaves the same way (never a retry loop).
    const unknown = await handlePromiseDue(
      { accountId: acc.accountId, promiseId: '11111111-2222-4222-8222-00000000dead' }, deps());
    expect(unknown).toEqual({ promiseId: '11111111-2222-4222-8222-00000000dead', status: 'missing' });
  });

  it('rejects malformed job data before any query, then runs the real path', async () => {
    // Bad job data is a permanent error (same rule as parseDraftJob): no query, no retry.
    await expect(handlePromiseDue({ accountId: 'not-a-uuid', promiseId: randomUUID() }, deps()))
      .rejects.toThrow(/invalid_job_data/);
    await expect(handlePromiseDue({ accountId: acc.accountId, promiseId: 'x' }, deps()))
      .rejects.toThrow(/invalid_job_data/);

    // The real path runs inside withTenant against the app pool (RLS applies).
    const { chatId, messageId } = await chatWithMessage(acc.accountId, acc.sessionId);
    const promiseId = await addPromise(acc.accountId, chatId, messageId, { dueAt: NOW });
    const out = await handlePromiseDue({ accountId: acc.accountId, promiseId }, deps());
    expect(out.status).toBe('notified');
  });

  it('the notify side job matches NotifyJob: kind promise, refId = the promise id', async () => {
    const { chatId, messageId } = await chatWithMessage(acc.accountId, acc.sessionId);
    const promiseId = await addPromise(acc.accountId, chatId, messageId, { dueAt: NOW });
    const out = await handlePromiseDue({ accountId: acc.accountId, promiseId }, deps());
    expect(out.job!.data).toEqual({ accountId: acc.accountId, kind: 'promise', refId: promiseId });
    expect((out.job!.data as { kind: string }).kind).toBe('promise');
    // Deterministic id (contract QUEUES line): notify-<kind>-<refId> dedupes a retried add.
    expect(promiseNotifyJob(acc.accountId, promiseId).jobId).toBe(`notify-promise-${promiseId}`);
  });
});

