'use client';
// Connect WhatsApp (BUILD-PLAN §7, §4.2): risk acknowledgement ticks that must all be ticked, number
// entry, a pairing code or a QR choice, live link status and history progress from the live events,
// and the device-slots note (max 4 linked devices; the agent counts by hand, r07). Once the phone is
// linked the privacy picker opens, and it can be reopened from this screen later.
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { ChatSummary, Page, SessionView } from '@mr-agent/shared';
import { errorText, getApi } from '../../lib/client';
import { useLiveEvents, useLiveStatus, useLoad, useSignedIn } from '../../lib/hooks';
import PrivacyPicker from '../../components/PrivacyPicker';

/** The consent ticks before any link attempt (§4.2 step 1, r08). All must be ticked. */
export const CONSENT: ReadonlyArray<{ id: string; text: string }> = [
  { id: 'unofficial', text: 'I understand Mr. Agent links to my WhatsApp as an unofficial linked device (the same kind of login as WhatsApp Web), and WhatsApp can restrict or ban numbers that use one.' },
  { id: 'slots', text: 'I understand it uses one of my 4 linked-device slots, and I will log out a device first if I already have 4.' },
  { id: 'profile', text: 'I have completed my WhatsApp profile (photo, name, about) before linking.' },
  { id: 'devices', text: 'I have checked Linked devices in WhatsApp for any device I do not recognise and logged it out.' },
];

/** How many chat pages the privacy picker reads (guards against a huge account). */
const CHAT_MAX_PAGES = 5;

/** '9715XXXXXXXX': strip spaces, +, dashes and brackets (Baileys needs digits with the country code, r01). */
export function normalizePhone(input: string): string {
  return input.replace(/[^\d]/g, '');
}

/** Plain-language link state (§4.2 step 4/5). */
export function stateText(state: string): string {
  switch (state) {
    case 'pairing': return 'Waiting for you to enter the code or scan the QR on your phone.';
    case 'open':
    case 'connected': return 'Linked. History is downloading in the background.';
    case 'closed': return 'The link closed. Try again.';
    case 'logout': return 'WhatsApp logged this device out. Start again.';
    default: return state;
  }
}

/** Live history progress as text. */
export function historyText(h: { percent: number | null; done: boolean } | null): string {
  if (!h) return 'History progress: waiting for WhatsApp';
  if (h.done || h.percent === 100) return 'History progress: 100% (done)';
  if (h.percent === null) return 'History progress: not started';
  return `History progress: ${h.percent}%`;
}

export default function ConnectPage() {
  const signedIn = useSignedIn();
  const live = useLiveStatus();
  const sessions = useLoad(() => getApi().sessions(), [signedIn]);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [phone, setPhone] = useState('');
  const [method, setMethod] = useState<'code' | 'qr'>('code');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [state, setState] = useState<string>('pairing');
  const [history, setHistory] = useState<{ percent: number | null; done: boolean } | null>(null);
  const [restriction, setRestriction] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  /** The privacy choices were saved: the pairing code has served its purpose and is no longer shown. */
  const [saved, setSaved] = useState(false);
  const [chats, setChats] = useState<ChatSummary[] | null>(null);
  const [chatsError, setChatsError] = useState<string | null>(null);

  const allTicked = CONSENT.every(c => ticks[c.id]);
  const linked = state === 'open' || state === 'connected';

  // Start from a session that is already linked (so the picker can be reopened from here later).
  useEffect(() => {
    if (sessionId || !sessions.data || sessions.data.length === 0) return;
    const s = sessions.data[0] as SessionView;
    setSessionId(s.id);
    setState(s.state);
    setRestriction(s.restriction === 'none' ? null : s.restriction);
    if (s.historyPercent !== null) setHistory({ percent: s.historyPercent, done: s.historyPercent >= 100 });
  }, [sessions.data, sessionId]);

  // Live link status and history progress for this session (§4.2 step 5).
  useLiveEvents(ev => {
    if (ev.type === 'session.state' && ev.sessionId === sessionId) {
      setState(ev.state);
      setRestriction(ev.restriction === 'none' ? null : ev.restriction);
    } else if (ev.type === 'history.progress' && ev.sessionId === sessionId) {
      setHistory({ percent: ev.percent, done: ev.done });
    }
  }, !!sessionId);

  // The picker needs the chat list; it is read when the picker opens (names only, no previews shown).
  const loadChats = useCallback(async () => {
    setChatsError(null);
    try {
      const out: ChatSummary[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < CHAT_MAX_PAGES; page++) {
        const p: Page<ChatSummary> = await getApi().chats(cursor);
        out.push(...p.items);
        cursor = p.next;
        if (!cursor) break;
      }
      setChats(out);
    } catch (e) {
      setChatsError(errorText(e));
    }
  }, []);

  const openPicker = () => {
    setPickerOpen(true);
    void loadChats();
  };
  const closePicker = () => {
    setPickerOpen(false);
    void sessions.reload(); // privacyDone may have changed
  };

  /**
   * The picker saved. Its "Saved." message disappears with it, so Connect says the same thing in its
   * own status line, then closes the picker and offers "Reopen privacy picker".
   */
  const pickerSaved = () => {
    setError(null);
    setSaved(true);
    closePicker();
  };

  const toggle = (id: string) => setTicks(t => ({ ...t, [id]: !t[id] }));

  const startLink = async (e: FormEvent) => {
    e.preventDefault();
    if (!allTicked) { setError('Please tick every box to continue.'); return; }
    const digits = normalizePhone(phone);
    if (digits.length < 8) { setError('Enter your WhatsApp number with the country code, for example 971501234567.'); return; }
    setBusy(true);
    setError(null);
    setPairingCode(null);
    setQr(null);
    setHistory(null);
    setRestriction(null);
    try {
      // The number is sent as digits only (r01). It is never shown back or logged.
      const res = await getApi().startLink(digits, method);
      setSessionId(res.sessionId);
      setPairingCode(res.pairingCode ?? null);
      setQr(res.qr ?? null);
      setState('pairing');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!signedIn) return <p>Loading...</p>;

  return (
    <section aria-label="Connect WhatsApp">
      <h1>Connect WhatsApp</h1>
      <p data-testid="live">Live updates: {live ? 'live' : 'offline'}</p>

      <h2>Before you start</h2>
      <ul>
        {CONSENT.map(c => (
          <li key={c.id}>
            <label>
              <input type="checkbox" data-testid={`tick-${c.id}`} checked={!!ticks[c.id]} onChange={() => toggle(c.id)} />{' '}
              {c.text}
            </label>
          </li>
        ))}
      </ul>

      <form onSubmit={e => void startLink(e)}>
        <label>
          WhatsApp number (with country code)
          <input type="tel" name="phone" dir="ltr" autoComplete="tel" value={phone} onChange={e => setPhone(e.target.value)} />
        </label>
        <fieldset>
          <legend>How do you want to link?</legend>
          <label>
            <input type="radio" name="method" value="code" checked={method === 'code'} onChange={() => setMethod('code')} />{' '}
            Pairing code (type it in WhatsApp on your phone)
          </label>
          <label>
            <input type="radio" name="method" value="qr" checked={method === 'qr'} onChange={() => setMethod('qr')} />{' '}
            QR code (scan it from your phone)
          </label>
        </fieldset>
        <button type="submit" disabled={busy || !allTicked}>Link WhatsApp</button>
      </form>

      <p data-testid="device-slots">
        Device slots: WhatsApp allows up to 4 linked devices besides the phone. We cannot see your
        list, so count by hand: if you already have 4, open WhatsApp &gt; Linked devices and log one
        out first.
      </p>

      {error && <p role="alert">{error}</p>}

      {/* One status message: the same words the picker shows while it is open. It replaces the pairing
          code, which is no longer needed once the choices are saved. */}
      {saved && <p role="status" data-testid="privacy-saved">Saved. You can change these choices later from Connect.</p>}
      <section aria-label="Link status">
        <h2>Link status</h2>
        {!sessionId ? <p>Not started yet.</p> : (
          <>
            <p data-testid="link-state">{stateText(state)}</p>
            {restriction && <p role="alert" data-testid="restriction">WhatsApp restriction: {restriction}</p>}
            {pairingCode && !saved && (
              <p>
                Enter this code in WhatsApp &gt; Linked devices &gt; Link a device &gt; &quot;Link with phone number instead&quot;:{' '}
                <output data-testid="pairing-code" dir="ltr">{pairingCode}</output>
              </p>
            )}
            {qr && !saved && (
              <p>
                QR string (show it as a QR code, or scan it from the text):{' '}
                <output data-testid="qr-string" dir="ltr">{qr}</output>
              </p>
            )}
            <p data-testid="history-progress">{historyText(history)}</p>

            {linked && !pickerOpen && (
              <p>
                Your phone is linked. Next: tell Mr. Agent which chats it may use.{' '}
                <button type="button" onClick={openPicker}>Choose chats for privacy</button>
              </p>
            )}
            {sessionId && !pickerOpen && (
              <p><button type="button" onClick={openPicker}>Reopen privacy picker</button></p>
            )}
          </>
        )}
      </section>

      {pickerOpen && sessionId && (
        <>
          <button type="button" onClick={closePicker}>Close the privacy picker</button>
          {chatsError && <p role="alert">{chatsError}</p>}
          <PrivacyPicker
            sessionId={sessionId}
            chats={chats ?? []}
            onChatUpdated={next => setChats(prev => (prev ?? []).map(c => (c.id === next.id ? next : c)))}
            onDone={pickerSaved}
          />
        </>
      )}
    </section>
  );
}
