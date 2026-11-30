// @vitest-environment jsdom
// Inbox screen (docs/BUILD-PLAN.md section 7): chat list across cursor pages, markers, link, live
// refresh and the offline copy kept in localStorage. Setup copied from smoke.test.tsx.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatSummary, Page } from '@mr-agent/shared';
import type { AutopilotEntry } from '../src/lib/extras';

// Next.js navigation hooks, stubbed per test.
const routerMock = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn(), back: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/inbox',
  // Stable function identities: an inline object would re-run the mount effect on every render.
  useRouter: () => routerMock,
  useSearchParams: () => new URLSearchParams(),
}));

// next/link renders a plain anchor (no router needed).
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => <a href={href}>{children}</a>,
}));

// A controllable stand-in for the singleton live connection.
const liveMock = vi.hoisted(() => {
  const subs = new Set<(env: unknown) => void>();
  return {
    subs,
    emit(event: unknown) { for (const fn of [...subs]) fn({ sessionId: 'sess-1', seq: 1, at: new Date().toISOString(), event }); },
    reset() { subs.clear(); },
  };
});

vi.mock('../src/lib/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/client')>();
  return {
    ...real,
    getLive: () => ({
      subscribe: (fn: (env: unknown) => void) => { liveMock.subs.add(fn); return () => { liveMock.subs.delete(fn); }; },
      onStatus: () => () => {},
      connected: () => true,
      lastSeq: () => 0,
      track: () => {},
      receive: () => {},
      close: () => {},
    }),
  };
});

import { getApi } from '../src/lib/client';
import { memoryKV } from '../src/lib/offline-queue';
import { timeLabel } from '../src/lib/format';
import InboxPage, { INBOX_CACHE_KEY } from '../src/app/inbox/page';

function signedIn() { getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' }); }

/** The inbox cache may be in localStorage (when jsdom allows it) or in the fallback memory KV. */
const cacheGet = (k: string): string | null => window.localStorage.getItem(k) ?? memKV.getItem(k);

/** Renders and lets the (previously cached) page settle, so later renders start clean. */
async function mount(ui: ReactNode) {
  const r = render(ui);
  await new Promise(res => setTimeout(res, 0));
  return r;
}

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

const chat = (p: Partial<ChatSummary> & { id: string }): ChatSummary => ({
  sessionId: 'sess-1', kind: 'dm', title: p.id, privacy: 'normal', watched: true, replyMode: 'approve',
  autopilotPausedUntil: null, lastMessageAt: ago(3), lastMessagePreview: null, unread: 0, pendingDraftId: null, ...p,
});

const CHATS: ChatSummary[] = [
  chat({ id: 'c-ahmed', title: 'Ahmed Khan', lastMessagePreview: 'Is the 2BR still available?', unread: 2, pendingDraftId: 'd-ahmed', lastMessageAt: ago(3) }),
  chat({ id: 'c-sara', title: 'Sara Al Mansouri', lastMessagePreview: 'Saturday works', replyMode: 'autopilot', lastMessageAt: ago(12) }),
  chat({ id: 'c-omar', title: 'عمر الهاشمي', lastMessagePreview: 'هل السعر قابل للتفاوض؟', unread: 1, lastMessageAt: ago(40) }),
  chat({ id: 'c-priya', title: 'Priya Nair', lastMessagePreview: 'Thanks', replyMode: 'autopilot', autopilotPausedUntil: new Date(NOW + 30 * 60_000).toISOString(), lastMessageAt: ago(95) }),
  chat({ id: 'c-leads', title: 'Marina Leads 2026', kind: 'group', memberCount: 250, unread: 5, lastMessagePreview: 'Anyone has a 3BR?', lastMessageAt: ago(20) }),
  chat({ id: 'c-team', title: 'Downtown Team', kind: 'group', memberCount: 12, lastMessagePreview: 'Meeting moved', lastMessageAt: ago(180) }),
  chat({ id: 'c-mum', title: 'Mum', privacy: 'private', lastMessageAt: null, lastMessagePreview: null }),
  chat({ id: 'c-john', title: 'John Miller', privacy: 'ai_off', lastMessagePreview: 'Ok see you then', lastMessageAt: ago(60 * 26) }),
];

const HELD: AutopilotEntry[] = [
  { id: 'held-d-priya', chatId: 'c-priya', fromMe: true, sentByUs: false, by: 'autopilot', senderName: null, type: 'text', text: 'Question', status: 'held', waTs: ago(94), edited: false, draftId: 'd-priya-held' },
];

const pageOf = <T,>(items: T[], next: string | null = null): Page<T> => ({ items, next });

let pages: Record<string, Page<ChatSummary>> = {};
let activity: Page<AutopilotEntry>[] = [];

beforeEach(() => {
  getApi().signOut();
  signedIn();
  liveMock.reset();
  pages = { '': pageOf(CHATS.slice(0, 3), 'p2'), p2: pageOf(CHATS.slice(3), null) };
  activity = [pageOf(HELD)];
  const api = getApi();
  vi.spyOn(api, 'chats').mockImplementation(async (cursor?: string | null) => pages[cursor ?? ''] ?? pageOf([]));
  vi.spyOn(api, 'autopilotLog').mockImplementation(async (cursor?: string | null) => activity[Number(cursor ?? '0')] ?? pageOf([]));
  vi.spyOn(api, 'drafts').mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  getApi().signOut();
  memKV.removeItem(INBOX_CACHE_KEY);
});

/** jsdom without a URL origin throws on localStorage; the cache then lives in this KV instead. */
const memKV = memoryKV();

describe('Inbox', () => {
  it('lists every chat from all cursor pages, newest-server order, as links to /chat/<id>', async () => {
    await mount(<InboxPage />);
    const list = await screen.findByRole('list');
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(CHATS.length));
    const links = Array.from(list.querySelectorAll('a')).map(a => a.getAttribute('href'));
    expect(links).toEqual(CHATS.map(c => `/chat/${c.id}`));
    const api = getApi();
    expect(api.chats).toHaveBeenCalledWith(null);
    expect(api.chats).toHaveBeenCalledWith('p2');
  });

  it('shows name, last message preview (dir=auto), time and unread count', async () => {
    const { unmount } = await mount(<InboxPage />);
    const ahmed = await screen.findByTestId('chat-c-ahmed');
    expect(within(ahmed).getByTestId('chat-name').textContent).toBe('Ahmed Khan');
    expect(within(ahmed).getByTestId('chat-name').getAttribute('dir')).toBe('auto');
    expect(within(ahmed).getByTestId('chat-preview').textContent).toContain('Is the 2BR still available?');
    expect(within(ahmed).getByTestId('chat-preview').getAttribute('dir')).toBe('auto');
    expect(within(ahmed).getByTestId('chat-time').textContent).toContain(timeLabel(ago(3)));
    expect(within(ahmed).getByTestId('chat-unread').textContent).toBe('2');
    // No unread count when zero.
    expect(within(screen.getByTestId('chat-c-sara')).queryByTestId('chat-unread')).toBeNull();
    // Arabic name and preview are rendered right-to-left by the browser (dir=auto).
    const omar = screen.getByTestId('chat-c-omar');
    expect(within(omar).getByTestId('chat-name').textContent).toBe('عمر الهاشمي');
    expect(within(omar).getByTestId('chat-preview').getAttribute('dir')).toBe('auto');
    // Old message: "D Mon" style label, not HH:MM.
    expect(within(screen.getByTestId('chat-c-john')).getByTestId('chat-time').textContent).toContain(timeLabel(ago(60 * 26)));
    unmount();
  });

  it('shows the group marker with member count only for groups', async () => {
    const { unmount } = await mount(<InboxPage />);
    const leads = await screen.findByTestId('chat-c-leads');
    expect(within(leads).getByTestId('group-marker').textContent).toContain('250 members');
    expect(within(screen.getByTestId('chat-c-team')).getByTestId('group-marker').textContent).toContain('12 members');
    expect(within(screen.getByTestId('chat-c-ahmed')).queryByTestId('group-marker')).toBeNull();
    unmount();
  });

  it('shows the mode marker via modeMarker (Approve / Autopilot / Paused / Private / AI off)', async () => {
    const { unmount } = await mount(<InboxPage />);
    await screen.findByTestId('chat-c-ahmed');
    const mode = (id: string) => within(screen.getByTestId(`chat-${id}`)).getByTestId('mode-marker').textContent?.trim();
    expect(mode('c-ahmed')).toBe('Approve');
    expect(mode('c-sara')).toBe('Autopilot');
    expect(mode('c-priya')).toBe('Paused');
    expect(mode('c-mum')).toBe('Private');
    expect(mode('c-john')).toBe('AI off');
    unmount();
  });

  it('shows "draft ready" for chats with a pending draft and "waiting for you" for held autopilot drafts', async () => {
    const { unmount } = await mount(<InboxPage />);
    const ahmed = await screen.findByTestId('chat-c-ahmed');
    expect(within(ahmed).getByTestId('draft-marker').textContent).toBe('draft ready');
    expect(within(ahmed).queryByTestId('waiting-marker')).toBeNull();
    // c-priya has no pending draft but a held autopilot draft in the activity log.
    const priya = screen.getByTestId('chat-c-priya');
    await waitFor(() => expect(within(priya).getByTestId('waiting-marker').textContent).toBe('waiting for you'));
    expect(within(priya).queryByTestId('draft-marker')).toBeNull();
    expect(within(screen.getByTestId('chat-c-sara')).queryByTestId('waiting-marker')).toBeNull();
    expect(within(screen.getByTestId('chat-c-sara')).queryByTestId('draft-marker')).toBeNull();
    unmount();
  });

  it('finds held drafts from the drafts endpoint when the activity log has none', async () => {
    activity = [pageOf([])];
    getApi().drafts = vi.fn(async (id: string) => id === 'c-ahmed'
      ? [{ id: 'd-ahmed', chatId: 'c-ahmed', text: 'x', gate: { passed: false, reasons: ['needs_agent'] }, createdAt: ago(2), verdict: 'held' as const }]
      : []);
    const { unmount } = await mount(<InboxPage />);
    const ahmed = await screen.findByTestId('chat-c-ahmed');
    await waitFor(() => expect(within(ahmed).getByTestId('waiting-marker').textContent).toBe('waiting for you'));
    unmount();
  });

  it('keeps the last list in localStorage and shows it when the API fails (offline)', async () => {
    const { unmount } = await mount(<InboxPage />);
    await screen.findByTestId('chat-c-john');
    await waitFor(() => expect(cacheGet(INBOX_CACHE_KEY)).not.toBeNull());
    const stored = JSON.parse(cacheGet(INBOX_CACHE_KEY) ?? '{}') as { chats: ChatSummary[]; held: string[] };
    expect(stored.chats.map(c => c.id)).toEqual(CHATS.map(c => c.id));
    expect(stored.held).toEqual(['c-priya']);

    // Network gone: both calls reject the way fetch does when offline.
    vi.mocked(getApi().chats).mockRejectedValue(new TypeError('Failed to fetch'));
    vi.mocked(getApi().autopilotLog).mockRejectedValue(new TypeError('Failed to fetch'));
    unmount();
    await mount(<InboxPage />);
    const list = await screen.findByRole('list');
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(CHATS.length));
    expect(within(screen.getByTestId('chat-c-ahmed')).getByTestId('chat-name').textContent).toBe('Ahmed Khan');
    expect(within(screen.getByTestId('chat-c-priya')).getByTestId('waiting-marker').textContent).toBe('waiting for you');
    expect(screen.getByRole('status').textContent).toContain('last saved list');
  });

  it('refreshes the list on live events', async () => {
    const { unmount } = await mount(<InboxPage />);
    await screen.findByTestId('chat-c-john');
    const api = getApi();
    const before = vi.mocked(api.chats).mock.calls.length;

    // A new message arrives in a chat.
    pages = {
      '': pageOf([chat({ id: 'c-new', title: 'New Lead', lastMessagePreview: 'Hello?', unread: 1, lastMessageAt: ago(0) }), ...CHATS.slice(0, 2)], 'p2'),
      p2: pageOf(CHATS.slice(3), null),
    };
    liveMock.emit({ type: 'message.new', chatId: 'c-new', messageId: 'm9' });
    await screen.findByTestId('chat-c-new');
    expect(within(screen.getByTestId('chat-c-new')).getByTestId('chat-preview').textContent).toContain('Hello?');
    expect(vi.mocked(api.chats).mock.calls.length).toBeGreaterThan(before);

    // An autopilot hold appears: "waiting for you" shows without a full reload of chat data.
    activity = [pageOf([...HELD, { ...HELD[0], id: 'held-d-sara', chatId: 'c-sara', draftId: 'd-sara-held' }])];
    liveMock.emit({ type: 'autopilot.held', chatId: 'c-sara', draftId: 'd-sara-held', promiseId: null });
    await waitFor(() => expect(within(screen.getByTestId('chat-c-sara')).getByTestId('waiting-marker')).toBeTruthy());
    unmount();
  });

  it('does not fetch when signed out and sends the person to sign-in', async () => {
    getApi().signOut();
    await mount(<InboxPage />);
    expect(screen.queryByRole('list')).toBeNull();
    expect(getApi().chats).not.toHaveBeenCalled();
    expect(routerMock.replace).toHaveBeenCalledWith('/sign-in');
  });
});
