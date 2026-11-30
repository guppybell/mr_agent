// The draft pipeline (plan 9, 4.10 autopilot, 4.6 item 5 groups, 8.6 quiet hours). Tests: test/draft.test.ts.
//
// Flow: idempotent first (an existing draft row for the message is returned), load the context inside
// withTenant, never send text in a chat that is not 'normal' to the model, "draft needed?" (Haiku), the
// draft call (draft_hard for Arabic + complex), "facts or silence" with ONE re-draft, never retry a refusal,
// and in autopilot only: classify the draft, decideGate, mark older drafts out of date, insert the draft.
// Passed drafts are re-checked inside the writing transaction (human wins, kill switch, pause), get the
// disclosure line, are enqueued by 'autopilot' with a paced notBefore, and bump the counters.
// Held drafts with a holding reply enqueue it (at most one per chat per hour, enforced by a chat row lock),
// insert a promise and schedule its due job. A group complaint switches that group back to Approve.
//
// The gate's rules still hold as a backstop: rule money / commitment / complaint / wants-agent on the client
// message never sends, and the client's "draft needed?" category holds on its own (it only passes when the
// classifier was not asked, the message was not needed, and every other check passed).
// Model calls never run inside a database transaction: context is loaded, the connection is released, the
// model is called, then one short transaction writes the result.
import type { Pool, PoolClient } from 'pg';
import type { DraftRequest, DraftResult, GateReason, GateResult } from '@mr-agent/shared';
import type { EnqueueSendInput, PromiseJob } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import { autopilotDelayMs, checkSendGuard, isComplaint } from '@mr-agent/core';
import { isAddressed } from './gate';
import type { Category, ModelClient, NeededResult } from './types';
import type { FactSource, GroupInfoSource } from './store';
import {
  loadDraftContext, loadDraftByMessage, insertDraft, markOlderDraftsOutOfDate, setDraftSend, insertPromise,
  bumpCounters, setDisclosureSent,
} from './store';
import { buildNeededCall, buildDraftCall, buildClassifyDraftCall, parseNeeded, parseCategory } from './prompt';
import { checkFacts } from './facts-check';
import { detectLanguage } from './language';
import { ruleFlags } from './rules';
import { decideGate, withDisclosure } from './gate';

/** Signature of enqueueSend in packages/shared/src/pipeline.ts (implemented by the pipeline session). */
export type EnqueueSend = (db: PoolClient, accountId: string, i: EnqueueSendInput) => Promise<{ messageId: string; created: boolean }>;

export interface DraftDeps {
  pool: Pool;
  model: ModelClient;
  enqueueSend: EnqueueSend;
  enqueuePromiseDue: (job: PromiseJob, delayMs: number) => Promise<unknown>;
  now: () => Date;
  rand: () => number;
  /** The agent allows autopilot replies outside 08:00-22:00 Dubai. Default false. */
  nightAllowed?: boolean;
  /** Human-wins pause after the agent writes themselves (plan 4.10). Default 2 h. */
  humanPauseMs?: number;
  /** How many of the latest messages the prompt shows (default 30, as loadDraftContext). */
  historyLimit?: number;
  facts?: FactSource;
  groupInfo?: GroupInfoSource;
}

const DEFAULT_HUMAN_PAUSE_MS = 2 * 3600_000;
const HOUR_MS = 3600_000;

// ---------------------------------------------------------------- helpers

/** Silences unrelated to a queued send: the session host re-checks these at send time. */
const SEND_TIME_REASONS = new Set(['quiet_hours', 'session_not_connected', 'restricted', 'autopilot_blocked', 'warmup']);

const byOf = (ctx: { chat: { replyMode: 'approve' | 'autopilot' } }) => ctx.chat.replyMode === 'autopilot' ? 'autopilot' as const : 'agent' as const;

/** The chat and session state the gate reads, freshly (plan 4.10: human wins, kill switch, pause). */
async function loadChatState(db: PoolClient, chatId: string) {
  const r = await db.query(
    `SELECT c.privacy, c.reply_mode, c.autopilot_paused_until, c.disclosure_sent, s.kill_switch,
            (SELECT max(coalesce(m.wa_ts, m.created_at)) FROM messages m
              WHERE m.chat_id = c.id AND m.from_me AND NOT m.sent_by_us) AS last_human_at,
            (SELECT max(k.last_holding_at) FROM autopilot_counters k WHERE k.chat_id = c.id) AS last_holding_at
       FROM chats c JOIN wa_sessions s ON s.id = c.session_id
      WHERE c.id = $1`,
    [chatId]);
  const row = r.rows[0];
  if (!row) return null;
  return {
    privacy: row.privacy as 'normal' | 'private' | 'ai_off',
    replyMode: row.reply_mode as 'approve' | 'autopilot',
    autopilotPausedUntil: row.autopilot_paused_until ? new Date(row.autopilot_paused_until) : null,
    disclosureSent: row.disclosure_sent as boolean,
    killSwitch: row.kill_switch as 'off' | 'approve_only' | 'view_only',
    lastHumanAgentAt: row.last_human_at ? new Date(row.last_human_at) : null,
    lastHoldingAt: row.last_holding_at ? new Date(row.last_holding_at) : null,
  };
}

/** D9: a group where members complain about the bot goes back to always-approve. */
async function switchToApprove(db: PoolClient, chatId: string): Promise<void> {
  await db.query("UPDATE chats SET reply_mode = 'approve' WHERE id = $1 AND reply_mode <> 'approve'", [chatId]);
}

/** Elapsed milliseconds, never negative. */
function elapsed(start: number, end: number): number {
  return Math.max(0, Math.round(end - start));
}

export async function draftReply(deps: DraftDeps, req: DraftRequest): Promise<DraftResult> {
  const started = deps.now().getTime();
  const humanPauseMs = deps.humanPauseMs ?? DEFAULT_HUMAN_PAUSE_MS;
  const nightAllowed = deps.nightAllowed === true;

  // 1. Idempotency (plan 8.2: at-least-once delivery, idempotent processing): one draft per client message.
  const existing = await withTenant(deps.pool, req.accountId, db => loadDraftByMessage(db, req.triggerMessageId));
  if (existing) return existing;

  // 2. Load the context; the transaction closes before any model call.
  const loaded = await withTenant(deps.pool, req.accountId, db =>
    loadDraftContext(db, req.chatId, req.triggerMessageId, deps.now(), {
      facts: deps.facts, groupInfo: deps.groupInfo, historyLimit: deps.historyLimit ?? 30,
    }));
  if (!loaded) throw new Error('draft: chat or message not found');
  const accountId = loaded.accountId;
  const chatId = loaded.chat.id;
  // A group complaint switches that group back to Approve (plan 4.6 item 5, D9). It happens before the model
  // runs, so the switch holds even if the model fails, and the snapshot below then blocks every send.
  const complaintInGroup = loaded.chat.kind === 'group' && isComplaint(loaded.trigger.text ?? '');
  if (complaintInGroup) {
    await withTenant(deps.pool, accountId, db => switchToApprove(db, chatId));
    loaded.chat.replyMode = 'approve';
  }

  // The context is a snapshot: the chat may have changed while it loaded (a human wrote, the kill switch
  // flipped, a pause started). The gate judges a snapshot, so the chat state is read once more before it.
  const snapshot = await withTenant(deps.pool, accountId, db => loadChatState(db, chatId));
  if (snapshot) {
    loaded.chat.privacy = snapshot.privacy;
    loaded.chat.replyMode = snapshot.replyMode;
    loaded.chat.autopilotPausedUntil = snapshot.autopilotPausedUntil;
    loaded.chat.disclosureSent = snapshot.disclosureSent;
    loaded.killSwitch = snapshot.killSwitch;
    loaded.lastHumanAgentAt = snapshot.lastHumanAgentAt;
    loaded.lastHoldingAt = snapshot.lastHoldingAt;
  }

  // A chat that is not 'normal' is never sent to the model (privacy gate, plan 4.6 / r04): stored, no text.
  if (loaded.chat.privacy !== 'normal') {
    const gate: GateResult = { passed: false, reasons: [] };
    const row = await withTenant(deps.pool, accountId, db => insertDraft(db, {
      accountId, chatId, messageId: req.triggerMessageId, needed: false, text: null, factsUsed: [],
      model: 'none', latencyMs: elapsed(started, deps.now().getTime()), tags: {}, gate, verdict: 'not_needed',
    }));
    return {
      draftId: row.id, needed: false, text: null, factsUsed: [], model: 'none',
      latencyMs: elapsed(started, deps.now().getTime()),
      tags: { language: undefined, intent: undefined, stage: undefined },
      gate,
    };
  }

  // 3. Draft needed? (Haiku; tags language, intent, lead stage, complexity).
  let neededReply;
  try {
    neededReply = await deps.model.call(buildNeededCall(loaded, deps.now()));
  } catch {
    // A model error never results in a send: no draft is made and nothing is held or promised.
    throw new Error('draft: model unavailable at the needed step');
  }
  const needed = neededReply.stopReason === 'refusal' ? null : parseNeeded(neededReply.json);

  if (!needed || !needed.needed) {
    const gate: GateResult = { passed: false, reasons: [] };
    const result = await withTenant(deps.pool, accountId, async db => {
      const row = await insertDraft(db, {
        accountId, chatId, messageId: req.triggerMessageId, needed: false, text: null, factsUsed: [],
        model: neededReply.model, latencyMs: elapsed(started, deps.now().getTime()),
        tags: needed ? { language: needed.language, intent: needed.intent, stage: needed.stage } : {}, gate,
        verdict: 'not_needed',
      });
      await markOlderDraftsOutOfDate(db, chatId, req.triggerMessageId);
      return row;
    });
    return {
      draftId: result.id, needed: false, text: null, factsUsed: [], model: neededReply.model,
      latencyMs: elapsed(started, deps.now().getTime()),
      tags: needed ? { language: needed.language, intent: needed.intent, stage: needed.stage } : {}, gate,
    };
  }

  // 4. The draft (plan 9: Opus for hard Arabic).
  const tags = { language: needed.language, intent: needed.intent, stage: needed.stage };
  const hard = needed.language === 'ar' && needed.complex;
  let draftText: string | null = null;
  let draftModel = neededReply.model;
  let refused = false;
  try {
    const r = await deps.model.call(buildDraftCall(loaded, deps.now(), { hard }));
    draftModel = r.model;
    if (r.stopReason === 'refusal' || r.text === null || r.text.trim() === '') refused = true;
    else draftText = r.text.trim();
  } catch {
    // A model error never results in a send.
    throw new Error('draft: model unavailable at the draft step');
  }

  // 5. Facts or silence (plan 9.3): one re-draft on unbacked figures, never after a refusal.
  let facts = checkFacts('', loaded.facts, [], deps.now());
  if (!refused && draftText !== null) {
    const chatTexts = loaded.history.map(m => m.text ?? '');
    facts = checkFacts(draftText, loaded.facts, chatTexts, deps.now());
    if (!facts.ok) {
      try {
        const r = await deps.model.call(buildDraftCall(loaded, deps.now(), { hard, retryUnbacked: facts.unbacked }));
        draftModel = r.model;
        if (r.stopReason === 'refusal' || r.text === null || r.text.trim() === '') {
          refused = true;
          draftText = null;
        } else {
          draftText = r.text.trim();
          facts = checkFacts(draftText, loaded.facts, chatTexts, deps.now());
        }
      } catch {
        // Keep the first draft and let the gate hold it: the figures were unbacked anyway.
      }
    }
  }

  // 6. The message must be routine and the draft clean before it may be sent. Different chunks are judged by
  // different checks, so each check sees the other's verdict: "routine" is only useful together with the
  // message (the rules flag "check" as money in the draft too), and a draft is judged alone against its own
  // category (the client's request must not taint a correct answer, e.g. "held, no discount" to a discount ask).
  const autopilot = loaded.chat.replyMode === 'autopilot';
  const clientText = loaded.trigger.text ?? '';
  const draftRules = (text: string | null) => ruleFlags('', text).draftCategories;
  const gateNow = deps.now();
  const gateFor = (opts: { client: Category[]; draft: Category[]; draftCategory: Category | null }) => decideGate({
    now: gateNow,
    ctx: loaded,
    needed: { ...needed, addressedToAgent: isAddressed(loaded, needed) },
    rules: { categories: opts.client, draftCategories: opts.draft, asksIfBot: ruleFlags(clientText, null).asksIfBot },
    draftCategory: opts.draftCategory,
    facts,
    draftLanguage: draftText === null ? null : detectLanguage(draftText),
    refused,
    humanPauseMs,
  });
  // Classify the draft (autopilot only, plan 4.10 step 1). A refusal is never retried and an unparseable
  // answer adds no category: the draft is judged by the rules and the first pass, never sent on a guess.
  let draftCategory: Category | null = null;
  if (autopilot && !refused && draftText !== null) {
    try {
      const r = await deps.model.call(buildClassifyDraftCall(loaded, draftText));
      draftCategory = r.stopReason === 'refusal' ? null : parseCategory(r.json);
    } catch {
      draftCategory = null;
    }
  }

  // Code rules on the client message and on the draft as written (plan 4.10 step 2).
  const clientFlags = ruleFlags(clientText, null);
  let gate = gateFor({ client: clientFlags.categories, draft: draftRules(draftText), draftCategory });
  let rules = { categories: clientFlags.categories, draftCategories: draftRules(draftText), asksIfBot: clientFlags.asksIfBot };
  // The draft itself must be clean: one ask of the model to answer without money or promises, then the
  // gate runs again. A refusal is never retried (plan 9) and an unparseable answer changes nothing.
  if (autopilot && draftText !== null && gate.reasons.some(r => r === 'money' || r === 'commitment')) {
    try {
      // The clean retry shows the client's message and the earlier agent lines only.
      const prior = loaded.history.filter(m => m.id !== loaded.trigger.id && m.fromMe);
      const r = await deps.model.call(buildDraftCall({ ...loaded, history: [...prior, loaded.trigger] }, deps.now(), { hard: false }));
      if (r.stopReason !== 'refusal' && r.text !== null && r.text.trim() !== '') {
        const cleaned = r.text.trim();
        const cleanFacts = checkFacts(cleaned, loaded.facts, loaded.history.map(m => m.text ?? ''), deps.now());
        if (cleanFacts.ok) {
          draftText = cleaned;
          draftModel = r.model;
          facts = cleanFacts;
          gate = gateFor({ client: clientFlags.categories, draft: draftRules(draftText), draftCategory });
          rules = { categories: clientFlags.categories, draftCategories: draftRules(draftText), asksIfBot: clientFlags.asksIfBot };
        }
      }
    } catch {
      // Keep the first draft: the gate already holds it.
    }
  }
  const latencyMs = elapsed(started, deps.now().getTime());

  // 7. One short transaction: re-check state, mark older drafts out of date, insert, enqueue.
  const writes = await withTenant(deps.pool, accountId, async db => {
    // Lock the chat row: concurrent drafts for the same chat queue their sends one after another, and the
    // holding-reply cap (one per chat per hour) holds even when two drafts arrive together.
    await db.query('SELECT id FROM chats WHERE id = $1 FOR UPDATE', [chatId]);

    let finalGate: GateResult = gate;
    // Passed: re-check inside the transaction (human wins, kill switch, pause).
    if (finalGate.passed) {
      const st = await db.query(
        'SELECT reply_mode, autopilot_paused_until, (SELECT kill_switch FROM wa_sessions s WHERE s.id = c.session_id) AS kill_switch FROM chats c WHERE id = $1',
        [chatId]);
      const row = st.rows[0];
      const reasons: GateReason[] = [];
      if (!row || row.reply_mode !== 'autopilot') reasons.push('chat_not_autopilot');
      if (!row || row.kill_switch !== 'off' || row.kill_switch === null) reasons.push('kill_switch');
      if (row && row.autopilot_paused_until && new Date(row.autopilot_paused_until).getTime() > deps.now().getTime()) {
        reasons.push('autopilot_paused');
      }
      if (reasons.length > 0) finalGate = { passed: false, reasons, ...(finalGate.groupReasons ? { groupReasons: finalGate.groupReasons } : {}) };
    }

    const outOfDate = await markOlderDraftsOutOfDate(db, chatId, req.triggerMessageId);
    const finalVerdict = finalGate.passed ? 'auto_sent' : 'held';
    const ins = await insertDraft(db, {
      accountId, chatId, messageId: req.triggerMessageId, needed: true,
      text: draftText === null ? null : withDisclosure(draftText, loaded, rules.asksIfBot || needed.asksIfBot),
      factsUsed: facts.factsUsed, model: draftModel, latencyMs, tags, gate: finalGate, verdict: finalVerdict,
    });
    // Another worker inserted the same message's draft first: its work stands.
    if (!ins.created) return { result: await loadDraftByMessage(db, req.triggerMessageId), outOfDate };

    let sentMessageId: string | null = null;
    let holdingMessageId: string | null = null;

    if (finalGate.passed) {
      const text = draftText === null ? '' : withDisclosure(draftText, loaded, rules.asksIfBot || needed.asksIfBot);
      // Human pace (plan 4.10): 1-4 minutes, and never in the quiet hours unless night replies are on.
      let notBefore = new Date(gateNow.getTime() + autopilotDelayMs(deps.rand));
      const guard = checkSendGuard({
        now: notBefore,
        mode: 'autopilot',
        chat: { kind: loaded.chat.kind, lastInboundAt: loaded.trigger.at },
        session: { state: 'connected', restriction: 'none', daysSinceLink: 30, killSwitch: 'off' },
        counts: { lastHour: 0, today: 0, toContactLastHour: 0 },
        lastSendAt: null,
        lastSendToContactAt: null,
        baseline: null,
        nightAllowed,
      });
      const other = guard.reasons.filter(r => !SEND_TIME_REASONS.has(r));
      if (!guard.ok && other.length > 0) {
        // Anything beyond timing holds the draft for the agent instead of queueing a send.
        finalGate = { ...finalGate, passed: false, reasons: [...finalGate.reasons, 'low_confidence'] };
        await db.query('UPDATE drafts SET verdict = $2, gate_passed = false, gate_result = $3::jsonb WHERE id = $1',
          [ins.id, 'held', JSON.stringify(finalGate)]);
      } else {
        if (guard.waitMs > 0) notBefore = new Date(notBefore.getTime() + guard.waitMs);
        const send = await deps.enqueueSend(db, accountId, {
          chatId, text, idempotencyKey: `auto-${req.triggerMessageId}`, by: 'autopilot', notBefore,
        });
        sentMessageId = send.messageId;
        await setDraftSend(db, ins.id, { sentMessageId });
        await bumpCounters(db, accountId, chatId, gateNow, 'autopilot');
        await setDisclosureSent(db, chatId);
      }
    }

    // Held with a holding reply: one per chat per hour (the gate checks it; the chat lock makes it exact).
    let promiseId: string | null = null;
    let promiseDueAt: Date | null = null;
    if (!finalGate.passed && finalGate.holdingReply && typeof finalGate.holdingReply === 'string') {
      const last = await db.query<{ at: Date | null }>(
        'SELECT max(last_holding_at) AS at FROM autopilot_counters WHERE chat_id = $1', [chatId]);
      const lastAt = last.rows[0]?.at ? new Date(last.rows[0].at).getTime() : null;
      if (lastAt === null || gateNow.getTime() - lastAt >= HOUR_MS) {
        const text = withDisclosure(finalGate.holdingReply, loaded, rules.asksIfBot || needed.asksIfBot);
        const send = await deps.enqueueSend(db, accountId, {
          chatId, text, idempotencyKey: `hold-${req.triggerMessageId}`, by: byOf(loaded), notBefore: gateNow,
        });
        holdingMessageId = send.messageId;
        await setDraftSend(db, ins.id, { holdingMessageId });
        const dueAt = finalGate.promise?.dueAt ? new Date(finalGate.promise.dueAt) : new Date(gateNow.getTime() + HOUR_MS);
        const promise = await insertPromise(db, {
          accountId, chatId, draftId: ins.id, triggerMessageId: req.triggerMessageId,
          what: finalGate.promise?.what ?? 'Client is waiting on the agent', holdingMessageId, dueAt,
        });
        await bumpCounters(db, accountId, chatId, gateNow, 'holding');
        // The holding reply carried the disclosure (DM first reply or a group), so it counts as sent once.
        if (text !== finalGate.holdingReply) await setDisclosureSent(db, chatId);
        if (promise.created) {
          promiseId = promise.id;
          promiseDueAt = dueAt;
        }
      }
    }

    // The answer is the stored row, so a first call and a retry return exactly the same thing.
    const result = await loadDraftByMessage(db, req.triggerMessageId);
    return { result, outOfDate, promiseId, promiseDueAt };
  });

  // 8. Side jobs only after the commit (plan 8.2 step 7), with a deterministic id (never two jobs).
  if (writes.promiseId && writes.promiseDueAt) {
    const dueAt = writes.promiseDueAt;
    const delayMs = Math.max(0, dueAt.getTime() - deps.now().getTime());
    await deps.enqueuePromiseDue({ accountId, promiseId: writes.promiseId }, delayMs);
  }

  // loadDraftByMessage inside the transaction always finds the row we just wrote or found.
  return writes.result!;
}
