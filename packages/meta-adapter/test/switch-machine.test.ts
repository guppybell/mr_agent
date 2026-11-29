// Lead-written contract for src/switch-machine.ts: the Web -> official switch (plan 5.3), pure logic.
// Rule R11: a number has exactly one sending channel at a time, or none while switching.
//
// export function initialSnapshot(): SwitchSnapshot
//   { state:'web_linked', sendChannel:'web', every id/time null, every boolean false, lastRemovalReason:null }
// export function channelFor(state: SwitchState): SendChannel
//   web_linked, web_relink_needed -> 'web'; unlink_pending, coexist_onboarded -> 'none'; api_active, observer_relinked -> 'cloud'
// export function maySend(s: SwitchSnapshot, channel: 'web' | 'cloud'): boolean   // s.sendChannel === channel
// export function transition(s: SwitchSnapshot, e: SwitchEvent, nowMs: number): SwitchResult
//   Never mutates s. On error returns { ok:false, snapshot: s (unchanged), error }. After every ok transition
//   snapshot.sendChannel === channelFor(snapshot.state). Effects are returned in the order listed here.
//   "no-op" = { ok:true, same values, effects: [] }.
//   REMOVAL events = account_update with event 'PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED' or 'ACCOUNT_DELETED'.
//
//   web_linked:
//     start_signup{checklistAccepted:true} -> unlink_pending, signupStartedAtMs=now, webUnlinked=false; [hold_sends, expect_web_close]
//     start_signup{checklistAccepted:false} -> error 'checklist_not_accepted'
//     web_closed, account_update, tick -> no-op
//     anything else -> error `invalid_event:${e.type}:web_linked`
//   unlink_pending:
//     web_closed -> webUnlinked=true; [] (expected close: no alarm)
//     signup_cancelled -> if webUnlinked: web_relink_needed; [discard_web_creds, start_fresh_web_link, resume_sends]
//                         else web_linked; [resume_sends]. Either way signupStartedAtMs=null, webUnlinked=false.
//     signup_finished{wabaId, phoneNumberId} -> coexist_onboarded, set both ids, onboardedAtMs=now;
//                         [request_contacts_sync, verify_number]
//     account_update, tick -> no-op;  anything else -> error `invalid_event:${type}:unlink_pending`
//   coexist_onboarded:
//     contacts_sync_requested{requestId} -> error 'contacts_sync_already_requested' if contactsRequestId set;
//                         else set it; [request_history_sync]
//     history_sync_requested{requestId} -> error 'contacts_sync_first' if no contactsRequestId;
//                         error 'history_sync_already_requested' if historyRequestId set; else set it; []
//     history_declined -> historyDeclined=true; [warn_history_declined]
//     verified{isOnBizApp, platformType} -> verified = isOnBizApp && platformType === 'CLOUD_API'; []
//     After each of the four events above: if verified && contactsRequestId && historyRequestId ->
//       state api_active (sendChannel cloud) and append 'resume_sends'.
//     tick -> if !syncDeadlineMissed && (!contactsRequestId || !historyRequestId) && now - onboardedAtMs >= SYNC_WINDOW_MS:
//               syncDeadlineMissed=true; [alert_sync_deadline_missed]; else no-op
//     web_closed -> webUnlinked=true; []
//     REMOVAL -> rollback (below);  other account_update -> [banner_account_update]
//     anything else -> error
//   api_active:
//     observer_linked{allowed:false} -> error 'observer_not_allowed'; {allowed:true} -> observer_relinked; [web_read_only]
//     history_declined -> historyDeclined=true; [warn_history_declined]
//     REMOVAL -> rollback;  other account_update -> [banner_account_update]
//     web_closed, verified, tick -> no-op;  anything else -> error
//   observer_relinked:
//     observer_unlinked -> api_active; [stop_web_observer]
//     history_declined -> as api_active
//     REMOVAL -> rollback with 'stop_web_observer' as its FIRST effect;  other account_update -> [banner_account_update]
//     web_closed, verified, tick -> no-op;  anything else -> error
//   web_relink_needed:
//     fresh_web_linked -> web_linked, lastRemovalReason=null; [web_send_enabled, resume_sends]
//     web_closed, account_update, tick -> no-op;  anything else -> error
//   rollback: -> web_relink_needed with lastRemovalReason = e.reason ?? e.event; wabaId, phoneNumberId,
//     signupStartedAtMs, onboardedAtMs, contactsRequestId, historyRequestId = null; verified, historyDeclined,
//     syncDeadlineMissed, webUnlinked = false; effects [banner_account_update, discard_web_creds, start_fresh_web_link, resume_sends]
//     (never reuse the logged-out Web login: plan 5.3 "the way back").
import { describe, it, expect } from 'vitest';
import { initialSnapshot, transition, channelFor, maySend } from '../src/switch-machine';
import { SYNC_WINDOW_MS, type SwitchEvent, type SwitchSnapshot, type SwitchResult, type SwitchState } from '../src/types';

const T0 = 1_764_400_000_000;
function run(s: SwitchSnapshot, events: SwitchEvent[], now = T0): SwitchSnapshot {
  for (const e of events) {
    const r = transition(s, e, now);
    if (!r.ok) throw new Error(r.error);
    s = r.snapshot;
  }
  return s;
}
const ok = (r: SwitchResult) => { if (!r.ok) throw new Error(r.error); return r; };
const toOnboarded = [
  { type: 'start_signup', checklistAccepted: true },
  { type: 'web_closed', code: 401 },
  { type: 'signup_finished', wabaId: 'WABA1', phoneNumberId: 'PNID1' },
] as SwitchEvent[];
const toActive = [...toOnboarded,
  { type: 'contacts_sync_requested', requestId: 'REQ_C' },
  { type: 'history_sync_requested', requestId: 'REQ_H' },
  { type: 'verified', isOnBizApp: true, platformType: 'CLOUD_API' },
] as SwitchEvent[];

describe('initial state and helpers', () => {
  it('starts in web mode', () => {
    expect(initialSnapshot()).toEqual({
      state: 'web_linked', sendChannel: 'web', wabaId: null, phoneNumberId: null, signupStartedAtMs: null, onboardedAtMs: null,
      contactsRequestId: null, historyRequestId: null, historyDeclined: false, verified: false, syncDeadlineMissed: false,
      webUnlinked: false, lastRemovalReason: null,
    });
  });
  it('channelFor and maySend', () => {
    const m: Record<SwitchState, string> = { web_linked: 'web', web_relink_needed: 'web', unlink_pending: 'none', coexist_onboarded: 'none', api_active: 'cloud', observer_relinked: 'cloud' };
    for (const [st, ch] of Object.entries(m)) expect(channelFor(st as SwitchState)).toBe(ch);
    const s = initialSnapshot();
    expect(maySend(s, 'web')).toBe(true);
    expect(maySend(s, 'cloud')).toBe(false);
  });
});

describe('the forward path', () => {
  it('start_signup needs the checklist and holds sends', () => {
    const s = initialSnapshot();
    expect(transition(s, { type: 'start_signup', checklistAccepted: false }, T0)).toEqual({ ok: false, snapshot: s, error: 'checklist_not_accepted' });
    const r = ok(transition(s, { type: 'start_signup', checklistAccepted: true }, T0));
    expect(r.snapshot).toMatchObject({ state: 'unlink_pending', sendChannel: 'none', signupStartedAtMs: T0 });
    expect(r.effects).toEqual(['hold_sends', 'expect_web_close']);
  });
  it('the web close during signup is expected: no alarm, remembered', () => {
    const s = run(initialSnapshot(), [{ type: 'start_signup', checklistAccepted: true }]);
    const r = ok(transition(s, { type: 'web_closed', code: 403 }, T0));
    expect(r.effects).toEqual([]);
    expect(r.snapshot).toMatchObject({ state: 'unlink_pending', webUnlinked: true });
  });
  it('signup finished asks for contacts sync and verification', () => {
    const s = run(initialSnapshot(), toOnboarded.slice(0, 2));
    const r = ok(transition(s, toOnboarded[2], T0 + 5));
    expect(r.snapshot).toMatchObject({ state: 'coexist_onboarded', sendChannel: 'none', wabaId: 'WABA1', phoneNumberId: 'PNID1', onboardedAtMs: T0 + 5 });
    expect(r.effects).toEqual(['request_contacts_sync', 'verify_number']);
  });
  it('contacts first, then history, each once', () => {
    const s = run(initialSnapshot(), toOnboarded);
    expect(transition(s, { type: 'history_sync_requested', requestId: 'H' }, T0)).toMatchObject({ ok: false, error: 'contacts_sync_first' });
    const r1 = ok(transition(s, { type: 'contacts_sync_requested', requestId: 'C' }, T0));
    expect(r1.effects).toEqual(['request_history_sync']);
    expect(transition(r1.snapshot, { type: 'contacts_sync_requested', requestId: 'C2' }, T0)).toMatchObject({ ok: false, error: 'contacts_sync_already_requested' });
    const r2 = ok(transition(r1.snapshot, { type: 'history_sync_requested', requestId: 'H' }, T0));
    expect(r2.effects).toEqual([]);
    expect(r2.snapshot).toMatchObject({ contactsRequestId: 'C', historyRequestId: 'H', state: 'coexist_onboarded' });
    expect(transition(r2.snapshot, { type: 'history_sync_requested', requestId: 'H2' }, T0)).toMatchObject({ ok: false, error: 'history_sync_already_requested' });
  });
  it('goes active only when verified AND both syncs requested', () => {
    let s = run(initialSnapshot(), toOnboarded);
    const v = ok(transition(s, { type: 'verified', isOnBizApp: true, platformType: 'CLOUD_API' }, T0));
    expect(v.snapshot).toMatchObject({ verified: true, state: 'coexist_onboarded' });
    s = run(v.snapshot, [{ type: 'contacts_sync_requested', requestId: 'C' }]);
    const r = ok(transition(s, { type: 'history_sync_requested', requestId: 'H' }, T0));
    expect(r.snapshot).toMatchObject({ state: 'api_active', sendChannel: 'cloud' });
    expect(r.effects).toEqual(['resume_sends']);
  });
  it('verification must say is_on_biz_app and CLOUD_API', () => {
    let s = run(initialSnapshot(), [...toOnboarded, { type: 'contacts_sync_requested', requestId: 'C' }, { type: 'history_sync_requested', requestId: 'H' }]);
    for (const bad of [{ isOnBizApp: false, platformType: 'CLOUD_API' }, { isOnBizApp: true, platformType: 'ON_PREMISE' }, { isOnBizApp: true, platformType: null }]) {
      const r = ok(transition(s, { type: 'verified', ...bad }, T0));
      expect(r.snapshot).toMatchObject({ state: 'coexist_onboarded', verified: false, sendChannel: 'none' });
    }
    const r = ok(transition(s, { type: 'verified', isOnBizApp: true, platformType: 'CLOUD_API' }, T0));
    expect(r.effects).toEqual(['resume_sends']);
  });
  it('history declined warns but does not block going active', () => {
    let s = run(initialSnapshot(), [...toOnboarded, { type: 'contacts_sync_requested', requestId: 'C' }, { type: 'history_sync_requested', requestId: 'H' }]);
    const d = ok(transition(s, { type: 'history_declined' }, T0));
    expect(d.effects).toEqual(['warn_history_declined']);
    expect(d.snapshot.historyDeclined).toBe(true);
    const a = ok(transition(d.snapshot, { type: 'verified', isOnBizApp: true, platformType: 'CLOUD_API' }, T0));
    expect(a.snapshot.state).toBe('api_active');
    const late = ok(transition(run(initialSnapshot(), toActive), { type: 'history_declined' }, T0));
    expect(late.effects).toEqual(['warn_history_declined']);
    expect(late.snapshot.state).toBe('api_active');
  });
  it('alerts once when the 24-hour sync window passes', () => {
    const s = run(initialSnapshot(), [...toOnboarded, { type: 'contacts_sync_requested', requestId: 'C' }]);
    expect(ok(transition(s, { type: 'tick' }, T0 + SYNC_WINDOW_MS - 1)).effects).toEqual([]);
    const r = ok(transition(s, { type: 'tick' }, T0 + SYNC_WINDOW_MS));
    expect(r.effects).toEqual(['alert_sync_deadline_missed']);
    expect(r.snapshot.syncDeadlineMissed).toBe(true);
    expect(ok(transition(r.snapshot, { type: 'tick' }, T0 + 2 * SYNC_WINDOW_MS)).effects).toEqual([]);
    const done = run(initialSnapshot(), [...toOnboarded, { type: 'contacts_sync_requested', requestId: 'C' }, { type: 'history_sync_requested', requestId: 'H' }]);
    expect(ok(transition(done, { type: 'tick' }, T0 + 2 * SYNC_WINDOW_MS)).effects).toEqual([]);
  });
});

describe('cancel and the way back', () => {
  it('cancel before the web close returns to web mode', () => {
    const s = run(initialSnapshot(), [{ type: 'start_signup', checklistAccepted: true }]);
    const r = ok(transition(s, { type: 'signup_cancelled' }, T0));
    expect(r.snapshot).toEqual(initialSnapshot());
    expect(r.effects).toEqual(['resume_sends']);
  });
  it('cancel after the web close needs a fresh link', () => {
    const s = run(initialSnapshot(), toOnboarded.slice(0, 2));
    const r = ok(transition(s, { type: 'signup_cancelled' }, T0));
    expect(r.snapshot).toMatchObject({ state: 'web_relink_needed', sendChannel: 'web', webUnlinked: false, signupStartedAtMs: null });
    expect(r.effects).toEqual(['discard_web_creds', 'start_fresh_web_link', 'resume_sends']);
  });
  it('PARTNER_REMOVED from api_active rolls back to web with a fresh link', () => {
    const s = run(initialSnapshot(), toActive);
    const r = ok(transition(s, { type: 'account_update', event: 'PARTNER_REMOVED', reason: 'PRIMARY_INACTIVITY' }, T0));
    expect(r.snapshot).toEqual({ ...initialSnapshot(), state: 'web_relink_needed', lastRemovalReason: 'PRIMARY_INACTIVITY' });
    expect(r.effects).toEqual(['banner_account_update', 'discard_web_creds', 'start_fresh_web_link', 'resume_sends']);
    const back = ok(transition(r.snapshot, { type: 'fresh_web_linked' }, T0));
    expect(back.snapshot).toEqual(initialSnapshot());
    expect(back.effects).toEqual(['web_send_enabled', 'resume_sends']);
  });
  it('ACCOUNT_OFFBOARDED without a reason uses the event name', () => {
    const s = run(initialSnapshot(), toOnboarded);
    const r = ok(transition(s, { type: 'account_update', event: 'ACCOUNT_OFFBOARDED', reason: null }, T0));
    expect(r.snapshot).toMatchObject({ state: 'web_relink_needed', lastRemovalReason: 'ACCOUNT_OFFBOARDED', wabaId: null });
  });
  it('other account updates only show a banner', () => {
    const s = run(initialSnapshot(), toActive);
    const r = ok(transition(s, { type: 'account_update', event: 'ACCOUNT_RECONNECTED', reason: null }, T0));
    expect(r.effects).toEqual(['banner_account_update']);
    expect(r.snapshot).toEqual(s);
  });
});

describe('observer mode', () => {
  it('needs explicit permission and keeps cloud as the only sender', () => {
    const s = run(initialSnapshot(), toActive);
    expect(transition(s, { type: 'observer_linked', allowed: false }, T0)).toMatchObject({ ok: false, error: 'observer_not_allowed' });
    const r = ok(transition(s, { type: 'observer_linked', allowed: true }, T0));
    expect(r.snapshot).toMatchObject({ state: 'observer_relinked', sendChannel: 'cloud' });
    expect(r.effects).toEqual(['web_read_only']);
    expect(maySend(r.snapshot, 'web')).toBe(false);
    const u = ok(transition(r.snapshot, { type: 'observer_unlinked' }, T0));
    expect(u.snapshot.state).toBe('api_active');
    expect(u.effects).toEqual(['stop_web_observer']);
  });
  it('removal from observer mode stops the observer first', () => {
    const s = run(initialSnapshot(), [...toActive, { type: 'observer_linked', allowed: true }]);
    const r = ok(transition(s, { type: 'account_update', event: 'PARTNER_REMOVED', reason: null }, T0));
    expect(r.effects).toEqual(['stop_web_observer', 'banner_account_update', 'discard_web_creds', 'start_fresh_web_link', 'resume_sends']);
    expect(r.snapshot.lastRemovalReason).toBe('PARTNER_REMOVED');
  });
});

describe('invalid events and invariants', () => {
  it('rejects events that make no sense, without changing state', () => {
    const s0 = initialSnapshot();
    expect(transition(s0, { type: 'signup_finished', wabaId: 'W', phoneNumberId: 'P' }, T0)).toEqual({ ok: false, snapshot: s0, error: 'invalid_event:signup_finished:web_linked' });
    const p = run(s0, [{ type: 'start_signup', checklistAccepted: true }]);
    expect(transition(p, { type: 'start_signup', checklistAccepted: true }, T0)).toMatchObject({ ok: false, error: 'invalid_event:start_signup:unlink_pending' });
    const a = run(s0, toActive);
    expect(transition(a, { type: 'start_signup', checklistAccepted: true }, T0)).toMatchObject({ ok: false });
    expect(transition(a, { type: 'fresh_web_linked' }, T0)).toMatchObject({ ok: false });
    const w = ok(transition(a, { type: 'account_update', event: 'PARTNER_REMOVED', reason: null }, T0)).snapshot;
    expect(transition(w, { type: 'start_signup', checklistAccepted: true }, T0)).toMatchObject({ ok: false, error: 'invalid_event:start_signup:web_relink_needed' });
  });
  it('never mutates its input', () => {
    const s = run(initialSnapshot(), toOnboarded);
    const copy = structuredClone(s);
    transition(s, { type: 'contacts_sync_requested', requestId: 'C' }, T0);
    transition(s, { type: 'account_update', event: 'PARTNER_REMOVED', reason: null }, T0);
    expect(s).toEqual(copy);
  });
  it('random walks: exactly one sender (or none while switching), never both', () => {
    const pool: SwitchEvent[] = [
      { type: 'start_signup', checklistAccepted: true }, { type: 'start_signup', checklistAccepted: false }, { type: 'signup_cancelled' },
      { type: 'web_closed', code: 401 }, { type: 'signup_finished', wabaId: 'W', phoneNumberId: 'P' },
      { type: 'contacts_sync_requested', requestId: 'C' }, { type: 'history_sync_requested', requestId: 'H' }, { type: 'history_declined' },
      { type: 'verified', isOnBizApp: true, platformType: 'CLOUD_API' }, { type: 'verified', isOnBizApp: false, platformType: null },
      { type: 'account_update', event: 'PARTNER_REMOVED', reason: 'COMPANION_INACTIVITY' }, { type: 'account_update', event: 'ACCOUNT_RECONNECTED', reason: null },
      { type: 'observer_linked', allowed: true }, { type: 'observer_linked', allowed: false }, { type: 'observer_unlinked' },
      { type: 'fresh_web_linked' }, { type: 'tick' },
    ];
    let seed = 42;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const seen = new Set<string>();
    for (let walk = 0; walk < 300; walk++) {
      let s = initialSnapshot();
      let now = T0;
      for (let step = 0; step < 40; step++) {
        now += Math.floor(rnd() * 3 * 60 * 60 * 1000);
        const r = transition(s, pool[Math.floor(rnd() * pool.length)], now);
        if (!r.ok) { expect(r.snapshot).toBe(s); continue; }
        s = r.snapshot;
        seen.add(s.state);
        expect(s.sendChannel).toBe(channelFor(s.state));
        expect(maySend(s, 'web') && maySend(s, 'cloud')).toBe(false);
        if (s.state === 'api_active' || s.state === 'observer_relinked') {
          expect(s.contactsRequestId && s.historyRequestId && s.verified).toBeTruthy();
        }
      }
    }
    expect(seen.size).toBe(6);
  });
});
