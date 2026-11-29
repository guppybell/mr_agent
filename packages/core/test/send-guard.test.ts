// Contract: packages/core/src/send-guard.ts  (plan sections 4.10 and 4.13)
//
// export type Restriction = 'none' | 'timelock' | 'first_warning' | 'second_warning' | 'capped' | 'restricted';
// export interface SendGuardInput {
//   now: Date;                                   // real instant (UTC inside the Date)
//   mode: 'approve' | 'autopilot';
//   chat: { kind: 'dm' | 'group'; lastInboundAt: Date | null; adminsOnly?: boolean; agentIsAdmin?: boolean };
//   session: { state: string; restriction: Restriction; daysSinceLink: number; killSwitch: 'off' | 'approve_only' | 'view_only' };
//   counts: { lastHour: number; today: number; toContactLastHour: number };   // sends through Mr. Agent from this number
//   lastSendAt: Date | null;            // last send from this number (any chat)
//   lastSendToContactAt: Date | null;   // last send to this chat
//   baseline: { perHour: number; perDay: number } | null;  // the number's own normal pattern, null = unknown
//   nightAllowed: boolean;              // agent allowed sends outside 08:00-22:00 Dubai time
// }
// export interface GuardResult { ok: boolean; reasons: string[]; waitMs: number }
// export function checkSendGuard(i: SendGuardInput): GuardResult
//
// Blocking reasons (ok = false when ANY is present; collect ALL that apply, in this order):
//   'session_not_connected'  session.state !== 'connected'
//   'kill_switch'            killSwitch === 'view_only', or (killSwitch === 'approve_only' and mode === 'autopilot')
//   'restricted'             restriction is 'timelock', 'second_warning', 'capped' or 'restricted'
//   'autopilot_blocked'      mode === 'autopilot' and restriction === 'first_warning'
//   'no_recent_inbound'      chat.lastInboundAt is null or older than 30 days (30*24h) before now
//   'admins_only'            chat.kind === 'group' && adminsOnly && !agentIsAdmin
//   'warmup'                 daysSinceLink < 7
//   'daily_limit'            counts.today >= dayLimit
//   'hourly_limit'           counts.lastHour >= hourLimit
//   'contact_limit'          counts.toContactLastHour >= 4
//   'quiet_hours'            Dubai local time (UTC+4, no daylight saving) is before 08:00 or at/after 22:00, and !nightAllowed
// Limits:
//   hourLimit = min(25, baseline ? max(1, ceil(baseline.perHour)) : 25)
//   dayLimit  = min(200, baseline ? max(1, ceil(baseline.perDay)) : 200); during days 7-13 after linking: min(dayLimit, 20)
//   restriction 'first_warning' (approve mode only reaches here): both limits are halved (Math.floor, minimum 1).
// waitMs:
//   - when ok: the extra wait still needed so that at least 20 000 ms have passed since lastSendAt AND at least
//     30 000 ms since lastSendToContactAt (0 when nothing is needed).
//   - when the ONLY blocking reason is 'quiet_hours': ms until the next 08:00 Dubai time.
//   - otherwise 0.
//
// export function autopilotDelayMs(rand?: () => number): number   // 60 000 + floor(rand() * 180 000)  -> 1-4 minutes
// export function typingMs(chars: number): number                  // 2 000 ms per 100 characters, clamped to [2 000, 20 000], rounded
// export function dubaiHour(d: Date): number                       // 0-23 hour in Dubai
import { describe, it, expect } from 'vitest';
import { checkSendGuard, autopilotDelayMs, typingMs, dubaiHour, type SendGuardInput } from '../src/send-guard';

// 2026-03-10 10:00 Dubai = 06:00 UTC
const NOW = new Date('2026-03-10T06:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

function base(over: Partial<SendGuardInput> = {}): SendGuardInput {
  return {
    now: NOW,
    mode: 'approve',
    chat: { kind: 'dm', lastInboundAt: minutesAgo(5) },
    session: { state: 'connected', restriction: 'none', daysSinceLink: 30, killSwitch: 'off' },
    counts: { lastHour: 0, today: 0, toContactLastHour: 0 },
    lastSendAt: null,
    lastSendToContactAt: null,
    baseline: null,
    nightAllowed: false,
    ...over,
  };
}

describe('checkSendGuard: blocking rules', () => {
  it('passes a normal reply', () => {
    expect(checkSendGuard(base())).toEqual({ ok: true, reasons: [], waitMs: 0 });
  });
  it('blocks when the session is not connected', () => {
    const g = checkSendGuard(base({ session: { state: 'connecting', restriction: 'none', daysSinceLink: 30, killSwitch: 'off' } }));
    expect(g.ok).toBe(false);
    expect(g.reasons).toEqual(['session_not_connected']);
  });
  it('kill switch: view_only blocks everything, approve_only blocks only autopilot', () => {
    const s = (k: 'approve_only' | 'view_only') => ({ state: 'connected', restriction: 'none' as const, daysSinceLink: 30, killSwitch: k });
    expect(checkSendGuard(base({ session: s('view_only') })).reasons).toEqual(['kill_switch']);
    expect(checkSendGuard(base({ session: s('approve_only') })).ok).toBe(true);
    expect(checkSendGuard(base({ session: s('approve_only'), mode: 'autopilot' })).reasons).toEqual(['kill_switch']);
  });
  it('restrictions block all sends; a first warning blocks autopilot and halves approve-mode limits', () => {
    for (const r of ['timelock', 'second_warning', 'capped', 'restricted'] as const) {
      const g = checkSendGuard(base({ session: { state: 'connected', restriction: r, daysSinceLink: 30, killSwitch: 'off' } }));
      expect(g.reasons).toEqual(['restricted']);
    }
    const fw = { state: 'connected', restriction: 'first_warning' as const, daysSinceLink: 30, killSwitch: 'off' as const };
    expect(checkSendGuard(base({ session: fw, mode: 'autopilot' })).reasons).toEqual(['autopilot_blocked']);
    expect(checkSendGuard(base({ session: fw })).ok).toBe(true);
    expect(checkSendGuard(base({ session: fw, counts: { lastHour: 12, today: 0, toContactLastHour: 0 } })).reasons).toEqual(['hourly_limit']);
    expect(checkSendGuard(base({ session: fw, counts: { lastHour: 11, today: 0, toContactLastHour: 0 } })).ok).toBe(true);
  });
  it('reply-only: needs an inbound message in the last 30 days', () => {
    expect(checkSendGuard(base({ chat: { kind: 'dm', lastInboundAt: null } })).reasons).toEqual(['no_recent_inbound']);
    expect(checkSendGuard(base({ chat: { kind: 'dm', lastInboundAt: daysAgo(30.01) } })).reasons).toEqual(['no_recent_inbound']);
    expect(checkSendGuard(base({ chat: { kind: 'dm', lastInboundAt: daysAgo(29.9) } })).ok).toBe(true);
  });
  it('admins-only groups block non-admins', () => {
    expect(checkSendGuard(base({ chat: { kind: 'group', lastInboundAt: minutesAgo(1), adminsOnly: true, agentIsAdmin: false } })).reasons).toEqual(['admins_only']);
    expect(checkSendGuard(base({ chat: { kind: 'group', lastInboundAt: minutesAgo(1), adminsOnly: true, agentIsAdmin: true } })).ok).toBe(true);
  });
  it('warm-up: no sends in the first week, at most 20 a day in the second', () => {
    const s = (d: number) => ({ state: 'connected', restriction: 'none' as const, daysSinceLink: d, killSwitch: 'off' as const });
    expect(checkSendGuard(base({ session: s(0) })).reasons).toEqual(['warmup']);
    expect(checkSendGuard(base({ session: s(6) })).reasons).toEqual(['warmup']);
    expect(checkSendGuard(base({ session: s(7), counts: { lastHour: 0, today: 19, toContactLastHour: 0 } })).ok).toBe(true);
    expect(checkSendGuard(base({ session: s(13), counts: { lastHour: 0, today: 20, toContactLastHour: 0 } })).reasons).toEqual(['daily_limit']);
    expect(checkSendGuard(base({ session: s(14), counts: { lastHour: 0, today: 20, toContactLastHour: 0 } })).ok).toBe(true);
  });
  it('limits follow the number\'s own pattern, under the hard ceilings', () => {
    const c = (h: number, d: number) => ({ lastHour: h, today: d, toContactLastHour: 0 });
    expect(checkSendGuard(base({ counts: c(25, 0) })).reasons).toEqual(['hourly_limit']);
    expect(checkSendGuard(base({ counts: c(24, 199) })).ok).toBe(true);
    expect(checkSendGuard(base({ counts: c(0, 200) })).reasons).toEqual(['daily_limit']);
    const b = { perHour: 3.2, perDay: 40 };
    expect(checkSendGuard(base({ baseline: b, counts: c(3, 0) })).ok).toBe(true);
    expect(checkSendGuard(base({ baseline: b, counts: c(4, 0) })).reasons).toEqual(['hourly_limit']);
    expect(checkSendGuard(base({ baseline: b, counts: c(0, 40) })).reasons).toEqual(['daily_limit']);
    expect(checkSendGuard(base({ baseline: { perHour: 90, perDay: 900 }, counts: c(25, 0) })).reasons).toEqual(['hourly_limit']);
    expect(checkSendGuard(base({ baseline: { perHour: 0, perDay: 0 }, counts: c(0, 0) })).ok).toBe(true);
    expect(checkSendGuard(base({ baseline: { perHour: 0, perDay: 0 }, counts: c(1, 0) })).reasons).toEqual(['hourly_limit']);
  });
  it('at most 4 messages per hour to one contact', () => {
    expect(checkSendGuard(base({ counts: { lastHour: 4, today: 4, toContactLastHour: 4 } })).reasons).toEqual(['contact_limit']);
    expect(checkSendGuard(base({ counts: { lastHour: 3, today: 3, toContactLastHour: 3 } })).ok).toBe(true);
  });
  it('collects every reason that applies, in the documented order', () => {
    const g = checkSendGuard(base({
      now: new Date('2026-03-10T19:30:00Z'), // 23:30 Dubai
      mode: 'autopilot',
      session: { state: 'closed', restriction: 'first_warning', daysSinceLink: 2, killSwitch: 'approve_only' },
      chat: { kind: 'group', lastInboundAt: null, adminsOnly: true },
      counts: { lastHour: 30, today: 300, toContactLastHour: 9 },
    }));
    expect(g.ok).toBe(false);
    expect(g.reasons).toEqual(['session_not_connected', 'kill_switch', 'autopilot_blocked', 'no_recent_inbound', 'admins_only', 'warmup', 'daily_limit', 'hourly_limit', 'contact_limit', 'quiet_hours']);
    expect(g.waitMs).toBe(0);
  });
});

describe('checkSendGuard: timing', () => {
  it('quiet hours wait until 08:00 Dubai unless night sends are allowed', () => {
    const late = new Date('2026-03-10T18:00:00Z'); // 22:00 Dubai exactly
    const g = checkSendGuard(base({ now: late }));
    expect(g).toEqual({ ok: false, reasons: ['quiet_hours'], waitMs: 10 * 3600_000 });
    const early = new Date('2026-03-10T03:59:00Z'); // 07:59 Dubai
    expect(checkSendGuard(base({ now: early })).waitMs).toBe(60_000);
    expect(checkSendGuard(base({ now: new Date('2026-03-10T04:00:00Z') })).ok).toBe(true); // 08:00
    expect(checkSendGuard(base({ now: late, nightAllowed: true })).ok).toBe(true);
  });
  it('spaces sends: 20 s between any two, 30 s to the same contact', () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms);
    expect(checkSendGuard(base({ lastSendAt: at(5000) })).waitMs).toBe(15000);
    expect(checkSendGuard(base({ lastSendAt: at(25000) })).waitMs).toBe(0);
    expect(checkSendGuard(base({ lastSendAt: at(25000), lastSendToContactAt: at(25000) })).waitMs).toBe(5000);
    expect(checkSendGuard(base({ lastSendAt: at(1000), lastSendToContactAt: at(40000) })).waitMs).toBe(19000);
    const g = checkSendGuard(base({ lastSendAt: at(1000) }));
    expect(g.ok).toBe(true);
  });
});

describe('helpers', () => {
  it('autopilotDelayMs is 1-4 minutes', () => {
    expect(autopilotDelayMs(() => 0)).toBe(60_000);
    expect(autopilotDelayMs(() => 0.5)).toBe(150_000);
    expect(autopilotDelayMs(() => 0.999999)).toBeLessThan(240_000);
    const v = autopilotDelayMs();
    expect(v).toBeGreaterThanOrEqual(60_000);
    expect(v).toBeLessThan(240_000);
  });
  it('typingMs is 2 s per 100 characters, between 2 and 20 s', () => {
    expect(typingMs(0)).toBe(2000);
    expect(typingMs(150)).toBe(3000);
    expect(typingMs(333)).toBe(6660);
    expect(typingMs(5000)).toBe(20000);
  });
  it('dubaiHour is UTC+4 with no daylight saving', () => {
    expect(dubaiHour(new Date('2026-07-01T20:30:00Z'))).toBe(0);
    expect(dubaiHour(new Date('2026-01-01T03:00:00Z'))).toBe(7);
  });
});
