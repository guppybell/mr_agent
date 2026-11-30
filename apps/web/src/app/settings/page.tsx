'use client';
// Settings (BUILD-PLAN §7): default reply mode for new chats, night replies, typing indicator, how long
// autopilot pauses after the agent writes, the AI disclosure line, and the per-session kill switch.
// Kill switch levels (contract SessionView.killSwitch): off, approve_only, view_only. Turning it back
// OFF is the only change that needs a confirm, because it reopens sending for every chat (§7, §4).
// No design work (D3): plain labels, checkboxes, number input and buttons.
import { useEffect, useState } from 'react';
import type { SessionView } from '@mr-agent/shared';
import { getApi, errorText } from '../../lib/client';
import { useLoad, useSignedIn } from '../../lib/hooks';
import type { KillLevel, Settings } from '../../lib/extras';
import PushCard from '../../components/PushCard';

/** Kill switch options, in the order shown. */
const LEVELS: Array<{ level: KillLevel; label: string; text: string }> = [
  { level: 'approve_only', label: 'Approve only', text: 'Autopilot stops sending. Drafts wait for your tap.' },
  { level: 'view_only', label: 'View only', text: 'Nothing is sent from Mr. Agent, not even approved drafts.' },
  { level: 'off', label: 'Off', text: 'Normal sending.' },
];

export default function SettingsPage() {
  const signedIn = useSignedIn();
  const realApi = getApi();
  // Same HTTP layer as getApi(), with the same token store, so tests can inject fetch. The token store
  // object is stable, so getApi() calls made later still see refreshes and sign-outs.
  const [api] = useState(() => realApi.with());
  const settings = useLoad(() => api.settings(), []);
  const sessions = useLoad(() => api.sessions(), []);
  const [err, setErr] = useState<string | null>(null);
  /** The last chosen settings change: shown on top of the server's until that save settles. */
  const [shownSettings, setShownSettings] = useState<Partial<Settings>>({});
  /** The last kill-switch pick: picking Off opens the confirm while the switch still shows on. */
  const [pick, setPick] = useState<{ id: string; level: KillLevel } | null>(null);

  /** A save settled: drop the override, so the server value (or the old one after a failure) shows. */
  const afterSave = (): void => { setShownSettings({}); };

  /** The session list with the pending kill-switch pick on top (rolled back when its save fails). */
  const shownSessions: SessionView[] | null = sessions.data
    ? sessions.data.map(s => (pick && pick.id === s.id ? { ...s, killSwitch: pick.level } : s))
    : null;

  if (!signedIn) return <p>Loading...</p>;

  // The values shown: the server's, with the last chosen change on top while it is in flight, so a
  // checkbox or radio moves at once; the server reply (or a failed save) ends the override.
  const shown = settings.data ? { ...settings.data, ...shownSettings } : null;

  return (
    <section aria-label="Settings">
      <h1>Settings</h1>
      {err && <p role="alert">{err}</p>}

      <h2>Autopilot</h2>
      {shown ? (
        <SettingsForm
          value={shown}
          onSave={async (patch) => {
            setErr(null);
            setShownSettings(prev => ({ ...prev, ...patch }));
            try {
              settings.setData(await api.updateSettings(patch));
              afterSave();
            } catch (e) {
              setErr(errorText(e));
              afterSave();
              throw e;
            }
          }}
        />
      ) : settings.error ? (
        <p role="alert">{errorText(settings.error)}</p>
      ) : (
        <p>Loading settings...</p>
      )}

      <h2>Kill switch</h2>
      {shownSessions ? (
        shownSessions.length === 0 ? (
          <p>No linked session.</p>
        ) : (
          shownSessions.map(s => (
            <KillSwitchRow
              key={s.id}
              session={s}
              onSet={async (level) => {
                setErr(null);
                setPick({ id: s.id, level });
                try {
                  const next = await api.killSwitch(s.id, level);
                  sessions.setData((prev: SessionView[] | null) => (prev ?? []).map(x => (x.id === next.id ? next : x)));
                } catch (e) {
                  setErr(errorText(e));
                } finally {
                  setPick(null); // the server list (or the unchanged old level) shows again
                }
              }}
            />
          ))
        )
      ) : sessions.error ? (
        <p role="alert">{errorText(sessions.error)}</p>
      ) : (
        <p>Loading sessions...</p>
      )}

      <PushCard />
    </section>
  );
}

/** The editable settings fields. Saves on change; edit fields save on "Save". */
function SettingsForm({ value, onSave }: { value: Settings; onSave: (patch: Partial<Settings>) => Promise<void> }) {
  // Local copies so typing in a number or text field does not fight the server value.
  const [pauseMinutes, setPauseMinutes] = useState(String(value.autopilotPauseMinutes));
  const [disclosure, setDisclosure] = useState(value.disclosureLine);
  const [saving, setSaving] = useState(false);
  useEffect(() => setPauseMinutes(String(value.autopilotPauseMinutes)), [value.autopilotPauseMinutes]);
  useEffect(() => setDisclosure(value.disclosureLine), [value.disclosureLine]);

  const change = async (patch: Partial<Settings>) => {
    setSaving(true);
    try { await onSave(patch); } catch { /* shown by the page */ } finally { setSaving(false); }
  };

  const pauseN = Number(pauseMinutes);
  const pauseOk = pauseMinutes.trim() !== '' && Number.isFinite(pauseN) && pauseN >= 0 && pauseN <= 1440;

  return (
    <div>
      <fieldset>
        <legend>Default reply mode for new chats</legend>
        <label>
          <input
            type="radio"
            name="defaultReplyMode"
            checked={value.defaultReplyMode === 'approve'}
            onChange={() => void change({ defaultReplyMode: 'approve' })}
          />{' '}
          Approve: every reply waits for your tap
        </label>
        <label>
          <input
            type="radio"
            name="defaultReplyMode"
            checked={value.defaultReplyMode === 'autopilot'}
            onChange={() => void change({ defaultReplyMode: 'autopilot' })}
          />{' '}
          Autopilot: routine replies go out by themselves
        </label>
      </fieldset>

      <p>
        <label>
          <input
            type="checkbox"
            checked={value.nightReplies}
            onChange={e => void change({ nightReplies: e.target.checked })}
          />{' '}
          Night replies: autopilot may reply between 22:00 and 07:00 Dubai time
        </label>
      </p>

      <p>
        <label>
          <input
            type="checkbox"
            checked={value.typingIndicator}
            onChange={e => void change({ typingIndicator: e.target.checked })}
          />{' '}
          Show a typing indicator before autopilot replies
        </label>
      </p>

      <p>
        <label htmlFor="pause-minutes">Pause autopilot in a chat for this many minutes after you write there</label>
        <input
          id="pause-minutes"
          type="number"
          min={0}
          max={1440}
          value={pauseMinutes}
          onChange={e => setPauseMinutes(e.target.value)}
        />
        <button
          type="button"
          disabled={saving || !pauseOk || pauseN === value.autopilotPauseMinutes}
          onClick={() => void change({ autopilotPauseMinutes: pauseN })}
        >
          Save
        </button>
      </p>

      <p>
        <label htmlFor="disclosure-line">AI disclosure line (used in groups)</label>
        <input id="disclosure-line" type="text" value={disclosure} onChange={e => setDisclosure(e.target.value)} />
        <button
          type="button"
          disabled={saving || disclosure === value.disclosureLine}
          onClick={() => void change({ disclosureLine: disclosure })}
        >
          Save
        </button>
      </p>
    </div>
  );
}

/** One session's kill switch: three levels, and a confirm step before sending turns back on. */
function KillSwitchRow({ session, onSet }: { session: SessionView; onSet: (level: KillLevel) => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const pick = async (level: KillLevel) => {
    if (level === 'off') { setConfirming(true); return; } // turning sending back on needs a confirm
    setBusy(true);
    try { await onSet(level); } finally { setBusy(false); }
  };
  const confirmOff = async () => {
    setBusy(true);
    try { await onSet('off'); setConfirming(false); } finally { setBusy(false); }
  };

  return (
    <div data-testid={`kill-switch-${session.id}`}>
      <p>Kill switch for your WhatsApp session: {session.killSwitch}</p>
      <fieldset>
        <legend>Kill switch level</legend>
        {LEVELS.map(l => (
          <label key={l.level}>
            <input
              type="radio"
              name={`kill-switch-${session.id}`}
              value={l.level}
              checked={session.killSwitch === l.level}
              disabled={busy}
              onChange={() => void pick(l.level)}
            />{' '}
            {l.label}: {l.text}
          </label>
        ))}
      </fieldset>
      {confirming && (
        <div role="group" aria-label="Confirm turning the kill switch off">
          <p>Turning the kill switch off lets Mr. Agent send again. Are you sure?</p>
          <button type="button" disabled={busy} onClick={() => void confirmOff()}>Yes, turn the kill switch off</button>{' '}
          <button type="button" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
        </div>
      )}
    </div>
  );
}
