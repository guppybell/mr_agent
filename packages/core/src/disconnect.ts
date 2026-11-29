// Disconnect rules (plan section 4.11).
//
// Baileys does not reconnect by itself: every `connection.update` close carries a
// numeric code (the Boom statusCode of `lastDisconnect.error`) and each code has
// its own rule. Only a 401 may ever lead to wiping the login; a 500 is a routine
// stream error and reconnects like any other transient failure.

/** What the supervisor should do after a connection closes. */
export type DisconnectAction =
  | { kind: 'restart'; delayMs: 0 } // 515: reconnect immediately, reset nothing
  | { kind: 'reconnect'; delayMs: number } // 428, 408, 503, 500, unknown, 411 (first two times)
  | { kind: 'replaced'; delayMs: number; alert: true } // 440: check the lease, reconnect slowly, alert
  | { kind: 'logged_out' } // 401: stop, needs_relink, delete keys, never exit
  | { kind: 'banned' } // 403: stop, restricted, alert
  | { kind: 'needs_human'; reason: string }; // 411 after two retries

/** Context for a disconnect decision. */
export interface DisconnectCtx {
  /** Consecutive failures so far (from `FailureCounter.failures`), 0-based. */
  attempt: number;
  /** How many 411s in a row BEFORE this one. */
  code411Count: number;
  /** Random source in [0, 1); defaults to Math.random. */
  rand?: () => number;
}

/** How long a connection must stay up before the failure counter resets (plan 4.11). */
const STABLE_MS = 60_000;

/** Slow reconnect delay for 440 "connection replaced" (plan 4.11). */
const REPLACED_DELAY_MS = 30_000;

/** After this many 411s in a row, stop guessing and ask a human (plan 4.11). */
const MAX_411_RETRIES = 2;

/** Backoff cap: 60 s while doubling, then 5 minutes from the 5th failure on. */
const LONG_CAP_MS = 300_000;
const BASE_CAP_MS = 60_000;

/**
 * Exponential backoff with FULL jitter (plan 4.11, r03): start at 1 s, double,
 * cap at 60 s, then 5 minutes after 5 straight failures. Negative attempts are
 * treated as 0. `rand` defaults to Math.random.
 */
export function backoffMs(attempt: number, rand?: () => number): number {
  const random = rand ?? Math.random;
  const n = Math.max(0, Math.floor(attempt));
  const cap = n >= 5 ? LONG_CAP_MS : Math.min(BASE_CAP_MS, 1000 * 2 ** n);
  return Math.floor(random() * cap);
}

/**
 * Decide what to do for a disconnect code (plan 4.11 table).
 * Never wipes the login here: only a 401 (`logged_out`) may lead to that, and
 * even then the caller decides; everything else reconnects or escalates.
 */
export function decideDisconnect(code: number | undefined, ctx: DisconnectCtx): DisconnectAction {
  switch (code) {
    case 515: // restartRequired: normal right after linking
      return { kind: 'restart', delayMs: 0 };
    case 401: // loggedOut: stop, needs_relink, delete keys — never exit the process
      return { kind: 'logged_out' };
    case 403: // forbidden: banned or blocked
      return { kind: 'banned' };
    case 440: // connectionReplaced: probably our bug — check the lease, alert
      return { kind: 'replaced', delayMs: REPLACED_DELAY_MS, alert: true };
    case 411: // multideviceMismatch: retry twice with backoff, then a human
      if (ctx.code411Count >= MAX_411_RETRIES) {
        return { kind: 'needs_human', reason: 'multidevice_mismatch' };
      }
      return { kind: 'reconnect', delayMs: backoffMs(ctx.attempt, ctx.rand) };
    case 503: // unavailableService: servers busy, wait longer
      return { kind: 'reconnect', delayMs: backoffMs(ctx.attempt + 2, ctx.rand) };
    default:
      // 428, 408, 500 (badSession is NOT a broken login) and unknown codes:
      // plain reconnect with backoff. A 500 never wipes the login (#2884).
      return { kind: 'reconnect', delayMs: backoffMs(ctx.attempt, ctx.rand) };
  }
}

/**
 * Counts consecutive failed connection attempts (plan 4.11, r03). The counter
 * resets only after the connection has stayed up for 60 seconds, so a flapping
 * session cannot reset itself. A close without a preceding open is a failed
 * connect attempt and just counts +1.
 */
export class FailureCounter {
  private count = 0;
  private openedAt: number | null = null;

  get failures(): number {
    return this.count;
  }

  /** Connection opened: remember when, so `recordClose` can judge stability. */
  recordOpen(nowMs: number): void {
    this.openedAt = nowMs;
  }

  /** Connection closed: reset first if it had been up >= 60 s, then count +1. */
  recordClose(nowMs: number): void {
    if (this.openedAt !== null && nowMs - this.openedAt >= STABLE_MS) {
      this.count = 0;
    }
    this.openedAt = null;
    this.count += 1;
  }

  reset(): void {
    this.count = 0;
    this.openedAt = null;
  }
}
