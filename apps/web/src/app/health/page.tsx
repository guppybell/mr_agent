'use client';
// Health (BUILD-PLAN §7, §4.12): per linked session, the state, restriction, last inbound time, history
// sync progress and days since link, plus a reminder to keep the phone online and the API's own health.
// The screen reloads on the live events that can change those facts: session.state, history.progress
// and alert. A watchdog raises quiet-session alerts (§4.12), so an alert means "look at the session".
import { useCallback } from 'react';
import type { SessionView } from '@mr-agent/shared';
import { getApi, errorText } from '../../lib/client';
import { useLiveEvents, useLoad, useSignedIn } from '../../lib/hooks';
import { timeLabel } from '../../lib/format';

/** Live event types that make the health facts change. */
export const REFRESH_EVENTS: ReadonlyArray<'session.state' | 'history.progress' | 'alert'> = ['session.state', 'history.progress', 'alert'];

/** 'not linked', a Dubai time for today, or a date otherwise. */
function lastInboundLabel(iso: string | null): string {
  if (!iso) return 'no message yet';
  const t = timeLabel(iso);
  return t === '' ? 'unknown' : t;
}

/** History sync progress as text. "history still loading" matches the plan's pause wording (§4.7). */
function historyLabel(percent: number | null): string {
  if (percent === null) return 'not started';
  if (percent >= 100) return 'History fully loaded.';
  if (percent > 0) return `History still loading: ${percent}%.`;
  return 'History still loading.';
}

/** Days since link with a warning when the link is old (re-link is an agent action, §4.4). */
function daysLabel(days: number | null): string {
  if (days === null) return 'Linked today or not yet linked.';
  if (days >= 14) return `Linked ${days} days ago. Ask your team to re-link the phone.`;
  return `Linked ${days} days ago.`;
}

export default function HealthPage() {
  const signedIn = useSignedIn();
  const realApi = getApi();
  // Same HTTP layer and token store as getApi(); separate instance so tests can inject fetch.
  const api = useCallback(() => realApi.with(), [realApi])();
  const sessions = useLoad(() => api.sessions(), []);
  const health = useLoad(() => api.health(), []);

  const refresh = useCallback(() => {
    void sessions.reload();
    void health.reload();
  }, [sessions.reload, health.reload]);
  // RE-READ on the live events that change these facts.
  useLiveEvents(e => {
    if (REFRESH_EVENTS.includes(e.type as (typeof REFRESH_EVENTS)[number])) refresh();
  }, signedIn);

  if (!signedIn) return <p>Loading...</p>;

  return (
    <section aria-label="Health">
      <h1>Health</h1>

      <p data-testid="phone-reminder">
        Keep your phone online and connected to the internet: Mr. Agent works as a linked device, so
        messages arrive only while your phone is reachable. Do not log out of WhatsApp on the phone.
      </p>

      <h2>Your WhatsApp sessions</h2>
      {sessions.error ? <p role="alert">{errorText(sessions.error)}</p> : null}
      {sessions.data ? (
        sessions.data.length === 0 ? (
          <p>No linked session yet.</p>
        ) : (
          <ul>
            {sessions.data.map(s => <SessionHealth key={s.id} session={s} />)}
          </ul>
        )
      ) : !sessions.error ? (
        <p>Loading sessions...</p>
      ) : null}

      <h2>API health</h2>
      {health.data ? (
        <p data-testid="api-health">
          {health.data.ok ? 'API is up' : 'API is down'} (checked {timeLabel(health.data.time, Date.now()) || 'now'}
          {health.data.version ? `, version ${health.data.version}` : ''}).
        </p>
      ) : health.error ? (
        <p role="alert">{errorText(health.error)}</p>
      ) : (
        <p>Checking API...</p>
      )}
      <button type="button" onClick={refresh}>Refresh</button>
    </section>
  );
}

function SessionHealth({ session }: { session: SessionView }) {
  return (
    <li data-testid={`session-health-${session.id}`}>
      <dl>
        <dt>State</dt><dd data-field="state">{session.state}</dd>
        <dt>Restriction</dt><dd data-field="restriction">{session.restriction === 'none' ? 'none' : session.restriction}</dd>
        <dt>Last inbound</dt><dd data-field="lastInbound">{lastInboundLabel(session.lastInboundAt)}</dd>
        <dt>History</dt><dd data-field="history">{historyLabel(session.historyPercent)}</dd>
        <dt>Linked</dt><dd data-field="linked">{daysLabel(session.daysSinceLink)}</dd>
      </dl>
      {session.restriction !== 'none' && (
        <p role="alert">WhatsApp has restricted this number. Autopilot is paused until it clears.</p>
      )}
      {session.historyPercent !== null && session.historyPercent < 100 && (
        <p>History is still loading. Keep the phone online; it speeds up when the phone screen is on.</p>
      )}
    </li>
  );
}
