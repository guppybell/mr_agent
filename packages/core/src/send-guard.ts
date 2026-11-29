// Send guard: limits, warm-up, quiet hours and pacing (plan sections 4.10 and 4.13).
// Pure logic: no I/O, no clock access — the caller passes `now`.

export type Restriction = 'none' | 'timelock' | 'first_warning' | 'second_warning' | 'capped' | 'restricted';

export interface SendGuardInput {
  /** Real instant (UTC inside the Date). */
  now: Date;
  mode: 'approve' | 'autopilot';
  chat: { kind: 'dm' | 'group'; lastInboundAt: Date | null; adminsOnly?: boolean; agentIsAdmin?: boolean };
  session: { state: string; restriction: Restriction; daysSinceLink: number; killSwitch: 'off' | 'approve_only' | 'view_only' };
  /** Sends through Mr. Agent from this number. */
  counts: { lastHour: number; today: number; toContactLastHour: number };
  /** Last send from this number (any chat). */
  lastSendAt: Date | null;
  /** Last send to this chat. */
  lastSendToContactAt: Date | null;
  /** The number's own normal pattern; null = unknown. */
  baseline: { perHour: number; perDay: number } | null;
  /** Agent allowed sends outside 08:00-22:00 Dubai time. */
  nightAllowed: boolean;
}

export interface GuardResult {
  ok: boolean;
  reasons: string[];
  waitMs: number;
}

const DAY_MS = 24 * 3600_000;
const HOUR_MS = 3600_000;
const DUBAI_OFFSET_MS = 4 * HOUR_MS; // UTC+4, no daylight saving
const SPACING_ANY_MS = 20_000; // at least 20 s between any two sends
const SPACING_CONTACT_MS = 30_000; // at least 30 s to the same contact
const CONTACT_HOURLY_MAX = 4;
const QUIET_START_HOUR = 22;
const QUIET_END_HOUR = 8;

/** 0-23 hour in Dubai (UTC+4). */
export function dubaiHour(d: Date): number {
  return new Date(d.getTime() + DUBAI_OFFSET_MS).getUTCHours();
}

function inQuietHours(d: Date): boolean {
  const h = dubaiHour(d);
  return h >= QUIET_START_HOUR || h < QUIET_END_HOUR;
}

/** Milliseconds until the next 08:00 Dubai time strictly after `now`. */
function msUntilDubai0800(now: Date): number {
  const dubai = new Date(now.getTime() + DUBAI_OFFSET_MS);
  const next = new Date(Date.UTC(
    dubai.getUTCFullYear(), dubai.getUTCMonth(), dubai.getUTCDate(), QUIET_END_HOUR, 0, 0, 0,
  ));
  if (next.getTime() <= dubai.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - dubai.getTime();
}

function clampMin(v: number, min: number): number {
  return Math.max(1, Math.min(v, min));
}

/** Limits derived from the number's own pattern, under the hard ceilings. */
export function limitsFor(i: SendGuardInput): { hourLimit: number; dayLimit: number } {
  const b = i.baseline;
  let hourLimit = Math.min(25, b ? clampMin(Math.ceil(b.perHour), 25) : 25);
  let dayLimit = Math.min(200, b ? clampMin(Math.ceil(b.perDay), 200) : 200);
  // Warm-up: days 7-13 after linking allow at most 20 sends a day.
  if (i.session.daysSinceLink >= 7 && i.session.daysSinceLink < 14) dayLimit = Math.min(dayLimit, 20);
  // First warning halves both limits (approve mode only reaches this point).
  if (i.session.restriction === 'first_warning') {
    hourLimit = Math.max(1, Math.floor(hourLimit / 2));
    dayLimit = Math.max(1, Math.floor(dayLimit / 2));
  }
  return { hourLimit, dayLimit };
}

export function checkSendGuard(i: SendGuardInput): GuardResult {
  const reasons: string[] = [];
  const now = i.now.getTime();
  const { hourLimit, dayLimit } = limitsFor(i);

  if (i.session.state !== 'connected') reasons.push('session_not_connected');
  if (i.session.killSwitch === 'view_only' || (i.session.killSwitch === 'approve_only' && i.mode === 'autopilot')) {
    reasons.push('kill_switch');
  }
  if (['timelock', 'second_warning', 'capped', 'restricted'].includes(i.session.restriction)) reasons.push('restricted');
  if (i.mode === 'autopilot' && i.session.restriction === 'first_warning') reasons.push('autopilot_blocked');
  if (i.chat.lastInboundAt === null || now - i.chat.lastInboundAt.getTime() > 30 * DAY_MS) reasons.push('no_recent_inbound');
  if (i.chat.kind === 'group' && i.chat.adminsOnly === true && i.chat.agentIsAdmin !== true) reasons.push('admins_only');
  if (i.session.daysSinceLink < 7) reasons.push('warmup');
  if (i.counts.today >= dayLimit) reasons.push('daily_limit');
  if (i.counts.lastHour >= hourLimit) reasons.push('hourly_limit');
  if (i.counts.toContactLastHour >= CONTACT_HOURLY_MAX) reasons.push('contact_limit');
  if (!i.nightAllowed && inQuietHours(i.now)) reasons.push('quiet_hours');

  if (reasons.length > 0) {
    const onlyQuiet = reasons.length === 1 && reasons[0] === 'quiet_hours';
    return { ok: false, reasons, waitMs: onlyQuiet ? msUntilDubai0800(i.now) : 0 };
  }

  // Pacing: wait until both spacing gaps are satisfied.
  let waitMs = 0;
  if (i.lastSendAt) waitMs = Math.max(waitMs, SPACING_ANY_MS - (now - i.lastSendAt.getTime()));
  if (i.lastSendToContactAt) waitMs = Math.max(waitMs, SPACING_CONTACT_MS - (now - i.lastSendToContactAt.getTime()));
  return { ok: true, reasons, waitMs: Math.max(0, waitMs) };
}

/** Autopilot reply delay: 60 s + rand() * 180 s -> 1-4 minutes. */
export function autopilotDelayMs(rand: () => number = Math.random): number {
  return 60_000 + Math.floor(rand() * 180_000);
}

/** Typing duration: 2 s per 100 characters, clamped to [2 000, 20 000] ms. */
export function typingMs(chars: number): number {
  const ms = Math.round((chars / 100) * 2_000);
  return Math.min(20_000, Math.max(2_000, ms));
}
