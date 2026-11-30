// Contract for apps/wa-session-host/src/watchdog.ts (plan 4.3 daily recycle, 4.12 watchdogs).
// Pure logic: no timers, no I/O; the caller passes `now` (ms since epoch) everywhere.
//
// export interface WatchdogConfig {
//   silenceMinMs: number;      // default 15 * 60_000
//   silenceFactor: number;     // default 3 (x the usual daytime gap)
//   deafAfterMs: number;       // default 30 * 60_000 (after the rebuild, still silent -> suspected deaf)
//   stuckConnectingMs: number; // default 2 * 60_000
//   historyStallMs: number;    // default 120_000
// }
// export type WatchdogAction = { kind: 'rebuild'; reason: 'silent' | 'stuck_connecting' } | { kind: 'alert_deaf' };
// export interface WatchdogHealth { state: 'connecting' | 'open' | 'close'; caughtUp: boolean; lastInboundAt: number | null;
//   historyStalled: boolean; suspectedDeaf: boolean; rebuilds: number }
// export class Watchdog {
//   constructor(cfg?: Partial<WatchdogConfig>)
//   onState(state: 'connecting' | 'open' | 'close', now: number): void   // 'open' and 'connecting' reset caughtUp to false
//   onCaughtUp(now: number): void
//   onInbound(now: number): void          // any inbound event: clears silence, suspectedDeaf, and the one-shot flags
//   onHistoryProgress(now: number, done: boolean): void
//   setUsualGapMs(ms: number | null): void
//   tick(now: number): WatchdogAction[]
//   health(now: number): WatchdogHealth
// }
// Rules:
//  - Silence threshold = max(silenceMinMs, silenceFactor * usualGap) (usualGap null -> silenceMinMs).
//    Silence is measured from the last inbound; before any inbound, from the FIRST caught-up time. Only checked
//    while state 'open' AND caughtUp.
//  - Once silent past the threshold: one { rebuild, 'silent' } (not repeated on later ticks).
//    If still silent past threshold + deafAfterMs: one { alert_deaf } and health.suspectedDeaf = true.
//    A rebuild means the socket reconnects: onState('connecting') / ('open') / onCaughtUp will follow and must NOT
//    reset the silence clock or the one-shot flags (only onInbound does), so the deaf alert still fires on time.
//  - Stuck connecting: state 'connecting' for longer than stuckConnectingMs since entering it: one
//    { rebuild, 'stuck_connecting' } per connecting episode.
//  - historyStalled: a progress event with done=false was the last one, and it is older than historyStallMs.
//  - rebuilds counts the rebuild actions returned so far.
//
// export function nextRecycleAt(now: number, rand: () => number, opts?: { startHourDubai?: number; windowHours?: number }): number
//   A random moment inside the next nightly window (default 02:00-05:00 Dubai time, UTC+4, no DST) that is strictly
//   after now + 1 hour: candidate = today's window start (Dubai date of now) + floor(rand() * windowHours h);
//   if candidate <= now + 1 hour, the same offset in tomorrow's window.
import { describe, it, expect } from 'vitest';
import { Watchdog, nextRecycleAt } from '../src/watchdog';

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 29, 8, 0, 0); // 12:00 Dubai

describe('Watchdog silence', () => {
  it('rebuilds once, then alerts deaf once, and an inbound clears it', () => {
    const w = new Watchdog();
    w.onState('open', T0);
    w.onCaughtUp(T0);
    expect(w.tick(T0 + 14 * MIN)).toEqual([]);
    expect(w.tick(T0 + 16 * MIN)).toEqual([{ kind: 'rebuild', reason: 'silent' }]);
    expect(w.tick(T0 + 17 * MIN)).toEqual([]);
    w.onState('connecting', T0 + 17 * MIN);
    w.onState('open', T0 + 17.5 * MIN);
    w.onCaughtUp(T0 + 18 * MIN);
    expect(w.tick(T0 + 44 * MIN)).toEqual([]);
    expect(w.tick(T0 + 46 * MIN)).toEqual([{ kind: 'alert_deaf' }]);
    expect(w.tick(T0 + 50 * MIN)).toEqual([]);
    expect(w.health(T0 + 50 * MIN)).toMatchObject({ suspectedDeaf: true, rebuilds: 1, state: 'open' });
    w.onInbound(T0 + 51 * MIN);
    expect(w.health(T0 + 51 * MIN)).toMatchObject({ suspectedDeaf: false, lastInboundAt: T0 + 51 * MIN });
    expect(w.tick(T0 + 60 * MIN)).toEqual([]);
    expect(w.tick(T0 + 67 * MIN)).toEqual([{ kind: 'rebuild', reason: 'silent' }]);
  });

  it('uses 3x the usual gap when that is longer, and ignores silence before catch-up', () => {
    const w = new Watchdog();
    w.setUsualGapMs(10 * MIN);
    w.onState('open', T0);
    expect(w.tick(T0 + 60 * MIN)).toEqual([]);   // not caught up yet
    w.onCaughtUp(T0 + 60 * MIN);
    expect(w.tick(T0 + 85 * MIN)).toEqual([]);
    expect(w.tick(T0 + 91 * MIN)).toEqual([{ kind: 'rebuild', reason: 'silent' }]);
  });

  it('no silence actions while closed', () => {
    const w = new Watchdog();
    w.onState('open', T0); w.onCaughtUp(T0); w.onState('close', T0 + MIN);
    expect(w.tick(T0 + 120 * MIN)).toEqual([]);
  });
});

describe('Watchdog connecting and history', () => {
  it('rebuilds a stuck connect once per episode', () => {
    const w = new Watchdog();
    w.onState('connecting', T0);
    expect(w.tick(T0 + 1.5 * MIN)).toEqual([]);
    expect(w.tick(T0 + 2.5 * MIN)).toEqual([{ kind: 'rebuild', reason: 'stuck_connecting' }]);
    expect(w.tick(T0 + 3 * MIN)).toEqual([]);
    w.onState('connecting', T0 + 3 * MIN);
    expect(w.tick(T0 + 5.5 * MIN)).toEqual([{ kind: 'rebuild', reason: 'stuck_connecting' }]);
    expect(w.health(T0 + 6 * MIN).rebuilds).toBe(2);
  });

  it('flags a stalled history sync', () => {
    const w = new Watchdog();
    w.onHistoryProgress(T0, false);
    expect(w.health(T0 + 100_000).historyStalled).toBe(false);
    expect(w.health(T0 + 130_000).historyStalled).toBe(true);
    w.onHistoryProgress(T0 + 131_000, true);
    expect(w.health(T0 + 400_000).historyStalled).toBe(false);
  });
});

describe('nextRecycleAt', () => {
  const dubai = (ms: number) => new Date(ms + 4 * 3600_000);
  it('lands inside tonight\'s 02:00-05:00 Dubai window', () => {
    const at = nextRecycleAt(T0, () => 0.5);
    const d = dubai(at);
    expect(d.getUTCDate()).toBe(30);
    expect(d.getUTCHours()).toBe(3);
    expect(d.getUTCMinutes()).toBe(30);
  });
  it('spreads across the window and skips a window starting within the hour', () => {
    expect(dubai(nextRecycleAt(T0, () => 0)).getUTCHours()).toBe(2);
    expect(dubai(nextRecycleAt(T0, () => 0.999)).getUTCHours()).toBe(4);
    const lateNight = Date.UTC(2026, 10, 29, 21, 30); // 01:30 Dubai on the 30th
    const d = dubai(nextRecycleAt(lateNight, () => 0));
    expect(d.getUTCDate()).toBe(1); // December 1st
    expect(d.getUTCMonth()).toBe(11);
    expect(d.getUTCHours()).toBe(2);
  });
});
