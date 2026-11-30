// Session watchdogs (plan 4.3 daily recycle, 4.12). Pure logic: no timers, no I/O; the caller passes
// `now` (ms since epoch) everywhere. Silence is rebuilt once, then alerted as "suspected deaf"; a stuck
// connect and a stalled history sync are reported; the nightly recycle lands in a random quiet hour.

export interface WatchdogConfig {
  silenceMinMs: number;      // default 15 * 60_000
  silenceFactor: number;     // default 3 (x the usual daytime gap)
  deafAfterMs: number;       // default 30 * 60_000 (after the rebuild, still silent -> suspected deaf)
  stuckConnectingMs: number; // default 2 * 60_000
  historyStallMs: number;    // default 120_000
}

export type WatchdogAction = { kind: 'rebuild'; reason: 'silent' | 'stuck_connecting' } | { kind: 'alert_deaf' };

export interface WatchdogHealth {
  state: 'connecting' | 'open' | 'close';
  caughtUp: boolean;
  lastInboundAt: number | null;
  historyStalled: boolean;
  suspectedDeaf: boolean;
  rebuilds: number;
}

const DEFAULTS: WatchdogConfig = {
  silenceMinMs: 15 * 60_000,
  silenceFactor: 3,
  deafAfterMs: 30 * 60_000,
  stuckConnectingMs: 2 * 60_000,
  historyStallMs: 120_000,
};

export class Watchdog {
  private readonly cfg: WatchdogConfig;
  private state: WatchdogHealth['state'] = 'close';
  private caughtUp = false;
  private lastInboundAt: number | null = null;
  private firstCaughtUpAt: number | null = null;
  private usualGapMs: number | null = null;
  // One-shot flags for the current silence episode, cleared only by onInbound.
  private silentRebuilt = false;
  private deafAlerted = false;
  private suspectedDeaf = false;
  // Stuck-connect episode.
  private connectingSince: number | null = null;
  private connectingRebuilt = false;
  // History sync: when the last done=false progress arrived (null once done).
  private historyStalledSince: number | null = null;
  private rebuilds = 0;

  constructor(cfg?: Partial<WatchdogConfig>) {
    this.cfg = { ...DEFAULTS, ...cfg };
  }

  onState(state: 'connecting' | 'open' | 'close', now: number): void {
    this.state = state;
    if (state === 'open' || state === 'connecting') this.caughtUp = false;
    // Track the connecting episode so a rebuild fires once per episode. A repeated 'connecting' (after a
    // rebuild the socket went back to connecting) starts a fresh episode.
    if (state === 'connecting') {
      this.connectingSince = now;
      this.connectingRebuilt = false;
    } else {
      this.connectingSince = null;
      this.connectingRebuilt = false;
    }
  }

  onCaughtUp(now: number): void {
    this.caughtUp = true;
    // The silence clock starts at the first catch-up: before that we cannot tell "quiet" from "broken".
    if (this.firstCaughtUpAt === null) this.firstCaughtUpAt = now;
  }

  onInbound(now: number): void {
    this.lastInboundAt = now;
    this.silentRebuilt = false;
    this.deafAlerted = false;
    this.suspectedDeaf = false;
  }

  onHistoryProgress(now: number, done: boolean): void {
    this.historyStalledSince = done ? null : now;
  }

  setUsualGapMs(ms: number | null): void {
    this.usualGapMs = ms;
  }

  tick(now: number): WatchdogAction[] {
    const out: WatchdogAction[] = [];

    if (this.state === 'connecting' && this.connectingSince !== null
      && now - this.connectingSince > this.cfg.stuckConnectingMs && !this.connectingRebuilt) {
      this.connectingRebuilt = true;
      out.push({ kind: 'rebuild', reason: 'stuck_connecting' });
      this.rebuilds += 1;
    }

    if (this.state === 'open' && this.caughtUp) {
      const since = this.lastInboundAt ?? this.firstCaughtUpAt;
      if (since !== null) {
        const threshold = Math.max(this.cfg.silenceMinMs,
          this.usualGapMs === null ? 0 : this.cfg.silenceFactor * this.usualGapMs);
        const silentFor = now - since;
        if (silentFor > threshold && !this.silentRebuilt) {
          this.silentRebuilt = true;
          out.push({ kind: 'rebuild', reason: 'silent' });
          this.rebuilds += 1;
        }
        if (silentFor > threshold + this.cfg.deafAfterMs && !this.deafAlerted) {
          this.deafAlerted = true;
          this.suspectedDeaf = true;
          out.push({ kind: 'alert_deaf' });
        }
      }
    }

    return out;
  }

  health(now: number): WatchdogHealth {
    return {
      state: this.state,
      caughtUp: this.caughtUp,
      lastInboundAt: this.lastInboundAt,
      historyStalled: this.historyStalledSince !== null && now - this.historyStalledSince > this.cfg.historyStallMs,
      suspectedDeaf: this.suspectedDeaf,
      rebuilds: this.rebuilds,
    };
  }
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DUBAI_OFFSET = 4 * HOUR; // UTC+4, no daylight saving

/**
 * A random moment inside the next nightly window (plan 4.3 daily recycle), strictly after now + 1 hour:
 * today's window start (Dubai date of now) plus a random offset; if that is too soon, tomorrow's window.
 */
export function nextRecycleAt(
  now: number,
  rand: () => number,
  opts?: { startHourDubai?: number; windowHours?: number },
): number {
  const startHour = opts?.startHourDubai ?? 2;
  const windowHours = opts?.windowHours ?? 3;
  // Dubai-local midnight of `now`, as an epoch ms value.
  const local = now + DUBAI_OFFSET;
  const midnight = Math.floor(local / DAY) * DAY - DUBAI_OFFSET;
  // Whole-minute offset inside the window (rand 0 -> window start, rand ~1 -> window end).
  const minutes = Math.min(windowHours * 60, Math.floor(rand() * windowHours * 60));
  const tonight = midnight + startHour * HOUR + minutes * MIN;
  return tonight > now + HOUR ? tonight : tonight + DAY;
}
