// Contract: packages/core/src/group-autopilot.ts  (plan 4.6 item 5, decision D9)
//
// export const AI_LINE = '(Sent by my AI assistant)';
// export function hasAiMarker(text: string): boolean
//   true when the text carries an AI-assistant line from us or a similar tool, case-insensitive:
//   'sent by my ai assistant', 'sent by an ai assistant', the words 'ai assistant' anywhere,
//   '(ai)' as a token, or the Arabic forms 'مساعدي الذكي' / 'مساعد ذكي' / 'ذكاء اصطناعي'.
// export function isComplaint(text: string): boolean
//   true when a member complains about a bot or asks it to stop: the whole words 'bot', 'robot', 'spam',
//   'spamming', 'stop' (case-insensitive, whole words only: 'robotics' or 'nonstop' do NOT count),
//   the phrase 'is this automated', or Arabic 'بوت' / 'روبوت' / 'توقف' / 'سبام' / 'ازعاج' / 'إزعاج'.
//   Erring towards true is acceptable (it only switches autopilot off).
// export function withGroupDisclosure(draft: string): string
//   returns the draft with '\n' + AI_LINE appended, unless hasAiMarker(draft) is already true; trims trailing whitespace first.
//
// export interface GroupAutopilotInput {
//   groupAutopilotOn: boolean;        // the per-group switch (off by default)
//   memberCount: number;
//   largeGroupConfirmed: boolean;     // the agent confirmed autopilot for a group of more than 100 members
//   addressedToAgent: boolean;        // the message mentions the agent or asks them directly (decided upstream)
//   messageText: string;              // the incoming group message
//   senderRepliesLastHour: number;    // autopilot replies to this sender in this group in the last hour
//   groupRepliesToday: number;        // autopilot replies in this group today (Dubai day)
//   lastGroupReplyAt: Date | null;    // last autopilot reply in this group
//   now: Date;
//   draftUsesPrivateContext: boolean; // the draft used anything from one-to-one chats, other groups, or personal details
// }
// export function groupAutopilotDecision(i: GroupAutopilotInput): { allow: boolean; reasons: string[] }
//   allow = reasons.length === 0. Collect ALL reasons that apply, in this order:
//   'group_autopilot_off'      !groupAutopilotOn
//   'large_group_unconfirmed'  memberCount > 100 && !largeGroupConfirmed
//   'not_addressed'            !addressedToAgent
//   'ai_marked_message'        hasAiMarker(messageText)      (no AI-to-AI loops)
//   'complaint'                isComplaint(messageText)      (the caller also switches the group off)
//   'sender_loop'              senderRepliesLastHour >= 2
//   'group_rate'               lastGroupReplyAt within the last 30 minutes (now - last < 30*60*1000)
//   'group_daily_cap'          groupRepliesToday >= 5
//   'private_context'          draftUsesPrivateContext
import { describe, it, expect } from 'vitest';
import { groupAutopilotDecision, hasAiMarker, isComplaint, withGroupDisclosure, AI_LINE, type GroupAutopilotInput } from '../src/group-autopilot';

const NOW = new Date('2026-03-10T08:00:00Z');
function base(over: Partial<GroupAutopilotInput> = {}): GroupAutopilotInput {
  return {
    groupAutopilotOn: true, memberCount: 40, largeGroupConfirmed: false, addressedToAgent: true,
    messageText: '@Sara do you have a 2BR in Marina?', senderRepliesLastHour: 0, groupRepliesToday: 0,
    lastGroupReplyAt: null, now: NOW, draftUsesPrivateContext: false, ...over,
  };
}

describe('groupAutopilotDecision', () => {
  it('allows an addressed message in a switched-on group', () => {
    expect(groupAutopilotDecision(base())).toEqual({ allow: true, reasons: [] });
  });
  it('needs the per-group switch', () => {
    expect(groupAutopilotDecision(base({ groupAutopilotOn: false }))).toEqual({ allow: false, reasons: ['group_autopilot_off'] });
  });
  it('large groups need confirmation; exactly 100 members does not', () => {
    expect(groupAutopilotDecision(base({ memberCount: 101 })).reasons).toEqual(['large_group_unconfirmed']);
    expect(groupAutopilotDecision(base({ memberCount: 101, largeGroupConfirmed: true })).allow).toBe(true);
    expect(groupAutopilotDecision(base({ memberCount: 100 })).allow).toBe(true);
  });
  it('only answers messages addressed to the agent', () => {
    expect(groupAutopilotDecision(base({ addressedToAgent: false })).reasons).toEqual(['not_addressed']);
  });
  it('never answers another assistant, and stops on complaints', () => {
    expect(groupAutopilotDecision(base({ messageText: 'Yes we have one.\n(Sent by my AI assistant)' })).reasons).toEqual(['ai_marked_message']);
    expect(groupAutopilotDecision(base({ messageText: '@Sara is this a bot??' })).reasons).toEqual(['complaint']);
  });
  it('limits per sender, per 30 minutes and per day', () => {
    expect(groupAutopilotDecision(base({ senderRepliesLastHour: 2 })).reasons).toEqual(['sender_loop']);
    expect(groupAutopilotDecision(base({ senderRepliesLastHour: 1 })).allow).toBe(true);
    expect(groupAutopilotDecision(base({ lastGroupReplyAt: new Date(NOW.getTime() - 29 * 60_000) })).reasons).toEqual(['group_rate']);
    expect(groupAutopilotDecision(base({ lastGroupReplyAt: new Date(NOW.getTime() - 30 * 60_000) })).allow).toBe(true);
    expect(groupAutopilotDecision(base({ groupRepliesToday: 5 })).reasons).toEqual(['group_daily_cap']);
    expect(groupAutopilotDecision(base({ groupRepliesToday: 4 })).allow).toBe(true);
  });
  it('never uses private context in public', () => {
    expect(groupAutopilotDecision(base({ draftUsesPrivateContext: true })).reasons).toEqual(['private_context']);
  });
  it('collects all reasons in order', () => {
    const r = groupAutopilotDecision(base({
      groupAutopilotOn: false, memberCount: 500, addressedToAgent: false, messageText: 'stop spamming, AI assistant',
      senderRepliesLastHour: 3, groupRepliesToday: 9, lastGroupReplyAt: new Date(NOW.getTime() - 60_000), draftUsesPrivateContext: true,
    }));
    expect(r).toEqual({ allow: false, reasons: ['group_autopilot_off', 'large_group_unconfirmed', 'not_addressed', 'ai_marked_message', 'complaint', 'sender_loop', 'group_rate', 'group_daily_cap', 'private_context'] });
  });
});

describe('hasAiMarker', () => {
  it('finds our line and similar ones, in English and Arabic', () => {
    for (const t of ['(Sent by my AI assistant)', 'sent by an ai assistant', 'Reply from my AI Assistant', 'Hi (AI) here', 'أرسلها مساعدي الذكي', 'رد من مساعد ذكي', 'تم بواسطة ذكاء اصطناعي']) {
      expect(hasAiMarker(t), t).toBe(true);
    }
  });
  it('does not fire on ordinary property talk', () => {
    for (const t of ['Is the villa available?', 'Said the price is 2M', 'MAID room included', 'Ai Barsha? No, Al Barsha', 'paint job']) {
      expect(hasAiMarker(t), t).toBe(false);
    }
  });
});

describe('isComplaint', () => {
  it('catches bot complaints and stop requests', () => {
    for (const t of ['is this a bot?', 'Please STOP sending this', 'stop.', 'spam', 'you are spamming the group', 'Robot reply lol', 'is this automated?', 'هل هذا بوت؟', 'توقف من فضلك', 'هذا ازعاج']) {
      expect(isComplaint(t), t).toBe(true);
    }
  });
  it('ignores normal messages and words that merely contain the letters', () => {
    for (const t of ['Looking for 2BR in Marina, budget 120k', 'nonstop views of the sea', 'robotics company tenant', 'Botanical garden nearby', 'Bus stops nearby']) {
      expect(isComplaint(t), t).toBe(false);
    }
  });
});

describe('withGroupDisclosure', () => {
  it('appends the AI line once', () => {
    expect(withGroupDisclosure('Yes, available from 1 April.  ')).toBe('Yes, available from 1 April.\n' + AI_LINE);
    expect(withGroupDisclosure('Yes.\n' + AI_LINE)).toBe('Yes.\n' + AI_LINE);
  });
});
