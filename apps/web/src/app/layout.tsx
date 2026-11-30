import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import Nav from '../components/Nav';
import './globals.css';

export const metadata: Metadata = {
  title: 'Mr. Agent',
  description: 'WhatsApp inbox with drafts and autopilot.',
  manifest: '/manifest.webmanifest',
};

// PWA: installable, own theme colour, black and white (decision D3).
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#000000',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  // dir="auto" lets each chat render Arabic right-to-left without a per-locale layout.
  return (
    <html lang="en" dir="auto">
      <body>
        <Nav />
        <main>{children}</main>
      </body>
    </html>
  );
}
