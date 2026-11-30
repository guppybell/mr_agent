'use client';
// Sign in (BUILD-PLAN §7, Stage 2): email first, then an authenticator-app code or a passkey.
// A magic link alone is not enough, because this login is a remote control for the agent's WhatsApp
// (review P10). The passkey path calls navigator.credentials.get with the server's passkeyOptions,
// turning its base64url challenge and credential ids into ArrayBuffers (WebAuthn needs binary), and
// sends the assertion back as base64url strings. On success the screen goes to /inbox.
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { getApi, errorText } from '../../lib/client';
import type { LoginResult, VerifyBody } from '../../lib/extras';

// ---- base64url <-> binary (WebAuthn uses base64url without padding) ----

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** base64url string -> bytes. Accepts standard base64 too. Throws on a character outside the alphabet. */
export function base64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of b64) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error('invalid base64url');
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/** bytes -> base64url string, without padding. */
export function bytesToBase64url(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = ((b[i] ?? 0) << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < b.length) out += B64[(n >> 6) & 63];
    if (i + 2 < b.length) out += B64[n & 63];
  }
  return out.replace(/\+/g, '-').replace(/\//g, '_');
}

/** The WebAuthn options the browser needs: the base64url challenge and ids become binary buffers. */
export interface PublicKeyRequestOptions {
  challenge: ArrayBuffer;
  rpId?: string;
  timeout?: number;
  allowCredentials: Array<{ id: ArrayBuffer; type: 'public-key' }>;
  userVerification: 'preferred';
}

/** Thrown when this browser or this account has no passkey; the screen then asks for the code. */
export class NoPasskeyError extends Error {
  constructor() { super('This browser cannot use passkeys. Enter the code from your authenticator app instead.'); }
}

/** Turns LoginResult.passkeyOptions (JSON, base64url) into the PublicKeyCredentialRequestOptions for get(). */
export function passkeyRequestOptions(res: LoginResult): PublicKeyRequestOptions {
  const opts = res.passkeyOptions;
  if (!opts || !opts.challenge) throw new NoPasskeyError();
  return {
    challenge: base64urlToBytes(opts.challenge).buffer as ArrayBuffer,
    rpId: opts.rpId,
    timeout: opts.timeout,
    allowCredentials: (opts.allowCredentials ?? []).map(c => ({ id: base64urlToBytes(c.id).buffer as ArrayBuffer, type: 'public-key' as const })),
    userVerification: 'preferred',
  };
}

/** The parts of the browser's assertion the API needs, already in base64url. */
function assertionBody(email: string, cred: PublicKeyCredential): VerifyBody {
  const r = cred.response as AuthenticatorAssertionResponse;
  const enc = (buf: ArrayBuffer | null | undefined) => (buf ? bytesToBase64url(buf) : '');
  return {
    email,
    passkey: {
      id: cred.id,
      rawId: enc(cred.rawId),
      type: 'public-key',
      response: {
        clientDataJSON: enc(r.clientDataJSON),
        authenticatorData: enc(r.authenticatorData),
        signature: enc(r.signature),
        userHandle: r.userHandle ? enc(r.userHandle) : null,
      },
    },
  };
}

const isCancel = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { name?: string }).name === 'NotAllowedError';

export default function SignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [login, setLogin] = useState<LoginResult | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const canPasskey = !!login?.passkeyOptions;

  /** Step 1: ask the API which methods this email has and keep the passkey options for step 2. */
  const submitEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!emailOk) { setError('Enter your email address, for example you@agency.ae.'); return; }
    setBusy(true);
    setError(null);
    try {
      setLogin(await getApi().login(email.trim()));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  /** Step 2a: the six-digit authenticator code. The token pair is stored by api.verify. */
  const submitCode = async (e: FormEvent) => {
    e.preventDefault();
    const digits = code.replace(/\D/g, '');
    if (digits.length !== 6) { setError('Enter the 6-digit code from your authenticator app.'); return; }
    setBusy(true);
    setError(null);
    try {
      await getApi().verify({ email: email.trim(), code: digits });
      router.push('/inbox');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  /** Step 2b: the passkey. Base64url options in, base64url assertion out. */
  const usePasskey = async () => {
    if (!login) return;
    setBusy(true);
    setError(null);
    try {
      if (typeof navigator === 'undefined' || !navigator.credentials) throw new NoPasskeyError();
      const cred = await navigator.credentials.get({ publicKey: passkeyRequestOptions(login) }) as PublicKeyCredential | null;
      if (!cred) throw new NoPasskeyError();
      await getApi().verify(assertionBody(email.trim(), cred));
      router.push('/inbox');
    } catch (err) {
      if (err instanceof NoPasskeyError) setError(err.message);
      else if (isCancel(err)) setError('The passkey check was cancelled. Try again, or use the code from your authenticator app.');
      else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Sign in">
      <h1>Sign in</h1>

      <form onSubmit={submitEmail}>
        <label>
          Email
          <input
            type="email"
            name="email"
            autoComplete="email"
            dir="ltr"
            value={email}
            disabled={busy}
            onChange={e => { setEmail(e.target.value); setLogin(null); }}
          />
        </label>
        <button type="submit" disabled={busy}>
          {login ? 'Use a different email' : 'Continue'}
        </button>
      </form>

      {error && <p role="alert">{error}</p>}

      {login && (
        <section aria-label="Second step">
          <h2>Confirm it is you</h2>
          <form onSubmit={submitCode}>
            <label>
              Code from your authenticator app
              <input
                type="text"
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                dir="ltr"
                maxLength={6}
                value={code}
                disabled={busy}
                onChange={e => setCode(e.target.value)}
              />
            </label>
            <button type="submit" disabled={busy}>Sign in with the code</button>
          </form>

          <p>
            <button type="button" onClick={() => void usePasskey()} disabled={busy || !canPasskey}>
              Use a passkey
            </button>
          </p>
        </section>
      )}
    </section>
  );
}
