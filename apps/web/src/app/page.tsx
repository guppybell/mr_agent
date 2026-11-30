'use client';
// Root: send signed-in people to the inbox, everyone else to sign-in. No content of its own.
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { getApi } from '../lib/client';

export default function HomePage() {
  const router = useRouter();
  useEffect(() => {
    router.replace(getApi().isSignedIn() ? '/inbox' : '/sign-in');
  }, [router]);
  return <p>Loading...</p>;
}
