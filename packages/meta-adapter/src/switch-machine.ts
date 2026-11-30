// Web -> official switch, pure logic (plan 5.3, rule R11).
// A number has exactly one sending channel at a time, or none while switching. No I/O, no dates of its own:
// the caller passes nowMs so ticks and the 24-hour sync window stay testable. Errors carry ids/codes only.
import {
  SYNC_WINDOW_MS,
  type SendChannel,
  type SwitchEffect,
  type SwitchEvent,
  type SwitchResult,
  type SwitchSnapshot,
  type SwitchState,
} from './types';

/** Fresh number: Web (Baileys) mode, every id/time null, every flag false. */
export function initialSnapshot(): SwitchSnapshot {
  return {
    state: 'web_linked',
    sendChannel: 'web',
    wabaId: null,
    phoneNumberId: null,
    signupStartedAtMs: null,
    onboardedAtMs: null,
    contactsRequestId: null,
    historyRequestId: null,
    historyDeclined: false,
    verified: false,
    syncDeadlineMissed: false,
    webUnlinked: false,
    lastRemovalReason: null,
  };
}

/** The only channel allowed to send in a state (R11). */
export function channelFor(state: SwitchState): SendChannel {
  switch (state) {
    case 'web_linked':
    case 'web_relink_needed':
      return 'web';
    case 'unlink_pending':
    case 'coexist_onboarded':
      return 'none';
    case 'api_active':
    case 'observer_relinked':
      return 'cloud';
  }
}

/** True when this snapshot may send on `channel`. Never both (R11). */
export function maySend(s: SwitchSnapshot, channel: 'web' | 'cloud'): boolean {
  return s.sendChannel === channel;
}

/** account_update events that mean Meta removed us: back to Web, with a fresh login. */
const REMOVAL_EVENTS = new Set(['PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED', 'ACCOUNT_DELETED']);

const ok = (snapshot: SwitchSnapshot, effects: SwitchEffect[] = []): SwitchResult => ({ ok: true, snapshot, effects });

/** Builds the next snapshot with the channel recomputed from the new state: the invariant after every ok step. */
function next(s: SwitchSnapshot, patch: Partial<SwitchSnapshot>): SwitchSnapshot {
  const merged = { ...s, ...patch };
  return { ...merged, sendChannel: channelFor(merged.state) };
}

function reject(s: SwitchSnapshot, error: string): SwitchResult {
  return { ok: false, snapshot: s, error };
}

const invalid = (s: SwitchSnapshot, e: SwitchEvent): SwitchResult => reject(s, `invalid_event:${e.type}:${s.state}`);

/** The way back (plan 5.3 "the way back"): partner removed, Web creds are dead, never reuse the old login. */
function rollback(s: SwitchSnapshot, reason: string, observer: boolean): SwitchResult {
  const fresh = initialSnapshot();
  const snapshot = next(s, {
    ...fresh,
    state: 'web_relink_needed',
    lastRemovalReason: reason,
  });
  const effects: SwitchEffect[] = observer
    ? ['stop_web_observer', 'banner_account_update', 'discard_web_creds', 'start_fresh_web_link', 'resume_sends']
    : ['banner_account_update', 'discard_web_creds', 'start_fresh_web_link', 'resume_sends'];
  return ok(snapshot, effects);
}

/**
 * Applies one event to a snapshot. Never mutates `s`. Rejected events return the input snapshot unchanged
 * (identity) with an error code; after every accepted event sendChannel === channelFor(state).
 */
export function transition(s: SwitchSnapshot, e: SwitchEvent, nowMs: number): SwitchResult {
  switch (s.state) {
    case 'web_linked':
      switch (e.type) {
        case 'start_signup':
          if (!e.checklistAccepted) return reject(s, 'checklist_not_accepted');
          return ok(next(s, { state: 'unlink_pending', signupStartedAtMs: nowMs }), ['hold_sends', 'expect_web_close']);
        case 'web_closed':
        case 'account_update':
        case 'tick':
          return ok(s);
        default:
          return invalid(s, e);
      }

    case 'unlink_pending':
      switch (e.type) {
        case 'web_closed':
          // The close during Embedded Signup is expected: remember it, raise no alarm.
          return ok(next(s, { webUnlinked: true }));
        case 'signup_cancelled':
          if (s.webUnlinked) {
            return ok(next(s, { state: 'web_relink_needed', signupStartedAtMs: null, webUnlinked: false }),
              ['discard_web_creds', 'start_fresh_web_link', 'resume_sends']);
          }
          return ok(next(s, { state: 'web_linked', signupStartedAtMs: null, webUnlinked: false }), ['resume_sends']);
        case 'signup_finished':
          return ok(next(s, {
            state: 'coexist_onboarded',
            wabaId: e.wabaId,
            phoneNumberId: e.phoneNumberId,
            onboardedAtMs: nowMs,
          }), ['request_contacts_sync', 'verify_number']);
        case 'account_update':
        case 'tick':
          return ok(s);
        default:
          return invalid(s, e);
      }

    case 'coexist_onboarded': {
      const done = (n: SwitchSnapshot, effects: SwitchEffect[]): SwitchResult => {
        if (n.verified && n.contactsRequestId && n.historyRequestId && n.state === 'coexist_onboarded') {
          return ok(next(n, { state: 'api_active' }), [...effects, 'resume_sends']);
        }
        return ok(n, effects);
      };
      switch (e.type) {
        case 'contacts_sync_requested':
          if (s.contactsRequestId) return reject(s, 'contacts_sync_already_requested');
          return done(next(s, { contactsRequestId: e.requestId }), ['request_history_sync']);
        case 'history_sync_requested':
          if (!s.contactsRequestId) return reject(s, 'contacts_sync_first');
          if (s.historyRequestId) return reject(s, 'history_sync_already_requested');
          return done(next(s, { historyRequestId: e.requestId }), []);
        case 'history_declined': {
          // A declined history warns but never blocks going active.
          const r = done(next(s, { historyDeclined: true }), []);
          return r.ok ? { ...r, effects: ['warn_history_declined', ...r.effects] } : r;
        }
        case 'verified': {
          const verified = e.isOnBizApp && e.platformType === 'CLOUD_API';
          return done(next(s, { verified }), []);
        }
        case 'tick':
          // The 24-hour sync window: alert once if a sync was never requested.
          if (!s.syncDeadlineMissed && (!s.contactsRequestId || !s.historyRequestId)
            && s.onboardedAtMs !== null && nowMs - s.onboardedAtMs >= SYNC_WINDOW_MS) {
            return ok(next(s, { syncDeadlineMissed: true }), ['alert_sync_deadline_missed']);
          }
          return ok(s);
        case 'web_closed':
          return ok(next(s, { webUnlinked: true }));
        case 'account_update':
          if (REMOVAL_EVENTS.has(e.event)) return rollback(s, e.reason ?? e.event, false);
          return ok(s, ['banner_account_update']);
        default:
          return invalid(s, e);
      }
    }

    case 'api_active':
      switch (e.type) {
        case 'observer_linked':
          if (!e.allowed) return reject(s, 'observer_not_allowed');
          return ok(next(s, { state: 'observer_relinked' }), ['web_read_only']);
        case 'history_declined':
          return ok(next(s, { historyDeclined: true }), ['warn_history_declined']);
        case 'account_update':
          if (REMOVAL_EVENTS.has(e.event)) return rollback(s, e.reason ?? e.event, false);
          return ok(s, ['banner_account_update']);
        case 'web_closed':
        case 'verified':
        case 'tick':
          return ok(s);
        default:
          return invalid(s, e);
      }

    case 'observer_relinked':
      switch (e.type) {
        case 'observer_unlinked':
          return ok(next(s, { state: 'api_active' }), ['stop_web_observer']);
        case 'history_declined':
          return ok(next(s, { historyDeclined: true }), ['warn_history_declined']);
        case 'account_update':
          if (REMOVAL_EVENTS.has(e.event)) return rollback(s, e.reason ?? e.event, true);
          return ok(s, ['banner_account_update']);
        case 'web_closed':
        case 'verified':
        case 'tick':
          return ok(s);
        default:
          return invalid(s, e);
      }

    case 'web_relink_needed':
      switch (e.type) {
        case 'fresh_web_linked':
          return ok(next(s, { state: 'web_linked', lastRemovalReason: null }), ['web_send_enabled', 'resume_sends']);
        case 'web_closed':
        case 'account_update':
        case 'tick':
          return ok(s);
        default:
          return invalid(s, e);
      }
  }
}
