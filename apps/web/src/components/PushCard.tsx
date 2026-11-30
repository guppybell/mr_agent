'use client';
// "Add to Home Screen, then turn on alerts" card (BUILD-PLAN §6, r14). Three numbered steps; the
// permission prompt only ever runs from the tap on "Turn on alerts", never on load. The card only
// reads state on mount (pushState), which never asks the agent for anything.
import { useCallback, useEffect, useState } from 'react';
import { enablePush, hasVapidKey, isInstalled, type PushResult } from '../lib/push';

const TEXT: Record<PushResult, string> = {
  unsupported: 'This browser cannot show alerts. Open the app in Chrome on Android, or add it to the Home Screen on iPhone (iOS 16.4 or later).',
  denied: 'Alerts are blocked. Allow them for Mr. Agent in your phone settings, then come back here.',
  'no-key': 'Alerts are not set up on this deployment yet.',
  subscribed: 'Alerts are on. You will get a notification when a draft is ready.',
  registered: 'Alerts are off. Tap "Turn on alerts" to get a notification when a draft is ready.',
  default: 'No choice made yet. Tap "Turn on alerts" again when you are ready.',
  error: 'Something went wrong turning alerts on. Tap "Turn on alerts" again.',
};

const STEPS: Array<{ title: string; detail: string }> = [
  { title: 'Add Mr. Agent to your Home Screen', detail: 'iPhone: tap Share, then "Add to Home Screen". Android: tap the menu, then "Install app" or "Add to Home screen".' },
  { title: 'Open Mr. Agent from its new icon', detail: 'Alerts work only in the installed app, not in a browser tab. On iPhone this needs iOS 16.4 or later.' },
  { title: 'Turn on alerts', detail: 'Tap the button below and allow notifications. We only ask after you tap.' },
];

/** Props exist for tests and stories; the real screens render <PushCard /> with no props. */
export interface PushCardProps {
  /** Installed state override (tests); otherwise read from display-mode / navigator.standalone. */
  installed?: boolean;
  /** Starting result override (tests); otherwise read from pushState() on mount. */
  initial?: PushResult;
}

export default function PushCard({ installed: installedProp, initial }: PushCardProps = {}) {
  const [result, setResult] = useState<PushResult | null>(initial ?? null);
  const [installed, setInstalled] = useState<boolean | null>(installedProp ?? null);
  const [busy, setBusy] = useState(false);

  // Reading install state on mount is passive (no permission prompt). pushState() is deliberately
  // NOT called here: it touches the service worker, and the card must not act until the agent taps.
  useEffect(() => {
    if (installedProp === undefined) setInstalled(isInstalled());
  }, [installedProp]);

  const turnOn = useCallback(async () => {
    setBusy(true);
    try {
      const { result: r } = await enablePush();
      setResult(r);
    } catch {
      setResult('error');
    } finally {
      setBusy(false);
    }
  }, []);

  const key = hasVapidKey();
  const shown: PushResult = result ?? (key ? 'registered' : 'no-key');
  const disabled = busy || !key || shown === 'unsupported' || shown === 'subscribed';

  return (
    <section aria-label="Alerts">
      <h2>Get alerts on this phone</h2>
      <ol>
        {STEPS.map((s, i) => (
          <li key={s.title} data-step={i + 1}>
            <strong>{s.title}</strong>
            <p>{s.detail}</p>
          </li>
        ))}
      </ol>
      <p data-testid="install-state">{installed ? 'Installed on this phone.' : 'Not installed yet: do steps 1 and 2 first.'}</p>
      <button type="button" onClick={turnOn} disabled={disabled}>Turn on alerts</button>
      <p role="status" data-testid="push-status">{TEXT[shown]}</p>
    </section>
  );
}
