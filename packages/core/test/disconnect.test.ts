// Contract: packages/core/src/disconnect.ts  (plan section 4.11)
//
// export type DisconnectAction =
//   | { kind: 'restart'; delayMs: 0 }                          // 515: reconnect immediately, reset nothing
//   | { kind: 'reconnect'; delayMs: number }                   // 428, 408, 503, 500, unknown, 411 (first two times)
//   | { kind: 'replaced'; delayMs: number; alert: true }       // 440: check the lease, reconnect slowly (30 000 ms), alert
//   | { kind: 'logged_out' }                                   // 401: stop, needs_relink, delete keys, never exit
//   | { kind: 'banned' }                                       // 403: stop, restricted, alert
//   | { kind: 'needs_human'; reason: string };                 // 411 after two retries
//   NOTE: no action ever wipes the login except 'logged_out'. A 500 is a normal reconnect.
//
// export interface DisconnectCtx { attempt: number; code411Count: number; rand?: () => number }
//   attempt      = consecutive failures so far (from FailureCounter.failures), 0-based
//   code411Count = how many 411s in a row BEFORE this one
//   rand         = random source in [0, 1); defaults to Math.random
//
// export function decideDisconnect(code: number | undefined, ctx: DisconnectCtx): DisconnectAction
//   503 uses a longer backoff: backoffMs(attempt + 2, rand).
//   428, 408, 500, unknown/undefined codes and 411 (when code411Count < 2) use backoffMs(attempt, rand).
//   411 when code411Count >= 2 -> { kind: 'needs_human', reason: 'multidevice_mismatch' }.
//
// export function backoffMs(attempt: number, rand?: () => number): number
//   Exponential with FULL jitter: cap = attempt >= 5 ? 300_000 : Math.min(60_000, 1000 * 2 ** attempt);
//   result = Math.floor(rand() * cap). Negative attempts are treated as 0.
//
// export class FailureCounter {
//   get failures(): number;
//   recordOpen(nowMs: number): void;   // connection opened
//   recordClose(nowMs: number): void;  // connection closed: if it had been open >= 60 000 ms, first reset to 0; then +1
//   reset(): void;
// }
//   A close without a preceding open just counts +1 (a failed connect attempt).
import { describe, it, expect } from 'vitest';
import { decideDisconnect, backoffMs, FailureCounter } from '../src/disconnect';

const r = (v: number) => () => v;

describe('backoffMs', () => {
  it('uses full jitter under a doubling cap that tops out at 60 s, then 5 min after 5 failures', () => {
    const top = r(0.999999);
    expect(backoffMs(0, top)).toBe(999);
    expect(backoffMs(1, top)).toBe(1999);
    expect(backoffMs(3, top)).toBe(7999);
    expect(backoffMs(4, top)).toBe(15999);
    expect(backoffMs(5, top)).toBe(299999);
    expect(backoffMs(9, top)).toBe(299999);
    expect(backoffMs(2, r(0.5))).toBe(2000);
    expect(backoffMs(3, r(0))).toBe(0);
    expect(backoffMs(-3, top)).toBe(999);
  });
  it('defaults to Math.random and stays inside the cap', () => {
    for (let i = 0; i < 200; i++) {
      const v = backoffMs(2);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(4000);
      expect(Number.isInteger(v)).toBe(true);
    }
  });
  it('never exceeds 60 s for attempt 4 even though 2^4 s would be 16 s (cap check at 6 is 5 min)', () => {
    expect(backoffMs(4, r(0.999999))).toBeLessThan(60_000);
  });
});

describe('decideDisconnect', () => {
  const ctx = { attempt: 2, code411Count: 0, rand: r(0.5) };
  it('515 restarts immediately', () => {
    expect(decideDisconnect(515, ctx)).toEqual({ kind: 'restart', delayMs: 0 });
  });
  it('428, 408, 500 and unknown codes reconnect with normal backoff (500 never wipes)', () => {
    for (const code of [428, 408, 500, 999, undefined]) {
      expect(decideDisconnect(code, ctx)).toEqual({ kind: 'reconnect', delayMs: 2000 });
    }
  });
  it('503 waits longer', () => {
    expect(decideDisconnect(503, ctx)).toEqual({ kind: 'reconnect', delayMs: backoffMs(4, r(0.5)) });
    expect(decideDisconnect(503, ctx)).toEqual({ kind: 'reconnect', delayMs: 8000 });
  });
  it('440 reconnects slowly and alerts', () => {
    expect(decideDisconnect(440, ctx)).toEqual({ kind: 'replaced', delayMs: 30000, alert: true });
  });
  it('401 is logged out and 403 is banned', () => {
    expect(decideDisconnect(401, ctx)).toEqual({ kind: 'logged_out' });
    expect(decideDisconnect(403, ctx)).toEqual({ kind: 'banned' });
  });
  it('411 retries twice, then asks a human', () => {
    expect(decideDisconnect(411, { ...ctx, code411Count: 0 }).kind).toBe('reconnect');
    expect(decideDisconnect(411, { ...ctx, code411Count: 1 }).kind).toBe('reconnect');
    expect(decideDisconnect(411, { ...ctx, code411Count: 2 })).toEqual({ kind: 'needs_human', reason: 'multidevice_mismatch' });
    expect(decideDisconnect(411, { ...ctx, code411Count: 5 }).kind).toBe('needs_human');
  });
  it('only 401 can lead to wiping the login', () => {
    const wipeKinds = new Set(['logged_out']);
    for (const code of [515, 428, 408, 503, 440, 403, 500, 411]) {
      expect(wipeKinds.has(decideDisconnect(code, { attempt: 0, code411Count: 9, rand: r(0.1) }).kind)).toBe(false);
    }
  });
});

describe('FailureCounter', () => {
  it('counts failed attempts and resets only after 60 s of being up', () => {
    const c = new FailureCounter();
    expect(c.failures).toBe(0);
    c.recordClose(1000); // failed connect, never opened
    c.recordClose(2000);
    expect(c.failures).toBe(2);
    c.recordOpen(10_000);
    c.recordClose(10_000 + 59_999); // flapped: up less than 60 s
    expect(c.failures).toBe(3);
    c.recordOpen(100_000);
    c.recordClose(160_000); // up exactly 60 s -> reset first, then count this close
    expect(c.failures).toBe(1);
    c.reset();
    expect(c.failures).toBe(0);
  });
  it('an open alone does not reset the counter', () => {
    const c = new FailureCounter();
    c.recordClose(0); c.recordClose(1); c.recordClose(2);
    c.recordOpen(5);
    expect(c.failures).toBe(3);
  });
});
