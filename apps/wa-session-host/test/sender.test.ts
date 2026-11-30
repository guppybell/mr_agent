// Contract: apps/wa-session-host/src/sender.ts (plan 4.10 send path steps 3-8, 4.13 anti-ban).
//
// Sender.drainOnce() claims one outbox row for this session through PipelineFns.claimOutbox only while
// the injected leaseHeld() is true, re-runs checkChatSendGuard at send time, cancels with 'guard' or
// 'human_wins' (or reschedules with notBefore = now + waitMs when the guard says to wait), shows
// typing presence only when opted in (typingMs), engine.sendText, markSent; markSendFailed on error;
// a restriction error (sendErrorRestriction) sets wa_sessions.restriction_state and stops sending.
// One outbox row is never sent twice, no internal timers.
// Offline: FakeEngine, the SQL stand-in pipeline, local Postgres 55432. Clock and sleep are injected;
// clients closed in afterAll.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { FakeEngine } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import type { PoolClient } from 'pg';
import { typingMs } from '@mr-agent/core';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { Sender } from '../src/sender';

const DM = '971501110000@s.whatsapp.net';
const DM2 = '971502220000@s.whatsapp.net';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let engine: FakeEngine;
let now: Date;
let held: boolean;
const sleeps: number[] = [];

const t = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  engine = new FakeEngine({ echoSends: false });
  await engine.start(); // autoOpen: sendText works offline, no real WhatsApp
  now = new Date('2026-03-10T06:00:00Z'); // 10:00 Dubai, inside sending hours
  held = true;
  await t(async c => {
    for (const jid of [DM, DM2]) {
      await c.query('INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, $4)',
        [A.accountId, A.sessionId, jid, 'dm']);
    }
    await c.query(
      `UPDATE wa_sessions SET state = 'connected', restriction_state = 'none', kill_switch = 'off', linked_at = $2 WHERE id = $1`,
      [A.sessionId, new Date(now.getTime() - 30 * 86_400_000).toISOString()]);
  });
}, 60_000);

afterAll(async () => {
  await engine?.stop();
  await db?.drop();
});

const sender = (o: { typing?: boolean; onRestriction?: (r: string) => Promise<void> } = {}) => new Sender({
  pool: db.app,
  accountId: A.accountId,
  sessionId: A.sessionId,
  pipeline: sqlPipeline,
  engine,
  now: () => now,
  sleep: async ms => { sleeps.push(ms); },
  leaseHeld: () => held,
  typingMs,
  typingEnabled: o.typing ?? false,
  nightAllowed: false,
  baseline: { perHour: 100, perDay: 1000 },
  tenant: t,
  onRestriction: o.onRestriction,
});

/** A clean slate at the injected instant: the chat has a fresh inbound, no sends, healthy session. */
const reset = async (jid = DM) => {
  engine.sent.length = 0;
  engine.presence.length = 0;
  sleeps.length = 0;
  await t(async c => {
    await c.query('DELETE FROM messages WHERE account_id = $1', [A.accountId]);
    await c.query('UPDATE chats SET last_inbound_at = NULL WHERE account_id = $1', [A.accountId]);
    await sqlPipeline.ingestMessage(c, A.accountId, {
      sessionId: A.sessionId, chatJid: jid, chatKind: 'dm', waMessageId: `IN-${now.getTime()}`,
      fromMe: false, senderJid: jid, type: 'text', text: 'hello', waTs: now, source: 'live',
    });
    await c.query(
      `UPDATE wa_sessions SET state = 'connected', restriction_state = 'none', kill_switch = 'off', linked_at = $2 WHERE id = $1`,
      [A.sessionId, new Date(now.getTime() - 30 * 86_400_000).toISOString()]);
  });
  held = true;
};

const chatId = async (jid = DM): Promise<string> =>
  (await t(c => c.query<{ id: string }>('SELECT id FROM chats WHERE jid = $1', [jid]))).rows[0].id;

const queue = async (key: string, text = 'a reply', jid = DM, by: 'agent' | 'autopilot' = 'agent') => {
  const id = await chatId(jid);
  // not_before on the injected clock: the database's now() is the real one.
  const r = await t(c => sqlPipeline.enqueueSend(c, A.accountId, { chatId: id, text, idempotencyKey: key, by, notBefore: now }));
  await t(c => c.query('UPDATE outbox SET not_before = $2 WHERE message_id = $1', [r.messageId, now.toISOString()]));
  return r;
};

const outbox = async (id: string) =>
  (await t(c => c.query<{ status: string; not_before: Date }>('SELECT status, not_before FROM outbox WHERE message_id = $1', [id]))).rows[0];

const messageStatus = async (id: string) =>
  (await t(c => c.query<{ status: string; wa_message_id: string | null }>('SELECT status, wa_message_id FROM messages WHERE id = $1', [id]))).rows[0];

const restrictionState = async () =>
  (await t(c => c.query<{ restriction_state: string }>('SELECT restriction_state FROM wa_sessions WHERE id = $1', [A.sessionId]))).rows[0].restriction_state;

describe('Sender.drainOnce', () => {
  it('sends one claimed row, records it and leaves nothing due', async () => {
    await reset();
    const e = await queue('K-SEND', 'a reply for K-SEND');
    const r = await sender().drainOnce();
    expect(r).toEqual({ status: 'sent', messageId: e.messageId });
    expect(engine.sent.map(s => s.text)).toEqual(['a reply for K-SEND']);
    expect(engine.presence).toEqual([]); // typing is off unless opted in
    expect((await messageStatus(e.messageId)).status).toBe('sent');
    expect((await messageStatus(e.messageId)).wa_message_id).toBe(engine.sent[0].waMessageId);
    expect((await outbox(e.messageId)).status).toBe('sent');
    // The echo key was written: the send can never be claimed again.
    expect((await sender().drainOnce()).status).toBe('idle');
    expect(engine.sent.length).toBe(1);
  });

  it('sends nothing and claims nothing while the lease is not held', async () => {
    await reset();
    const e = await queue('K-LEASE');
    held = false;
    expect(await sender().drainOnce()).toEqual({ status: 'idle' });
    expect(engine.sent.length).toBe(0);
    expect((await outbox(e.messageId)).status).toBe('pending');
  });

  it('shows typing presence before the send only when opted in', async () => {
    await reset();
    await queue('K-TYPING', 'x'.repeat(150));
    await sender({ typing: true }).drainOnce();
    expect(engine.presence).toEqual([
      { chatJid: DM, kind: 'composing' }, { chatJid: DM, kind: 'paused' },
    ]);
    expect(sleeps).toEqual([typingMs(150)]);
    expect(engine.sent.length).toBe(1);
  });

  it('cancels with human_wins when the agent wrote in the chat themselves', async () => {
    await reset();
    const e = await queue('K-HUMAN');
    // A phone-typed message: from_me, not through the outbox (review F4).
    await t(c => sqlPipeline.ingestMessage(c, A.accountId, {
      sessionId: A.sessionId, chatJid: DM, chatKind: 'dm', waMessageId: 'PHONE-1', fromMe: true,
      senderJid: null, type: 'text', text: null, waTs: new Date(now.getTime() + 1000), source: 'live',
    }));
    expect(await sender().drainOnce()).toEqual({ status: 'cancelled', messageId: e.messageId, reason: 'human_wins' });
    expect(engine.sent.length).toBe(0);
    expect((await outbox(e.messageId)).status).toBe('cancelled');
    expect((await messageStatus(e.messageId)).status).toBe('cancelled');
  });

  it('waits out the guard (quiet hours) and reschedules instead of sending', async () => {
    await reset();
    now = new Date('2026-03-10T20:00:00Z'); // 00:00 Dubai: quiet hours
    await reset();
    const item = await queue('K-WAIT');
    expect(await sender().drainOnce()).toEqual({
      status: 'deferred', messageId: item.messageId, notBefore: new Date(now.getTime() + 8 * 3600_000),
    });
    expect(engine.sent.length).toBe(0);
    expect(sleeps).toEqual([]); // no real waits
    const row = await outbox(item.messageId); // back in the queue, for 08:00 Dubai
    expect(row.status).toBe('pending');
    expect(row.not_before.getTime()).toBe(now.getTime() + 8 * 3600_000);

    // At 08:00 Dubai the same row is due and goes out once.
    now = new Date(now.getTime() + 8 * 3600_000);
    expect((await sender().drainOnce()).status).toBe('sent');
    expect(engine.sent.length).toBe(1);
    now = new Date('2026-03-10T06:00:00Z');
  });

  it("cancels with 'guard' when the guard can never pass soon (kill switch)", async () => {
    await reset();
    const e = await queue('K-GUARD');
    await t(c => c.query("UPDATE wa_sessions SET kill_switch = 'view_only' WHERE id = $1", [A.sessionId]));
    expect(await sender().drainOnce()).toEqual({ status: 'cancelled', messageId: e.messageId, reason: 'guard' });
    expect(engine.sent.length).toBe(0);
    expect((await outbox(e.messageId)).status).toBe('cancelled');
  });

  it('cancel with guard covers every dead branch; the row is never sent afterwards', async () => {
    await reset();
    const cases: [string, (c: PoolClient) => Promise<unknown>][] = [
      ['restricted', c => c.query("UPDATE wa_sessions SET restriction_state = 'timelock' WHERE id = $1", [A.sessionId])],
      ['admins_only', async c => {
        await c.query('DELETE FROM chats WHERE jid = $1 AND account_id = $2', [DM2, A.accountId]);
        await c.query("INSERT INTO chats (account_id, session_id, jid, kind, last_inbound_at, reply_mode) VALUES ($1, $2, $3, 'group', $4, 'autopilot')",
          [A.accountId, A.sessionId, DM2, now]);
        await c.query(`INSERT INTO groups (account_id, session_id, jid, subject, announce, agent_is_admin)
                       VALUES ($1, $2, $3, 'g', true, false)`, [A.accountId, A.sessionId, DM2]);
      }],
      ['warmup', c => c.query("UPDATE wa_sessions SET linked_at = $2 WHERE id = $1",
        [A.sessionId, new Date(now.getTime() - 2 * 86_400_000).toISOString()])],
      ['daily_limit', async c => {
        for (let i = 0; i < 200; i++) {
          await c.query(`INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, wa_ts, status)
                         SELECT $1, $2, id, true, true, 'outbox', 'text', 'x', $3, 'sent' FROM chats WHERE jid = $4 AND account_id = $1`,
            [A.accountId, A.sessionId, now, DM2]);
        }
      }],
    ];
    for (const [label, setup] of cases) {
      await reset(DM2);
      await t(setup); // the chat's shape first (the group case recreates the chat)
      const e = await queue(`K-DEAD-${label}`, 'a reply', DM2, label === 'admins_only' ? 'autopilot' : 'agent');
      const r = await sender().drainOnce();
      expect([label, r]).toEqual([label, { status: 'cancelled', messageId: e.messageId, reason: 'guard' }]);
      expect(engine.sent.length).toBe(0);
      expect((await outbox(e.messageId)).status).toBe('cancelled');
    }
  });

  it('markSendFailed on an ordinary error, and retries once due', async () => {
    await reset();
    const e = await queue('K-FAIL');
    engine.failNextSend(new Error('timeout'));
    const r = await sender().drainOnce();
    expect(r).toEqual({ status: 'failed', messageId: e.messageId, outcome: 'retry' });
    expect(engine.sent.length).toBe(0);
    const backedOff = await outbox(e.messageId);
    expect(backedOff.status).toBe('pending');
    expect(backedOff.not_before.getTime()).toBe(now.getTime() + 30_000); // 30 s * first attempt

    // Due again at the injected clock, with a fresh inbound: sent once.
    now = new Date(now.getTime() + 60_000);
    await t(c => c.query('UPDATE chats SET last_inbound_at = $2 WHERE jid = $3 AND account_id = $1',
      [A.accountId, now.toISOString(), DM]));
    expect((await sender().drainOnce()).status).toBe('sent');
    expect(engine.sent.length).toBe(1);
  });

  it('a restriction error sets wa_sessions.restriction_state and stops sending', async () => {
    await reset();
    const first = await queue('K-R1');
    const second = await queue('K-R2');
    const alerts: string[] = [];
    const s = sender({ onRestriction: async r => { alerts.push(r); } });
    engine.failNextSend(Object.assign(new Error('rate over limit'), { data: { code: 475 } }));
    expect(await s.drainOnce()).toEqual({ status: 'restricted', messageId: first.messageId, restriction: 'capped' });
    expect(await restrictionState()).toBe('capped');
    expect(alerts).toEqual(['capped']);
    expect(s.stopped).toBe(true);
    // Stopped: the next row is not claimed even though it is due.
    expect(await s.drainOnce()).toEqual({ status: 'idle' });
    expect(engine.sent.length).toBe(0);
    expect((await outbox(second.messageId)).status).toBe('pending');
  });

  it('never sends a row twice, even after a crash between sendText and markSent', async () => {
    await reset();
    const e = await queue('K-CRASH');
    // A host that dies right after WhatsApp took the message: markSent never runs.
    const crashing = pipelineThatFailsMarkSent();
    await new Sender({
      pool: db.app, accountId: A.accountId, sessionId: A.sessionId, pipeline: crashing, engine,
      now: () => now, sleep: async () => {}, leaseHeld: () => true, typingMs, nightAllowed: false,
      baseline: null, tenant: t,
    }).drainOnce();
    expect(engine.sent.length).toBe(1);
    // The row is stuck in 'sending': the next host does not claim it again.
    expect((await outbox(e.messageId)).status).toBe('sending');
    expect((await sender().drainOnce()).status).toBe('idle');
    expect(engine.sent.length).toBe(1);
  });
});

/** The SQL stand-in, with markSent broken as if the process died mid-transaction. */
function pipelineThatFailsMarkSent() {
  return { ...sqlPipeline, markSent: async (): Promise<void> => { throw new Error('crash'); } };
}
