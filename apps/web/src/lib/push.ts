'use client';
// Web push for the PWA (BUILD-PLAN §6, r14). Two rules drive everything here:
// - Permission is asked ONLY from a button tap (registerForPush is called from a click handler).
//   Nothing in this file runs on page load, so there is no import-time requestPermission.
// - The VAPID public key comes from NEXT_PUBLIC_VAPID_PUBLIC_KEY, read at call time (not import
//   time) so tests can set it per case and a missing key is a distinct, visible result.
import { getApi } from './client';
import type { PushSubscribeBody } from './extras';

/** One of these for every way this can end; the card shows a different line for each. */
export type PushResult =
  | 'unsupported'    // no service worker / PushManager / Notification in this browser
  | 'denied'         // the agent chose "Don't allow": only phone settings can undo it
  | 'no-key'         // NEXT_PUBLIC_VAPID_PUBLIC_KEY is not configured on this deployment
  | 'subscribed'     // a live subscription exists and the server has it
  | 'registered'     // the service worker is ready but the agent has not turned alerts on
  | 'default'        // the permission prompt was dismissed; nothing subscribed
  | 'error';         // the browser or the server failed; the agent can tap again

/** The service worker URL, and the scope that lets it control every page. */
export const SW_URL = '/sw.js';
export const SW_SCOPE = '/';

interface WindowWithPush extends Window {
  PushManager?: { prototype?: { subscribe?: unknown } };
}

const pushWindow = (): (Window & typeof globalThis) | null =>
  typeof window === 'undefined' ? null : (window as WindowWithPush & typeof globalThis);

/** VAPID public key, read at call time so a deployment without one is "no key", not a crash. */
export function vapidKey(): string {
  return (process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? '').trim();
}

/** True when a key is configured; the card uses it to disable the button and say why. */
export function hasVapidKey(): boolean {
  return vapidKey().length > 0;
}

/** True only when this device can actually do web push. Synchronous and side-effect free. */
export function pushSupported(): boolean {
  const w = pushWindow();
  if (!w) return false;
  const nav = w.navigator as Navigator | undefined;
  return Boolean(
    nav?.serviceWorker
    && typeof nav.serviceWorker.register === 'function'
    && w.isSecureContext !== false
    && typeof w.Notification !== 'undefined'
    && w.PushManager?.prototype?.subscribe,
  );
}

const base64UrlToBase64 = (s: string): string => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  return b64 + '='.repeat((4 - (b64.length % 4)) % 4);
};

// VAPID public keys are base64url (MDN PushManager.subscribe); atob only accepts standard base64.
const toBytes = (b64url: string): Uint8Array => {
  const b64 = base64UrlToBase64(b64url);
  const raw = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

const toBase64 = (buf: ArrayBuffer | null): string => {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return typeof btoa === 'function' ? btoa(s) : Buffer.from(bytes).toString('base64');
};

/** A subscription, or the result that explains why there is none. */
export interface PushState {
  result: PushResult;
  subscription: PushSubscription | null;
}

const state = (result: PushResult, subscription: PushSubscription | null = null): PushState => ({ result, subscription });

/**
 * Register the service worker. Safe to call on load: registering never asks the agent for anything.
 * Returns null when this device cannot run service workers.
 */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  const w = pushWindow();
  const nav = w?.navigator;
  if (!w || !nav?.serviceWorker || typeof nav.serviceWorker.register !== 'function') return null;
  return nav.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
}

/**
 * True when the home-screen icon exists. `standalone` covers Android/desktop installs; iOS reports
 * it as `navigator.standalone`. Used by the card to show the "Add to Home Screen" steps.
 */
export function isInstalled(): boolean {
  const w = pushWindow();
  if (!w) return false;
  if ((w.navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  try {
    return typeof w.matchMedia === 'function' && w.matchMedia('(display-mode: standalone)').matches;
  } catch {
    return false;
  }
}

/** The existing subscription re-encoded in the shape POST /v1/push/subscribe takes. */
export function toSubscribeBody(sub: PushSubscription): PushSubscribeBody {
  const json = typeof sub.toJSON === 'function'
    ? sub.toJSON() as { endpoint?: string; expirationTime?: number | null; keys?: { p256dh?: string; auth?: string } }
    : null;
  const p256dh = json?.keys?.p256dh || (sub.getKey?.('p256dh') ? toBase64(sub.getKey('p256dh')) : '');
  const auth = json?.keys?.auth || (sub.getKey?.('auth') ? toBase64(sub.getKey('auth')) : '');
  return { endpoint: json?.endpoint || sub.endpoint, keys: { p256dh, auth }, expirationTime: json?.expirationTime ?? null };
}

/**
 * Send the subscription to our server (getApi().pushSubscribe). True on success.
 * Errors are not swallowed silently: the caller turns a false into the 'error' result.
 */
export async function sendSubscription(sub: PushSubscription): Promise<boolean> {
  try {
    await getApi().pushSubscribe(toSubscribeBody(sub));
    return true;
  } catch {
    return false;
  }
}

/** Current state without asking the agent for anything: existing subscription or 'registered'. */
export async function pushState(): Promise<PushState> {
  if (!pushSupported()) return state('unsupported');
  try {
    const reg = await registerServiceWorker();
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      if (pushWindow()?.Notification?.permission === 'denied') return state('denied', sub);
      return state('subscribed', sub);
    }
  } catch {
    return state('error');
  }
  return state('registered');
}

/**
 * Turn alerts on. MUST be called from a button tap: it is the only place permission is requested
 * (r14: iOS only allows the request directly after a user gesture, inside a Home Screen app).
 */
export async function enablePush(): Promise<PushState> {
  if (!pushSupported()) return state('unsupported');
  const key = vapidKey();
  if (!key) return state('no-key');

  const w = pushWindow();
  const NotificationApi = w?.Notification;
  if (!NotificationApi) return state('unsupported');

  let permission = NotificationApi.permission;
  if (permission === 'default') {
    const answer = await NotificationApi.requestPermission();
    // 'dismissed' means the prompt was closed without a choice (iOS); only a real "no" is 'denied'.
    if (answer === 'default' || (answer as string) === 'dismissed') return state('default');
    // Not every engine updates Notification.permission right away; trust a granted answer.
    permission = answer === 'granted' ? 'granted' : NotificationApi.permission;
  }
  if (permission !== 'granted') return state('denied');

  try {
    const reg = await registerServiceWorker();
    if (!reg) return state('unsupported');
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      // userVisibleOnly: every push must show a notification (Chrome requires it).
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: toBytes(key) as BufferSource,
      });
    }
    const ok = await sendSubscription(sub);
    return ok ? state('subscribed', sub) : state('error', sub);
  } catch {
    return state('error');
  }
}

/** Default copy for a "draft ready" push; the backend uses the same shape (r14, "[Client]: new draft ready"). */
export function draftNotification(chatId: string, clientName: string, draftText: string): { chatId: string; title: string; body: string } {
  const oneLine = draftText.replace(/\s+/g, ' ').trim();
  const body = oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
  return { chatId, title: `${clientName}: new draft ready`, body };
}
