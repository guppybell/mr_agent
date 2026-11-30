'use client';
// Small React hooks shared by every screen.
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import type { UiEvent, UiEventEnvelope } from '@mr-agent/shared';
import { getApi, getLive } from './client';

/** Redirects to /sign-in when there is no token. Returns true once it is safe to render signed-in content. */
export function useSignedIn(): boolean {
  const router = useRouter();
  const [ok, setOk] = useState(false);
  useEffect(() => {
    if (getApi().isSignedIn()) setOk(true); else router.replace('/sign-in');
  }, [router]);
  return ok;
}

/** Calls fn for every live event (optionally only those matching filter). Starts the live connection. */
export function useLiveEvents(fn: (e: UiEvent, env: UiEventEnvelope) => void, enabled = true): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled || !getApi().isSignedIn()) return;
    return getLive().subscribe(env => ref.current(env.event, env));
  }, [enabled]);
}

/**
 * Whether the live connection is up (for a plain "live" / "offline" text marker).
 * Re-runs on every pathname change so it also starts the live connection after a sign-in that
 * happens on /sign-in and then navigates away (the hook's host component stays mounted).
 */
export function useLiveStatus(): boolean {
  const pathname = usePathname() ?? '';
  const [up, setUp] = useState(false);
  useEffect(() => {
    if (!getApi().isSignedIn()) { setUp(false); return; }
    const live = getLive();
    setUp(live.connected());
    return live.onStatus(setUp);
  }, [pathname]);
  return up;
}

/** Loads data with fn; reload() runs it again. error holds the last failure. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = [], enabled = true) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fn, deps);
  const reload = useCallback(async () => {
    setLoading(true);
    try { setData(await run()); setError(null); } catch (e) { setError(e); } finally { setLoading(false); }
  }, [run]);
  useEffect(() => { if (enabled) void reload(); }, [reload, enabled]);
  return { data, setData, error, loading, reload };
}

/** Re-renders every `ms` (for countdowns such as "sending in 40 s"). Returns Date.now(). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}
