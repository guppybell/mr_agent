// Realistic fake data for the mock API. All names and numbers are invented.
// seedStore() returns a fresh, independent copy every time (tests reset between runs).
import type { ChatSummary, DraftView, MessageView, SessionView } from '@mr-agent/shared';
import type { Me, Settings } from '../src/lib/extras';

export interface MockPushSub { endpoint: string; keys: { p256dh: string; auth: string } }

export interface MockStore {
  me: Me;
  sessions: SessionView[];
  chats: ChatSummary[];
  /** Messages per chat, oldest first. */
  messages: Record<string, MessageView[]>;
  drafts: DraftView[];
  settings: Settings;
  pushSubs: MockPushSub[];
  /** Privacy picker submissions, newest last. */
  privacyCalls: Array<{ sessionId: string; privateChatJids: string[]; aiOffChatJids: string[] }>;
  /** Which draft each autopilot-sent message came from (message id -> draft id). */
  autopilotDraftOf: Record<string, string>;
}

export const MOCK_EMAIL = 'agent@example.com';
export const MOCK_CODE = '123456';
export const SESSION_ID = 'sess-1';

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

function msg(chatId: string, n: number, p: Partial<MessageView> & { text: string; minAgo: number }): MessageView {
  const { minAgo, ...rest } = p;
  return {
    id: `${chatId}-m${n}`, chatId, fromMe: false, sentByUs: false, by: 'contact', senderName: null, type: 'text',
    status: 'delivered', waTs: ago(minAgo), edited: false, ...rest,
  };
}
const mine = (by: 'agent' | 'autopilot' | 'phone') => ({ fromMe: true, sentByUs: by !== 'phone', by, status: 'read' as const });

export function seedStore(): MockStore {
  const chats: ChatSummary[] = [
    { id: 'c-ahmed', sessionId: SESSION_ID, kind: 'dm', title: 'Ahmed Khan', privacy: 'normal', watched: true, replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: ago(3), lastMessagePreview: 'Is the 2BR in Marina still available?', unread: 2, pendingDraftId: 'd-ahmed' },
    { id: 'c-sara', sessionId: SESSION_ID, kind: 'dm', title: 'Sara Al Mansouri', privacy: 'normal', watched: true, replyMode: 'autopilot', autopilotPausedUntil: null, lastMessageAt: ago(12), lastMessagePreview: 'Viewing on Saturday at 11 works for you.', unread: 0, pendingDraftId: null },
    { id: 'c-omar', sessionId: SESSION_ID, kind: 'dm', title: 'عمر الهاشمي', privacy: 'normal', watched: true, replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: ago(40), lastMessagePreview: 'هل السعر قابل للتفاوض؟', unread: 1, pendingDraftId: 'd-omar' },
    { id: 'c-priya', sessionId: SESSION_ID, kind: 'dm', title: 'Priya Nair', privacy: 'normal', watched: true, replyMode: 'autopilot', autopilotPausedUntil: ago(-30), lastMessageAt: ago(95), lastMessagePreview: 'Thanks, I will check with my husband.', unread: 0, pendingDraftId: null },
    { id: 'c-leads', sessionId: SESSION_ID, kind: 'group', title: 'Marina Leads 2026', privacy: 'normal', watched: true, replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: ago(20), lastMessagePreview: 'Anyone has a 3BR in JBR under 200k?', unread: 5, pendingDraftId: null, memberCount: 250 },
    { id: 'c-team', sessionId: SESSION_ID, kind: 'group', title: 'Downtown Team', privacy: 'normal', watched: true, replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: ago(180), lastMessagePreview: 'Meeting moved to 4pm', unread: 0, pendingDraftId: null, memberCount: 12 },
    { id: 'c-mum', sessionId: SESSION_ID, kind: 'dm', title: 'Mum', privacy: 'private', watched: false, replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: null, lastMessagePreview: null, unread: 0, pendingDraftId: null },
    { id: 'c-john', sessionId: SESSION_ID, kind: 'dm', title: 'John Miller', privacy: 'ai_off', watched: true, replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: ago(60 * 26), lastMessagePreview: 'Ok see you then', unread: 0, pendingDraftId: null },
  ];
  const messages: Record<string, MessageView[]> = {
    'c-ahmed': [
      msg('c-ahmed', 1, { text: 'Hi, I saw your listing on Bayut', minAgo: 30 }),
      msg('c-ahmed', 2, { ...mine('agent'), text: 'Hello Ahmed, which one caught your eye?', minAgo: 25 }),
      msg('c-ahmed', 3, { text: 'The 2BR in Marina Gate', minAgo: 5 }),
      msg('c-ahmed', 4, { text: 'Is the 2BR in Marina still available?', minAgo: 3 }),
    ],
    'c-sara': [
      msg('c-sara', 1, { text: 'Can I see the villa this weekend?', minAgo: 20 }),
      msg('c-sara', 2, { ...mine('autopilot'), text: 'Viewing on Saturday at 11 works for you.', minAgo: 12 }),
    ],
    'c-omar': [
      msg('c-omar', 1, { text: 'السلام عليكم، شقة في الخليج التجاري', minAgo: 50 }),
      msg('c-omar', 2, { text: 'هل السعر قابل للتفاوض؟', minAgo: 40 }),
    ],
    'c-priya': [
      msg('c-priya', 1, { text: 'What is the service charge for the Creek apartment?', minAgo: 120 }),
      msg('c-priya', 2, { ...mine('autopilot'), text: 'The service charge is AED 18 per sq ft per year.', minAgo: 60 * 50 }),
      msg('c-priya', 3, { ...mine('phone'), text: 'I can also send you the floor plan.', minAgo: 100 }),
      msg('c-priya', 4, { text: 'Thanks, I will check with my husband.', minAgo: 95 }),
    ],
    'c-leads': [
      msg('c-leads', 1, { senderName: 'Ravi (Prime Props)', text: 'New off-plan launch in Dubai Hills', minAgo: 60 }),
      msg('c-leads', 2, { senderName: 'Lina', text: 'Anyone has a 3BR in JBR under 200k?', minAgo: 20 }),
    ],
    'c-team': [msg('c-team', 1, { senderName: 'Faisal', text: 'Meeting moved to 4pm', minAgo: 180 })],
    'c-mum': [],
    'c-john': [msg('c-john', 1, { text: 'Ok see you then', minAgo: 60 * 26 })],
  };
  const drafts: DraftView[] = [
    { id: 'd-ahmed', chatId: 'c-ahmed', text: 'Yes Ahmed, the 2BR in Marina Gate is still available at AED 145,000 a year. Would you like to view it this week?', gate: { passed: true, reasons: [] }, createdAt: ago(2), verdict: 'pending' },
    { id: 'd-omar', chatId: 'c-omar', text: 'وعليكم السلام، السعر قابل للتفاوض بشكل بسيط. متى يناسبك المعاينة؟', gate: { passed: false, reasons: ['price_unverified'] }, createdAt: ago(39), verdict: 'pending' },
    { id: 'd-sara', chatId: 'c-sara', text: 'Viewing on Saturday at 11 works for you.', gate: { passed: true, reasons: [] }, createdAt: ago(13), verdict: 'auto_sent' },
    { id: 'd-priya', chatId: 'c-priya', text: 'The service charge is AED 18 per sq ft per year.', gate: { passed: true, reasons: [] }, createdAt: ago(60 * 50), verdict: 'auto_sent' },
    { id: 'd-priya-held', chatId: 'c-priya', text: 'Can you confirm whether the landlord accepts 4 cheques?', gate: { passed: false, reasons: ['needs_agent'] }, createdAt: ago(94), verdict: 'held' },
  ];
  return {
    me: { userId: 'u-1', accountId: 'acc-1', email: MOCK_EMAIL, name: 'Layla Agent', role: 'agent' },
    sessions: [{ id: SESSION_ID, phone: '+971500000001', state: 'open', restriction: 'none', killSwitch: 'off', privacyDone: true, lastInboundAt: ago(3), historyPercent: 100, daysSinceLink: 12 }],
    chats, messages, drafts,
    settings: { defaultReplyMode: 'approve', nightReplies: false, typingIndicator: true, autopilotPauseMinutes: 30, disclosureLine: 'Replies here may be written with AI help.' },
    pushSubs: [],
    privacyCalls: [],
    autopilotDraftOf: { 'c-sara-m2': 'd-sara', 'c-priya-m2': 'd-priya' },
  };
}
