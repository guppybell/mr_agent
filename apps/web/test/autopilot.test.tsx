// @vitest-environment jsdom
// Autopilot activity screen (BUILD-PLAN §7): everything autopilot sent or held, newest first, paged;
// chat name and a link to the chat; delete for everyone behind a confirm, with the too_late error
// shown; a switch that puts the chat in Approve mode; a typed reply to a held question sent with
// api.send; live refresh on a live event.
//
// Setup follows smoke.test.tsx: next/navigation and next/link are mocked, the token store is signed in.
// Every test pins each API route's answer through one fake on Api.prototype.call, so nothing needs the
// mock server and no state can carry over between tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { ChatSummary, UiEvent } from '@mr-agent/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getApi } from '../src/lib/client';
import { Api, ApiError, type RouteName } from '../src/lib/api';
import { ERROR_CODES } from '../src/lib/extras';
import type { AutopilotEntry } from '../src/lib/extras';
import { SESSION_ID } from '../mock/data';
import AutopilotPage from '../src/app/autopilot/page';

// The live socket (socket.io-client) is replaced by a test bus: the page still uses the real
// useLiveEvents hook, and each test pushes socket events through the same code path. This `vi.mock`
// call is hoisted above `const bus`, so it must not touch `bus` at factory time; the stubs read it
// when they run.
vi.mock('../src/lib/hooks', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/hooks')>();
  return {
    ...real,
    useLiveStatus: () => bus.live,
    useLiveEvents: (fn: (e: UiEvent) => void, enabled = true) => subscribeLive(fn, enabled),
  };
});
const bus = { live: false, subs: new Set<(e: UiEvent) => void>() };
function subscribeLive(fn: (e: UiEvent) => void, enabled = true): () => void {
  if (!enabled) return () => {};
  bus.subs.add(fn);
  return () => { bus.subs.delete(fn); };
}
/** Delivers a socket event the way the live connection would (inside act so React re-renders). */
async function pushEvent(e: UiEvent): Promise<void> {
  await act(async () => {
    for (const fn of [...bus.subs]) fn(e);
    await new Promise(r => setTimeout(r, 100));
  });
}

// Nothing in this file may navigate (the page's onSignedOut calls location.assign in jsdom, which jsdom
// does not implement), so assign/replace are inert here.
const realLocation = window.location;
Object.defineProperty(window, 'location', {
  configurable: true,
  value: { ...realLocation, assign: () => {}, replace: () => {} },
});

// Next.js navigation hooks, stubbed per test (smoke.test.tsx pattern).
vi.mock('next/navigation', () => ({
  usePathname: () => '/autopilot',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

// next/link renders a plain anchor (no router needed).
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => <a href={href}>{children}</a>,
}));

beforeEach(() => {
  bus.live = false;
  bus.subs.clear();
  getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' });
});

afterEach(() => {
  cleanup();
  bus.subs.clear();
  vi.restoreAllMocks();
  getApi().signOut();
});

const EMPTY = { items: [] as unknown[], next: null };

/** Answers every request with `fn`; other routes get an empty page so nothing else can leak into the page. */
function serve(fn: (name: RouteName, o: { params?: Record<string, string>; query?: Record<string, string | null | undefined>; body?: unknown }) => unknown) {
  return vi.spyOn(Api.prototype, 'call').mockImplementation((async (name: RouteName, o: { body?: unknown }) => fn(name, o ?? {})) as never);
}

/** One message autopilot sent, as GET /v1/autopilot/activity returns it. */
function entry(p: Partial<AutopilotEntry> & { id: string; chatId: string }): AutopilotEntry {
  return {
    fromMe: true, sentByUs: true, by: 'autopilot', senderName: null, type: 'text', text: null, status: 'sent',
    waTs: '2026-11-30T08:00:00.000Z', edited: false, draftId: `d-${p.id}`, ...p,
  };
}

/** A chat summary with only what the screen reads. */
function chat(id: string, title: string, replyMode: 'approve' | 'autopilot' = 'approve'): ChatSummary {
  return {
    id, sessionId: SESSION_ID, kind: 'dm', title, privacy: 'normal', watched: true, replyMode, autopilotPausedUntil: null,
    lastMessageAt: null, lastMessagePreview: null, unread: 0, pendingDraftId: null,
  };
}

// The list GET /v1/autopilot/activity returns: newest first, sent and held rows together.
const SENT = entry({ id: 'c-sara-m2', chatId: 'c-sara', text: 'Viewing on Saturday at 11 works for you.' });
const HELD = entry({
  id: 'held-d-priya-held', chatId: 'c-priya', status: 'held', sentByUs: false, waTs: '2026-11-30T07:00:00.000Z',
  text: 'Can you confirm whether the landlord accepts 4 cheques?',
});
const SENT_OLD = entry({ id: 'c-priya-m2', chatId: 'c-priya', waTs: '2026-11-28T06:00:00.000Z', text: 'The service charge is AED 18 per sq ft per year.' });

/** A signed-in session (the screens only ask isSignedIn()). */
function signIn(): void {
  getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' });
}

/** Renders the page, waits for rows, and returns their test ids in screen order. */
async function renderPage(): Promise<string[]> {
  render(<AutopilotPage />);
  await screen.findByRole('heading', { name: 'Autopilot activity' });
  await waitFor(() => expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0));
  return screen.getAllByRole('listitem').map(li => li.getAttribute('data-testid') ?? '');
}

function row(id: string): HTMLElement {
  return screen.getByTestId(`activity-${id}`);
}

describe('listing', () => {
  it('shows nothing before sign-in', async () => {
    render(<AutopilotPage />);
    await screen.findByRole('heading', { name: 'Autopilot activity' });
    await new Promise(r => setTimeout(r, 50));
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  it('lists everything autopilot sent or held, newest first, right-to-left safe text', async () => {
    await signIn();
    serve((name, o) => {
      if (name === 'autopilotLog') return o.query?.cursor ? { items: [SENT_OLD], next: null } : { items: [SENT, HELD], next: '1' };
      if (name === 'chats') return { items: [chat('c-sara', 'Sara Al Mansouri', 'autopilot'), chat('c-priya', 'Priya Nair')], next: null };
      return EMPTY;
    });
    const ids = await renderPage();
    // Newest first, sent and held rows together; the older one arrives with "Load older".
    expect(ids).toEqual(['activity-c-sara-m2', 'activity-held-d-priya-held']);
    expect(row('c-sara-m2').getAttribute('data-kind')).toBe('sent');
    expect(row('held-d-priya-held').getAttribute('data-kind')).toBe('held');
    expect(within(row('c-sara-m2')).getByText('Sent by autopilot')).toBeTruthy();
    expect(within(row('held-d-priya-held')).getByText('Held: needs you')).toBeTruthy();
    // Arabic-safe: every row is dir="auto".
    expect(row('c-sara-m2').getAttribute('dir')).toBe('auto');
    expect(row('c-sara-m2').querySelector('[dir="auto"]')).toBeTruthy();
  });

  it('names the chat and links to it; held rows show the waiting question', async () => {
    await signIn();
    serve((name) => {
      if (name === 'autopilotLog') return { items: [SENT, HELD], next: null };
      if (name === 'chats') return { items: [chat('c-sara', 'Sara Al Mansouri', 'autopilot'), chat('c-priya', 'Priya Nair')], next: null };
      return EMPTY;
    });
    await renderPage();
    expect(screen.getByTestId('chat-name-c-sara-m2').textContent).toBe('Sara Al Mansouri');
    expect(screen.getByTestId('chat-name-held-d-priya-held').textContent).toBe('Priya Nair');
    const link = within(row('held-d-priya-held')).getByRole('link', { name: 'Open chat' });
    expect(link.getAttribute('href')).toBe('/chat/c-priya');
    expect(row('held-d-priya-held').textContent).toContain('4 cheques');
  });

  it('pages with Load older, passing the cursor back', async () => {
    await signIn();
    const spy = serve((name, o) => {
      if (name === 'autopilotLog') return o.query?.cursor ? { items: [SENT_OLD], next: null } : { items: [SENT, HELD], next: '2' };
      if (name === 'chats') return { items: [chat('c-sara', 'Sara Al Mansouri', 'autopilot'), chat('c-priya', 'Priya Nair')], next: null };
      return EMPTY;
    });
    render(<AutopilotPage />);
    await screen.findByTestId('activity-held-d-priya-held');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    await screen.findByTestId('activity-c-priya-m2');
    expect(screen.getAllByRole('listitem').map(li => li.getAttribute('data-testid')))
      .toEqual(['activity-c-sara-m2', 'activity-held-d-priya-held', 'activity-c-priya-m2']);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull());
    expect(spy.mock.calls.map(([n, o]) => [n, (o as { query?: { cursor?: string } }).query?.cursor]))
      .toContainEqual(['autopilotLog', '2']);
  });
});

describe('delete for everyone', () => {
  it('asks first, then deletes the message for everyone', async () => {
    await signIn();
    const deleted: string[] = [];
    serve((name, o) => {
      if (name === 'autopilotLog') return { items: [SENT], next: null };
      if (name === 'chats') return { items: [chat('c-sara', 'Sara Al Mansouri', 'autopilot')], next: null };
      if (name === 'deleteForEveryone') { deleted.push(String(o.params?.id)); return { ok: true }; }
      return EMPTY;
    });
    await renderPage();
    fireEvent.click(within(row('c-sara-m2')).getByRole('button', { name: 'Delete for everyone' }));
    // Confirm step: nothing is asked of the API until the second tap.
    expect(within(row('c-sara-m2')).getByText('Delete this message for everyone?')).toBeTruthy();
    fireEvent.click(within(row('c-sara-m2')).getByRole('button', { name: 'Cancel' }));
    expect(within(row('c-sara-m2')).queryByText('Delete this message for everyone?')).toBeNull();
    expect(deleted).toEqual([]);
    fireEvent.click(within(row('c-sara-m2')).getByRole('button', { name: 'Delete for everyone' }));
    fireEvent.click(within(row('c-sara-m2')).getByRole('button', { name: 'Yes, delete for everyone' }));
    await within(row('c-sara-m2')).findByText('Deleted for everyone');
    expect(deleted).toEqual(['c-sara-m2']);
  });

  it('shows the too_late error clearly and keeps the row', async () => {
    await signIn();
    serve((name) => {
      if (name === 'autopilotLog') return { items: [SENT_OLD, HELD], next: null };
      if (name === 'chats') return { items: [chat('c-priya', 'Priya Nair')], next: null };
      // Same status, code and message as the API's 48-hour refusal (mock/server.ts, ERROR_CODES.tooLate).
      if (name === 'deleteForEveryone') throw new ApiError(409, ERROR_CODES.tooLate, 'outside 48 hours');
      return EMPTY;
    });
    await renderPage();
    // A held question was never sent: there is nothing to delete.
    expect(within(row('held-d-priya-held')).queryByRole('button', { name: 'Delete for everyone' })).toBeNull();
    fireEvent.click(within(row('c-priya-m2')).getByRole('button', { name: 'Delete for everyone' }));
    fireEvent.click(within(row('c-priya-m2')).getByRole('button', { name: 'Yes, delete for everyone' }));
    const alert = await within(row('c-priya-m2')).findByRole('alert');
    expect(alert.textContent).toContain('too_late');
    expect(alert.textContent).toContain('outside 48 hours');
    expect(within(row('c-priya-m2')).queryByText('Deleted for everyone')).toBeNull();
    // The confirm stays open with the error, so the agent can cancel or fix what they see.
    expect(within(row('c-priya-m2')).getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });
});

describe('switch a chat to Approve mode', () => {
  it('switches an Autopilot chat to Approve with one tap and hides the switch', async () => {
    await signIn();
    const patches: Array<{ id: string; body: unknown }> = [];
    serve((name, o) => {
      if (name === 'autopilotLog') return { items: [SENT], next: null };
      if (name === 'chats') return { items: [chat('c-sara', 'Sara Al Mansouri', 'autopilot')], next: null };
      if (name === 'chat') { patches.push({ id: String(o.params?.id), body: o.body }); return chat('c-sara', 'Sara Al Mansouri', 'approve'); }
      return EMPTY;
    });
    await renderPage();
    fireEvent.click(within(row('c-sara-m2')).getByRole('button', { name: 'Switch Sara Al Mansouri to Approve mode' }));
    await waitFor(() => expect(within(row('c-sara-m2')).queryByRole('button', { name: /Approve mode$/ })).toBeNull());
    expect(patches).toEqual([{ id: 'c-sara', body: { replyMode: 'approve' } }]);
  });

  it('switches a held question chat from Autopilot to Approve', async () => {
    await signIn();
    const patches: string[] = [];
    serve((name, o) => {
      if (name === 'autopilotLog') return { items: [HELD], next: null };
      if (name === 'chats') return { items: [chat('c-priya', 'Priya Nair', 'autopilot')], next: null };
      if (name === 'chat') { patches.push(String(o.params?.id)); return chat('c-priya', 'Priya Nair', 'approve'); }
      return EMPTY;
    });
    await renderPage();
    fireEvent.click(within(row('held-d-priya-held')).getByRole('button', { name: 'Switch Priya Nair to Approve mode' }));
    await waitFor(() => expect(within(row('held-d-priya-held')).queryByRole('button', { name: /Approve mode$/ })).toBeNull());
    expect(patches).toEqual(['c-priya']);
    // The held question can still be answered after the switch.
    expect(screen.getByTestId('answer-held-d-priya-held')).toBeTruthy();
  });

  it('offers no switch for a chat that is already in Approve mode', async () => {
    serve(name => {
      if (name === 'autopilotLog') return { items: [entry({ id: 'm1', chatId: 'c-a', text: 'Hello' })], next: null };
      if (name === 'chats') return { items: [chat('c-a', 'Ahmed Khan', 'approve')], next: null };
      return EMPTY;
    });
    render(<AutopilotPage />);
    await screen.findByTestId('activity-m1');
    expect(screen.getByTestId('chat-name-m1').textContent).toBe('Ahmed Khan');
    expect(screen.queryByRole('button', { name: /Approve mode$/ })).toBeNull();
  });
});

describe('answer a held question', () => {
  it('sends the typed reply with api.send to the chat, then drops the held row', async () => {
    signIn();
    const sent: Array<{ id: string; text: string }> = [];
    serve((name, o) => {
      if (name === 'autopilotLog') return { items: [HELD], next: null };
      if (name === 'chats') return { items: [chat('c-priya', 'Priya Nair')], next: null };
      if (name === 'send') {
        sent.push({ id: String(o.params?.id), text: String((o.body as { text?: string }).text) });
        return { messageId: 'msg-1' };
      }
      return EMPTY;
    });
    await renderPage();
    const answerBox = screen.getByTestId('answer-held-d-priya-held');
    // Nothing to send while the reply is empty.
    expect((within(answerBox).getByRole('button', { name: 'Send reply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(answerBox).getByRole('textbox'), { target: { value: '  Yes, the landlord accepts 4 cheques. ' } });
    fireEvent.click(within(answerBox).getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(screen.queryByTestId('activity-held-d-priya-held')).toBeNull());
    expect(sent).toEqual([{ id: 'c-priya', text: 'Yes, the landlord accepts 4 cheques.' }]);
  });

  it('offers no reply box for a message autopilot already sent', async () => {
    signIn();
    serve((name) => {
      if (name === 'autopilotLog') return { items: [SENT], next: null };
      if (name === 'chats') return { items: [chat('c-sara', 'Sara Al Mansouri', 'autopilot')], next: null };
      return EMPTY;
    });
    await renderPage();
    expect(screen.queryByTestId('answer-c-sara-m2')).toBeNull();
  });

  it('shows a failed reply as an alert and keeps the question', async () => {
    signIn();
    serve((name) => {
      if (name === 'autopilotLog') return { items: [HELD], next: null };
      if (name === 'chats') return { items: [chat('c-priya', 'Priya Nair')], next: null };
      if (name === 'send') throw new Error('no network');
      return EMPTY;
    });
    await renderPage();
    const answerBox = screen.getByTestId('answer-held-d-priya-held');
    fireEvent.change(within(answerBox).getByRole('textbox'), { target: { value: 'Call me.' } });
    fireEvent.click(within(answerBox).getByRole('button', { name: 'Send reply' }));
    // The row shows the failure (not inside the answer box, which stays usable for a retry).
    expect((await within(row('held-d-priya-held')).findByRole('alert')).textContent).toContain('no network');
    expect(screen.getByTestId('activity-held-d-priya-held')).toBeTruthy();
    expect((within(answerBox).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Call me.');
  });
});

describe('live refresh', () => {
  it('follows a live event: a freshly held question appears first, a delete made elsewhere shows', async () => {
    signIn();
    const log = [SENT];
    serve((name) => {
      if (name === 'autopilotLog') return { items: [...log], next: null };
      if (name === 'chats') return { items: [chat('c-sara', 'Sara Al Mansouri', 'autopilot'), chat('c-ahmed', 'Ahmed Khan')], next: null };
      return EMPTY;
    });
    await renderPage();
    expect(bus.subs.size).toBeGreaterThan(0); // the page follows the live connection
    expect(screen.queryByTestId('activity-held-extra')).toBeNull();
    // Autopilot holds a question: the API now lists it newest-first, and a live event says so.
    log.unshift(entry({ id: 'held-extra', chatId: 'c-ahmed', status: 'held', sentByUs: false, waTs: '2026-11-30T09:00:00.000Z', text: 'Can you hold it for me until Friday?' }));
    await pushEvent({ type: 'autopilot.held', chatId: 'c-ahmed', draftId: 'd-extra', promiseId: null });
    expect((await screen.findByTestId('activity-held-extra')).getAttribute('data-kind')).toBe('held');
    expect(screen.getAllByRole('listitem')[0].getAttribute('data-testid')).toBe('activity-held-extra');
    // A delete done elsewhere comes back as message.updated and is shown without a manual refresh.
    log[1] = { ...SENT, status: 'deleted', text: null };
    await pushEvent({ type: 'message.updated', chatId: 'c-sara', messageId: 'c-sara-m2', status: 'deleted' });
    await within(row('c-sara-m2')).findByText('Deleted for everyone');
  }, 15000);
});
