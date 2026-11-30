// @vitest-environment jsdom
// Sign-in and Connect WhatsApp screens plus the privacy picker (BUILD-PLAN §7). Covers:
// - Sign in: email first, then the authenticator code (sent with the email), wrong code shown as an
//   error, a passkey button that calls navigator.credentials.get with the server's passkeyOptions
//   (challenge and credential ids converted from base64url) and posts the assertion back; success
//   goes to /inbox; errors are shown.
// - Connect: every consent tick needed, number cleaned to digits, pairing code or QR choice, the
//   returned code / the raw QR string shown as text, live link status and history progress from live
//   events, the "max 4 linked devices" note.
// - Privacy picker: searchable chat names, most recent first, Private / AI off via updateChat, group
//   ticks via updateChat, submit posts api.privacy with chat ids, and it can be reopened.
// Test setup follows smoke.test.tsx (jsdom, next/navigation and next/link mocked, cleanup and
// sign-out between tests). The REST layer is a small fetch stub injected through getApi().with(); the
// live connection is a controllable stand-in, as in inbox.test.tsx.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatSummary, Page, SessionView, UiEvent } from '@mr-agent/shared';

// Next.js navigation hooks, stubbed per test. Stable identities so mount effects run once.
const routerMock = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn(), back: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/connect',
  useRouter: () => routerMock,
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => <a href={href}>{children}</a>,
}));

// A controllable stand-in for the singleton live connection; live events are pushed with emit().
const liveMock = vi.hoisted(() => {
  const subs = new Set<(env: unknown) => void>();
  return {
    subs,
    emit(event: unknown, sessionId = 'sess-1') {
      for (const fn of [...subs]) fn({ sessionId, seq: 1, at: new Date().toISOString(), event });
    },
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
import SignInPage, {
  base64urlToBytes, bytesToBase64url, NoPasskeyError, passkeyRequestOptions,
} from '../src/app/sign-in/page';
import ConnectPage, { CONSENT, normalizePhone } from '../src/app/connect/page';
import PrivacyPicker from '../src/components/PrivacyPicker';
import type { LoginResult } from '../src/lib/extras';

// ---------------------------------------------------------------- helpers

function signedIn() { getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' }); }

/** Lets pending promises resolve inside act(), so state updates are applied. */
const alive = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

interface Call { method: string; path: string; body: unknown }

// ------------------------------------------------------------------ Sign in

describe('Sign-in screen', () => {
  const PASSKEY_CHALLENGE = 'AAECAwQFBgcICQ';
  const allowId = 'AQID';
  const calls: Call[] = [];
  let loginResult: LoginResult;
  let verifyStatus: { status: number; body: unknown } | null;
  let loginStatus: { status: number; body: unknown } | null;
  let getMock: ReturnType<typeof vi.fn>;
  const realFetch = globalThis.fetch;
  const realCredentials = Object.getOwnPropertyDescriptor(navigator, 'credentials');

  /** jsdom has no navigator.credentials: install a fake whose get() the test controls. */
  const installCredentials = (get: ReturnType<typeof vi.fn>) => {
    getMock = get;
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get, create: vi.fn(), preventSilentAccess: vi.fn() } as unknown as CredentialsContainer,
    });
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.href);
    const raw = typeof init?.body === 'string' ? init.body : '';
    calls.push({ method, path: url.pathname, body: raw ? JSON.parse(raw) : undefined });
    if (`${method} ${url.pathname}` === 'POST /v1/auth/login') {
      return loginStatus ? json(loginStatus.status, loginStatus.body) : json(200, loginResult);
    }
    if (`${method} ${url.pathname}` === 'POST /v1/auth/verify') {
      return verifyStatus ? json(verifyStatus.status, verifyStatus.body) : json(200, { accessToken: 'acc-1', refreshToken: 'ref-1' });
    }
    return json(404, { error: { code: 'unknown_route', message: `no ${method} ${url.pathname}` } });
  };

  beforeEach(() => {
    calls.length = 0;
    loginResult = { methods: ['code', 'passkey'], passkeyOptions: { challenge: PASSKEY_CHALLENGE, rpId: 'localhost', allowCredentials: [{ id: allowId, type: 'public-key' }], timeout: 60000 } };
    verifyStatus = null;
    loginStatus = null;
    (globalThis as { fetch: typeof fetch }).fetch = fakeFetch;
    getApi().signOut();
    routerMock.push.mockClear();
  });

  afterEach(() => {
    cleanup();
    getApi().signOut();
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
    if (realCredentials) Object.defineProperty(navigator, 'credentials', realCredentials);
    else delete (navigator as unknown as Record<string, unknown>).credentials;
  });

  it('converts base64url both ways and builds WebAuthn options from passkeyOptions', () => {
    expect(Array.from(base64urlToBytes('AQID'))).toEqual([1, 2, 3]);
    expect(base64urlToBytes('-_-_')).toBeInstanceOf(Uint8Array);
    expect(Array.from(base64urlToBytes('-_-_'))).toEqual([0xfb, 0xff, 0xbf]);
    expect(bytesToBase64url(new Uint8Array([1, 2, 3]))).toBe('AQID');
    expect(bytesToBase64url(new Uint8Array([0xfb, 0xff, 0xbf]))).toBe('-_-_');
    expect(bytesToBase64url(base64urlToBytes(PASSKEY_CHALLENGE) as Uint8Array<ArrayBuffer>)).toBe(PASSKEY_CHALLENGE);

    const opts = passkeyRequestOptions(loginResult);
    expect(new Uint8Array(opts.challenge)).toEqual(base64urlToBytes(PASSKEY_CHALLENGE));
    expect(opts.rpId).toBe('localhost');
    expect(opts.allowCredentials).toHaveLength(1);
    expect(new Uint8Array(opts.allowCredentials[0].id)).toEqual(base64urlToBytes(allowId));
    expect(opts.allowCredentials[0].type).toBe('public-key');
    expect(() => passkeyRequestOptions({ methods: ['code'], passkeyOptions: null })).toThrow(NoPasskeyError);
  });

  it('asks for the email first and shows the code step only after it', async () => {
    render(<SignInPage />);
    expect(screen.queryByLabelText(/authenticator app/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByLabelText(/authenticator app/);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/auth/login', body: { email: 'agent@example.com' } });
  });

  it('refuses an empty email without calling the API', async () => {
    render(<SignInPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect((await screen.findByRole('alert')).textContent).toContain('email');
    expect(calls).toHaveLength(0);
    expect(screen.queryByLabelText(/authenticator app/)).toBeNull();
  });

  it('signs in with the authenticator code and goes to /inbox', async () => {
    render(<SignInPage />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const code = await screen.findByLabelText(/authenticator app/);
    fireEvent.change(code, { target: { value: '123 456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with the code' }));
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith('/inbox'));
    const verify = calls.find(c => c.path === '/v1/auth/verify');
    expect(verify?.body).toEqual({ email: 'agent@example.com', code: '123456' });
    expect(getApi().isSignedIn()).toBe(true);
  });

  it('shows a wrong code as an error and stays on the screen', async () => {
    verifyStatus = { status: 401, body: { error: { code: 'bad_code', message: 'wrong code' } } };
    render(<SignInPage />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(await screen.findByLabelText(/authenticator app/), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with the code' }));
    expect((await screen.findByRole('alert')).textContent).toContain('wrong code');
    expect(routerMock.push).not.toHaveBeenCalled();
    expect(getApi().isSignedIn()).toBe(false);
  });

  it('shows an error when the email is unknown', async () => {
    loginStatus = { status: 404, body: { error: { code: 'unknown_email', message: 'no account for that email' } } };
    render(<SignInPage />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'nobody@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect((await screen.findByRole('alert')).textContent).toContain('no account for that email');
    expect(screen.queryByLabelText(/authenticator app/)).toBeNull();
  });

  it('signs in with a passkey: get() gets the converted options and the assertion goes back', async () => {
    const cred = {
      id: 'cred-1',
      rawId: new Uint8Array([1, 2, 3]).buffer,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: new TextEncoder().encode('{}').buffer,
        authenticatorData: new Uint8Array([4, 5]).buffer,
        signature: new Uint8Array([6, 7, 8]).buffer,
        userHandle: null,
      },
      getClientExtensionResults: () => ({}),
    } as unknown as PublicKeyCredential;
    installCredentials(vi.fn(async () => cred));
    render(<SignInPage />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use a passkey' }));
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith('/inbox'));

    const get = getMock;
    expect(get).toHaveBeenCalledTimes(1);
    const arg = get.mock.calls[0][0] as { publicKey: { challenge: ArrayBuffer; allowCredentials: Array<{ id: ArrayBuffer; type: string }> } };
    expect(Array.from(new Uint8Array(arg.publicKey.challenge))).toEqual(Array.from(base64urlToBytes(PASSKEY_CHALLENGE)));
    expect(Array.from(new Uint8Array(arg.publicKey.allowCredentials[0].id))).toEqual([1, 2, 3]);

    const verify = calls.find(c => c.path === '/v1/auth/verify');
    expect(verify?.body).toEqual({
      email: 'agent@example.com',
      passkey: {
        id: 'cred-1',
        rawId: 'AQID',
        type: 'public-key',
        response: {
          clientDataJSON: bytesToBase64url(new TextEncoder().encode('{}')),
          authenticatorData: bytesToBase64url(new Uint8Array([4, 5])),
          signature: bytesToBase64url(new Uint8Array([6, 7, 8])),
          userHandle: null,
        },
      },
    });
    expect(getApi().isSignedIn()).toBe(true);
  });

  it('shows a cancelled passkey as an error and keeps the code step', async () => {
    installCredentials(vi.fn(() => Promise.reject(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }))));
    render(<SignInPage />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use a passkey' }));
    expect((await screen.findByRole('alert')).textContent).toContain('cancelled');
    expect(routerMock.push).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/authenticator app/)).toBeTruthy();
  });

  it('reports a browser without passkey support instead of hanging', async () => {
    installCredentials(vi.fn(async () => null));
    render(<SignInPage />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use a passkey' }));
    expect((await screen.findByRole('alert')).textContent).toContain('cannot use passkeys');
    expect(calls.some(c => c.path === '/v1/auth/verify')).toBe(false);
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it('asks for the code when no passkey is set up', async () => {
    loginResult = { methods: ['code'], passkeyOptions: null };
    render(<SignInPage />);
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'agent@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const button = await screen.findByRole('button', { name: 'Use a passkey' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

// ------------------------------------------------------------------ Connect

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

const chat = (p: Partial<ChatSummary> & { id: string }): ChatSummary => ({
  sessionId: 'sess-1', kind: 'dm', title: p.id, privacy: 'normal', watched: true, replyMode: 'approve',
  autopilotPausedUntil: null, lastMessageAt: ago(3), lastMessagePreview: null, unread: 0, pendingDraftId: null, ...p,
});

const session = (p: Partial<SessionView> = {}): SessionView => ({
  id: 'sess-1', phone: '+971500000001', state: 'open', restriction: 'none', killSwitch: 'off', privacyDone: false,
  lastInboundAt: null, historyPercent: 100, daysSinceLink: 12, ...p,
});

describe('Connect screen', () => {
  const calls: Call[] = [];
  let sessions: SessionView[];
  let chats: ChatSummary[];
  let startLinkResult: { sessionId: string; pairingCode?: string | null; qr?: string | null };
  let privacyOk: boolean;
  const realFetch = globalThis.fetch;

  const fakeFetch: typeof fetch = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.href);
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
    calls.push({ method, path: url.pathname, body });
    const route = `${method} ${url.pathname}`;
    if (route === 'GET /v1/sessions') return json(200, sessions);
    if (route === 'POST /v1/sessions') return json(200, startLinkResult);
    if (route === 'GET /v1/chats') return json(200, { items: chats, next: null } satisfies Page<ChatSummary>);
    const privacy = /^POST \/v1\/sessions\/([^/]+)\/privacy$/.exec(route);
    if (privacy) {
      if (!privacyOk) return json(400, { error: { code: 'bad_request', message: 'arrays expected' } });
      return json(200, { ok: true });
    }
    const patch = /^PATCH \/v1\/chats\/([^/]+)$/.exec(route);
    if (patch) {
      const id = decodeURIComponent(patch[1]);
      const c = chats.find(x => x.id === id);
      if (!c || !body) return json(404, { error: { code: 'not_found', message: 'no chat' } });
      Object.assign(c, body);
      return json(200, c);
    }
    return json(404, { error: { code: 'unknown_route', message: `no ${route}` } });
  };

  const callsTo = (method: string, path: string) => calls.filter(c => c.method === method && c.path === path);

  /** Ticks all four consent boxes. */
  const accept = () => {
    for (const c of CONSENT) fireEvent.click(screen.getByTestId(`tick-${c.id}`));
  };

  beforeEach(() => {
    calls.length = 0;
    sessions = [];
    chats = [];
    startLinkResult = { sessionId: 'sess-2', pairingCode: 'ABCDEFGH', qr: null };
    privacyOk = true;
    liveMock.reset();
    (globalThis as { fetch: typeof fetch }).fetch = fakeFetch;
    signedIn();
    routerMock.replace.mockClear();
  });

  afterEach(() => {
    cleanup();
    getApi().signOut();
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  });

  it('wants every consent tick before it will link, and cleans the number to digits', async () => {
    render(<ConnectPage />);
    await alive();
    const link = screen.getByRole('button', { name: 'Link WhatsApp' }) as HTMLButtonElement;
    expect(link.disabled).toBe(true);
    expect(screen.getByTestId('live').textContent).toContain('live');

    expect(normalizePhone('+971 50-123 4567')).toBe('971501234567');
    fireEvent.change(screen.getByLabelText(/WhatsApp number/), { target: { value: '+971 50-123 4567' } });
    for (const c of CONSENT.slice(0, 3)) fireEvent.click(screen.getByTestId(`tick-${c.id}`));
    expect((screen.getByRole('button', { name: 'Link WhatsApp' }) as HTMLButtonElement).disabled).toBe(true);
    expect(callsTo('POST', '/v1/sessions')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('tick-devices'));
    expect((screen.getByRole('button', { name: 'Link WhatsApp' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Link WhatsApp' }));
    await waitFor(() => expect(callsTo('POST', '/v1/sessions')).toHaveLength(1));
    expect(callsTo('POST', '/v1/sessions')[0].body).toEqual({ phone: '971501234567', method: 'code' });
    expect((await screen.findByTestId('pairing-code')).textContent).toBe('ABCDEFGH');
    expect(screen.queryByTestId('qr-string')).toBeNull();
  });

  it('refuses a number that is too short', async () => {
    render(<ConnectPage />);
    await alive();
    accept();
    fireEvent.change(screen.getByLabelText(/WhatsApp number/), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link WhatsApp' }));
    expect((await screen.findByRole('alert')).textContent).toContain('country code');
    expect(callsTo('POST', '/v1/sessions')).toHaveLength(0);
  });

  it('offers the QR choice and shows the raw QR string as text', async () => {
    startLinkResult = { sessionId: 'sess-2', pairingCode: null, qr: '2@AbCdEf0123456789+/==' };
    render(<ConnectPage />);
    await alive();
    accept();
    fireEvent.change(screen.getByLabelText(/WhatsApp number/), { target: { value: '971501234567' } });
    fireEvent.click(screen.getByRole('radio', { name: /QR code/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Link WhatsApp' }));
    const qr = await screen.findByTestId('qr-string');
    expect(qr.textContent).toBe('2@AbCdEf0123456789+/==');
    expect(qr.getAttribute('dir')).toBe('ltr');
    expect(callsTo('POST', '/v1/sessions')[0].body).toEqual({ phone: '971501234567', method: 'qr' });
    expect(screen.queryByTestId('pairing-code')).toBeNull();
  });

  it('shows the link state and history progress from live events', async () => {
    render(<ConnectPage />);
    await alive();
    accept();
    fireEvent.change(screen.getByLabelText(/WhatsApp number/), { target: { value: '971501234567' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link WhatsApp' }));
    await screen.findByTestId('pairing-code');
    expect(screen.getByTestId('link-state').textContent).toContain('Waiting');
    expect(screen.getByTestId('history-progress').textContent).toContain('waiting');

    const push = async (event: UiEvent, sessionId = 'sess-2') => {
      await act(async () => { liveMock.emit(event, sessionId); await new Promise(r => setTimeout(r, 0)); });
    };
    // Events for another session must be ignored.
    await push({ type: 'session.state', sessionId: 'sess-1', state: 'closed', restriction: 'none' }, 'sess-1');
    expect(screen.getByTestId('link-state').textContent).toContain('Waiting');

    await push({ type: 'session.state', sessionId: 'sess-2', state: 'open', restriction: 'none' });
    expect(screen.getByTestId('link-state').textContent).toContain('Linked');
    await push({ type: 'history.progress', sessionId: 'sess-2', percent: 50, done: false });
    expect(screen.getByTestId('history-progress').textContent).toContain('50%');
    await push({ type: 'history.progress', sessionId: 'sess-2', percent: 100, done: true });
    expect(screen.getByTestId('history-progress').textContent).toContain('100%');

    await push({ type: 'session.state', sessionId: 'sess-2', state: 'closed', restriction: 'restricted' });
    expect(screen.getByTestId('link-state').textContent).toContain('closed');
    expect(screen.getByTestId('restriction').textContent).toContain('restricted');
  });

  it('notes the limit of 4 linked devices', async () => {
    render(<ConnectPage />);
    await alive();
    const note = screen.getByTestId('device-slots').textContent ?? '';
    expect(note).toContain('4 linked devices');
    expect(note).toContain('count by hand');
  });

  it('shows an existing linked session and can reopen the privacy picker', async () => {
    sessions = [session()];
    chats = [
      chat({ id: 'c-old', title: 'Older Chat', lastMessageAt: ago(500) }),
      chat({ id: 'c-new', title: 'Newest Chat', lastMessageAt: ago(1) }),
      chat({ id: 'c-group', title: 'Marina Leads', kind: 'group', lastMessageAt: ago(10), memberCount: 30 }),
    ];
    render(<ConnectPage />);
    await screen.findByText(/Your phone is linked/);
    expect(screen.getByTestId('link-state').textContent).toContain('Linked');
    fireEvent.click(screen.getByRole('button', { name: 'Reopen privacy picker' }));
    const panel = await screen.findByRole('region', { name: 'Choose chats for privacy' });
    await waitFor(() => expect(within(panel).getAllByTestId(/^picker-chat-/)).toHaveLength(3));
  });

  it('shows an error when the link request fails', async () => {
    startLinkResult = { sessionId: 'sess-2' };
    render(<ConnectPage />);
    await alive();
    accept();
    fireEvent.change(screen.getByLabelText(/WhatsApp number/), { target: { value: '971501234567' } });
    // Make the POST fail through the stub's route table.
    (globalThis as { fetch: typeof fetch }).fetch = async (input, init) =>
      (init?.method ?? 'GET').toUpperCase() === 'POST'
        ? json(409, { error: { code: 'already_linked', message: 'this number is already linked' } })
        : fakeFetch(input, init);
    fireEvent.click(screen.getByRole('button', { name: 'Link WhatsApp' }));
    expect((await screen.findByRole('alert')).textContent).toContain('already linked');
  });
});

// ------------------------------------------------------------------ Privacy picker

describe('Privacy picker', () => {
  const calls: Call[] = [];
  let chats: ChatSummary[];
  let privacyOk: boolean;
  const realFetch = globalThis.fetch;

  const fakeFetch: typeof fetch = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.href);
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
    calls.push({ method, path: url.pathname, body });
    const route = `${method} ${url.pathname}`;
    if (route === 'POST /v1/sessions/sess-1/privacy') {
      if (!privacyOk) return json(400, { error: { code: 'bad_request', message: 'arrays expected' } });
      return json(200, { ok: true });
    }
    const patch = /^PATCH \/v1\/chats\/([^/]+)$/.exec(route);
    if (patch) {
      const id = decodeURIComponent(patch[1]);
      const c = chats.find(x => x.id === id);
      if (!c || !body) return json(404, { error: { code: 'not_found', message: 'no chat' } });
      Object.assign(c, body);
      return json(200, c);
    }
    return json(404, { error: { code: 'unknown_route', message: `no ${route}` } });
  };

  const patches = () => calls.filter(c => c.method === 'PATCH');

  beforeEach(() => {
    calls.length = 0;
    privacyOk = true;
    chats = [
      chat({ id: 'c-ahmed', title: 'Ahmed Khan', lastMessageAt: ago(3) }),
      chat({ id: 'c-sara', title: 'Sara Al Mansouri', lastMessageAt: ago(12) }),
      chat({ id: 'c-omar', title: 'عمر الهاشمي', lastMessageAt: ago(40) }),
      chat({ id: 'c-leads', title: 'Marina Leads 2026', kind: 'group', lastMessageAt: ago(20), memberCount: 250 }),
      chat({ id: 'c-team', title: 'Downtown Team', kind: 'group', watched: false, lastMessageAt: ago(180), memberCount: 12 }),
      chat({ id: 'c-john', title: 'John Miller', lastMessageAt: ago(60 * 26) }),
    ];
    (globalThis as { fetch: typeof fetch }).fetch = fakeFetch;
  });

  afterEach(() => {
    cleanup();
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  });

  const renderPicker = (props: Partial<{ onDone: () => void }> = {}) =>
    render(<PrivacyPicker sessionId="sess-1" chats={chats} {...props} />);

  it('lists chat names most recent first, with right-to-left text and no message previews', () => {
    renderPicker();
    const items = screen.getAllByTestId(/^picker-chat-/);
    expect(items.map(i => i.getAttribute('data-testid'))).toEqual([
      'picker-chat-c-ahmed', 'picker-chat-c-sara', 'picker-chat-c-leads', 'picker-chat-c-omar', 'picker-chat-c-team', 'picker-chat-c-john',
    ]);
    const omar = screen.getByTestId('picker-chat-c-omar');
    expect(within(omar).getByTestId('chat-name').textContent).toBe('عمر الهاشمي');
    expect(within(omar).getByTestId('chat-name').getAttribute('dir')).toBe('auto');
    expect(document.body.textContent).not.toContain('هل السعر');
  });

  it('searches the chat names', () => {
    renderPicker();
    fireEvent.change(screen.getByLabelText(/Search chats/), { target: { value: 'marina' } });
    expect(screen.getAllByTestId(/^picker-chat-/).map(i => i.getAttribute('data-testid'))).toEqual(['picker-chat-c-leads']);
    fireEvent.change(screen.getByLabelText(/Search chats/), { target: { value: 'zzz' } });
    expect(screen.queryByTestId(/^picker-chat-/)).toBeNull();
    expect(screen.getByText('No chat matches that search.')).toBeTruthy();
  });

  it('marks a chat Private and shows it at once', async () => {
    renderPicker();
    const john = screen.getByTestId('picker-chat-c-john');
    fireEvent.click(within(john).getByRole('radio', { name: 'Private' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].path).toBe('/v1/chats/c-john');
    expect(patches()[0].body).toEqual({ privacy: 'private' });
    await waitFor(() => expect(within(screen.getByTestId('picker-chat-c-john')).getByTestId('privacy-marker').textContent).toContain('Private'));
  });

  it('marks a chat AI off, and the choice replaces Private', async () => {
    renderPicker();
    fireEvent.click(within(screen.getByTestId('picker-chat-c-ahmed')).getByRole('radio', { name: 'AI off' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).toEqual({ privacy: 'ai_off' });
    await waitFor(() => expect(within(screen.getByTestId('picker-chat-c-ahmed')).getByTestId('privacy-marker').textContent).toContain('AI off'));
    const priv = within(screen.getByTestId('picker-chat-c-ahmed')).getByRole('radio', { name: 'Private' }) as HTMLInputElement;
    expect(priv.checked).toBe(false);
  });

  it('ticks groups to watch through updateChat, and only groups have the tick', async () => {
    renderPicker();
    expect(within(screen.getByTestId('picker-chat-c-ahmed')).queryByRole('checkbox')).toBeNull();
    const teamTick = within(screen.getByTestId('picker-chat-c-team')).getByRole('checkbox', { name: /Watch this group/ }) as HTMLInputElement;
    expect(teamTick.checked).toBe(false);
    fireEvent.click(teamTick);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].path).toBe('/v1/chats/c-team');
    expect(patches()[0].body).toEqual({ watched: true });
    await waitFor(() => expect((within(screen.getByTestId('picker-chat-c-team')).getByRole('checkbox') as HTMLInputElement).checked).toBe(true));
  });

  it('submits api.privacy with the chat ids and reports it is done', async () => {
    let done = 0;
    renderPicker({ onDone: () => { done++; } });
    fireEvent.click(within(screen.getByTestId('picker-chat-c-sara')).getByRole('radio', { name: 'Private' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    fireEvent.click(within(screen.getByTestId('picker-chat-c-john')).getByRole('radio', { name: 'AI off' }));
    await waitFor(() => expect(patches()).toHaveLength(2));
    fireEvent.click(within(screen.getByTestId('picker-chat-c-team')).getByRole('checkbox'));
    await waitFor(() => expect(patches()).toHaveLength(3));

    fireEvent.click(screen.getByRole('button', { name: 'Save these choices' }));
    await waitFor(() => expect(done).toBe(1));
    const post = calls.filter(c => c.method === 'POST');
    expect(post).toHaveLength(1);
    expect(post[0].path).toBe('/v1/sessions/sess-1/privacy');
    expect(post[0].body).toEqual({ privateChatJids: ['c-sara'], aiOffChatJids: ['c-john'] });
    expect((await screen.findByRole('status')).textContent).toContain('Saved');
  });

  it('sends ids that were already chosen before (the picker can be reopened)', async () => {
    chats = chats.map(c => (c.id === 'c-john' ? { ...c, privacy: 'private' as const } : c));
    renderPicker();
    expect(within(screen.getByTestId('picker-chat-c-john')).getByTestId('privacy-marker').textContent).toContain('Private');
    expect((within(screen.getByTestId('picker-chat-c-john')).getByRole('radio', { name: 'Private' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save these choices' }));
    await waitFor(() => expect(calls.filter(c => c.method === 'POST')).toHaveLength(1));
    expect(calls.filter(c => c.method === 'POST')[0].body).toEqual({ privateChatJids: ['c-john'], aiOffChatJids: [] });
  });

  it('shows a failed save as an error', async () => {
    privacyOk = false;
    renderPicker();
    fireEvent.click(screen.getByRole('button', { name: 'Save these choices' }));
    expect((await screen.findByRole('alert')).textContent).toContain('arrays expected');
  });
});
