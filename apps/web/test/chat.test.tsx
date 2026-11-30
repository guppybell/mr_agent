// @vitest-environment jsdom
// Chat screen (docs/BUILD-PLAN.md section 7): messages oldest first with "load older", sender names in
// groups, delivery status, media links, the "sent by autopilot" marker, delete-for-everyone on our own
// messages with a confirm; the draft box (Approve / Edit / Discard and the "why" gate reasons); the
// per-chat Approve / Autopilot switch with the large-group confirmation; "sending in N s" after an
// approve and on a live message.queued event, with Cancel; free text send; the offline queue; the last
// 50 messages and the drafts kept in localStorage; live refresh.
//
// Setup copied from inbox.test.tsx / autopilot.test.tsx: next/navigation is mocked (the id comes from
// useParams), the live socket is a test bus, the token store is signed in, and every API call is
// pinned through one fake on Api.prototype.call, so no server is needed and nothing carries over.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { ChatSummary, DraftView, MessageView, Page, UiEvent } from '@mr-agent/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getApi, getQueue } from '../src/lib/client';
import { Api, ApiError, type RouteName } from '../src/lib/api';
import { sendingInLabel, timeLabel } from '../src/lib/format';
import { ERROR_CODES } from '../src/lib/extras';
import { SESSION_ID } from '../mock/data';
import ChatPage, { CHAT_CACHE_MESSAGES, clearChatCache, draftsKey, messagesKey } from '../src/app/chat/[id]/page';

// The live socket (socket.io-client) is replaced by a test bus; the page still uses the real
// useLiveEvents hook, so events travel the same code path. This factory is hoisted, so it reads `bus`
// only when the stubs run.
vi.mock('../src/lib/hooks', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/hooks')>();
  return {
    ...real,
    useLiveStatus: () => bus.live,
    useLiveEvents: (fn: (e: UiEvent) => void, enabled = true) => subscribeLive(fn, enabled),
  };
});
const bus = { live: true, subs: new Set<(e: UiEvent) => void>() };
function subscribeLive(fn: (e: UiEvent) => void, enabled = true): () => void {
  if (!enabled) return () => {};
  bus.subs.add(fn);
  return () => { bus.subs.delete(fn); };
}
/** Delivers one live event the way the connection would (inside act so React re-renders). */
async function pushEvent(e: UiEvent): Promise<void> {
  await act(async () => {
    for (const fn of [...bus.subs]) fn(e);
    await new Promise(r => setTimeout(r, 20));
  });
}

// The route id of /chat/[id].
const CHAT_ID = 'c-ahmed';

// Next.js navigation hooks, stubbed per test (smoke.test.tsx pattern).
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'c-ahmed' }),
  usePathname: () => '/chat/c-ahmed',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

// next/link renders a plain anchor (no router needed).
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => <a href={href}>{children}</a>,
}));

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

const msg = (id: string, text: string, p: Partial<MessageView> & { minAgo: number }): MessageView => {
  const { minAgo, ...rest } = p;
  return {
    id, chatId: CHAT_ID, fromMe: false, sentByUs: false, by: 'contact', senderName: null, type: 'text', text,
    status: 'delivered', waTs: ago(minAgo), edited: false, ...rest,
  };
};

function chat(p: Partial<ChatSummary> = {}): ChatSummary {
  return {
    id: CHAT_ID, sessionId: SESSION_ID, kind: 'dm', title: 'Ahmed Khan', privacy: 'normal', watched: true,
    replyMode: 'approve', autopilotPausedUntil: null, lastMessageAt: ago(3), lastMessagePreview: null,
    unread: 0, pendingDraftId: 'd-ahmed', ...p,
  };
}

const draft = (p: Partial<DraftView> = {}): DraftView => ({
  id: 'd-ahmed', chatId: CHAT_ID, text: 'Yes Ahmed, the 2BR in Marina Gate is still available.',
  gate: { passed: false, reasons: ['price_unverified'] }, createdAt: ago(2), verdict: 'pending', ...p,
});

const pageOf = <T,>(items: T[], next: string | null = null): Page<T> => ({ items, next });

/** Every test's data; the fake below answers from these and records the calls. */
let chatData: ChatSummary = chat();
let newest: Page<MessageView> = pageOf([]);
let olderPage: Page<MessageView> = pageOf([], null);
let draftList: DraftView[] = [];
let nextMessageId = 1;
/** Per-route override: return a value, throw to reject, or undefined to use the data above. */
let overrides: Partial<Record<RouteName, (o: CallOptions) => unknown>> = {};

interface CallOptions { params?: Record<string, string>; query?: Record<string, string | null | undefined>; body?: unknown }

/** One fake on Api.prototype.call: it routes by route name and records every call. */
function serve(fn: (name: RouteName, o: CallOptions) => unknown) {
  return vi.spyOn(Api.prototype, 'call').mockImplementation((async (name: RouteName, o: CallOptions) => fn(name, o ?? {})) as never);
}

function calls(name: RouteName): CallOptions[] {
  return vi.mocked(Api.prototype.call).mock.calls.filter(c => c[0] === name).map(c => (c[1] ?? {}) as CallOptions);
}

function install() {
  serve((name, o) => {
    const answer = overrides[name]?.(o);
    if (answer !== undefined) return answer;
    if (name === 'chats') return { items: [chatData], next: null };
    if (name === 'messages') return o.query?.before ? olderPage : newest;
    if (name === 'drafts') return draftList;
    if (name === 'draftSend') return { messageId: `msg-${nextMessageId++}` };
    if (name === 'send') return { messageId: `msg-${nextMessageId++}` };
    if (name === 'draftDiscard' || name === 'cancelQueued' || name === 'deleteForEveryone') return { ok: true };
    if (name === 'chat') return { ...chatData, ...(o.body as Partial<ChatSummary>) };
    return { items: [], next: null };
  });
}

/** Renders and lets the first load settle. */
async function mount() {
  const r = render(<ChatPage />);
  await screen.findByTestId('chat-title');
  await waitFor(() => expect(calls('messages').length).toBeGreaterThan(0));
  return r;
}

/** The cache may be in localStorage or in the page's memory fallback; prefer localStorage. */
const cacheGet = (k: string): string | null => {
  try { return window.localStorage.getItem(k); } catch { return null; }
};

/** The queue key used by src/lib/offline-queue.ts (device state, wiped between tests). */
const QUEUE_KEY = 'mr-agent.offline-queue';
/** jsdom may refuse localStorage; the page then keeps the same cache in memory, so wipe both. */
const clearDevice = (): void => {
  clearChatCache();
  try {
    window.localStorage.removeItem(messagesKey(CHAT_ID));
    window.localStorage.removeItem(draftsKey(CHAT_ID));
    window.localStorage.removeItem(QUEUE_KEY);
  } catch { /* jsdom without storage */ }
};

beforeEach(() => {
  bus.live = true;
  bus.subs.clear();
  getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' });
  clearDevice();
  chatData = chat();
  newest = pageOf([
    msg('m1', 'Hi, I saw your listing on Bayut', { minAgo: 30 }),
    msg('m2', 'Hello Ahmed, which one caught your eye?', { minAgo: 25, fromMe: true, sentByUs: true, by: 'agent', status: 'read' }),
    msg('m3', 'The 2BR in Marina Gate', { minAgo: 5 }),
  ]);
  olderPage = pageOf([], null);
  draftList = [draft()];
  overrides = {};
  install();
});

afterEach(() => {
  cleanup();
  bus.subs.clear();
  vi.restoreAllMocks();
  getApi().signOut();
  clearDevice();
});

describe('messages', () => {
  it('shows the messages oldest first, with the time and dir=auto on the text', async () => {
    const { unmount } = await mount();
    const list = screen.getByRole('list', { name: 'Messages' });
    const ids = Array.from(list.querySelectorAll('li')).map(li => li.getAttribute('data-testid'));
    expect(ids).toEqual(['msg-m1', 'msg-m2', 'msg-m3']);
    expect(within(screen.getByTestId('msg-m1')).getByTestId('msg-text-m1').textContent).toBe('Hi, I saw your listing on Bayut');
    expect(screen.getByTestId('msg-text-m1').getAttribute('dir')).toBe('auto');
    expect(screen.getByTestId('msg-time-m1').textContent).toContain(timeLabel(ago(30)));
    expect(calls('messages')[0].params).toEqual({ id: CHAT_ID });
    unmount();
  });

  it('loads older messages with "Load older" and keeps the order oldest first', async () => {
    const more = [msg('m0a', 'Earlier one', { minAgo: 50 }), msg('m0b', 'Earlier two', { minAgo: 40 })];
    newest = pageOf(newest.items, 'm1');
    olderPage = pageOf(more, null);
    const { unmount } = await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    await waitFor(() => expect(screen.queryByTestId('msg-m0a')).toBeTruthy());
    expect(calls('messages').some(c => c.query?.before === 'm1')).toBe(true);
    const ids = Array.from(screen.getByRole('list', { name: 'Messages' }).querySelectorAll('li')).map(li => li.getAttribute('data-testid'));
    expect(ids).toEqual(['msg-m0a', 'msg-m0b', 'msg-m1', 'msg-m2', 'msg-m3']);
    // No more pages: the button is gone.
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
    unmount();
  });

  it('shows the sender name in a group and not in a one-to-one chat', async () => {
    chatData = chat({ kind: 'group', title: 'Marina Leads 2026', memberCount: 250 });
    newest = pageOf([
      msg('g1', 'New off-plan launch', { minAgo: 60, chatId: CHAT_ID, senderName: 'Ravi (Prime Props)' }),
      msg('g2', 'Anyone has a 3BR?', { minAgo: 20, chatId: CHAT_ID, senderName: 'Lina' }),
    ]);
    const { unmount } = await mount();
    expect(screen.getByTestId('msg-sender-g1').textContent?.trim()).toBe('Ravi (Prime Props):');
    expect(screen.getByTestId('msg-sender-g1').getAttribute('dir')).toBe('auto');
    expect(screen.getByTestId('msg-sender-g2').textContent?.trim()).toBe('Lina:');
    unmount();
  });

  it('has no sender line on a one-to-one chat', async () => {
    const { unmount } = await mount();
    expect(screen.getByTestId('msg-m1')).toBeTruthy();
    expect(screen.queryByTestId('msg-sender-m1')).toBeNull();
    expect(screen.queryByTestId('msg-sender-m2')).toBeNull();
    unmount();
  });

  it('shows the delivery status on our own messages and the "sent by autopilot" marker', async () => {
    newest = pageOf([
      msg('m2', 'Hello Ahmed', { minAgo: 25, fromMe: true, sentByUs: true, by: 'agent', status: 'delivered' }),
      msg('m4', 'Viewing on Saturday at 11 works for you.', { minAgo: 20, fromMe: true, sentByUs: true, by: 'autopilot', status: 'read' }),
    ]);
    const { unmount } = await mount();
    expect(screen.getByTestId('msg-status-m2').textContent).toContain('Delivered');
    expect(screen.getByTestId('msg-status-m4').textContent).toContain('Read');
    expect(screen.getByTestId('msg-autopilot-m4').textContent).toContain('Sent by autopilot');
    // A contact's message has no status of ours and no autopilot marker.
    expect(screen.queryByTestId('msg-status-m1')).toBeNull();
    expect(screen.queryByTestId('msg-autopilot-m1')).toBeNull();
    unmount();
  });

  it('links a media message to its file', async () => {
    newest = pageOf([msg('m5', null as unknown as string, { minAgo: 3, type: 'image', mediaUrl: 'https://example.test/floorplan.jpg' })]);
    const { unmount } = await mount();
    const link = screen.getByTestId('msg-media-m5');
    expect(link.getAttribute('href')).toBe('https://example.test/floorplan.jpg');
    expect(link.textContent).toContain('image');
    unmount();
  });

  it('deletes our own sent message for everyone only after a confirm', async () => {
    const { unmount } = await mount();
    // Our own message: the button asks first.
    fireEvent.click(screen.getByTestId('msg-delete-m2'));
    expect(calls('deleteForEveryone')).toHaveLength(0);
    expect(screen.getByTestId('msg-delete-confirm-m2')).toBeTruthy();
    fireEvent.click(screen.getByTestId('msg-delete-confirm-m2'));
    await waitFor(() => expect(calls('deleteForEveryone')).toHaveLength(1));
    expect(calls('deleteForEveryone')[0].params).toEqual({ id: 'm2' });
    await waitFor(() => expect(screen.getByTestId('msg-text-m2').textContent).toBe('Message deleted'));
    // A contact's message cannot be deleted for everyone.
    expect(screen.queryByTestId('msg-delete-m1')).toBeNull();
    unmount();
  });

  it('shows the too_late answer to delete-for-everyone', async () => {
    overrides.deleteForEveryone = () => { throw new ApiError(409, ERROR_CODES.tooLate, 'outside 48 hours'); };
    const { unmount } = await mount();
    fireEvent.click(screen.getByTestId('msg-delete-m2'));
    fireEvent.click(screen.getByTestId('msg-delete-confirm-m2'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Too late to delete for everyone'));
    expect(screen.getByTestId('msg-text-m2').textContent).not.toBe('Message deleted');
    unmount();
  });
});

describe('draft box', () => {
  it('approves a draft as it is and shows "sending in N s" with Cancel, then cancels', async () => {
    let approved = false;
    overrides.draftSend = () => {
      approved = true;
      return { messageId: 'msg-q1' };
    };
    overrides.messages = () => (approved
      ? pageOf([...newest.items, msg('msg-q1', 'Yes Ahmed, the 2BR in Marina Gate is still available.', { minAgo: 0, fromMe: true, sentByUs: true, by: 'agent', status: 'queued' })])
      : newest);
    const { unmount } = await mount();
    fireEvent.click(within(screen.getByTestId('draft-d-ahmed')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls('draftSend')).toHaveLength(1));
    expect(calls('draftSend')[0].params).toEqual({ id: 'd-ahmed' });

    // The live message.queued event carries the send time for the queued message.
    const sendAt = new Date(Date.now() + 40_000).toISOString();
    await pushEvent({ type: 'message.queued', chatId: CHAT_ID, messageId: 'msg-q1', sendAt });
    await waitFor(() => expect(screen.getByTestId('msg-queued-msg-q1').textContent).toContain(sendingInLabel(sendAt)));
    expect(screen.getByTestId('msg-queued-msg-q1').textContent).toContain('sending in ');

    fireEvent.click(screen.getByTestId('msg-cancel-msg-q1'));
    await waitFor(() => expect(calls('cancelQueued')).toHaveLength(1));
    expect(calls('cancelQueued')[0].params).toEqual({ id: 'msg-q1' });
    unmount();
  });

  it('sends an edited draft with the agent\'s own words', async () => {
    const { unmount } = await mount();
    fireEvent.click(within(screen.getByTestId('draft-d-ahmed')).getByRole('button', { name: 'Edit' }));
    const box = screen.getByTestId('draft-edit-d-ahmed');
    fireEvent.change(box, { target: { value: 'Still available, shall we view on Friday?' } });
    fireEvent.click(within(screen.getByTestId('draft-d-ahmed')).getByRole('button', { name: 'Send edited' }));
    await waitFor(() => expect(calls('draftSend')).toHaveLength(1));
    expect(calls('draftSend')[0].body).toMatchObject({ text: 'Still available, shall we view on Friday?' });
    unmount();
  });

  it('discards a draft', async () => {
    const { unmount } = await mount();
    fireEvent.click(within(screen.getByTestId('draft-d-ahmed')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(calls('draftDiscard')).toHaveLength(1));
    expect(calls('draftDiscard')[0].params).toEqual({ id: 'd-ahmed' });
    unmount();
  });

  it('shows the gate reasons behind the "why" view', async () => {
    draftList = [draft({ id: 'd-omar', gate: { passed: false, reasons: ['price_unverified', 'needs_agent'] }, text: 'وعليكم السلام' })];
    const { unmount } = await mount();
    const card = screen.getByTestId('draft-d-omar');
    expect(within(card).queryByTestId('draft-why-d-omar')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Why' }));
    const why = screen.getByTestId('draft-why-d-omar');
    expect(within(why).getByTestId('draft-gate-d-omar').textContent).toContain('held');
    expect(within(why).getByTestId('draft-reason-d-omar-0').textContent).toContain('Price or availability');
    expect(within(why).getByTestId('draft-reason-d-omar-1').textContent).toContain('Needs the agent');
    expect(card.getAttribute('dir')).toBeNull();
    expect(screen.getByTestId('draft-text-d-omar').getAttribute('dir')).toBe('auto');
    unmount();
  });
});

describe('sending', () => {
  it('sends free text with api.send', async () => {
    const { unmount } = await mount();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '  Friday at 4 works  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(calls('send')).toHaveLength(1));
    expect(calls('send')[0].params).toEqual({ id: CHAT_ID });
    expect(calls('send')[0].body).toMatchObject({ text: 'Friday at 4 works' });
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');
    unmount();
  });

  it('queues approve, send and discard while offline and shows them as waiting', async () => {
    // The first load works; from then on the network is gone.
    let online = true;
    const offline = () => { throw new TypeError('Failed to fetch'); };
    overrides.draftSend = () => (online ? { messageId: 'msg-q1' } : offline());
    overrides.send = () => (online ? { messageId: 'msg-q2' } : offline());
    overrides.draftDiscard = () => (online ? { ok: true } : offline());
    overrides.messages = () => (online ? newest : offline());
    draftList = [draft(), draft({ id: 'd-omar', text: 'وعليكم السلام', gate: { passed: true, reasons: [] } })];
    const { unmount } = await mount();
    online = false;

    fireEvent.click(within(screen.getByTestId('draft-d-ahmed')).getByRole('button', { name: 'Approve' }));
    await screen.findByTestId('draft-waiting-d-ahmed');
    expect(screen.getByText(/Offline: showing what is saved/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'On my way' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByTestId('queue-waiting').textContent).toContain('2'));
    const waitingRow = screen.getAllByRole('listitem').find(li => li.getAttribute('data-testid')?.startsWith('queued-'));
    expect(waitingRow).toBeTruthy();
    expect(within(waitingRow!).getByText(/Waiting to send/)).toBeTruthy();
    expect(within(waitingRow!).getByText('On my way')).toBeTruthy();

    // The offline queue has the approve; a click while the page is busy is ignored on purpose, so wait
    // until it is idle again before discarding the other draft.
    const discard = () => within(screen.getByTestId('draft-d-omar')).getByRole('button', { name: 'Discard' });
    await waitFor(() => expect(discard().hasAttribute('disabled')).toBe(false));
    fireEvent.click(discard());
    await waitFor(() => expect(screen.getByTestId('queue-waiting').textContent).toContain('3'));
    expect(screen.queryByTestId('draft-d-omar')).toBeNull();

    // Replayed in order, once each: the queue keeps exactly these three actions.
    expect(getQueue().list().map(a => a.kind)).toEqual(['draftSend', 'send', 'draftDiscard']);
    expect(getQueue().list().map(a => a.targetId)).toEqual(['d-ahmed', CHAT_ID, 'd-omar']);
    unmount();
  });
});

describe('mode switch', () => {
  it('switches to Approve and Autopilot for a one-to-one chat', async () => {
    chatData = chat({ replyMode: 'autopilot' });
    const { unmount } = await mount();
    expect(screen.getByTestId('chat-mode').textContent).toContain('Autopilot');
    fireEvent.click(within(screen.getByTestId('mode-switch')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls('chat')).toHaveLength(1));
    expect(calls('chat')[0].params).toEqual({ id: CHAT_ID });
    expect(calls('chat')[0].body).toEqual({ replyMode: 'approve' });
    await waitFor(() => expect(screen.getByTestId('chat-mode').textContent).toContain('Approve'));

    fireEvent.click(within(screen.getByTestId('mode-switch')).getByRole('button', { name: 'Autopilot' }));
    await waitFor(() => expect(calls('chat')).toHaveLength(2));
    expect(calls('chat')[1].body).toEqual({ replyMode: 'autopilot' });
    unmount();
  });

  it('asks for an explicit confirmation on a large group, then sends largeGroupConfirmed true', async () => {
    chatData = chat({ kind: 'group', title: 'Marina Leads 2026', memberCount: 250 });
    const { unmount } = await mount();
    fireEvent.click(within(screen.getByTestId('mode-switch')).getByRole('button', { name: 'Autopilot' }));
    // Nothing sent yet: the member count is shown and the agent must confirm.
    expect(calls('chat')).toHaveLength(0);
    expect(screen.getByTestId('large-group-confirm').textContent).toContain('250 members');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Autopilot' }));
    await waitFor(() => expect(calls('chat')).toHaveLength(1));
    expect(calls('chat')[0].body).toEqual({ replyMode: 'autopilot', largeGroupConfirmed: true });
    unmount();
  });

  it('switches a small group to Autopilot without a confirmation', async () => {
    chatData = chat({ kind: 'group', title: 'Downtown Team', memberCount: 12 });
    const { unmount } = await mount();
    fireEvent.click(within(screen.getByTestId('mode-switch')).getByRole('button', { name: 'Autopilot' }));
    await waitFor(() => expect(calls('chat')).toHaveLength(1));
    expect(calls('chat')[0].body).toEqual({ replyMode: 'autopilot' });
    unmount();
  });

  it('handles the 409 large_group_confirm_required code by asking, then retrying', async () => {
    chatData = chat({ kind: 'group', title: 'Marina Leads 2026', memberCount: 12 });
    let n = 0;
    overrides.chat = () => {
      n++;
      if (n === 1) throw new ApiError(409, ERROR_CODES.largeGroup, 'confirm autopilot for a large group');
      return { ...chatData, replyMode: 'autopilot' as const };
    };
    const { unmount } = await mount();
    // A member count the screen did not expect: the API refuses and asks for the confirmation.
    fireEvent.click(within(screen.getByTestId('mode-switch')).getByRole('button', { name: 'Autopilot' }));
    await screen.findByTestId('mode-confirm');
    fireEvent.click(within(screen.getByTestId('mode-confirm')).getByRole('button', { name: 'Confirm Autopilot' }));
    await waitFor(() => expect(calls('chat')).toHaveLength(2));
    expect(calls('chat')[1].body).toEqual({ replyMode: 'autopilot', largeGroupConfirmed: true });
    await waitFor(() => expect(screen.getByTestId('chat-mode').textContent).toContain('Autopilot'));
    unmount();
  });
});

describe('cache and live', () => {
  it('keeps the last 50 messages and the drafts in localStorage', async () => {
    const many = Array.from({ length: 60 }, (_, i) => msg(`c${i}`, `Message ${i}`, { minAgo: 100 - i }));
    // One page of the newest 50 messages, and nothing older.
    newest = pageOf(many.slice(-CHAT_CACHE_MESSAGES), null);
    const { unmount } = await mount();
    await waitFor(() => expect(cacheGet(messagesKey(CHAT_ID))).not.toBeNull());
    const stored = JSON.parse(cacheGet(messagesKey(CHAT_ID)) ?? '[]') as MessageView[];
    expect(stored).toHaveLength(CHAT_CACHE_MESSAGES);
    expect(stored[stored.length - 1].id).toBe('c59');
    const drafts = JSON.parse(cacheGet(draftsKey(CHAT_ID)) ?? '[]') as DraftView[];
    expect(drafts.map(d => d.id)).toEqual(['d-ahmed']);
    unmount();
  });

  it('shows the cached messages and drafts when the API cannot be reached', async () => {
    // Nothing was ever cached on this device: an empty, offline first visit.
    newest = pageOf([]);
    overrides.messages = () => { throw new TypeError('Failed to fetch'); };
    overrides.chats = () => { throw new TypeError('Failed to fetch'); };
    overrides.drafts = () => { throw new TypeError('Failed to fetch'); };
    const { unmount } = await mount();
    await waitFor(() => expect(screen.getByText(/Offline: showing what is saved/)).toBeTruthy());
    expect(screen.getByTestId('chat-title').textContent).toBe(CHAT_ID);
    expect(screen.queryByTestId('msg-m1')).toBeNull();
    unmount();

    // Now with a stored cache: the messages and the draft come back from it.
    clearDevice();
    newest = pageOf([msg('m1', 'Cached hello', { minAgo: 30 })]);
    overrides = {};
    const first = await mount();
    await waitFor(() => expect(screen.getByTestId('msg-m1')).toBeTruthy());
    first.unmount();
    overrides.messages = () => { throw new TypeError('Failed to fetch'); };
    overrides.chats = () => { throw new TypeError('Failed to fetch'); };
    overrides.drafts = () => { throw new TypeError('Failed to fetch'); };
    const second = await mount();
    await waitFor(() => expect(screen.getByTestId('msg-m1')).toBeTruthy());
    expect(screen.getByTestId('msg-text-m1').textContent).toBe('Cached hello');
    expect(screen.getByTestId('draft-d-ahmed')).toBeTruthy();
    expect(screen.getByText(/Offline: showing what is saved/)).toBeTruthy();
    second.unmount();
  });

  it('refreshes on a live event for this chat and ignores events about other chats', async () => {
    const { unmount } = await mount();
    const before = calls('messages').length;
    newest = pageOf([...newest.items, msg('m9', 'A brand new message', { minAgo: 0 })]);
    await pushEvent({ type: 'message.new', chatId: 'c-sara', messageId: 'm8' });
    expect(calls('messages').length).toBe(before);
    expect(screen.queryByTestId('msg-m9')).toBeNull();

    await pushEvent({ type: 'message.new', chatId: CHAT_ID, messageId: 'm9' });
    await waitFor(() => expect(screen.getByTestId('msg-m9')).toBeTruthy());
    expect(calls('messages').length).toBeGreaterThan(before);
    unmount();
  });

  it('marks a queued message as sent when the message.updated event arrives', async () => {
    newest = pageOf([msg('m2', 'Hello Ahmed', { minAgo: 25, fromMe: true, sentByUs: true, by: 'agent', status: 'queued' })]);
    const { unmount } = await mount();
    const sendAt = new Date(Date.now() + 30_000).toISOString();
    await pushEvent({ type: 'message.queued', chatId: CHAT_ID, messageId: 'm2', sendAt });
    expect(screen.getByTestId('msg-cancel-m2')).toBeTruthy();
    await pushEvent({ type: 'message.updated', chatId: CHAT_ID, messageId: 'm2', status: 'sent' });
    expect(screen.queryByTestId('msg-cancel-m2')).toBeNull();
    expect(screen.getByTestId('msg-status-m2').textContent).toContain('Sent');
    unmount();
  });

  it('fetches nothing when signed out', async () => {
    getApi().signOut();
    render(<ChatPage />);
    await new Promise(r => setTimeout(r, 20));
    expect(calls('messages')).toHaveLength(0);
    expect(screen.queryByTestId('chat-title')).toBeNull();
  });
});
