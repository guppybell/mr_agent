// Lead-written contract for src/window.ts (24-hour customer-service window, plan 5.1) and
// src/rate-limit.ts (send ceiling, test T8).
//
// src/window.ts
// export const WINDOW_MS = 24 * 60 * 60 * 1000
// export class WindowTracker {
//   constructor(opts?: { onboardedAtMs?: number | null; initial?: Iterable<[chatJid: string, lastInboundMs: number]> })
//   setOnboardedAt(ms: number | null): void
//   noteInbound(chatJid: string, tsMs: number): void
//     A CLIENT message (never call it for the agent's own echoes or for history). Ignored when tsMs < onboardedAtMs
//     (a message that arrived before onboarding opens no window). Keeps the LATEST timestamp per chat
//     (an older, late-delivered message never shortens the window).
//   state(chatJid: string, nowMs: number): WindowState
//     no usable inbound -> { open:false, expiresAtMs:null, reason:'no_window' }
//     expires = last + WINDOW_MS; nowMs < expires -> { open:true, expiresAtMs: expires, reason:'open' }
//     else { open:false, expiresAtMs: expires, reason:'window_closed' }
//   assertOpen(chatJid: string, nowMs: number): void   throws TemplateRequiredError(chatJid, reason) when not open
//   entries(): [string, number][]                        the stored last-inbound times (for persistence), any order
// }
//
// src/rate-limit.ts
// export class SendRateLimiter {
//   constructor(opts?: { perSec?: number /* default MAX_SENDS_PER_SEC */; now?: () => number /* default Date.now */;
//                        sleep?: (ms: number) => Promise<void> /* default setTimeout */ })
//   delayFor(nowMs: number): number   ms to wait before the next send may start (0 when a slot is free).
//     Sliding window: at most perSec sends started in any 1000 ms span: with the start times of the last perSec sends,
//     delay = max(0, oldestOfThose + 1000 - nowMs) once perSec sends are recorded.
//   acquire(): Promise<void>   waits (calling sleep(delay), possibly more than once) until delayFor(now()) is 0,
//     then records now() as a send start. Concurrent acquire() calls are served in call order.
// }
import { describe, it, expect } from 'vitest';
import { WindowTracker, WINDOW_MS } from '../src/window';
import { SendRateLimiter } from '../src/rate-limit';
import { TemplateRequiredError, MAX_SENDS_PER_SEC } from '../src/types';

const J = '971501111111@s.whatsapp.net';
const T0 = 1_764_400_000_000;

describe('WindowTracker', () => {
  it('no client message means no window', () => {
    const w = new WindowTracker();
    expect(w.state(J, T0)).toEqual({ open: false, expiresAtMs: null, reason: 'no_window' });
    const err = (() => { try { w.assertOpen(J, T0); } catch (e) { return e; } })() as TemplateRequiredError;
    expect(err).toBeInstanceOf(TemplateRequiredError);
    expect(err).toMatchObject({ chatJid: J, reason: 'no_window' });
  });
  it('opens for 24 hours from the client message', () => {
    const w = new WindowTracker();
    w.noteInbound(J, T0);
    expect(w.state(J, T0 + 1000)).toEqual({ open: true, expiresAtMs: T0 + WINDOW_MS, reason: 'open' });
    expect(w.state(J, T0 + WINDOW_MS - 1).open).toBe(true);
    expect(w.state(J, T0 + WINDOW_MS)).toEqual({ open: false, expiresAtMs: T0 + WINDOW_MS, reason: 'window_closed' });
    expect(() => w.assertOpen(J, T0 + WINDOW_MS)).toThrow(TemplateRequiredError);
    expect(() => w.assertOpen(J, T0 + 5)).not.toThrow();
  });
  it('each client message resets it; an older late message never shortens it', () => {
    const w = new WindowTracker();
    w.noteInbound(J, T0);
    w.noteInbound(J, T0 + 10 * 3600_000);
    w.noteInbound(J, T0 + 3600_000);
    expect(w.state(J, T0 + WINDOW_MS + 1).expiresAtMs).toBe(T0 + 10 * 3600_000 + WINDOW_MS);
  });
  it('a message from before onboarding opens no window', () => {
    const w = new WindowTracker({ onboardedAtMs: T0 });
    w.noteInbound(J, T0 - 60_000);
    expect(w.state(J, T0 + 1).reason).toBe('no_window');
    w.noteInbound(J, T0);
    expect(w.state(J, T0 + 1).open).toBe(true);
    const w2 = new WindowTracker();
    w2.noteInbound(J, T0 - 60_000);
    w2.setOnboardedAt(T0);
    w2.noteInbound('other@s.whatsapp.net', T0 - 1);
    expect(w2.state('other@s.whatsapp.net', T0).reason).toBe('no_window');
  });
  it('chats are independent, and state persists through entries()', () => {
    const w = new WindowTracker({ initial: [[J, T0]] });
    expect(w.state(J, T0 + 1).open).toBe(true);
    expect(w.state('x@s.whatsapp.net', T0 + 1).open).toBe(false);
    w.noteInbound('x@s.whatsapp.net', T0 + 5);
    const copy = new WindowTracker({ initial: w.entries() });
    expect(copy.state('x@s.whatsapp.net', T0 + 6).expiresAtMs).toBe(T0 + 5 + WINDOW_MS);
    expect(new Map(w.entries())).toEqual(new Map([[J, T0], ['x@s.whatsapp.net', T0 + 5]]));
  });
});

function fakeClock(start = T0) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => { sleeps.push(ms); t += ms; },
    advance: (ms: number) => { t += ms; },
    sleeps,
  };
}

describe('SendRateLimiter (T8: at most 20 per second)', () => {
  it('defaults to the coexistence ceiling', () => {
    expect(MAX_SENDS_PER_SEC).toBe(20);
  });
  it('lets perSec sends through at once, then waits', async () => {
    const c = fakeClock();
    const r = new SendRateLimiter({ perSec: 3, now: c.now, sleep: c.sleep });
    for (let i = 0; i < 3; i++) await r.acquire();
    expect(c.sleeps).toEqual([]);
    expect(r.delayFor(c.now())).toBe(1000);
    c.advance(400);
    expect(r.delayFor(c.now())).toBe(600);
    await r.acquire();
    expect(c.now()).toBe(T0 + 1000);
    expect(c.sleeps.reduce((a, b) => a + b, 0)).toBe(600);
  });
  it('a sustained burst of 100 never exceeds 20 starts in any 1000 ms span', async () => {
    const c = fakeClock();
    const r = new SendRateLimiter({ now: c.now, sleep: c.sleep });
    const starts: number[] = [];
    for (let i = 0; i < 100; i++) { await r.acquire(); starts.push(c.now()); }
    for (let i = 0; i < starts.length; i++) {
      const inSpan = starts.filter(s => s >= starts[i] && s < starts[i] + 1000).length;
      expect(inSpan).toBeLessThanOrEqual(20);
    }
    expect(starts[99] - starts[0]).toBeGreaterThanOrEqual(4000);
    expect(starts[99] - starts[0]).toBeLessThan(5000);
  });
  it('concurrent callers are served in order and still respect the limit', async () => {
    const c = fakeClock();
    const r = new SendRateLimiter({ perSec: 2, now: c.now, sleep: c.sleep });
    const order: number[] = [];
    const starts: number[] = [];
    await Promise.all([0, 1, 2, 3, 4].map(i => r.acquire().then(() => { order.push(i); starts.push(c.now()); })));
    expect(order).toEqual([0, 1, 2, 3, 4]);
    for (let i = 0; i < starts.length; i++) {
      expect(starts.filter(s => s >= starts[i] && s < starts[i] + 1000).length).toBeLessThanOrEqual(2);
    }
  });
  it('works with the real clock for a tiny case', async () => {
    const r = new SendRateLimiter({ perSec: 1000 });
    await r.acquire();
    expect(r.delayFor(Date.now())).toBe(0);
  });
});
