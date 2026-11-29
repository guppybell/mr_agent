'use client';
// Browser singletons: the API client, the live connection and the offline queue.
// The ONLY place the base URL is read. Mock: NEXT_PUBLIC_API_URL=http://localhost:4001. Real API: unset
// (defaults to PORTS.api) or set to the deployed URL. No other code changes.
import { PORTS } from '@mr-agent/shared';
import { Api, ApiError, type TokenStore } from './api';
import type { TokenPair } from './extras';
import { createLive, type Live } from './live';
import { createOfflineQueue, memoryKV, type KV, type OfflineQueue, type QueuedAction } from './offline-queue';

export const API_URL = process.env.NEXT_PUBLIC_API_URL || `http://localhost:${PORTS.api}`;
const TOKENS_KEY = 'mr-agent.tokens';

function browserKV(): KV {
  try { if (typeof window !== 'undefined' && window.localStorage) return window.localStorage; } catch { /* private mode */ }
  return memoryKV();
}

function kvTokenStore(kv: KV): TokenStore {
  return {
    get() { try { const v = kv.getItem(TOKENS_KEY); return v ? JSON.parse(v) as TokenPair : null; } catch { return null; } },
    set(t) { if (t) kv.setItem(TOKENS_KEY, JSON.stringify(t)); else kv.removeItem(TOKENS_KEY); },
  };
}

let api: Api | null = null;
let live: Live | null = null;
let queue: OfflineQueue | null = null;

export function getApi(): Api {
  if (!api) {
    api = new Api({
      baseUrl: API_URL,
      tokens: kvTokenStore(browserKV()),
      onSignedOut: () => {
        live?.close(); live = null;
        if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/sign-in')) window.location.assign('/sign-in');
      },
    });
  }
  return api;
}

export function getLive(): Live {
  if (!live) live = createLive({ url: API_URL, token: () => getApi().tokens.get()?.accessToken ?? null, storage: browserKV() });
  return live;
}

export function closeLive() { live?.close(); live = null; }

async function runQueued(a: QueuedAction): Promise<void> {
  const c = getApi();
  if (a.kind === 'draftSend') await c.draftSend(a.targetId, { text: a.text ?? undefined, idempotencyKey: a.idempotencyKey });
  else if (a.kind === 'send') await c.send(a.targetId, a.text ?? '', { idempotencyKey: a.idempotencyKey });
  else await c.draftDiscard(a.targetId);
}

export function getQueue(): OfflineQueue {
  if (!queue) {
    queue = createOfflineQueue(browserKV(), runQueued);
    if (typeof window !== 'undefined') window.addEventListener('online', () => { void queue?.flush(); });
  }
  return queue;
}

/** True when an error means "no network" (the action should be queued, not shown as failed). */
export function isOffline(err: unknown): boolean {
  return !(err instanceof ApiError) && (err instanceof TypeError || (typeof navigator !== 'undefined' && navigator.onLine === false));
}

/** Short human text for an error, for a plain <p role="alert">. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) return `${err.message} (${err.code})`;
  if (err instanceof Error) return err.message;
  return String(err);
}
