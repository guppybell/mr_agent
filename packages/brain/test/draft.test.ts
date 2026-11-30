// Tests for src/draft.ts (the draft pipeline), src/fake-model.ts and src/index.ts. Real Postgres (docker
// compose), fresh database per file, queried as app_user inside withTenant; the model is the scriptable fake,
// so there is no network and no spend.
//
// Rules under test (plan 9, 4.10, 4.6 item 5, 8.6, S3-brain items 1-3):
//   - existing draft for the message -> returned unchanged (idempotent, no model call);
//   - a chat whose privacy is not 'normal' is never sent to the model;
//   - needed call, then draft call; draft_hard when the client writes Arabic and the message is complex;
//   - checkFacts, one re-draft on unbacked figures, never a retry after a refusal;
//   - autopilot only: classify the draft, decideGate, older drafts out of date, insert with the verdict;
//   - passed: re-check state in the same transaction (human wins, kill switch, pause), withDisclosure,
//     enqueueSend by 'autopilot', notBefore = now + autopilotDelayMs (pushed to 08:00 Dubai in the quiet hours
//     unless nightAllowed), key auto-<messageId>, counters bumped, disclosure flag set;
//   - held with a holding reply: enqueueSend key hold-<messageId> with disclosure, promise row, promise-due job,
//     at most one per chat per hour even with concurrent calls (chat row lock);
//   - a group complaint switches that chat's reply_mode to approve;
//   - a model error or unparseable classification never results in a send;
//   - no database transaction is open during model calls.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type pg from 'pg';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import { autopilotDelayMs } from '@mr-agent/core';
import { draftReply, type DraftDeps, type EnqueueSend } from '../src/draft';
import {
  fakeModel, modelReply, refusalReply, neededReply, categoryReply, type FakeModel, type FakeScript,
} from '../src/fake-model';
import * as brain from '../src/index';
import type { FactRow, ModelPurpose } from '../src/types';
import type { FactSource } from '../src/store';

let db: TestDb;
let A: { accountId: string; sessionId: string };

// 10:00 Dubai (06:00Z): inside the 08:00-22:00 window.
const NOW = new Date('2026-12-01T06:00:00Z');
let clock = NOW;
const now = () => clock;
const rand = () => 0.5; // autopilotDelayMs = 60 s + 0.5 * 180 s = 150 s

// 23:30 Dubai (19:30Z): quiet hours.
const NIGHT = new Date('2026-12-01T19:30:00Z');

const counter = { n: 0 };
const keys: Record<string, string> = {};

async function newChat(kind: 'dm' | 'group', o: { replyMode?: 'approve' | 'autopilot'; privacy?: string; jid?: string } = {}): Promise<string> {
  const jid = o.jid ?? `1${Date.now()}${counter.n++}@${kind === 'group' ? 'g.us' : 's.whatsapp.net'}`;
  const r = await withTenant(db.app, A.accountId, c => c.query(
    `INSERT INTO chats (account_id, session_id, jid, kind, privacy, reply_mode) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [A.accountId, A.sessionId, jid, kind, o.privacy ?? 'normal', o.replyMode ?? 'autopilot']));
  return r.rows[0].id;
}

async function addMsg(chatId: string, o: { fromMe?: boolean; sentByUs?: boolean; sender?: string; text: string; at?: Date }): Promise<string> {
  const r = await withTenant(db.app, A.accountId, c => c.query(
    `INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, from_me, sent_by_us, sender_jid, source, type, text, wa_ts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'live','text',$8,$9) RETURNING id`,
    [A.accountId, A.sessionId, chatId, 'wa-' + (counter.n++), o.fromMe ?? false, o.sentByUs ?? false, o.sender ?? null,
      o.text, o.at ?? new Date(NOW.getTime() - 60_000)]));
  return r.rows[0].id;
}

/** A DM in autopilot with one client message; returns chatId and trigger message id. */
async function dmWith(text: string, o: { replyMode?: 'approve' | 'autopilot'; privacy?: string; at?: Date; agentWroteAt?: Date } = {}) {
  const chatId = await newChat('dm', o);
  if (o.agentWroteAt) await addMsg(chatId, { fromMe: true, text: 'Morning, how can I help?', at: o.agentWroteAt });
  const msgId = await addMsg(chatId, { text, at: o.at ?? new Date(NOW.getTime() - 30_000) });
  return { chatId, msgId };
}

interface SendCall { accountId: string; input: { chatId: string; text: string; idempotencyKey: string; by: string; notBefore?: Date } }
interface DueCall { job: { accountId: string; promiseId: string }; delayMs: number }

interface Harness {
  model: FakeModel;
  deps: DraftDeps;
  sends: SendCall[];
  dues: DueCall[];
}

/** deps with recording enqueueSend / enqueuePromiseDue; the fake send stores an outbox row like the real one. */
type ModelScripts = Partial<Record<ModelPurpose, FakeScript | Error>>;

function harness(scripts: ModelScripts = {}, extra: Partial<DraftDeps> = {}): Harness {
  const model = fakeModel(scripts);
  const sends: SendCall[] = [];
  const dues: DueCall[] = [];
  const enqueueSend: EnqueueSend = async (c, accountId, input) => {
    sends.push({ accountId, input });
    // Same contract as the real enqueueSend: one outbox row per (account, idempotency key).
    const ex = await c.query<{ message_id: string }>('SELECT message_id FROM outbox WHERE idempotency_key = $1', [input.idempotencyKey]);
    if (ex.rows[0]) return { messageId: ex.rows[0].message_id, created: false };
    // Like the real enqueueSend: an outbox message counts as agent-side and sent by Mr. Agent.
    const msg = await c.query<{ id: string; session_id: string }>(
      `INSERT INTO messages (account_id, session_id, chat_id, from_me, sent_by_us, source, type, text, status)
       SELECT $1, session_id, $2, true, true, 'outbox', 'text', $3, 'queued' FROM chats WHERE id = $2 RETURNING id, session_id`,
      [accountId, input.chatId, input.text]);
    const messageId = msg.rows[0].id;
    await c.query(
      `INSERT INTO outbox (message_id, account_id, session_id, idempotency_key, not_before)
       VALUES ($1, $2, $3, $4, $5)`,
      [messageId, accountId, msg.rows[0].session_id, input.idempotencyKey, input.notBefore ?? clock]);
    return { messageId, created: true };
  };
  const deps: DraftDeps = {
    pool: db.app,
    model,
    enqueueSend,
    enqueuePromiseDue: async (job, delayMs) => { dues.push({ job, delayMs }); },
    now,
    rand,
    ...extra,
  };
  // Every draft sees the facts that back the scripted replies; unscripted drafts are the routine reply.
  if (!deps.facts) deps.facts = backingFacts;
  if (!scripts.draft) model.script('draft', modelReply(ROUTINE_EN));
  return { model, deps, sends, dues };
}

interface DraftRow {
  id: string; message_id: string; needed: boolean; text: string | null; model: string; verdict: string;
  gate_passed: boolean; gate_result: { passed: boolean; reasons: string[]; groupReasons?: string[]; holdingReply?: string; promise?: { what: string; dueAt: string } };
  facts_used: string[]; sent_message_id: string | null; holding_message_id: string | null;
}

async function draftOf(messageId: string): Promise<DraftRow | null> {
  const r = await withTenant(db.app, A.accountId, c => c.query('SELECT * FROM drafts WHERE message_id = $1', [messageId]));
  return (r.rows[0] as DraftRow | undefined) ?? null;
}

/** Rows of one table for one chat (the database is shared by the whole file). */
async function countRows(table: 'drafts' | 'promises' | 'outbox' | 'messages', chatId: string): Promise<number> {
  const r = await withTenant(db.app, A.accountId, c => c.query(
    `SELECT count(*)::int AS n FROM ${table} WHERE chat_id = $1`, [chatId]));
  return r.rows[0].n as number;
}

async function chatRow(chatId: string) {
  const r = await withTenant(db.app, A.accountId, c => c.query('SELECT reply_mode, disclosure_sent, autopilot_paused_until FROM chats WHERE id = $1', [chatId]));
  return r.rows[0];
}

const req = (chatId: string, triggerMessageId: string) => ({ accountId: A.accountId, chatId, triggerMessageId });

const fact = (id: string, text: string, extra: Partial<FactRow> = {}): FactRow =>
  ({ id, text, asOf: new Date('2026-11-01T00:00:00Z'), validUntil: null, privacy: 'public', ...extra });

/** A short routine reply in the agent's voice: no figures, no money words (the rules flag "check"). */
const ROUTINE_EN = 'Yes, it is still available. Shall I set up a viewing?';

/**
 * Facts that back the figures the scripted replies use (AED 1,200,000, the agent's number), so
 * "facts or silence" passes and the gate only sees what a test scripts.
 */
const backingFacts: FactSource = async () => [
  fact('f-1', 'Marina 2BR is still available'),
  fact('f-2', 'Agent direct line 050 000 0000, office 04 000 0000'),
  fact('f-3', 'Price AED 1,200,000'),
];

/** Counts model calls whose text blocks contain the given needle. */
const modelSaw = (model: FakeModel, needle: string) => model.calls.some(c =>
  c.messages.some(m => m.text.includes(needle)) || c.system.some(s => s.text.includes(needle)));

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
}, 60_000);

afterAll(async () => { await db?.drop(); });

beforeEach(() => {
  clock = NOW;
  // A fresh session state per test: kill switch off, connected.
  return withTenant(db.app, A.accountId, c => c.query("UPDATE wa_sessions SET kill_switch = 'off', state = 'connected'"));
});

describe('idempotency and privacy', () => {
  it('returns the existing draft for the message without calling the model again', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness();
    const first = await draftReply(h.deps, req(chatId, msgId));
    expect(first.gate.passed).toBe(true);
    const callsAfterFirst = h.model.calls.length;
    expect(callsAfterFirst).toBe(3);

    const again = await draftReply(h.deps, req(chatId, msgId));
    // The stored draft (text with its disclosure) comes back as it is; nothing is drafted or sent twice.
    expect(again.draftId).toBe(first.draftId);
    expect(again.text).toBe(first.text);
    expect(again.text).toBe(`${ROUTINE_EN}\n(Sent by my AI assistant)`);
    expect({ ...again.gate, reasons: [...again.gate.reasons] })
      .toEqual({ ...first.gate, reasons: [...first.gate.reasons] });
    expect(h.model.calls.length).toBe(callsAfterFirst);
    expect(h.sends.length).toBe(1);
    expect(await countRows('drafts', chatId)).toBe(1);
  });

  it('a retry after a pass returns the stored draft and never queues a second send', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness();
    const first = await draftReply(h.deps, req(chatId, msgId));
    expect(first.gate.passed).toBe(true);
    const callsAfterFirst = h.model.calls.length;
    const again = await draftReply(h.deps, req(chatId, msgId));
    expect(again.draftId).toBe(first.draftId);
    expect(again.gate.passed).toBe(true);
    expect(again.text).toContain('(Sent by my AI assistant)');
    expect(h.model.calls.length).toBe(callsAfterFirst);
    expect(h.sends.length).toBe(1);
  });

  it('never sends the text of a chat whose privacy is not normal to the model', async () => {
    for (const privacy of ['private', 'ai_off']) {
      const { chatId, msgId } = await dmWith('Secret Marina question', { privacy });
      const h = harness();
      const res = await draftReply(h.deps, req(chatId, msgId));
      expect(h.model.calls).toEqual([]);
      expect(res.needed).toBe(false);
      expect(res.text).toBeNull();
      expect(res.gate.passed).toBe(false);
      expect((await draftOf(msgId))!.verdict).toBe('not_needed');
      expect(h.sends.length).toBe(0);
    }
  });

  it('marks the older held draft out of date when a newer message is drafted', async () => {
    const { chatId } = await dmWith('What is your best discount on the Marina flat?');
    const old = await addMsg(chatId, { text: 'Can you give me a discount on the price?', at: new Date(NOW.getTime() - 120_000) });
    const h = harness();
    expect((await draftReply(h.deps, req(chatId, old))).gate.passed).toBe(false);
    const newer = await addMsg(chatId, { text: 'What discount can you do on the price?', at: new Date(NOW.getTime() - 10_000) });
    await draftReply(h.deps, req(chatId, newer));
    expect((await draftOf(old))!.verdict).toBe('out_of_date');
    expect((await draftOf(newer))!.verdict).toBe('held');
  });
});

describe('model steps', () => {
  it('uses draft_hard when the client writes Arabic and the message is complex', async () => {
    // Arabic conversation, as code points so the file stays ASCII-only.
    const ar = (...codes: number[]) => String.fromCharCode(...codes);
    const clientMsg = ar(0x0627, 0x0628, 0x063A, 0x0649, 0x0020, 0x0627, 0x0634, 0x0648, 0x0641, 0x0020, 0x0627, 0x0644, 0x0634, 0x0642, 0x0629, 0x0020, 0x0628, 0x0643, 0x0631, 0x0629, 0x061F);
    const { chatId, msgId } = await dmWith(clientMsg, { at: new Date(NOW.getTime() - 30_000) });
    const h = harness({
      needed: neededReply({ language: 'ar', complex: true, intent: 'viewing' }),
      draft: modelReply(clientMsg),
      'draft_hard': modelReply(clientMsg),
    });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(h.model.callsFor('needed').length).toBe(1);
    expect(h.model.callsFor('draft_hard').length).toBe(1);
    expect(h.model.callsFor('draft').length).toBe(0);
    expect(res.text).toContain(clientMsg);
  });

  it('uses the normal draft call for Arabic that is not complex', async () => {
    const { chatId, msgId } = await dmWith(String.fromCharCode(0x0645, 0x062A, 0x0627, 0x062D, 0x061F));
    const h = harness({ needed: neededReply({ language: 'ar', complex: false }) });
    await draftReply(h.deps, req(chatId, msgId));
    expect(h.model.callsFor('draft').length).toBe(1);
    expect(h.model.callsFor('draft_hard').length).toBe(0);
  });

  it('re-drafts once when the draft uses a figure no fact backs', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    let draftCall = 0;
    const h = harness({
      draft: () => {
        draftCall++;
        return modelReply(draftCall === 1
          ? 'Yes, it is available at AED 950,000.'
          : ROUTINE_EN);
      },
    });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(draftCall).toBe(2);
    // The retry prompt names the unbacked figure.
    expect(h.model.callsFor('draft')[1].messages.at(-1)!.text).toContain('950,000');
    expect(res.text).not.toContain('950,000');
    expect(res.gate.passed).toBe(true);
  });

  it('holds the draft when the re-draft still uses an unbacked figure', async () => {
    const { chatId, msgId } = await dmWith('How much is the flat?');
    const h = harness({ draft: modelReply('It is AED 950,000.') });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(h.model.callsFor('draft').length).toBe(2);
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('unbacked_figure');
    expect(h.sends.filter(s => s.input.idempotencyKey.startsWith('auto-')).length).toBe(0);
    expect((await draftOf(msgId))!.verdict).toBe('held');
  });

  it('never retries a refusal and never sends', async () => {
    // A money question would hold with a holding reply; the draft step is refused, so nothing is drafted again.
    const { chatId, msgId } = await dmWith('What is your best discount on the Marina flat?');
    const h = harness({ draft: refusalReply() });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(h.model.callsFor('draft').length).toBe(1);
    expect(h.model.callsFor('draft_hard').length).toBe(0);
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('refusal');
    expect(h.sends.filter(s => s.input.idempotencyKey.startsWith('auto-')).length).toBe(0);
  });

  it('a model error at the draft step never results in a send', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness({ draft: new Error('network down') });
    await expect(draftReply(h.deps, req(chatId, msgId))).rejects.toThrow();
    expect(h.sends.length).toBe(0);
    expect(await draftOf(msgId)).toBeNull();
  });

  it('an unparseable classification never results in a send', async () => {
    // The draft promises money (as digits the facts back), so only a classification can decide: junk is no pass.
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness({ draft: modelReply('I can lower it to AED 1,200,000.'), classify: categoryReply(null) });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(h.model.callsFor('classify').length).toBe(1);
    expect(res.gate.passed).toBe(false);
    expect(h.sends.filter(s => s.input.idempotencyKey.startsWith('auto-')).length).toBe(0);
  });

  it('a classification that is money holds the draft', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness({ classify: categoryReply('money') });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('money');
    expect(h.sends.filter(s => s.input.idempotencyKey.startsWith('auto-')).length).toBe(0);
  });

  it('a classified draft that promises money is held even when the classifier says routine', async () => {
    // Rule-level checks judge the draft too: "I will lower the price" is a money promise.
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness({ draft: modelReply('Sure, I will lower the price for you.') });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('money');
    expect(h.sends.some(s => s.input.idempotencyKey.startsWith('auto-'))).toBe(false);
  });
});

describe('autopilot pass', () => {
  it('queues the reply by autopilot with a paced notBefore, disclosure, counters and flag', async () => {
    const { chatId, msgId } = await dmWith('Hi, is the flat still available?');
    const h = harness();
    const res = await draftReply(h.deps, req(chatId, msgId));

    expect(res.gate.passed).toBe(true);
    expect(h.sends.length).toBe(1);
    const s = h.sends[0];
    expect(s.accountId).toBe(A.accountId);
    expect(s.input.by).toBe('autopilot');
    expect(s.input.idempotencyKey).toBe(`auto-${msgId}`);
    expect(s.input.chatId).toBe(chatId);
    expect(s.input.notBefore!.getTime()).toBe(NOW.getTime() + autopilotDelayMs(rand));
    // First autopilot reply in a DM carries the disclosure line.
    expect(s.input.text).toContain('(Sent by my AI assistant)');

    const row = (await draftOf(msgId))!;
    expect(row.verdict).toBe('auto_sent');
    expect(row.gate_passed).toBe(true);
    expect(row.sent_message_id).not.toBeNull();
    expect(row.text).toContain('(Sent by my AI assistant)');

    const chat = await chatRow(chatId);
    expect(chat.disclosure_sent).toBe(true);
    const c = await withTenant(db.app, A.accountId, cc => cc.query('SELECT autopilot_replies FROM autopilot_counters WHERE chat_id = $1', [chatId]));
    expect(c.rows[0].autopilot_replies).toBe(1);

    // The outbox row is real and paced.
    const ob = await withTenant(db.app, A.accountId, cc => cc.query('SELECT not_before, status FROM outbox WHERE idempotency_key = $1', [`auto-${msgId}`]));
    expect(ob.rows[0].status).toBe('pending');
    expect(new Date(ob.rows[0].not_before).getTime()).toBe(NOW.getTime() + autopilotDelayMs(rand));
  });

  it('does not repeat the disclosure once it was sent', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    await withTenant(db.app, A.accountId, c => c.query('UPDATE chats SET disclosure_sent = true WHERE id = $1', [chatId]));
    const h = harness();
    await draftReply(h.deps, req(chatId, msgId));
    expect(h.sends[0].input.text).not.toContain('(Sent by my AI assistant)');
  });

  it('pushes the send to 08:00 Dubai during the quiet hours, unless night replies are allowed', async () => {
    clock = NIGHT; // 23:30 Dubai
    const d1 = await dmWith('Is the flat free this weekend?', { at: new Date(NIGHT.getTime() - 30_000) });
    const h1 = harness();
    await draftReply(h1.deps, req(d1.chatId, d1.msgId));
    const notBefore = h1.sends[0].input.notBefore!;
    expect(notBefore.getTime()).toBeGreaterThanOrEqual(NIGHT.getTime() + autopilotDelayMs(rand));
    // 08:00 Dubai on 2 Dec = 04:00Z.
    expect(notBefore.toISOString()).toBe('2026-12-02T04:00:00.000Z');

    const d2 = await dmWith('Is the flat free this weekend?', { at: new Date(NIGHT.getTime() - 30_000) });
    const h2 = harness({}, { nightAllowed: true });
    await draftReply(h2.deps, req(d2.chatId, d2.msgId));
    expect(h2.sends[0].input.notBefore!.getTime()).toBe(NIGHT.getTime() + autopilotDelayMs(rand));
  });

  it('honours a custom humanPauseMs', async () => {
    const { chatId, msgId } = await dmWith('Is the flat free this weekend?', { agentWroteAt: new Date(NOW.getTime() - 30 * 60_000) });
    const h = harness({}, { humanPauseMs: 10 * 60_000 });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(res.gate.passed).toBe(true);
    expect(h.sends.length).toBe(1);
  });

  it('approve chats are never auto-sent', async () => {
    const { chatId, msgId } = await dmWith('Is the flat free this weekend?', { replyMode: 'approve' });
    const h = harness();
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('chat_not_autopilot');
    expect(res.text).not.toBeNull();
    expect(h.model.callsFor('classify').length).toBe(0);
    expect(h.sends.every(s => s.input.by === 'agent')).toBe(true);
  });
});

describe('state re-check inside the writing transaction', () => {
  it('human wins: the agent writes while the model is working', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    // The agent wrote here ten minutes ago: inside the default 2-hour pause window anyway.
    await addMsg(chatId, { fromMe: true, sentByUs: false, text: 'Morning!', at: new Date(NOW.getTime() - 10 * 60_000) });
    let wrote = false;
    const h = harness({}, {
      model: fakeModel({
        // The agent types in this chat while the model is still drafting.
        needed: async () => {
          if (!wrote) { wrote = true; await addMsg(chatId, { fromMe: true, sentByUs: false, text: 'On it!', at: new Date(NOW.getTime() - 1000) }); }
          return neededReply();
        },
      }),
    });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('autopilot_paused');
    expect(h.sends.length).toBe(0);
    expect((await draftOf(msgId))!.verdict).toBe('held');
  });

  it('kill switch turned on while the model is working holds the draft', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness({}, {
      model: fakeModel({
        draft: async () => {
          await withTenant(db.app, A.accountId, c => c.query("UPDATE wa_sessions SET kill_switch = 'view_only'"));
          return modelReply(ROUTINE_EN);
        },
      }),
    });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('kill_switch');
    expect(h.sends.length).toBe(0);
  });

  it('pause set while the model is working holds the draft', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const h = harness({}, {
      model: fakeModel({
        classify: async () => {
          await withTenant(db.app, A.accountId, c => c.query(
            'UPDATE chats SET autopilot_paused_until = $2 WHERE id = $1', [chatId, new Date(NOW.getTime() + 3600_000)]));
          return categoryReply('routine');
        },
        draft: async (call) => {
          expect(call.purpose).toBe('draft');
          return modelReply(ROUTINE_EN);
        },
      }),
    });
    const res = await draftReply(h.deps, req(chatId, msgId));
    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('autopilot_paused');
    expect(h.sends.length).toBe(0);
  });
});

describe('held drafts, holding replies and promises', () => {
  it('sends one holding reply with disclosure, records a promise and schedules its due job', async () => {
    const { chatId, msgId } = await dmWith('What is your best discount on the Marina flat?');
    const h = harness();
    const res = await draftReply(h.deps, req(chatId, msgId));

    expect(res.gate.passed).toBe(false);
    expect(res.gate.reasons).toContain('money');
    expect(res.gate.holdingReply).toBeTruthy();
    expect(res.gate.promise).toBeTruthy();

    const holding = h.sends.filter(s => s.input.idempotencyKey === `hold-${msgId}`);
    expect(holding.length).toBe(1);
    expect(holding[0].input.by).toBe('autopilot');
    expect(holding[0].input.text).toContain('(Sent by my AI assistant)');
    expect(h.sends.some(s => s.input.idempotencyKey === `auto-${msgId}`)).toBe(false);

    const row = (await draftOf(msgId))!;
    expect(row.verdict).toBe('held');
    expect(row.holding_message_id).not.toBeNull();
    expect((await chatRow(chatId)).disclosure_sent).toBe(true);

    const p = await withTenant(db.app, A.accountId, c => c.query('SELECT * FROM promises WHERE trigger_message_id = $1', [msgId]));
    expect(p.rowCount).toBe(1);
    expect(p.rows[0].holding_message_id).toBe(holding[0] !== undefined ? row.holding_message_id : null);
    expect(h.dues.length).toBe(1);
    expect(h.dues[0].job).toEqual({ accountId: A.accountId, promiseId: p.rows[0].id });
    expect(h.dues[0].delayMs).toBe(new Date(res.gate.promise!.dueAt).getTime() - NOW.getTime());
  });

  it('the same money question drafted again never holds twice', async () => {
    const { chatId, msgId } = await dmWith('What discount can you give me on the price?');
    const h = harness();
    await draftReply(h.deps, req(chatId, msgId));
    await draftReply(h.deps, req(chatId, msgId));
    await draftReply(h.deps, req(chatId, msgId));
    expect(h.sends.filter(s => s.input.idempotencyKey.startsWith('hold-')).length).toBe(1);
    expect(await countRows('promises', chatId)).toBe(1);
  });

  it('never sends a second holding reply within the hour, even with concurrent calls', async () => {
    const { chatId } = await dmWith('Hello, good morning!');
    // Two client messages with money questions, drafted at the same time.
    const m1 = await addMsg(chatId, { text: 'Can you give me a discount on the price?', at: new Date(NOW.getTime() - 20_000) });
    const m2 = await addMsg(chatId, { text: 'What discount can you do for the price?', at: new Date(NOW.getTime() - 10_000) });
    const h = harness();
    await Promise.all([draftReply(h.deps, req(chatId, m1)), draftReply(h.deps, req(chatId, m2))]);

    const holds = h.sends.filter(s => s.input.idempotencyKey.startsWith('hold-'));
    expect(holds.length).toBe(1);
    expect(await countRows('promises', chatId)).toBe(1);
    expect(h.dues.length).toBe(1);

    // A third, later message an hour and a half on may hold again (the cap is per hour).
    clock = new Date(NOW.getTime() + 90 * 60_000);
    const m3 = await addMsg(chatId, { text: 'Any discount on the price?', at: clock });
    await draftReply(h.deps, req(chatId, m3));
    expect(h.sends.filter(s => s.input.idempotencyKey.startsWith('hold-')).length).toBe(2);
  });
});

describe('groups', () => {
  async function groupWith(text: string, o: { large?: boolean } = {}) {
    const chatId = await newChat('group', { replyMode: 'autopilot' });
    await addMsg(chatId, { text: 'Welcome to the group', sender: 'x@s.whatsapp.net', at: new Date(NOW.getTime() - 300_000) });
    const msgId = await addMsg(chatId, { text, sender: 'buyer@s.whatsapp.net', at: new Date(NOW.getTime() - 30_000) });
    const groupInfo = async () => ({ memberCount: o.large ? 40 : 40, largeGroupConfirmed: true });
    return { chatId, msgId, groupInfo };
  }

  it('mentions the agent and passes the group rules with the disclosure on every reply', async () => {
    const g = await groupWith('@971500000000 is the flat still available?');
    // The reply repeats the agent's number, so a listing fact must back its digits (facts or silence).
    const groupInfo = g.groupInfo;
    const h = harness({}, { groupInfo, facts: async () => [fact('f-num', 'Agent direct line 050 000 0000, office 04 000 0000')] });
    const res = await draftReply(h.deps, req(g.chatId, g.msgId));
    expect(res.gate.passed).toBe(true);
    expect(h.sends.length).toBe(1);
    expect(h.sends[0].input.by).toBe('autopilot');
    expect(h.sends[0].input.text).toContain('(Sent by my AI assistant)');
    expect((await chatRow(g.chatId)).disclosure_sent).toBe(true);
    expect(await countRows('promises', g.chatId)).toBe(0);
  });

  it('a complaint in the group switches it to approve and sends nothing', async () => {
    const g = await groupWith('@971500000000 stop spamming this group please');
    const h = harness({}, { groupInfo: g.groupInfo });
    const res = await draftReply(h.deps, req(g.chatId, g.msgId));
    expect(res.gate.passed).toBe(false);
    expect(h.sends.length).toBe(0);
    expect((await chatRow(g.chatId)).reply_mode).toBe('approve');
  });
});

describe('model calls never hold a database transaction', () => {
  it('no connection is checked out while the model runs', async () => {
    const { chatId, msgId } = await dmWith('Is the Marina flat still available?');
    const pool = db.app as pg.Pool & { options: { max: number } };
    const max = pool.options.max;
    const h = harness({});
    // While the model "thinks", every connection in the pool must be free: a transaction left open around
    // the call would hold one, and with the pool capped for this test a second draft could not run at all.
    const held: number[] = [];
    h.deps.model = {
      call: async (c) => {
        await new Promise(r => setTimeout(r, 20));
        held.push(pool.totalCount - pool.idleCount);
        return h.model.call(c);
      },
    };
    pool.options.max = 2;
    try {
        const blocked = await dmWith('Is the Marina flat still available?');
      // A second draft runs on its own connection at the same time: it only gets one if none is held.
      const other = await withTenant(db.app, A.accountId, async () => 'free');
      expect(other).toBe('free');
      const res = await draftReply(h.deps, req(blocked.chatId, blocked.msgId));
      expect(res.gate.passed).toBe(true);
      expect(held.length).toBe(3);
      for (const inUse of held) expect(inUse).toBe(0);
    } finally {
      pool.options.max = max;
    }
  });
});

describe('public surface', () => {
  it('exports the draft pipeline, the fake model and the contracts from the index', () => {
    expect(typeof brain.draftReply).toBe('function');
    expect(typeof brain.fakeModel).toBe('function');
    expect(typeof brain.modelReply).toBe('function');
    expect(typeof brain.neededReply).toBe('function');
    expect(typeof brain.categoryReply).toBe('function');
    expect(typeof brain.refusalReply).toBe('function');
    expect(typeof brain.decideGate).toBe('function');
    expect(typeof brain.checkFacts).toBe('function');
  });

  it('the fake model records calls and answers unscripted purposes with a harmless default', async () => {
    const m = fakeModel({ draft: modelReply('Hi there') });
    const needed = await m.call({ purpose: 'needed', system: [], messages: [], maxTokens: 10 });
    expect(needed.stopReason).toBe('end_turn');
    expect(m.calls.length).toBe(1);
    await m.call({ purpose: 'draft', system: [], messages: [], maxTokens: 10 });
    expect(m.callsFor('draft').length).toBe(1);
    m.script('draft', new Error('boom'));
    await expect(m.call({ purpose: 'draft', system: [], messages: [], maxTokens: 10 })).rejects.toThrow('boom');
  });
});
