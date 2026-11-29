// Group autopilot rules — plan 4.6 item 5, decision D9.
// The agent may answer group messages on autopilot, but only under strict
// guard rails: a per-group switch, confirmation for large groups, messages
// must be addressed to the agent, no AI-to-AI loops, complaints switch it
// off, per-sender / per-30-minutes / per-day rate limits, and never using
// private context in public replies.

/** Disclosure line appended to every autopilot group reply. */
export const AI_LINE = '(Sent by my AI assistant)';

// Arabic AI-assistant forms are matched as plain substrings.
const AI_MARKER_AR = ['مساعدي الذكي', 'مساعد ذكي', 'ذكاء اصطناعي'];

// '(ai)' only counts as a standalone token: a letter or digit may not touch it.
const AI_TOKEN_RE = /(^|[^\p{L}\p{N}])\(\s*ai\s*\)(?=$|[^\p{L}\p{N}])/u;

/** True when the text carries an AI-assistant line from us or a similar tool. */
export function hasAiMarker(text: string): boolean {
  const lower = text.toLowerCase();
  if (lower.includes('ai assistant')) return true; // covers 'sent by my/an ai assistant'
  if (AI_TOKEN_RE.test(lower)) return true;
  return AI_MARKER_AR.some((marker) => text.includes(marker));
}

// English complaint words are matched as whole words: a letter or digit may
// not touch them, so 'robotics', 'nonstop', 'stops' or 'Botanical' never count.
const COMPLAINT_WORDS_RE = /(^|[^\p{L}\p{N}])(spamming|robot|spam|stop|bot)(?=$|[^\p{L}\p{N}])/u;
const COMPLAINT_PHRASE = 'is this automated';
const COMPLAINT_AR = ['بوت', 'روبوت', 'توقف', 'سبام', 'ازعاج', 'إزعاج'];

/** True when a member complains about a bot or asks it to stop. */
export function isComplaint(text: string): boolean {
  const lower = text.toLowerCase();
  if (COMPLAINT_WORDS_RE.test(lower)) return true;
  if (lower.includes(COMPLAINT_PHRASE)) return true;
  return COMPLAINT_AR.some((word) => text.includes(word)); // Arabic: substring is fine
}

/** Appends the AI disclosure line unless the draft already carries one. */
export function withGroupDisclosure(draft: string): string {
  const trimmed = draft.replace(/\s+$/, ''); // trim trailing whitespace only
  return hasAiMarker(trimmed) ? trimmed : trimmed + '\n' + AI_LINE;
}

export interface GroupAutopilotInput {
  groupAutopilotOn: boolean; // the per-group switch (off by default)
  memberCount: number;
  largeGroupConfirmed: boolean; // the agent confirmed autopilot for a group of more than 100 members
  addressedToAgent: boolean; // the message mentions the agent or asks them directly (decided upstream)
  messageText: string; // the incoming group message
  senderRepliesLastHour: number; // autopilot replies to this sender in this group in the last hour
  groupRepliesToday: number; // autopilot replies in this group today (Dubai day)
  lastGroupReplyAt: Date | null; // last autopilot reply in this group
  now: Date;
  draftUsesPrivateContext: boolean; // the draft used anything from one-to-one chats, other groups, or personal details
}

// At most one autopilot reply per group every 30 minutes.
const GROUP_RATE_LIMIT_MS = 30 * 60 * 1000;

/** Collects ALL reasons that block an autopilot reply, in contract order. */
export function groupAutopilotDecision(i: GroupAutopilotInput): { allow: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!i.groupAutopilotOn) reasons.push('group_autopilot_off');
  if (i.memberCount > 100 && !i.largeGroupConfirmed) reasons.push('large_group_unconfirmed');
  if (!i.addressedToAgent) reasons.push('not_addressed');
  if (hasAiMarker(i.messageText)) reasons.push('ai_marked_message'); // no AI-to-AI loops
  if (isComplaint(i.messageText)) reasons.push('complaint'); // the caller also switches the group off
  if (i.senderRepliesLastHour >= 2) reasons.push('sender_loop');
  if (i.lastGroupReplyAt && i.now.getTime() - i.lastGroupReplyAt.getTime() < GROUP_RATE_LIMIT_MS) reasons.push('group_rate');
  if (i.groupRepliesToday >= 5) reasons.push('group_daily_cap');
  if (i.draftUsesPrivateContext) reasons.push('private_context');
  return { allow: reasons.length === 0, reasons };
}
