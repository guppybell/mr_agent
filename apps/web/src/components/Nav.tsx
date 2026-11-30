'use client';
// Uses React hooks (useState/useEffect) and next/navigation's usePathname, so it must be a client
// component (layout.tsx stays a server component and renders this).
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { getApi } from '../lib/client';
import { useLiveStatus } from '../lib/hooks';

const LINKS: Array<{ href: string; label: string }> = [
  { href: '/inbox', label: 'Inbox' },
  { href: '/autopilot', label: 'Autopilot' },
  { href: '/connect', label: 'Connect' },
  { href: '/settings', label: 'Settings' },
  { href: '/health', label: 'Health' },
];

/**
 * Top navigation: plain links, a text marker for the live connection ("live" / "offline") and a
 * sign-out button. Hidden on /sign-in. Signed-in state is resolved from the token store on mount and
 * again whenever the pathname changes (the nav stays mounted across client-side navigation, so a
 * sign-in on /sign-in that then navigates to /inbox must re-check the store);
 * the `signedIn` prop (tests, stories) still overrides the detected token state.
 */
export default function Nav({ signedIn: signedInProp }: { signedIn?: boolean } = {}) {
  const pathname = usePathname() ?? '';
  const live = useLiveStatus();
  const [detected, setDetected] = useState(false);
  useEffect(() => { setDetected(getApi().isSignedIn()); }, [pathname]);
  const signedIn = signedInProp ?? detected;

  if (pathname.startsWith('/sign-in')) return null; // the sign-in screen has no nav

  const signOut = () => {
    getApi().signOut();
    setDetected(false);
    if (typeof window !== 'undefined') window.location.assign('/sign-in');
  };

  return (
    <nav aria-label="Main">
      {/* aria-label so the accessible name is exactly the label (page content may contain the same words). */}
      {LINKS.map(l => <Link key={l.href} href={l.href} aria-label={l.label}>{l.label}</Link>)}
      <span data-testid="live-marker">{live ? 'live' : 'offline'}</span>
      {signedIn && <button type="button" onClick={signOut}>Sign out</button>}
    </nav>
  );
}
