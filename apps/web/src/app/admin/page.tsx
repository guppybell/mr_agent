'use client';
import { useState } from 'react';
// Admin (BUILD-PLAN §7): Mr. Agent staff only, placeholder screen. Message text is hidden by default;
// seeing any needs a logged break-glass step. The step is not built yet, so its button is disabled.
// Role comes from GET /v1/me; everyone else is told they are not allowed.
import { getApi, errorText } from '../../lib/client';
import { useLoad, useSignedIn } from '../../lib/hooks';
import type { Me } from '../../lib/extras';

export default function AdminPage() {
  const signedIn = useSignedIn();
  const realApi = getApi();
  // Same HTTP layer and token store as getApi(); separate instance so tests can inject fetch.
  const [api] = useState(() => realApi.with());
  const me = useLoad(() => api.me(), []);

  if (!signedIn) return <p>Loading...</p>;

  return (
    <section aria-label="Admin">
      <h1>Admin</h1>
      {me.data === null ? (
        me.error ? <p role="alert">{errorText(me.error)}</p> : <p>Loading...</p>
      ) : me.data.role !== 'admin' ? (
        <p data-testid="not-allowed">Not allowed: this screen is for Mr. Agent administrators only.</p>
      ) : (
        <>
          <h2>Sessions and message text</h2>
          <p data-testid="break-glass-note">
            Message text is hidden by default. Seeing any message text needs a logged break-glass step,
            which records who looked, when, and why. There is no way to see text without it.
          </p>
          <button type="button" disabled title="Break-glass is not available yet">
            Start break-glass
          </button>
        </>
      )}
    </section>
  );
}
