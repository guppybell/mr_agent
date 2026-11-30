// @vitest-environment jsdom
// Settings, Health and Admin screens (BUILD-PLAN §7). Covers:
// - Settings: default reply mode, night replies, typing indicator, autopilot pause minutes, disclosure
//   line (each saved through PATCH /v1/settings); the kill switch per session with levels approve_only,
//   view_only and off, where turning it back to off asks for a confirm first; the push card.
// - Health: per session state, restriction, last inbound time, history progress, days since link and
//   the "keep the phone online" reminder; API health; reload on session.state, history.progress and
//   alert live events (message events do not reload it).
// - Admin: break-glass placeholder (message text hidden by default, a logged break-glass step is
//   needed to see any, button disabled); only role admin; others see "not allowed".
// Test setup follows smoke.test.tsx (jsdom, testing-library, next/navigation and next/link mocked,
// cleanup + sign-out between tests). The API is stubbed at the fetch level through getApi().with().
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SessionView, UiEvent } from '@mr-agent/shared';
import { getApi, getLive } from '../src/lib/client';
import type { Me, Settings } from '../src/lib/extras';

// Next.js navigation hooks, stubbed per test.
vi.mock('next/navigation', () => ({
  usePathname: () => '/settings',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => <a href={href}>{children}</a>,
}));

// ---------------------------------------------------------------- fake REST layer

interface Call { method: string; path: string; body: unknown }

/** Everything the fake backend holds. Reset between tests. */
const db: { me: Me; settings: Settings; sessions: SessionView[]; calls: Call[]; failWith: { status: number; code: string; message: string } | null } = {
  me: { userId: 'u-1', accountId: 'acc-1', email: 'agent@example.com', name: 'Layla Agent', role: 'agent' },
  settings: { defaultReplyMode: 'approve', nightReplies: false, typingIndicator: true, autopilotPauseMinutes: 30, disclosureLine: 'Replies here may be written with AI help.' },
  sessions: [],
  calls: [],
  failWith: null,
};

/** Default in-memory API; tests that need a failing or counting backend wrap it. */
const baseFetch: typeof fetch = async (input, init) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const raw = typeof init?.body === 'string' ? init.body : null;
  const body = (): Record<string, unknown> => (raw ? JSON.parse(raw) as Record<string, unknown> : {});
  db.calls.push({ method, path: url.pathname, body: raw ? body() : undefined });
  if (db.failWith) return json(db.failWith.status, { error: { code: db.failWith.code, message: db.failWith.message } });
  const route = `${method} ${url.pathname}`;
  if (route === 'GET /v1/me') return json(200, db.me);
  if (route === 'GET /v1/sessions') return json(200, db.sessions);
  if (route === 'GET /v1/health') return json(200, { ok: true, time: new Date().toISOString(), version: 'test' });
  if (route === 'GET /v1/settings') return json(200, db.settings);
  if (route === 'PATCH /v1/settings') {
    db.settings = { ...db.settings, ...body() as Partial<Settings> };
    return json(200, db.settings);
  }
  const kill = /^POST \/v1\/sessions\/([^/]+)\/kill-switch$/.exec(route);
  if (kill) {
    const s = db.sessions.find(x => x.id === decodeURIComponent(kill[1]));
    if (!s) return json(404, { error: { code: 'not_found', message: 'session not found' } });
    s.killSwitch = body().level as SessionView['killSwitch'];
    return json(200, s);
  }
  return json(404, { error: { code: 'unknown_route', message: `no ${route}` } });
};

/** Switch the global fetch that the screens' client will capture on its next construction. */
function useFetch(fn: typeof fetch) {
  globalThis.fetch = fn;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const realFetch = globalThis.fetch;

function signedIn() {
  getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' });
}
const callsTo = (method: string, path: string) => db.calls.filter(c => c.method === method && c.path === path);

function session(over: Partial<SessionView> = {}): SessionView {
  return {
    id: 'sess-1', phone: '+971500000001', state: 'open', restriction: 'none', killSwitch: 'off', privacyDone: true,
    lastInboundAt: new Date().toISOString(), historyPercent: 100, daysSinceLink: 12, ...over,
  };
}

const alive = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };

beforeEach(() => {
  db.me = { userId: 'u-1', accountId: 'acc-1', email: 'agent@example.com', name: 'Layla Agent', role: 'agent' };
  db.settings = {
    defaultReplyMode: 'approve', nightReplies: false, typingIndicator: true, autopilotPauseMinutes: 30,
    disclosureLine: 'Replies here may be written with AI help.',
  };
  db.sessions = [session()];
  db.calls = [];
  db.failWith = null;
  useFetch(baseFetch);
  signedIn();
});

afterEach(() => {
  cleanup();
  getApi().signOut();
  useFetch(realFetch);
  // Screens take their client from getApi(); a fresh one per test picks up the new fetch.
  vi.resetModules();
});
// ---------------------------------------------------------------- Settings
// The screens import '../lib/client' themselves; inlining it keeps both imports on ONE module
// instance, so getApi() here is the very same client the screens render with.
vi.mock('../src/lib/client', async (importOriginal) => await importOriginal<typeof import('../src/lib/client')>());

import SettingsPage from '../src/app/settings/page';
import HealthPage from '../src/app/health/page';
import AdminPage from '../src/app/admin/page';

describe('Settings screen', () => {
  it('loads the settings and shows the default reply mode, night replies, typing and pause minutes', async () => {
    render(<SettingsPage />);
    expect(await screen.findByRole('radio', { name: /^Approve: / })).toBeTruthy();
    const autopilot = screen.getByRole('radio', { name: /^Autopilot: / }) as HTMLInputElement;
    expect(autopilot.checked).toBe(false);
    expect((screen.getByRole('radio', { name: /^Approve: / }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Night replies/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: /typing indicator/i }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Pause autopilot in a chat/) as HTMLInputElement).value).toBe('30');
    expect(callsTo('GET', '/v1/settings')).toHaveLength(1);
  });

  it('saves the default reply mode for new chats', async () => {
    render(<SettingsPage />);
    fireEvent.click(await screen.findByRole('radio', { name: /^Autopilot: / }));
    await waitFor(() => expect(callsTo('PATCH', '/v1/settings')).toHaveLength(1));
    expect(callsTo('PATCH', '/v1/settings')[0].body).toEqual({ defaultReplyMode: 'autopilot' });
    expect(db.settings.defaultReplyMode).toBe('autopilot');
    await waitFor(() => expect((screen.getByRole('radio', { name: /^Autopilot: / }) as HTMLInputElement).checked).toBe(true));
  });

  it('toggles night replies and the typing indicator', async () => {
    render(<SettingsPage />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Night replies/ }));
    await waitFor(() => expect(callsTo('PATCH', '/v1/settings')).toHaveLength(1));
    expect(callsTo('PATCH', '/v1/settings')[0].body).toEqual({ nightReplies: true });

    fireEvent.click(screen.getByRole('checkbox', { name: /typing indicator/i }));
    await waitFor(() => expect(callsTo('PATCH', '/v1/settings')).toHaveLength(2));
    expect(callsTo('PATCH', '/v1/settings')[1].body).toEqual({ typingIndicator: false });
    expect((screen.getByRole('checkbox', { name: /typing indicator/i }) as HTMLInputElement).checked).toBe(false);
  });

  it('saves the autopilot pause minutes, and only sends a valid number', async () => {
    render(<SettingsPage />);
    const input = await screen.findByLabelText(/Pause autopilot in a chat/) as HTMLInputElement;
    const save = () => screen.getAllByRole('button', { name: 'Save' })[0] as HTMLButtonElement;
    expect(save().disabled).toBe(true); // unchanged
    fireEvent.change(input, { target: { value: '120' } });
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await waitFor(() => expect(callsTo('PATCH', '/v1/settings')).toHaveLength(1));
    expect(callsTo('PATCH', '/v1/settings')[0].body).toEqual({ autopilotPauseMinutes: 120 });
    await waitFor(() => expect(db.settings.autopilotPauseMinutes).toBe(120));

    fireEvent.change(screen.getByLabelText(/Pause autopilot in a chat/), { target: { value: '-5' } });
    expect((screen.getAllByRole('button', { name: 'Save' })[0] as HTMLButtonElement).disabled).toBe(true);
  });

  it('edits and saves the AI disclosure line', async () => {
    render(<SettingsPage />);
    const input = await screen.findByLabelText(/AI disclosure line/) as HTMLInputElement;
    expect(input.value).toBe('Replies here may be written with AI help.');
    fireEvent.change(input, { target: { value: '(Sent by my AI assistant)' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[1]);
    await waitFor(() => expect(callsTo('PATCH', '/v1/settings')).toHaveLength(1));
    expect(callsTo('PATCH', '/v1/settings')[0].body).toEqual({ disclosureLine: '(Sent by my AI assistant)' });
    await waitFor(() => expect(db.settings.disclosureLine).toBe('(Sent by my AI assistant)'));
  });

  it('shows the push card on the settings screen', async () => {
    render(<SettingsPage />);
    expect(await screen.findByRole('heading', { name: 'Get alerts on this phone' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn on alerts' })).toBeTruthy();
  });

  it('offers the kill switch levels approve_only and view_only per session, and applies them at once', async () => {
    render(<SettingsPage />);
    const approve = await screen.findByRole('radio', { name: /^Approve only: / });
    expect(screen.getByRole('radio', { name: /^View only: / })).toBeTruthy();
    expect((screen.getByRole('radio', { name: /^Off: / }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(approve);
    await waitFor(() => expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')).toHaveLength(1));
    expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')[0].body).toEqual({ level: 'approve_only' });
    await waitFor(() => expect((screen.getByRole('radio', { name: /^Approve only: / }) as HTMLInputElement).checked).toBe(true));

    // approve_only -> view_only is a tightening, so it needs no confirm either.
    fireEvent.click(screen.getByRole('radio', { name: /^View only: / }));
    await waitFor(() => expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')).toHaveLength(2));
    expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')[1].body).toEqual({ level: 'view_only' });
    expect(screen.queryByRole('group', { name: /Confirm/ })).toBeNull();
  });

  it('turning the kill switch back to off asks for a confirm first', async () => {
    db.sessions = [session({ killSwitch: 'view_only' })];
    render(<SettingsPage />);
    await screen.findByRole('radio', { name: /^View only: / });

    fireEvent.click(screen.getByRole('radio', { name: /^Off: / }));
    // Nothing is sent until the agent confirms.
    const confirmBox = screen.getByRole('group', { name: /Confirm/ });
    expect(confirmBox.textContent).toContain('lets Mr. Agent send again');
    expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')).toHaveLength(0);
    expect((screen.getByRole('radio', { name: /^View only: / }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Yes, turn the kill switch off' }));
    await waitFor(() => expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')).toHaveLength(1));
    expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')[0].body).toEqual({ level: 'off' });
    await waitFor(() => expect((screen.getByRole('radio', { name: /^Off: / }) as HTMLInputElement).checked).toBe(true));
    expect(screen.queryByRole('group', { name: /Confirm/ })).toBeNull();
  });

  it('cancelling the confirm leaves the kill switch as it was', async () => {
    db.sessions = [session({ killSwitch: 'approve_only' })];
    render(<SettingsPage />);
    await screen.findByRole('radio', { name: /^Approve only: / });
    fireEvent.click(screen.getByRole('radio', { name: /^Off: / }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: /Confirm/ })).toBeNull();
    expect(callsTo('POST', '/v1/sessions/sess-1/kill-switch')).toHaveLength(0);
    expect((screen.getByRole('radio', { name: /^Approve only: / }) as HTMLInputElement).checked).toBe(true);
  });

  it('shows a save error instead of pretending it worked', async () => {
    render(<SettingsPage />);
    await screen.findByRole('radio', { name: /^Approve: / });
    db.failWith = { status: 400, code: 'bad_request', message: 'bad autopilotPauseMinutes' };
    fireEvent.click(screen.getByRole('radio', { name: /^Autopilot: / }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('bad autopilotPauseMinutes');
  });
});

// ---------------------------------------------------------------- Health

describe('Health screen', () => {
  it('shows each session state, restriction, last inbound, history progress and days since link', async () => {
    const now = Date.now();
    db.sessions = [session({ id: 'sess-1', state: 'open', restriction: 'none', lastInboundAt: new Date(now).toISOString(), historyPercent: 40, daysSinceLink: 12 })];
    render(<HealthPage />);
    const row = await screen.findByTestId('session-health-sess-1');
    expect(row.querySelector('[data-field="state"]')?.textContent).toBe('open');
    expect(row.querySelector('[data-field="restriction"]')?.textContent).toBe('none');
    // Today in Dubai: an HH:MM time, not "no message yet".
    expect(row.querySelector('[data-field="lastInbound"]')?.textContent).toMatch(/^\d{2}:\d{2}$/);
    expect(row.querySelector('[data-field="history"]')?.textContent).toContain('History still loading: 40%');
    expect(row.querySelector('[data-field="linked"]')?.textContent).toBe('Linked 12 days ago.');
  });

  it('warns when WhatsApp has restricted the number, and when history is still loading', async () => {
    db.sessions = [session({ restriction: 'restricted', historyPercent: 0 })];
    render(<HealthPage />);
    const row = await screen.findByTestId('session-health-sess-1');
    expect(row.querySelector('[data-field="restriction"]')?.textContent).toBe('restricted');
    expect(await screen.findByText(/WhatsApp has restricted this number/)).toBeTruthy();
    expect(screen.getByText(/History is still loading\./)).toBeTruthy();
  });

  it('tells the agent to re-link when the link is old, and marks a fully loaded history', async () => {
    db.sessions = [session({ daysSinceLink: 30, historyPercent: 100 })];
    render(<HealthPage />);
    const row = await screen.findByTestId('session-health-sess-1');
    expect(row.querySelector('[data-field="linked"]')?.textContent).toContain('re-link');
    expect(row.querySelector('[data-field="history"]')?.textContent).toBe('History fully loaded.');
  });

  it('handles a session that has never received a message or finished history', async () => {
    db.sessions = [session({ state: 'pairing', lastInboundAt: null, historyPercent: null, daysSinceLink: null })];
    render(<HealthPage />);
    const row = await screen.findByTestId('session-health-sess-1');
    expect(row.querySelector('[data-field="state"]')?.textContent).toBe('pairing');
    expect(row.querySelector('[data-field="lastInbound"]')?.textContent).toBe('no message yet');
    expect(row.querySelector('[data-field="history"]')?.textContent).toBe('not started');
    expect(row.querySelector('[data-field="linked"]')?.textContent).toBe('Linked today or not yet linked.');
  });

  it('shows a reminder to keep the phone online', async () => {
    render(<HealthPage />);
    expect((await screen.findByTestId('phone-reminder')).textContent).toContain('Keep your phone online');
  });

  it('shows API health', async () => {
    render(<HealthPage />);
    const api = await screen.findByTestId('api-health');
    expect(api.textContent).toContain('API is up');
    expect(api.textContent).toContain('version test');
    expect(callsTo('GET', '/v1/health')).toHaveLength(1);
  });

  it('shows an API error clearly', async () => {
    db.failWith = { status: 500, code: 'internal', message: 'database is down' };
    render(<HealthPage />);
    // Sessions and API health each report their own failure.
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThanOrEqual(2));
    for (const a of screen.getAllByRole('alert')) expect(a.textContent).toContain('database is down');
  });

  it('refreshes when a session.state, history.progress or alert event arrives, and not on message events', async () => {
    render(<HealthPage />);
    await screen.findByTestId('session-health-sess-1');
    const base = callsTo('GET', '/v1/sessions').length;
    const live = getLive();
    let seq = 1000;
    const send = async (event: UiEvent) => {
      await act(async () => {
        live.receive({ sessionId: 'sess-1', seq: ++seq, at: new Date().toISOString(), event });
        await alive();
      });
    };
    const field = (name: string) => screen.getByTestId('session-health-sess-1').querySelector(`[data-field="${name}"]`)?.textContent;

    db.sessions = [session({ state: 'closed', restriction: 'restricted', historyPercent: 70 })];
    await send({ type: 'session.state', sessionId: 'sess-1', state: 'closed', restriction: 'restricted' });
    await waitFor(() => expect(field('state')).toBe('closed'));
    expect(callsTo('GET', '/v1/sessions').length).toBeGreaterThan(base);

    db.sessions = [session({ state: 'closed', restriction: 'restricted', historyPercent: 100 })];
    await send({ type: 'history.progress', sessionId: 'sess-1', percent: 100, done: true });
    await waitFor(() => expect(field('history')).toBe('History fully loaded.'));

    const beforeAlert = callsTo('GET', '/v1/sessions').length;
    await send({ type: 'alert', level: 'urgent', code: 'session_quiet', sessionId: 'sess-1' });
    await waitFor(() => expect(callsTo('GET', '/v1/sessions').length).toBeGreaterThan(beforeAlert));

    // A message event does not change any health fact, so it must not reload.
    const before = callsTo('GET', '/v1/sessions').length;
    await send({ type: 'message.new', chatId: 'c-1', messageId: 'm-1' });
    expect(callsTo('GET', '/v1/sessions')).toHaveLength(before);
  });
});

// ---------------------------------------------------------------- Admin

describe('Admin screen', () => {
  it('for a non-admin agent says not allowed and shows no break-glass step', async () => {
    render(<AdminPage />);
    expect((await screen.findByTestId('not-allowed')).textContent).toContain('Not allowed');
    expect(screen.queryByTestId('break-glass-note')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(callsTo('GET', '/v1/me')).toHaveLength(1);
  });

  it('for an admin says message text is hidden by default and seeing any needs a logged break-glass step', async () => {
    db.me = { ...db.me, role: 'admin' };
    render(<AdminPage />);
    const note = await screen.findByTestId('break-glass-note');
    expect(note.textContent).toContain('Message text is hidden by default');
    expect(note.textContent).toContain('logged break-glass step');
    expect(screen.queryByTestId('not-allowed')).toBeNull();
  });

  it('for an admin shows a disabled break-glass button and no message text', async () => {
    db.me = { ...db.me, role: 'admin' };
    const { container } = render(<AdminPage />);
    await screen.findByTestId('break-glass-note');
    const button = screen.getByRole('button', { name: 'Start break-glass' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // Nothing from the mock's message fixtures leaks onto the screen.
    expect(container.textContent).not.toContain('2BR in Marina');
  });
});

