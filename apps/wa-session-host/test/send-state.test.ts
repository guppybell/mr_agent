// Contract: apps/wa-session-host/src/send-state.ts (plan 4.10 send-path step 3, 4.13 anti-ban).
//
// ONLY database reads: buildSendGuardInput builds the core SendGuardInput for one chat (counts last
// hour / today in Dubai time / to this contact, last send times, last inbound, session state,
// restriction, days since link, kill switch, group admins_only); checkChatSendGuard runs
// checkSendGuard from @mr-agent/core on it; humanReplied(db, chatId, since) is true when a from_me
// message not sent through the outbox arrived after the given time.
// Where no column exists the value is an argument: nightAllowed and baseline.
// Offline: FakeEngine from @mr-agent/wa-engine, the SQL stand-in for S2's pipeline functions
// (test/support/sql-pipeline.ts), local Postgres 55432. Clients closed in afterAll; no real waits,
// no intervals left running. Database access only via withTenant (RLS).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { FakeEngine } from '@mr-agent/wa-engine';
import { withTenant } from '@mr-agent/db';
import type { PoolClient } from 'pg';
import type { IngestInput } from '@mr-agent/shared';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { buildSendGuardInput, checkChatSendGuard, humanReplied, dubaiDayStart } from '../src/send-state';

const DM = '971501110000@s.whatsapp.net';
const DM2 = '971502220000@s.whatsapp.net';
const GROUP = '120363011100@g.us';

let db: TestDb;
let A: { accountId: string; sessionId: string };
let engine: FakeEngine;
let now: Date;

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A'); // connected session; linked_at is pinned to the injected clock below
  engine = new FakeEngine();
  await engine.start(); // autoOpen: sendText works offline, no real WhatsApp
  now = new Date('2026-03-10T06:00:00Z'); // 10:00 Dubai, inside sending hours
  await withTenant(db.app, A.accountId, async c => {
    for (const [jid, kind] of [[DM, 'dm'], [DM2, 'dm'], [GROUP, 'group']] as const) {
      await c.query(
        'INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, $4)',
        [A.accountId, A.sessionId, jid, kind]);
    }
    await c.query(
      `INSERT INTO groups (account_id, session_id, jid, subject, announce, agent_is_admin)
       VALUES ($1, $2, $3, 'g', false, true)`,
      [A.accountId, A.sessionId, GROUP]);
  });
}, 60_000);

afterAll(async () => {
  await engine?.stop();
  await db?.drop();
});

const CHAT: Record<string, string> = {};
beforeEach(async () => {
  await withTenant(db.app, A.accountId, async c => {
    // Chat ids once; the rows are reset between tests, not re-created.
    if (!CHAT[DM]) {
      const ids = await c.query<{ id: string; jid: string }>('SELECT id, jid FROM chats');
      for (const r of ids.rows) CHAT[r.jid] = r.id;
    }
    // A clean slate per test: every clock in the data comes from the injected `now`, never now().
    await c.query('DELETE FROM messages WHERE account_id = $1', [A.accountId]);
    await c.query("UPDATE chats SET last_inbound_at = NULL, reply_mode = 'approve' WHERE account_id = $1", [A.accountId]);
    await c.query('UPDATE groups SET announce = false, agent_is_admin = true WHERE account_id = $1', [A.accountId]);
    await c.query(
      `UPDATE wa_sessions SET state = 'connected', restriction_state = 'none', kill_switch = 'off', linked_at = $2 WHERE id = $1`,
      [A.sessionId, new Date(now.getTime() - 30 * 86_400_000).toISOString()]);
  });
});

const chatId = (jid: string) => CHAT[jid] ?? '';

const t = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

/** A live inbound message through the SQL pipeline (updates chats.last_inbound_at). */
const inbound = (jid: string, waId: string, waTs: Date, kind: 'dm' | 'group' = 'dm', sender: string | null = jid) =>
  withTenant(db.app, A.accountId, c => sqlPipeline.ingestMessage(c, A.accountId, {
    sessionId: A.sessionId, chatJid: jid, chatKind: kind, waMessageId: waId, fromMe: false,
    senderJid: sender, type: 'text', text: 'hello', waTs, source: 'live',
  } satisfies IngestInput));

/** A phone-typed message of the agent: from_me, sent_by_us false, its own id (review F4). */
const phoneSend = (jid: string, waId: string, waTs: Date, kind: 'dm' | 'group' = 'dm') =>
  withTenant(db.app, A.accountId, c => sqlPipeline.ingestMessage(c, A.accountId, {
    sessionId: A.sessionId, chatJid: jid, chatKind: kind, waMessageId: waId, fromMe: true,
    senderJid: null, type: 'text', text: null, waTs, source: 'live',
  } satisfies IngestInput));

/** A send through Mr. Agent that went out: outbox row, FakeEngine send, markSent, real wa_ts. */
const ourSend = async (jid: string, waTs: Date, key: string): Promise<string> => {
  const e = await withTenant(db.app, A.accountId, c =>
    sqlPipeline.enqueueSend(c, A.accountId, { chatId: chatId(jid), text: 'our reply', idempotencyKey: key, by: 'agent' }));
  const { waMessageId } = await engine.sendText(jid, 'our reply');
  await withTenant(db.app, A.accountId, c => sqlPipeline.markSent(c, e.messageId, waMessageId));
  // The WhatsApp timestamp of the actual send (the stand-in writes created_at = real now()).
  await t(c => c.query('UPDATE messages SET wa_ts = $2 WHERE id = $1', [e.messageId, waTs.toISOString()]));
  return e.messageId;
};

/** One SendGuardInput read at the injected instant (baseline is an argument: no column stores it). */
const build = (jid: string, baseline: { perHour: number; perDay: number } | null = { perHour: 100, perDay: 1000 }) =>
  withTenant(db.app, A.accountId, c => buildSendGuardInput({
    db: c, chatId: chatId(jid), now, nightAllowed: false, baseline,
  }));

const guard = (jid: string, o: { now?: Date; nightAllowed?: boolean; baseline?: { perHour: number; perDay: number } | null } = {}) =>
  withTenant(db.app, A.accountId, c => checkChatSendGuard({
    db: c, chatId: chatId(jid), now: o.now ?? now, nightAllowed: o.nightAllowed ?? false,
    baseline: o.baseline === undefined ? { perHour: 100, perDay: 1000 } : o.baseline,
  }));

describe('buildSendGuardInput: counts and times', () => {
  it('counts only sends through Mr. Agent that went out: last hour, today (Dubai day), to this contact', async () => {
    // Dubai day starts 20:00 UTC the previous evening.
    const dayStart = dubaiDayStart(now);
    expect(dayStart.toISOString()).toBe('2026-03-09T20:00:00.000Z');

    await ourSend(DM, new Date(dayStart.getTime() + 1000), 'd1');         // today, not last hour
    await ourSend(DM2, new Date(now.getTime() - 30 * 60_000), 'd2');      // last hour, other chat
    await ourSend(DM2, new Date(now.getTime() - 61 * 60_000), 'd3');      // today only, other chat
    await ourSend(DM, new Date(dayStart.getTime() - 1000), 'd4');         // yesterday: outside the day
    await ourSend(DM, new Date(now.getTime() - 10_000), 'd5');            // last hour + this contact

    const i = await build(DM);
    expect(i.counts).toEqual({ lastHour: 2, today: 4, toContactLastHour: 1 });
    expect(i.lastSendAt!.toISOString()).toBe(new Date(now.getTime() - 10_000).toISOString());
    expect(i.lastSendToContactAt!.toISOString()).toBe(new Date(now.getTime() - 10_000).toISOString());

    // A queued send has not gone out: it adds no count and opens no pacing gap.
    await withTenant(db.app, A.accountId, c => sqlPipeline.enqueueSend(c, A.accountId, {
      chatId: chatId(DM), text: 'still queued', idempotencyKey: 'd6', by: 'agent',
    }));
    const i2 = await build(DM);
    expect(i2.counts.lastHour).toBe(2);
    expect(i2.lastSendAt!.toISOString()).toBe(new Date(now.getTime() - 10_000).toISOString());
  });

  it('phone sends of the agent set the pacing gap but never the through-us counts', async () => {
    await phoneSend(DM, 'PHONE-1', new Date(now.getTime() - 5_000));
    const i = await build(DM);
    expect(i.counts).toEqual({ lastHour: 0, today: 0, toContactLastHour: 0 });
    expect(i.lastSendAt!.toISOString()).toBe(new Date(now.getTime() - 5_000).toISOString());
    expect(i.lastSendToContactAt!.toISOString()).toBe(new Date(now.getTime() - 5_000).toISOString());
  });

  it('chat and session fields: last inbound, state, restriction, kill switch, days since link, mode', async () => {
    const before = new Date(now.getTime() - 86_400_000);
    await inbound(DM, 'IN-1', before);
    const i = await build(DM);
    expect(i.chat.kind).toBe('dm');
    expect(i.chat.lastInboundAt!.toISOString()).toBe(before.toISOString());
    expect(i.session).toEqual({ state: 'connected', restriction: 'none', daysSinceLink: 30, killSwitch: 'off' });
    expect(i.mode).toBe('approve');
    expect(i.nightAllowed).toBe(false);
    expect(i.baseline).toEqual({ perHour: 100, perDay: 1000 });

    await t(c => c.query("UPDATE wa_sessions SET restriction_state = 'first_warning', kill_switch = 'approve_only' WHERE id = $1", [A.sessionId]));
    await t(c => c.query("UPDATE chats SET reply_mode = 'autopilot' WHERE id = $1", [chatId(DM)]));
    const i2 = await build(DM);
    expect(i2.session.restriction).toBe('first_warning');
    expect(i2.session.killSwitch).toBe('approve_only');
    expect(i2.mode).toBe('autopilot');
    // Guarding a claimed outbox item: who queued the send decides the mode, not the chat's default.
    const agentSend = await withTenant(db.app, A.accountId, c => buildSendGuardInput({
      db: c, chatId: chatId(DM), now, nightAllowed: false, baseline: null, by: 'agent',
    }));
    expect(agentSend.mode).toBe('approve');
  });

  it('group chats carry admins_only (groups.announce) and agentIsAdmin; no group row = undefined', async () => {
    const g = await build(GROUP);
    expect(g.chat.kind).toBe('group');
    expect(g.chat.adminsOnly).toBe(false);
    expect(g.chat.agentIsAdmin).toBe(true);

    const noRow = await build(DM2, null);
    expect(noRow.chat.adminsOnly).toBeUndefined();
    expect(noRow.chat.agentIsAdmin).toBeUndefined();
    expect(noRow.baseline).toBeNull();
  });
});

describe('checkChatSendGuard: the send-time decision', () => {
  it('passes a healthy chat with no pacing wait when the last send is old', async () => {
    await inbound(DM, 'OK-1', new Date(now.getTime() - 3600_000));
    await ourSend(DM, new Date(now.getTime() - 60_000), 'ok1'); // more than 30 s ago
    const g = await guard(DM);
    expect(g.ok).toBe(true);
    expect(g.waitMs).toBe(0);
  });

  it('paces: waitMs covers 20 s since any send and 30 s since the last send to this contact', async () => {
    await inbound(DM, 'P-1', new Date(now.getTime() - 3600_000));
    await ourSend(DM, new Date(now.getTime() - 25_000), 'p1'); // 20 s gap met, 30 s not
    const g = await guard(DM);
    expect(g.ok).toBe(true);
    expect(g.waitMs).toBe(5_000);
  });

  it('collects the plan 4.13 blocking reasons from the database state', async () => {
    const late = new Date('2026-03-10T18:30:00Z'); // 22:30 Dubai: quiet hours too
    await t(c => c.query("UPDATE wa_sessions SET state = 'needs_relink', restriction_state = 'second_warning', kill_switch = 'view_only', linked_at = $2 WHERE id = $1",
      [A.sessionId, new Date(late.getTime() - 2 * 86_400_000).toISOString()]));
    await t(c => c.query('UPDATE chats SET last_inbound_at = $2 WHERE id = $1',
      [chatId(DM2), new Date(late.getTime() - 40 * 86_400_000).toISOString()]));
    // Four sends to this contact within the hour: over an hourly limit of 1 and the contact cap of 4.
    for (let k = 0; k < 4; k++) await ourSend(DM2, new Date(late.getTime() - 300_000), `r${k}`);

    const g = await guard(DM2, { now: late, baseline: { perHour: 1, perDay: 1 } });
    expect(g.ok).toBe(false);
    expect(g.reasons).toEqual([
      'session_not_connected', 'kill_switch', 'restricted', 'no_recent_inbound', 'warmup',
      'daily_limit', 'hourly_limit', 'contact_limit', 'quiet_hours',
    ]);
  });

  it('quiet hours wait until 08:00 Dubai; nightAllowed is an argument, no column stores it', async () => {
    const late = new Date('2026-03-10T18:30:00Z'); // 22:30 Dubai
    await inbound(DM, 'QH-1', new Date(late.getTime() - 3600_000));
    expect(await guard(DM, { now: late, baseline: null }))
      .toEqual({ ok: false, reasons: ['quiet_hours'], waitMs: 9.5 * 3600_000 });
    const night = await guard(DM, { now: late, nightAllowed: true, baseline: null });
    expect(night.ok).toBe(true);
    expect(night.waitMs).toBe(0);
  });

  it('group admins-only blocks a non-admin agent but not an admin one', async () => {
    await inbound(GROUP, 'GA-1', new Date(now.getTime() - 3600_000), 'group', '970000000001@lid');
    await t(c => c.query('UPDATE groups SET announce = true, agent_is_admin = false WHERE jid = $1', [GROUP]));
    const blocked = await guard(GROUP, { baseline: null });
    expect(blocked.reasons).toContain('admins_only');
    await t(c => c.query('UPDATE groups SET agent_is_admin = true WHERE jid = $1', [GROUP]));
    const allowed = await guard(GROUP, { baseline: null });
    expect(allowed.reasons).not.toContain('admins_only');
    expect(allowed.ok).toBe(true);
  });

  it('keeps tenants apart: another account cannot read this chat', async () => {
    const B = await seedAccount(db, 'B');
    await expect(withTenant(db.app, B.accountId, c => buildSendGuardInput({
      db: c, chatId: chatId(DM), now, nightAllowed: false, baseline: null,
    }))).rejects.toThrow();
  });
});

describe('humanReplied (plan 4.10 "human wins")', () => {
  it('is true for a phone-typed from_me message after the given time', async () => {
    await phoneSend(DM, 'HR-1', new Date(now.getTime() - 30_000));
    expect(await t(c => humanReplied(c, chatId(DM), new Date(now.getTime() - 60_000)))).toBe(true);
  });

  it('is false for our own sends and for the contact\u2019s messages', async () => {
    await ourSend(DM2, new Date(now.getTime() - 30_000), 'hr2');
    await inbound(DM2, 'HR-IN', new Date(now.getTime() - 20_000));
    expect(await t(c => humanReplied(c, chatId(DM2), new Date(now.getTime() - 60_000)))).toBe(false);
  });

  it('is false when the only from_me messages are older than the given time', async () => {
    await phoneSend(GROUP, 'HR-OLD', new Date(now.getTime() - 120_000), 'group');
    expect(await t(c => humanReplied(c, chatId(GROUP), new Date(now.getTime() - 60_000)))).toBe(false);
    expect(await t(c => humanReplied(c, chatId(GROUP), new Date(now.getTime() - 180_000)))).toBe(true);
  });

  it('a cancelled or queued send of ours is not a human reply', async () => {
    const e = await withTenant(db.app, A.accountId, c => sqlPipeline.enqueueSend(c, A.accountId, {
      chatId: chatId(DM), text: 'never went', idempotencyKey: 'hr3', by: 'agent' }));
    await withTenant(db.app, A.accountId, c => sqlPipeline.cancelSend(c, e.messageId, 'human_wins'));
    expect(await t(c => humanReplied(c, chatId(DM), new Date(now.getTime() - 3_600_000)))).toBe(false);
  });
});
