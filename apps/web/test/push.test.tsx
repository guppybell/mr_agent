// @vitest-environment jsdom
// PWA, web push and the offline shell (BUILD-PLAN §6). Covers:
// - manifest.webmanifest: installable, black and white, share_target for .txt/.zip exports;
// - public/sw.js: push shows a notification tagged with the chat id (a newer one replaces the older),
//   notificationclick opens that chat, and the app shell is served from the cache offline;
// - src/lib/push.ts: distinct unsupported / denied / no key / subscribed results, permission asked
//   only from the tap (never on load), VAPID key from NEXT_PUBLIC_VAPID_PUBLIC_KEY, send via
//   getApi().pushSubscribe;
// - src/components/PushCard.tsx: the 3-step card that only acts on a button tap.
// Test setup follows smoke.test.tsx (cleanup + a signed-in token store).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { getApi } from '../src/lib/client';
// The card imports '../lib/push' itself; inlining the library keeps both imports on ONE module
// instance, so the spies set up in this file are the ones the card really calls.
vi.mock('../src/lib/push', async (importOriginal) => await importOriginal<typeof import('../src/lib/push')>());

import PushCard from '../src/components/PushCard';
import {
  draftNotification, enablePush, hasVapidKey, isInstalled, pushState, pushSupported,
  registerServiceWorker, sendSubscription, toSubscribeBody, vapidKey,
} from '../src/lib/push';

interface FakeSub {
  endpoint: string;
  toJSON(): { endpoint: string; expirationTime: number | null; keys: { p256dh: string; auth: string } };
  getKey?(name: string): ArrayBuffer | null;
}

const KEY = 'BOcI0-test-vapid-key';
const realFetch = globalThis.fetch;
const realNavigator = Object.getOwnPropertyDescriptor(window, 'navigator');
const realDisplay = window.matchMedia;

function fakeSub(): FakeSub {
  return {
    endpoint: 'https://push.example.com/abc',
    toJSON: () => ({ endpoint: 'https://push.example.com/abc', expirationTime: null, keys: { p256dh: 'p256dh-value', auth: 'auth-value' } }),
  };
}

interface Env {
  subscribe: ReturnType<typeof vi.fn>;
  getSubscription: ReturnType<typeof vi.fn>;
  requestPermission: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
}

/** Installs a fake service worker + Notification + PushManager into jsdom. */
function installBrowser(opts: {
  permission?: NotificationPermission;
  asked?: NotificationPermission;
  existing?: FakeSub | null;
  withoutPush?: boolean;
  withoutSw?: boolean;
} = {}): Env {
  const subscribe = vi.fn(async () => fakeSub());
  const existing = opts.existing ?? null;
  const getSubscription = vi.fn(async () => existing);
  const requestPermission = vi.fn(async () => opts.asked ?? 'granted');
  const registration = { pushManager: { subscribe, getSubscription }, scope: '/', active: { state: 'activated' } };
  const register = vi.fn(async () => registration);

  Object.defineProperty(window, 'Notification', {
    configurable: true,
    value: { permission: opts.permission ?? 'default', requestPermission },
  });
  if (!opts.withoutPush) Object.defineProperty(window, 'PushManager', { configurable: true, value: { prototype: { subscribe: () => {} } } });
  Object.defineProperty(window, 'navigator', {
    configurable: true,
    value: opts.withoutSw ? { ...window.navigator } : { ...window.navigator, serviceWorker: { register } },
  });
  return { subscribe, getSubscription, requestPermission, register };
}

afterEach(() => {
  cleanup();
  getApi().signOut();
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
  delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  Object.defineProperty(window, 'Notification', { configurable: true, value: undefined });
  Object.defineProperty(window, 'PushManager', { configurable: true, value: undefined });
  if (realNavigator) Object.defineProperty(window, 'navigator', realNavigator);
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: realDisplay });
});

beforeEach(() => {
  getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' });
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = KEY;
});

// ---------------------------------------------------------------- manifest and icon

// Files under public/ are resolved from THIS test file's folder, never from the working directory,
// so the suite runs from any cwd. (Under vitest's jsdom environment import.meta.url is the file's own URL.)
const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');

describe('PWA manifest and icon', () => {
  const read = (p: string) => readFileSync(resolve(publicDir, p), 'utf8');

  it('is installable: name, standalone display, start_url, scope and an icon', () => {
    const m = JSON.parse(read('manifest.webmanifest'));
    expect(typeof m.name).toBe('string');
    expect(m.name.length).toBeGreaterThan(0);
    expect(m.short_name).toBeTruthy();
    expect(m.display).toBe('standalone');
    expect(m.start_url).toBe('/inbox');
    expect(m.scope).toBe('/');
    expect(Array.isArray(m.icons) && m.icons.length).toBeGreaterThan(0);
    expect(m.icons.some((i: { src: string; type: string }) => i.src === '/icon.svg' && i.type === 'image/svg+xml')).toBe(true);
  });

  it('is black and white only', () => {
    const m = JSON.parse(read('manifest.webmanifest'));
    expect(m.theme_color).toBe('#000000');
    expect(m.background_color).toBe('#ffffff');
    const icon = read('icon.svg');
    expect(icon.startsWith('<svg')).toBe(true);
    expect(icon).toContain('fill="#000000"');
    expect(icon).toContain('fill="#ffffff"');
    // No colour beyond black, white, transparent: only #000000 / #ffffff are allowed.
    const colours = icon.match(/#[0-9a-fA-F]{3,8}/g) ?? [];
    expect(new Set(colours.map(c => c.toLowerCase()))).toEqual(new Set(['#000000', '#ffffff']));
  });

  it('has a share_target that accepts .txt and .zip exports', () => {
    const m = JSON.parse(read('manifest.webmanifest'));
    const st = m.share_target;
    expect(st.method).toBe('POST');
    expect(st.enctype).toBe('multipart/form-data');
    expect(st.action).toBe('/import');
    expect(st.params.files[0].name).toBe('files');
    expect(st.params.files[0].accept).toEqual(expect.arrayContaining(['.txt', '.zip', 'text/plain', 'application/zip']));
  });
});

// ---------------------------------------------------------------- service worker

describe('service worker (public/sw.js)', () => {
  type Listener = (event: Record<string, unknown>) => void;
  function loadSw() {
    const handlers = new Map<string, Listener>();
    const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
    const dispatch = (chunks: string[]) => chunks.shift();
    const body = readFileSync(resolve(publicDir, 'sw.js'), 'utf8');
    const self = {
      addEventListener: (type: string, fn: Listener) => handlers.set(type, fn),
      registration: {
        showNotification: async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); },
        setAppBadge: async () => {},
      },
      clients: {
        matchAll: async () => [],
        openWindow: (url: string) => { opened.push(url); return Promise.resolve(null); },
      },
      skipWaiting: async () => {},
      location: { origin: 'https://app.example.com' },
    };
    const opened: string[] = [];
    const run = (source: string) => new Function('self', source)(self);
    run(body);
    const fire = async (type: string, extra: Record<string, unknown> = {}) => {
      let done: unknown;
      handlers.get(type)?.({ waitUntil: (p: unknown) => { done = p; }, respondWith: (p: unknown) => { done = p; }, ...extra });
      await done;
      return done;
    };
    return { body, handlers, shown, opened, fire, dispatch };
  }

  it('caches the app shell on install', async () => {
    const sw = loadSw();
    const added: string[][] = [];
    const caches = { open: async () => ({ addAll: async (urls: string[]) => { added.push(urls); return undefined; } }) };
    const fn = new Function('self', 'caches', sw.body);
    (globalThis as { caches?: unknown }).caches = caches;
    fn(selfOf(sw), caches);
    let done: unknown;
    sw.handlers.get('install')?.({ waitUntil: (p: unknown) => { done = p; } });
    await done;
    delete (globalThis as { caches?: unknown }).caches;
    expect(added.length).toBe(1);
    expect(added[0]).toEqual(expect.arrayContaining(['/', '/inbox']));
  });

  it('shows a push notification tagged with the chat id so a newer one replaces the older', async () => {
    const sw = loadSw();
    const payload = JSON.stringify({ chatId: 'c-ahmed', title: 'Ahmed Khan: new draft ready', body: 'Yes Ahmed, the 2BR in Marina Gate is still available at AED 145,000 a year...', count: 1 });
    const push = { data: { json: () => JSON.parse(payload), text: () => payload } };
    await sw.fire('push', { data: push.data });
    await sw.fire('push', { data: push.data });
    expect(sw.shown).toHaveLength(2);
    for (const n of sw.shown) {
      expect(n.title).toBe('Ahmed Khan: new draft ready');
      expect(n.options.tag).toBe('c-ahmed');
      expect(n.options.body).toContain('Marina Gate');
      expect((n.options.data as { chatId: string }).chatId).toBe('c-ahmed');
    }
  });

  it('uses a different tag for a different chat', async () => {
    const sw = loadSw();
    const data = (chatId: string) => ({ json: () => ({ chatId, title: `${chatId}: new draft ready`, body: 'x' }), text: () => 'x' });
    await sw.fire('push', { data: data('c-ahmed') });
    await sw.fire('push', { data: data('c-omar') });
    expect(sw.shown.map(n => n.options.tag)).toEqual(['c-ahmed', 'c-omar']);
  });

  it('notificationclick opens that chat', async () => {
    const sw = loadSw();
    await sw.fire('push', { data: { json: () => ({ chatId: 'c-omar', title: 'Omar: new draft ready', body: 'x', draftId: 'd-omar' }), text: () => 'x' } });
    const { options } = sw.shown[0];
    const closed: boolean[] = [];
    const notification = { close: () => closed.push(true), data: options.data };
    await sw.fire('notificationclick', { notification });
    expect(closed).toEqual([true]);
    expect(sw.opened).toEqual(['https://app.example.com/chat/c-omar?draft=d-omar']);
  });

  it('serves the cached shell when the network is down', async () => {
    const sw = loadSw();
    const cached = { url: '/inbox' };
    const caches = { match: async (req: string) => (req === '/inbox' ? cached : undefined), open: async () => ({ put: async () => {} }) };
    const fn = new Function('self', 'caches', 'fetch', sw.body);
    const fakeSelf = selfOf(sw);
    fn(fakeSelf, caches, async () => { throw new TypeError('Failed to fetch'); });
    const request = { method: 'GET', mode: 'navigate', url: 'https://app.example.com/inbox', clone: () => request };
    let done: unknown;
    sw.handlers.get('fetch')?.({ request, respondWith: (p: unknown) => { done = p; } });
    expect(await Promise.resolve(done)).toBe(cached);
  });

  it('leaves POST (the share target) to the network', () => {
    const sw = loadSw();
    let respondWithCalled = false;
    sw.handlers.get('fetch')?.({ request: { method: 'POST', url: 'https://app.example.com/import' }, respondWith: () => { respondWithCalled = true; } });
    expect(respondWithCalled).toBe(false);
  });
});

/** A minimal `self` shim for the install/fetch tests that re-evaluate sw.js with extra globals. */
function selfOf(sw: ReturnType<typeof Object> | unknown) {
  const handlers = (sw as { handlers: Map<string, unknown> }).handlers;
  return {
    addEventListener: (t: string, fn: unknown) => handlers.set(t, fn),
    registration: { showNotification: async () => {}, setAppBadge: async () => {} },
    clients: { matchAll: async () => [], openWindow: async () => null },
    skipWaiting: async () => {},
    location: { origin: 'https://app.example.com' },
  };
}

// ---------------------------------------------------------------- push.ts

describe('push.ts', () => {
  it('reads the VAPID key from NEXT_PUBLIC_VAPID_PUBLIC_KEY at call time', () => {
    expect(vapidKey()).toBe(KEY);
    expect(hasVapidKey()).toBe(true);
    delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    expect(vapidKey()).toBe('');
    expect(hasVapidKey()).toBe(false);
  });

  it('reports unsupported when the browser has no push', async () => {
    installBrowser({ withoutPush: true });
    expect(pushSupported()).toBe(false);
    expect((await enablePush()).result).toBe('unsupported');
    expect((await pushState()).result).toBe('unsupported');
  });

  it('reports no-key when the VAPID key is missing', async () => {
    const env = installBrowser();
    delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    expect(pushSupported()).toBe(true);
    const r = await enablePush();
    expect(r.result).toBe('no-key');
    expect(env.subscribe).not.toHaveBeenCalled();
    expect(env.requestPermission).not.toHaveBeenCalled();
  });

  it('reports denied when the agent says no, without subscribing', async () => {
    const env = installBrowser({ asked: 'denied' });
    const r = await enablePush();
    expect(r.result).toBe('denied');
    expect(env.requestPermission).toHaveBeenCalledTimes(1);
    expect(env.subscribe).not.toHaveBeenCalled();
  });

  it('reports denied straight away when permission was already blocked', async () => {
    const env = installBrowser({ permission: 'denied' });
    expect((await enablePush()).result).toBe('denied');
    expect(env.requestPermission).not.toHaveBeenCalled();
    expect(env.subscribe).not.toHaveBeenCalled();
  });

  it('reports default when the prompt is dismissed', async () => {
    const env = installBrowser({ asked: 'default' });
    expect((await enablePush()).result).toBe('default');
    expect(env.requestPermission).toHaveBeenCalledTimes(1);
    expect(env.subscribe).not.toHaveBeenCalled();
  });

  it('treats the iOS "dismissed" prompt as default, not denied', async () => {
    const env = installBrowser({ asked: 'dismissed' as NotificationPermission });
    expect((await enablePush()).result).toBe('default');
    expect(env.subscribe).not.toHaveBeenCalled();
  });

  it('decodes a base64url VAPID key (- and _) without error', async () => {
    installBrowser({ permission: 'granted' });
    // A real-shaped VAPID key: uncompressed point (0x04 ...) in base64url.
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = 'BAxy_-z9VAPIDkey-_test';
    const seen: Uint8Array[] = [];
    Object.defineProperty(window, 'PushManager', { configurable: true, value: { prototype: { subscribe: () => {} } } });
    const reg = { pushManager: { getSubscription: async () => null, subscribe: async (o: { applicationServerKey: Uint8Array }) => { seen.push(o.applicationServerKey); return fakeSub(); } } };
    Object.defineProperty(window, 'navigator', { configurable: true, value: { ...window.navigator, serviceWorker: { register: async () => reg } } });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const r = await enablePush();
    expect(r.result).toBe('subscribed');
    // "BAxy" decodes to 0x04 0x0c 0x72; the '-_' part is what plain atob would have rejected.
    expect(Array.from(seen[0]).slice(0, 3)).toEqual([4, 12, 114]);
  });

  it('subscribes with the VAPID key and sends it with getApi().pushSubscribe', async () => {
    const env = installBrowser({ asked: 'granted' });
    const sent: unknown[] = [];
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const r = await enablePush();
    expect(r.result).toBe('subscribed');
    expect(r.subscription?.endpoint).toBe('https://push.example.com/abc');
    expect(env.requestPermission).toHaveBeenCalledTimes(1);
    expect(env.register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
    const options = env.subscribe.mock.calls[0][0] as { userVisibleOnly: boolean; applicationServerKey: Uint8Array };
    expect(options.userVisibleOnly).toBe(true);
    // base64url VAPID key decoded to raw bytes.
    expect(Array.from(options.applicationServerKey).length).toBeGreaterThan(0);
    expect(sent[0]).toEqual({ endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p256dh-value', auth: 'auth-value' }, expirationTime: null });
  });

  it('does not ask for permission until enablePush is called (never on load)', async () => {
    const env = installBrowser();
    // Importing and reading state must not prompt.
    await pushState();
    await registerServiceWorker();
    expect(env.requestPermission).not.toHaveBeenCalled();
    await enablePush();
    expect(env.requestPermission).toHaveBeenCalledTimes(1);
  });

  it('re-sends an existing subscription instead of asking again', async () => {
    const existing = fakeSub();
    const env = installBrowser({ permission: 'granted', existing });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const before = await pushState();
    expect(before.result).toBe('subscribed');
    const r = await enablePush();
    expect(r.result).toBe('subscribed');
    expect(env.subscribe).not.toHaveBeenCalled();
    expect(env.requestPermission).not.toHaveBeenCalled();
  });

  it('reports registered when the worker is ready but alerts are off', async () => {
    installBrowser();
    expect((await pushState()).result).toBe('registered');
  });

  it('reports error when the server refuses the subscription', async () => {
    installBrowser({ permission: 'granted' });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'bad_request', message: 'no' }), { status: 400, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    expect((await enablePush()).result).toBe('error');
  });

  it('maps a subscription to the POST /v1/push/subscribe body and reports send failure as false', async () => {
    const sub = fakeSub() as unknown as PushSubscription;
    expect(toSubscribeBody(sub)).toEqual({ endpoint: 'https://push.example.com/abc', keys: { p256dh: 'p256dh-value', auth: 'auth-value' }, expirationTime: null });
    globalThis.fetch = vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
    expect(await sendSubscription(sub)).toBe(false);
  });

  it('builds the "[Client]: new draft ready" notification with ~60 characters of the draft', () => {
    const n = draftNotification('c-ahmed', 'Ahmed Khan', '  Yes Ahmed,   the 2BR in Marina Gate is still available at AED 145,000 a year. Would you like to view it this week? ');
    expect(n.chatId).toBe('c-ahmed');
    expect(n.title).toBe('Ahmed Khan: new draft ready');
    expect(n.body).toBe('Yes Ahmed, the 2BR in Marina Gate is still available at A...');
    expect(n.body.length).toBeLessThanOrEqual(63);
  });

  it('detects the installed (Home Screen) state', () => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (q: string) => ({ matches: q === '(display-mode: standalone)' }) });
    expect(isInstalled()).toBe(true);
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: () => ({ matches: false }) });
    expect(isInstalled()).toBe(false);
  });
});

// ---------------------------------------------------------------- PushCard

describe('PushCard', () => {
  it('shows the three steps: Add to Home Screen, open the icon, turn on alerts', () => {
    render(<PushCard installed={false} initial="registered" />);
    expect(screen.getByRole('heading', { name: 'Get alerts on this phone' })).toBeTruthy();
    const steps = Array.from(document.querySelectorAll('li')).map(li => li.textContent ?? '');
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain('Add Mr. Agent to your Home Screen');
    expect(steps[1]).toContain('Open Mr. Agent from its new icon');
    expect(steps[2]).toContain('Turn on alerts');
    expect(screen.getByRole('button', { name: 'Turn on alerts' })).toBeTruthy();
    expect(screen.getByTestId('install-state').textContent).toContain('Not installed');
  });

  it('does not ask for permission on load, only on the button tap', async () => {
    const env = installBrowser({ permission: 'default', asked: 'granted' });   // the real browser flow
    // The fake keeps reporting 'default' until the prompt is answered.
    Object.defineProperty(window, 'Notification', { configurable: true, value: { ...window.Notification, permission: 'default' } });
    const requestPermission = vi.fn(async () => { Object.defineProperty(window.Notification, 'permission', { configurable: true, value: 'granted' }); return 'granted' as NotificationPermission; });
    (window.Notification as unknown as { requestPermission: () => Promise<NotificationPermission> }).requestPermission = requestPermission;
    env.requestPermission = requestPermission;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    render(<PushCard installed={true} />);
    await new Promise(r => setTimeout(r, 20));
    expect(env.requestPermission).not.toHaveBeenCalled();
    expect(env.subscribe).not.toHaveBeenCalled();

    screen.getByRole('button', { name: 'Turn on alerts' }).click();
    expect((await screen.findByTestId('push-status')).textContent).toContain('Alerts are on');
    // The prompt ran exactly once, from the tap, and the subscription was created and sent.
    expect(env.requestPermission).toHaveBeenCalledTimes(1);
    expect(env.subscribe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('install-state').textContent).toContain('Installed');
  });

  it('explains a blocked permission and a missing key', async () => {
    installBrowser({ permission: 'denied' });
    render(<PushCard installed={true} />);
    screen.getByRole('button', { name: 'Turn on alerts' }).click();
    expect((await screen.findByTestId('push-status')).textContent).toContain('phone settings');

    cleanup();
    delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    render(<PushCard installed={true} />);
    screen.getByRole('button', { name: 'Turn on alerts' }).click();
    expect((await screen.findByTestId('push-status')).textContent).toContain('not set up on this deployment');
  });
});


