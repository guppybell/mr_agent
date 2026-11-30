// @vitest-environment jsdom
// Component tests render real components in jsdom with @testing-library/react. Every .tsx test file
// must start with the line above (the vitest config defaults to node); the JSX transform comes from
// apps/web/vitest.config.ts, which overrides the tsconfig jsx: "preserve" that Next needs.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { getApi } from '../src/lib/client';
import Nav from '../src/components/Nav';

// Next.js navigation hooks, stubbed per test.
let pathname = '/inbox';
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

// next/link renders a plain anchor (no router needed).
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => <a href={href}>{children}</a>,
}));

function signedIn() { getApi().tokens.set({ accessToken: 'test-token', refreshToken: 'test-refresh' }); }

afterEach(() => {
  cleanup();
  getApi().signOut();
  pathname = '/inbox';
});

describe('Nav', () => {
  it('links to Inbox, Autopilot, Connect, Settings and Health', () => {
    render(<Nav signedIn={true} />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const links = Array.from(nav.querySelectorAll('a')).map(a => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['Inbox', '/inbox'],
      ['Autopilot', '/autopilot'],
      ['Connect', '/connect'],
      ['Settings', '/settings'],
      ['Health', '/health'],
    ]);
  });

  it('shows the live/offline text marker from the live connection status', async () => {
    render(<Nav signedIn={true} />);
    const marker = screen.getByTestId('live-marker');
    expect(marker.textContent).toBe('offline');
    // The socket is not running here, so the marker stays "offline" and nothing else changes.
    await new Promise(r => setTimeout(r, 20));
    expect(screen.getByTestId('live-marker').textContent).toBe('offline');
    expect(screen.queryByText('live')).toBeNull();
  });

  it('signs out by clearing the token store', async () => {
    signedIn();
    let assigned = '';
    const realLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...realLocation, assign: (u: string) => { assigned = u; } },
    });
    render(<Nav />);
    // Signed-in state is detected from the token store after mount.
    const out = await screen.findByRole('button', { name: 'Sign out' });
    out.click();
    expect(getApi().isSignedIn()).toBe(false);
    expect(assigned).toBe('/sign-in');
    await screen.findByRole('navigation', { name: 'Main' });
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  });

  it('is hidden on /sign-in', () => {
    pathname = '/sign-in';
    const { container } = render(<Nav signedIn={true} />);
    expect(container.querySelector('nav')).toBeNull();
    expect(screen.queryByText('Inbox')).toBeNull();
  });
});
