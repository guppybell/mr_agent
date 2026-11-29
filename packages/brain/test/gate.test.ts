// Contract tests (lead-written) for src/gate.ts (pure; no I/O).
//
// isAddressed(ctx, needed): boolean   (groups only; DMs always true)
//   true if the trigger text contains '@' + ctx.agentPhone; else false if it contains any other '@<6+ digits>'
//   mention; else needed.addressedToAgent.
//
// decideGate(i: GateInput): GateResult
//   If !i.needed.needed -> { passed: false, reasons: [] } (nothing else).
//   Otherwise collect ALL reasons, in this order, without duplicates:
//     1 'chat_not_autopilot'  ctx.chat.replyMode !== 'autopilot'
//     2 'kill_switch'         ctx.killSwitch !== 'off'
//     3 'autopilot_paused'    autopilotPausedUntil > now, OR lastHumanAgentAt within humanPauseMs before now
//     4 'refusal'             i.refused
//     5 categories from needed.category, rules.categories, rules.draftCategories, draftCategory (null ignored):
//         money->'money', commitment->'commitment', complaint->'complaint', wants_agent->'wants_agent',
//         sensitive|unclear->'low_confidence'; emitted in that order: money, commitment, complaint, wants_agent,
//         low_confidence
//     6 'wants_agent'          also when rules.asksIfBot or needed.asksIfBot (client asks if it is a bot)
//     7 'unbacked_figure'     !facts.ok
//     8 'language'            draftLanguage 'ar' while needed.language 'en', or 'en' while 'ar' ('mixed' never fails)
//     9 'group_rules'         group chat and core groupAutopilotDecision(...) does not allow; groupReasons = its
//                             reasons. Inputs: groupAutopilotOn = replyMode==='autopilot'; memberCount,
//                             largeGroupConfirmed, senderRepliesLastHour, groupRepliesToday, lastGroupReplyAt from
//                             ctx.group; addressedToAgent = isAddressed(ctx, needed); messageText = trigger.text ?? '';
//                             draftUsesPrivateContext = facts.privateFactsUsed.length > 0. If ctx.group is null in a
//                             group chat: 'group_rules' with groupReasons ['group_info_missing'].
//   passed = reasons.length === 0.
//   holdingReply (+ promise) only when ALL hold: !passed; DM; replyMode 'autopilot'; killSwitch 'off'; not paused;
//     reasons contain at least one of money, commitment, complaint, wants_agent, low_confidence, unbacked_figure,
//     refusal, language; core isComplaint(trigger.text) is false; lastHoldingAt null or >= 1 hour before now.
//     Text: HOLDING_REPLY[needed.language === 'ar' ? 'ar' : 'en'] (exported constant, no disclosure line).
//     promise: { what: `Client is waiting on: ${topics}`, dueAt: now + 1 hour as ISO string } where topics is
//     the held reasons from that list joined with ', ' (e.g. 'money, commitment').
//
// withDisclosure(text, ctx, asksIfBot): string
//   group -> core withGroupDisclosure(text). DM -> if !ctx.chat.disclosureSent || asksIfBot, append
//   '\n' + DISCLOSURE_LINE unless core hasAiMarker(text); else text unchanged.
import { describe, it, expect } from 'vitest';
import { decideGate, isAddressed, withDisclosure, HOLDING_REPLY } from '../src/gate';
import { DISCLOSURE_LINE } from '@mr-agent/shared';
import type { GateInput } from '../src/types';
import { baseCtx, routineNeeded, now, H } from './brain-fixtures';


function input(over: Partial<GateInput> = {}): GateInput {
  return {
    now, ctx: baseCtx(), needed: routineNeeded,
    rules: { categories: [], draftCategories: [], asksIfBot: false },
    draftCategory: 'routine',
    facts: { ok: true, unbacked: [], factsUsed: [], privateFactsUsed: [] },
    draftLanguage: 'en', refused: false, humanPauseMs: 2 * H,
    ...over,
  };
}

describe('decideGate', () => {
  it('passes a routine, backed, autopilot DM draft', () => {
    expect(decideGate(input())).toEqual({ passed: true, reasons: [] });
  });
  it('not needed -> nothing', () => {
    expect(decideGate(input({ needed: { ...routineNeeded, needed: false } }))).toEqual({ passed: false, reasons: [] });
  });
  it('approve-mode chats never pass and get no holding reply', () => {
    const g = decideGate(input({ ctx: baseCtx({}, { replyMode: 'approve' }), needed: { ...routineNeeded, category: 'money' } }));
    expect(g.passed).toBe(false);
    expect(g.reasons).toEqual(['chat_not_autopilot', 'money']);
    expect(g.holdingReply).toBeUndefined();
  });
  it('kill switch and pause', () => {
    expect(decideGate(input({ ctx: baseCtx({ killSwitch: 'approve_only' }) })).reasons).toEqual(['kill_switch']);
    expect(decideGate(input({ ctx: baseCtx({}, { autopilotPausedUntil: new Date(now.getTime() + 60_000) }) })).reasons).toEqual(['autopilot_paused']);
    expect(decideGate(input({ ctx: baseCtx({ lastHumanAgentAt: new Date(now.getTime() - H) }) })).reasons).toEqual(['autopilot_paused']);
    expect(decideGate(input({ ctx: baseCtx({ lastHumanAgentAt: new Date(now.getTime() - 3 * H) }) })).passed).toBe(true);
  });
  it('collects category reasons from every source, in order, once each', () => {
    const g = decideGate(input({
      needed: { ...routineNeeded, category: 'unclear' },
      rules: { categories: ['commitment', 'money'], draftCategories: ['money'], asksIfBot: false },
      draftCategory: 'sensitive',
    }));
    expect(g.reasons).toEqual(['money', 'commitment', 'low_confidence']);
  });
  it('asking if it is a bot holds as wants_agent', () => {
    expect(decideGate(input({ rules: { categories: [], draftCategories: [], asksIfBot: true } })).reasons).toEqual(['wants_agent']);
  });
  it('unbacked figure, language mismatch, refusal', () => {
    const g = decideGate(input({ facts: { ok: false, unbacked: ['1.1M'], factsUsed: [], privateFactsUsed: [] }, draftLanguage: 'ar', refused: true }));
    expect(g.reasons).toEqual(['refusal', 'unbacked_figure', 'language']);
    expect(decideGate(input({ draftLanguage: 'mixed' })).passed).toBe(true);
  });
  it('holding reply + promise for a money question in an autopilot DM', () => {
    const g = decideGate(input({ needed: { ...routineNeeded, category: 'money' } }));
    expect(g.passed).toBe(false);
    expect(g.holdingReply).toBe(HOLDING_REPLY.en);
    expect(g.promise).toEqual({ what: 'Client is waiting on: money', dueAt: new Date(now.getTime() + H).toISOString() });
  });
  it('Arabic holding reply', () => {
    const g = decideGate(input({ needed: { ...routineNeeded, category: 'commitment', language: 'ar' }, draftLanguage: 'ar' }));
    expect(g.holdingReply).toBe(HOLDING_REPLY.ar);
    expect(/[؀-ۿ]/.test(HOLDING_REPLY.ar)).toBe(true);
  });
  it('at most one holding reply per chat per hour', () => {
    const recent = decideGate(input({ ctx: baseCtx({ lastHoldingAt: new Date(now.getTime() - 30 * 60_000) }), needed: { ...routineNeeded, category: 'money' } }));
    expect(recent.holdingReply).toBeUndefined();
    const old = decideGate(input({ ctx: baseCtx({ lastHoldingAt: new Date(now.getTime() - H) }), needed: { ...routineNeeded, category: 'money' } }));
    expect(old.holdingReply).toBe(HOLDING_REPLY.en);
  });
  it('no holding reply when paused, or when the client complains about a bot', () => {
    const paused = decideGate(input({ ctx: baseCtx({ lastHumanAgentAt: now }), needed: { ...routineNeeded, category: 'money' } }));
    expect(paused.holdingReply).toBeUndefined();
    const bot = decideGate(input({ ctx: baseCtx({ trigger: { ...baseCtx().trigger, text: 'stop, is this a bot?' } }), needed: { ...routineNeeded, category: 'complaint' } }));
    expect(bot.holdingReply).toBeUndefined();
  });
  it('groups: core rules, no holding replies', () => {
    const group = { memberCount: 40, largeGroupConfirmed: false, senderRepliesLastHour: 0, groupRepliesToday: 0, lastGroupReplyAt: null };
    const ok = decideGate(input({ ctx: baseCtx({ group, trigger: { ...baseCtx().trigger, text: '@971500000000 is it available?' } }, { kind: 'group' }) }));
    expect(ok).toEqual({ passed: true, reasons: [] });
    const busy = decideGate(input({
      ctx: baseCtx({ group: { ...group, groupRepliesToday: 5 }, trigger: { ...baseCtx().trigger, text: '@971500000000 price?' } }, { kind: 'group' }),
      needed: { ...routineNeeded, category: 'money' },
    }));
    expect(busy.reasons).toEqual(['money', 'group_rules']);
    expect(busy.groupReasons).toEqual(['group_daily_cap']);
    expect(busy.holdingReply).toBeUndefined();
    const priv = decideGate(input({
      ctx: baseCtx({ group, trigger: { ...baseCtx().trigger, text: '@971500000000 which floor?' } }, { kind: 'group' }),
      facts: { ok: true, unbacked: [], factsUsed: ['f'], privateFactsUsed: ['f'] },
    }));
    expect(priv.groupReasons).toEqual(['private_context']);
    const missing = decideGate(input({ ctx: baseCtx({}, { kind: 'group' }) }));
    expect(missing.groupReasons).toEqual(['group_info_missing']);
  });
});

describe('isAddressed', () => {
  const g = (text: string) => baseCtx({ trigger: { ...baseCtx().trigger, text } }, { kind: 'group' });
  it('uses mentions first, then the model', () => {
    expect(isAddressed(g('@971500000000 hi'), { ...routineNeeded, addressedToAgent: false })).toBe(true);
    expect(isAddressed(g('@971501234567 hi'), routineNeeded)).toBe(false);
    expect(isAddressed(g('anyone?'), { ...routineNeeded, addressedToAgent: false })).toBe(false);
    expect(isAddressed(g('do you have it?'), routineNeeded)).toBe(true);
    expect(isAddressed(baseCtx(), { ...routineNeeded, addressedToAgent: false })).toBe(true);
  });
});

describe('withDisclosure', () => {
  it('first DM autopilot reply, or when asked, carries the line', () => {
    expect(withDisclosure('Yes!', baseCtx({}, { disclosureSent: false }), false)).toBe('Yes!\n' + DISCLOSURE_LINE);
    expect(withDisclosure('Yes!', baseCtx(), false)).toBe('Yes!');
    expect(withDisclosure('Yes!', baseCtx(), true)).toBe('Yes!\n' + DISCLOSURE_LINE);
    expect(withDisclosure('Yes!\n' + DISCLOSURE_LINE, baseCtx({}, { disclosureSent: false }), false)).toBe('Yes!\n' + DISCLOSURE_LINE);
  });
  it('every group reply carries the line', () => {
    expect(withDisclosure('Yes!', baseCtx({}, { kind: 'group' }), false)).toBe('Yes!\n' + DISCLOSURE_LINE);
  });
});
