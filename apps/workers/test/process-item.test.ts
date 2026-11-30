// Tests for the per-item side of the workers claim loop (plan 8.2 steps 6-7): what one claimed
// inbox work item produces, inside a tenant transaction, before the caller commits and enqueues.
// - inbound + normal privacy + watched + !skipDrafts -> draft job {accountId, chatId, messageId}, id draft-<messageId>;
// - ai_off, private or unwatched chats -> no draft; skipDrafts (back-pressure) -> no draft;
// - media types in dm chats with privacy not private -> mediaDownload {accountId, sessionId, messageId},
//   id media-<messageId>; groups and private chats get no media job;
// - fromMe with sent_by_us false (typed on the phone) = human wins: pending sends of the chat are
//   cancelled and chats.autopilot_paused_until = now + 2 h; an echo we sent ourselves changes nothing.
// Ids only: nothing here prints message text, phone numbers or tokens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { QUEUES } from '@mr-agent/shared';
import type { IngestInput, WorkItem } from '@mr-agent/shared';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { withTenant } from '../../../packages/db/src/tenant';
import { ingestMessage, claimNext } from '../../../packages/db/src/inbox';
import { enqueueSend } from '../../../packages/db/src/outbox';
import { AUTOPILOT_PAUSE_MS, processItem } from '../src/process-item';

let dbh: TestDb;
let acc: { accountId: string; sessionId: string };
let n = 0;

const ingest = (over: Partial<IngestInput> = {}): IngestInput => ({
  sessionId: acc.sessionId, chatJid: `97150111${++n}@s.whatsapp.net`, chatKind: 'dm',
  waMessageId: 'WA' + n, fromMe: false, senderJid: `97150111${n}@s.whatsapp.net`,
  type: 'text', text: 'hello', waTs: new Date(), source: 'live', ...over,
});

async function asTenant<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withTenant(dbh.app, acc.accountId, fn);
}

/** Ingests one message, claims it and marks the claim done (the caller's job after processing). */
async function claimed(i: IngestInput): Promise<WorkItem> {
  return asTenant(async c => {
    const r = await ingestMessage(c, acc.accountId, i);
    if (r.status !== 'inserted') throw new Error(r.status);
    const items = await claimNext(c, 1);
    if (items.length !== 1) throw new Error('not claimed');
    await c.query("UPDATE inbox_work SET status = 'done' WHERE message_id = $1", [items[0].messageId]);
    return items[0];
  });
}

/** Sets chat flags for the chat of a message (RLS applies; ids only). */
async function setChat(chatId: string, flags: { privacy?: string; watched?: boolean }): Promise<void> {
  await asTenant(c => c.query(
    `UPDATE chats SET privacy = COALESCE($2, privacy), watched = COALESCE($3, watched) WHERE id = $1`,
    [chatId, flags.privacy ?? null, flags.watched ?? null],
  ));
}

beforeAll(async () => {
  dbh = await createTestDb();
  acc = await seedAccount(dbh);
});

afterAll(async () => {
  await dbh.drop();
});

const NOW = new Date('2026-01-01T10:00:00Z');
const opts = { skipDrafts: false, now: NOW };

describe('draft job', () => {
  it('inbound in a watched normal chat gets the draft job with the contract shape', async () => {
    const i = ingest();
    const item = await claimed(i);
    const jobs = await asTenant(c => processItem(c, acc.accountId, item, opts));
    expect(jobs).toEqual([{
      queue: QUEUES.draft,
      data: { accountId: acc.accountId, chatId: item.chatId, messageId: item.messageId },
      jobId: `draft-${item.messageId}`,
    }]);
  });

  it('ai_off, private and unwatched chats get no draft', async () => {
    for (const flags of [{ privacy: 'ai_off' }, { privacy: 'private' }, { watched: false }]) {
      const i = ingest();
      const item = await claimed(i);
      await setChat(item.chatId, flags);
      const jobs = await asTenant(c => processItem(c, acc.accountId, item, opts));
      expect(jobs).toEqual([]);
    }
  });

  it('skipDrafts (back-pressure) suppresses the draft only', async () => {
    const i = ingest({ type: 'image' });   // media must still be queued while catching up
    const item = await claimed(i);
    const jobs = await asTenant(c => processItem(c, acc.accountId, item, { skipDrafts: true, now: NOW }));
    expect(jobs).toEqual([{
      queue: QUEUES.mediaDownload,
      data: { accountId: acc.accountId, sessionId: acc.sessionId, messageId: item.messageId },
      jobId: `media-${item.messageId}`,
    }]);
  });
});

describe('media download job', () => {
  it('every media type in a dm with privacy not private is queued once', async () => {
    for (const type of ['image', 'video', 'audio', 'voice', 'document', 'sticker']) {
      const i = ingest({ type });
      const item = await claimed(i);
      const jobs = await asTenant(c => processItem(c, acc.accountId, item, opts));
      expect(jobs).toContainEqual({
        queue: QUEUES.mediaDownload,
        data: { accountId: acc.accountId, sessionId: acc.sessionId, messageId: item.messageId },
        jobId: `media-${item.messageId}`,
      });
    }
  });

  it('text in a dm gets no media job; group media is downloaded only when opened (4.8)', async () => {
    const dm = await claimed(ingest({ type: 'text' }));
    expect((await asTenant(c => processItem(c, acc.accountId, dm, opts))).map(j => j.queue))
      .toEqual([QUEUES.draft]);

    const g = ingest({ chatKind: 'group', chatJid: `97150999${++n}@g.us`, type: 'image' });
    const gItem = await claimed(g);
    await setChat(gItem.chatId, {});
    const jobs = await asTenant(c => processItem(c, acc.accountId, gItem, opts));
    expect(jobs.map(j => j.queue)).toEqual([QUEUES.draft]);
  });

  it('private dm media is never downloaded', async () => {
    const i = ingest({ type: 'image' });
    const item = await claimed(i);
    await setChat(item.chatId, { privacy: 'private' });
    expect(await asTenant(c => processItem(c, acc.accountId, item, opts))).toEqual([]);
  });

  it('ai_off dm media is still downloaded (only the AI is off)', async () => {
    const i = ingest({ type: 'voice' });
    const item = await claimed(i);
    await setChat(item.chatId, { privacy: 'ai_off' });
    const jobs = await asTenant(c => processItem(c, acc.accountId, item, opts));
    expect(jobs.map(j => j.queue)).toEqual([QUEUES.mediaDownload]);
  });
});

describe('human wins (fromMe, not sent by us)', () => {
  it('cancels pending sends and pauses the autopilot for two hours', async () => {
    // Typed on the agent's own phone: fromMe but never sent by us.
    const i = ingest({ fromMe: true });
    const chatId = await asTenant(async c => {
      const r = await ingestMessage(c, acc.accountId, i);
      if (r.status !== 'inserted') throw new Error(r.status);
      return r.chatId;
    });
    // A pending autopilot send that the human now answers on the phone.
    await asTenant(c => enqueueSend(c, acc.accountId, {
      chatId, text: 'x', idempotencyKey: 'k1', by: 'autopilot', notBefore: new Date(NOW.getTime() + 60_000),
    }));

    const item = await asTenant(async c => {
      const items = await claimNext(c, 1);
      expect(items).toHaveLength(1);
      const jobs = await processItem(c, acc.accountId, items[0], opts);
      expect(jobs).toEqual([]);              // no draft and no media for our own message
      // The caller completes the claim once the item is processed.
      await c.query("UPDATE inbox_work SET status = 'done' WHERE message_id = $1", [items[0].messageId]);
      return items[0];
    });

    const state = await asTenant(async c => {
      const o = await c.query<{ status: string }>(
        `SELECT o.status FROM outbox o JOIN messages m ON m.id = o.message_id
          WHERE m.chat_id = $1`, [item.chatId]);
      const ch = await c.query<{ autopilot_paused_until: Date | null }>(
        'SELECT autopilot_paused_until FROM chats WHERE id = $1', [item.chatId]);
      return { outbox: o.rows.map(r => r.status), paused: ch.rows[0].autopilot_paused_until };
    });
    expect(state.outbox).toEqual(['cancelled']);
    expect(state.paused).not.toBeNull();
    const want = NOW.getTime() + AUTOPILOT_PAUSE_MS;
    expect(Math.abs(new Date(state.paused!).getTime() - want)).toBeLessThan(2000);
  });

  it('a message we sent ourselves (echo) cancels nothing and pauses nothing', async () => {
    const i = ingest({ fromMe: true });
    const chatId = await asTenant(async c => {
      const r = await ingestMessage(c, acc.accountId, i);
      if (r.status !== 'inserted') throw new Error(r.status);
      await c.query('UPDATE messages SET sent_by_us = true WHERE id = $1', [r.messageId]);
      return r.chatId;
    });
    await asTenant(c => enqueueSend(c, acc.accountId, {
      chatId, text: 'x', idempotencyKey: 'k2', by: 'agent',
    }));

    const item = await asTenant(async c => {
      const items = await claimNext(c, 1);
      expect(items).toHaveLength(1);
      await processItem(c, acc.accountId, items[0], opts);
      await c.query("UPDATE inbox_work SET status = 'done' WHERE message_id = $1", [items[0].messageId]);
      return items[0];
    });

    const state = await asTenant(async c => {
      const o = await c.query<{ status: string }>(
        `SELECT o.status FROM outbox o JOIN messages m ON m.id = o.message_id
          WHERE m.chat_id = $1`, [item.chatId]);
      const ch = await c.query<{ autopilot_paused_until: Date | null }>(
        'SELECT autopilot_paused_until FROM chats WHERE id = $1', [item.chatId]);
      return { outbox: o.rows.map(r => r.status), paused: ch.rows[0].autopilot_paused_until };
    });
    expect(state.outbox).toEqual(['pending']);
    expect(state.paused).toBeNull();
  });

  it('an unknown message id yields no jobs and touches nothing', async () => {
    const jobs = await asTenant(c => processItem(c, acc.accountId, {
      messageId: '00000000-0000-4000-8000-000000000000', chatId: '00000000-0000-4000-8000-000000000001',
      seq: 1, attempts: 0,
    }, opts));
    expect(jobs).toEqual([]);
  });
});
