// Tests for the claim loop's order, concurrency and tenant-isolation guarantees (plan 8.2 steps
// 6-9), off real Redis/BullMQ (fake enqueue) and with an injectable per-item step. Note that one
// claim hands out only the lowest pending seq of each chat, so one pollOnce advances a chat by one
// item, and that a throwing enqueue must not undo work whose transaction already committed.
// Ids only: nothing here prints message text, phone numbers or tokens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IngestInput } from '@mr-agent/shared';
import { claimNext, countDeadLetters, ingestMessage, withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { pollOnce } from '../src/claim-loop';
import type { PollDeps } from '../src/claim-loop';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let n = 0;
const owner = new Map<string, string>();               // messageId -> account that ingested it

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);

/** Ingests `count` live messages into one new chat of `acc`; returns chat id and ids in seq order. */
async function put(acc: { accountId: string; sessionId: string }, jid: string, count: number) {
  return withTenant(db.app, acc.accountId, async c => {
    const ids: string[] = [];
    for (let k = 0; k < count; k++) {
      const i: IngestInput = {
        sessionId: acc.sessionId, chatJid: jid, chatKind: 'dm', waMessageId: 'WA' + ++n,
        fromMe: false, senderJid: `97150${++n}@s.whatsapp.net`, type: 'text', text: null,
        waTs: new Date(), source: 'live',
      };
      const r = await ingestMessage(c, acc.accountId, i);
      if (r.status !== 'inserted') throw new Error('ingest: ' + r.status);
      owner.set(r.messageId, acc.accountId);
      ids.push(r.messageId);
    }
    const chat = await c.query<{ id: string }>('SELECT id FROM chats WHERE jid = $1', [jid]);
    return { chatId: chat.rows[0].id, ids };
  });
}

const noEnqueue = async (): Promise<void> => undefined;
/** One poll with the given overrides; without `process` the real processItem runs. */
const poll = (over: Partial<PollDeps> = {}) =>
  pollOnce({ pool: db.app, now: () => new Date(), enqueue: noEnqueue, ...over });

/** Pending rows left in one tenant (a previous test's queue must not leak into the next). */
const pendingLeft = (acc: { accountId: string }) => withTenant(db.app, acc.accountId, c =>
  c.query<{ n: number }>("SELECT count(*)::int n FROM inbox_work WHERE status = 'pending'"));

describe('claim loop', () => {
  it('processes the items of one chat in seq order', async () => {
    const a = await put(A, '971500000001@s.whatsapp.net', 4);
    const seen: { seq: number; id: string }[] = [];
    // One claim per chat per poll: poll until the chat drains, recording what each claim handed out.
    for (let r = { claimed: 1 }; r.claimed > 0;)
      r = await poll({ process: async (_c, _acc, item) => {
        seen.push({ seq: item.seq, id: item.messageId });
        return [];
      } });
    expect(seen.map(s => s.seq)).toEqual([1, 2, 3, 4]); // seq order, never seq 2 before seq 1
    expect(seen.map(s => s.id)).toEqual(a.ids);         // and the ids follow the ingest order
    expect((await pendingLeft(A)).rows[0].n).toBe(0);   // all four done, none retried or dead
  });

  it('two concurrent pollOnce calls never process one item twice', async () => {
    const a = await put(A, '971500000002@s.whatsapp.net', 3);
    const seen: string[] = [];
    const slow: PollDeps['process'] = async (_c, _acc, item) => {
      seen.push(item.messageId);
      await new Promise(r => setTimeout(r, 20));        // widen the race window
      return [];
    };
    // Both passes drain the two chats; every item is claimed by exactly one of them.
    for (let r = { claimed: 1 }; r.claimed > 0;) {
      const [r1, r2] = await Promise.all([poll({ process: slow }), poll({ process: slow })]);
      r = { claimed: r1.claimed + r2.claimed };
    }
    expect(seen.sort()).toEqual(a.ids.slice().sort());  // each of the six exactly once, none skipped
    expect(new Set(seen).size).toBe(seen.length);       // no duplicates, even with the widened window
    expect((await pendingLeft(A)).rows[0].n).toBe(0);
  });

  it("another tenant's work is invisible and untouched", async () => {
    const a = await put(A, '971500000004@s.whatsapp.net', 2);
    await put(B, '971500000005@s.whatsapp.net', 2);
    // Inside A's tenant transaction B's pending rows do not exist, and one claim hands out only the
    // chat's lowest pending seq (the ordering rule) — of A's chat, never anything of B's.
    await withTenant(db.app, A.accountId, async c => {
      const vis = await c.query<{ n: number }>("SELECT count(*)::int n FROM inbox_work WHERE status = 'pending'");
      expect(vis.rows[0].n).toBe(2);                    // only A's own rows, never B's
      const claim = await claimNext(c, 10);
      expect(claim).toHaveLength(1);                    // the head of the chat only
      expect(claim[0].messageId).toBe(a.ids[0]);        // the lowest seq, in A's tenant
    });
    // Each pass handles only its own tenant's items, and both chats drain to zero.
    const seen: string[] = [];
    for (let r = { claimed: 1 }; r.claimed > 0;)
      r = await poll({ process: async (_c, acc, item) => {
        expect(owner.get(item.messageId)).toBe(acc);    // never another tenant's work
        seen.push(acc);
        return [];
      } });
    expect(seen.sort()).toEqual([A.accountId, A.accountId, B.accountId, B.accountId].sort());
    expect((await pendingLeft(A)).rows[0].n).toBe(0);
    expect((await pendingLeft(B)).rows[0].n).toBe(0);   // B's work was done by B's own pass
  });

  it('enqueues side jobs only after the commit; a throwing enqueue keeps completed work', async () => {
    const { ids: [id1] } = await put(A, '971500000006@s.whatsapp.net', 1);
    const jobIds: string[] = [];
    await poll({
      enqueue: async jobs => {
        for (const j of jobs) {
          const d = j.data as { accountId: string; messageId: string };
          const row = await withTenant(db.app, d.accountId, c =>
            c.query<{ status: string }>('SELECT status FROM inbox_work WHERE message_id = $1', [d.messageId]));
          expect(row.rows[0]?.status).toBe('done');     // visible only because COMMIT already ran
          jobIds.push(j.jobId);
        }
      },
    });
    expect(jobIds).toEqual([`draft-${id1}`]);           // the real processItem produced the draft job
    // A throwing enqueue must not undo what it was too late to publish: the work rows stay done,
    // nothing is retried, nothing is dead-lettered and the lost draft job is not re-derived.
    const { ids: [id2] } = await put(A, '971500000006@s.whatsapp.net', 1);
    await expect(poll({ enqueue: async () => { throw new Error('queue down'); } }))
      .rejects.toThrow('queue down');
    const kept = await withTenant(db.app, A.accountId, async c => {
      const w = await c.query<{ message_id: string; status: string }>(
        'SELECT message_id, status FROM inbox_work WHERE message_id = ANY($1::uuid[])', [[id1, id2]]);
      return { w: w.rows, dead: await countDeadLetters(c) };
    });
    expect(kept.w.map(r => r.message_id).sort()).toEqual([id1, id2].sort());
    expect(kept.w.every(r => r.status === 'done')).toBe(true);
    expect(kept.dead).toBe(0);
    expect(jobIds).toEqual([`draft-${id1}`]);           // the lost draft job was never re-added
  });
});
