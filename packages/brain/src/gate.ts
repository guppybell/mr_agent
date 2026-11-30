// The autopilot gate (plan 4.10, 9; D8, D9). Pure. Contract: test/gate.test.ts header.
// The autopilot gate (plan 4.10, 9; D8, D9). Pure. Contract: test/gate.test.ts header.
//
// Collect every reason that holds a draft (in contract order: it is the order the UI lists them), and
// offer a short holding reply plus a promise row when the client is waiting on something only the agent
// may decide.
import type { GateResult, GateReason } from '@mr-agent/shared';
import { DISCLOSURE_LINE } from '@mr-agent/shared';
import { groupAutopilotDecision, hasAiMarker, isComplaint, withGroupDisclosure } from '@mr-agent/core';
import type { Category, DraftContext, GateInput, NeededResult } from './types';

// Short, polite, no figures and no promises (plan 9): the agent is coming back to them.
export const HOLDING_REPLY: { en: string; ar: string } = {
  en: 'Thanks for your message. Our agent will get back to you shortly.',
  // مشكور على رسالتك. الوكيل بيرد عليك بأقرب وقت.
  ar: '\u0645\u0634\u0643\u0648\u0631 \u0639\u0644\u0649 \u0631\u0633\u0627\u0644\u062a\u0643\u002E '
    + '\u0627\u0644\u0648\u0643\u064A\u0644 \u0628\u064A\u0631\u062F \u0639\u0644\u064A\u0643 '
    + '\u0628\u0623\u0642\u0631\u0628 \u0648\u0642\u062A\u002E',
};

const HOUR = 3600_000;

/** Category -> gate reason (contract order below). */
const CATEGORY_REASON: Partial<Record<Category, GateReason>> = {
  money: 'money',
  commitment: 'commitment',
  complaint: 'complaint',
  wants_agent: 'wants_agent',
  sensitive: 'low_confidence',
  unclear: 'low_confidence',
};

const CATEGORY_REASON_ORDER: GateReason[] = ['money', 'commitment', 'complaint', 'wants_agent', 'low_confidence'];

/** Reasons that make a holding reply appropriate: the client waits on the agent's decision. */
const HOLDING_REASONS: GateReason[] = [
  'money', 'commitment', 'complaint', 'wants_agent', 'low_confidence', 'unbacked_figure', 'refusal', 'language',
];

const MENTION_RE = /@(\d{6,})/g;

/** Human-wins pause: autopilot is paused, or the agent wrote here within the pause window. */
function paused(ctx: DraftContext, now: Date, humanPauseMs: number): boolean {
  if (ctx.chat.autopilotPausedUntil && ctx.chat.autopilotPausedUntil.getTime() > now.getTime()) return true;
  return ctx.lastHumanAgentAt !== null && now.getTime() - ctx.lastHumanAgentAt.getTime() < humanPauseMs;
}

/** Groups only: '@<agentPhone>' wins, then any other number mention, then the model's verdict. */
export function isAddressed(ctx: DraftContext, needed: NeededResult): boolean {
  if (ctx.chat.kind !== 'group') return true;
  const text = ctx.trigger.text ?? '';
  let other = false;
  for (const m of text.matchAll(MENTION_RE)) {
    if (ctx.agentPhone && m[1] === ctx.agentPhone) return true;
    other = true;
  }
  if (other) return false;
  return needed.addressedToAgent;
}

export function decideGate(i: GateInput): GateResult {
  const { ctx, needed, rules, now } = i;
  if (!needed.needed) return { passed: false, reasons: [] };

  const reasons: GateReason[] = [];
  const add = (r: GateReason) => { if (!reasons.includes(r)) reasons.push(r); };
  const isPaused = paused(ctx, now, i.humanPauseMs);

  if (ctx.chat.replyMode !== 'autopilot') add('chat_not_autopilot');
  if (ctx.killSwitch !== 'off') add('kill_switch');
  if (isPaused) add('autopilot_paused');
  if (i.refused) add('refusal');

  // Categories from every source, once each, in contract order.
  const found = new Set<GateReason>();
  const take = (c: Category | null) => {
    const r = c ? CATEGORY_REASON[c] : undefined;
    if (r) found.add(r);
  };
  take(needed.category);
  for (const c of rules.categories) take(c);
  for (const c of rules.draftCategories) take(c);
  take(i.draftCategory);
  for (const r of CATEGORY_REASON_ORDER) if (found.has(r)) add(r);

  // A client asking whether it talks to a bot wants a person.
  if (rules.asksIfBot || needed.asksIfBot) add('wants_agent');

  // Facts or silence (plan 4.9): a figure backed by no valid fact holds the draft.
  if (!i.facts.ok) add('unbacked_figure');

  // The draft must answer in the client's language; 'mixed' never fails.
  const client = needed.language;
  if ((i.draftLanguage === 'ar' && client === 'en') || (i.draftLanguage === 'en' && client === 'ar')) add('language');

  // Groups (plan 4.6 item 5, D9): core decides; we only collect its reasons.
  let groupReasons: string[] | undefined;
  if (ctx.chat.kind === 'group') {
    if (!ctx.group) {
      add('group_rules');
      groupReasons = ['group_info_missing'];
    } else {
      const d = groupAutopilotDecision({
        groupAutopilotOn: ctx.chat.replyMode === 'autopilot',
        memberCount: ctx.group.memberCount,
        largeGroupConfirmed: ctx.group.largeGroupConfirmed,
        addressedToAgent: isAddressed(ctx, needed),
        messageText: ctx.trigger.text ?? '',
        senderRepliesLastHour: ctx.group.senderRepliesLastHour,
        groupRepliesToday: ctx.group.groupRepliesToday,
        lastGroupReplyAt: ctx.group.lastGroupReplyAt,
        now,
        draftUsesPrivateContext: i.facts.privateFactsUsed.length > 0,
      });
      if (!d.allow) {
        add('group_rules');
        groupReasons = d.reasons;
      }
    }
  }

  const result: GateResult = { passed: reasons.length === 0, reasons };
  if (groupReasons && groupReasons.length > 0) result.groupReasons = groupReasons;

  // Holding reply + promise (plan 9): an autopilot DM where the client waits on the agent's decision.
  const held = HOLDING_REASONS.filter((r) => reasons.includes(r));
  if (
    reasons.length > 0 &&
    ctx.chat.kind === 'dm' &&
    ctx.chat.replyMode === 'autopilot' &&
    ctx.killSwitch === 'off' &&
    !isPaused &&
    held.length > 0 &&
    !isComplaint(ctx.trigger.text ?? '') &&
    (!ctx.lastHoldingAt || now.getTime() - ctx.lastHoldingAt.getTime() >= HOUR)
  ) {
    result.holdingReply = needed.language === 'ar' ? HOLDING_REPLY.ar : HOLDING_REPLY.en;
    result.promise = {
      what: `Client is waiting on: ${held.join(', ')}`,
      dueAt: new Date(now.getTime() + HOUR).toISOString(),
    };
  }

  return result;
}

/** The disclosure line on every group reply and on autopilot's first DM reply (or whenever asked if it is a bot). */
export function withDisclosure(text: string, ctx: DraftContext, asksIfBot: boolean): string {
  if (ctx.chat.kind === 'group') return withGroupDisclosure(text);
  if (!ctx.chat.disclosureSent || asksIfBot) {
    if (hasAiMarker(text)) return text;
    return text + '\n' + DISCLOSURE_LINE;
  }
  return text;
}

