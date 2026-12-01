// Shapes the web app needs that packages/shared/src/api.ts does not define yet.
// Every item here is a CONTRACT REQUEST to the master (see docs/sessions/S5-web-notes.md).
// The mock serves exactly these; when the master moves them into @mr-agent/shared, delete them here.
import type { MessageView } from '@mr-agent/shared';

/** Response of POST /v1/auth/login. */
export interface LoginResult {
  methods: Array<'code' | 'passkey'>;
  /** WebAuthn request options as JSON (challenge base64url), present when a passkey is registered. */
  passkeyOptions?: { challenge: string; rpId?: string; allowCredentials?: Array<{ id: string; type: 'public-key' }>; timeout?: number } | null;
}

/** Body of POST /v1/auth/verify: an authenticator-app code, or a passkey assertion. */
export type VerifyBody =
  | { email: string; code: string }
  | { email: string; passkey: { id: string; rawId: string; type: 'public-key'; response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle: string | null } } };

export interface TokenPair { accessToken: string; refreshToken: string }

/** Response of GET /v1/me. */
export interface Me { userId: string; accountId: string; email: string; name: string | null; role: 'agent' | 'admin' }

/** Response of POST /v1/sessions. pairingCode for method 'code', qr (the raw QR string) for method 'qr'. */
export interface StartLinkResult { sessionId: string; pairingCode?: string | null; qr?: string | null }

export type KillLevel = 'off' | 'approve_only' | 'view_only';

/** GET/PATCH /v1/settings (not in ROUTES yet). */
export interface Settings {
  defaultReplyMode: 'approve' | 'autopilot';
  nightReplies: boolean;          // autopilot may reply 22:00-07:00 Dubai time
  typingIndicator: boolean;       // show "typing..." before autopilot sends
  autopilotPauseMinutes: number;  // pause autopilot in a chat after the agent writes there
  disclosureLine: string;         // the AI disclosure line used in groups
}

/** Response of GET /v1/health. */
export interface Health { ok: boolean; time: string; version?: string }

/**
 * Response of GET /v1/autopilot/activity rows (shared api.ts: Page<MessageView & { draftId }>).
 * The real API sends `draftId: null` for a held question without a draft link; shared api.ts
 * promises a non-null string, so the web type accepts both (mismatch noted in test/real-api.test.ts).
 */
export type AutopilotEntry = MessageView & { draftId: string | null };

/** Body of POST /v1/push/subscribe (the browser's PushSubscription JSON). */
export interface PushSubscribeBody { endpoint: string; keys: { p256dh: string; auth: string }; expirationTime?: number | null }

/** Routes the screens need that ROUTES lacks. Same "METHOD /path" format as ROUTES.
 *  Contract requests: the real apps/api serves none of these yet (they exist on apps/web/mock), so a
 *  screen that calls one against the real API gets the API's own error. They stay declared so the
 *  route names (and the mock) keep working until the master moves them into @mr-agent/shared. */
export const EXTRA_ROUTES = {
  settings: 'GET /v1/settings',
  settingsUpdate: 'PATCH /v1/settings',
  cancelQueued: 'POST /v1/messages/:id/cancel',   // cancel a queued send before sendAt
} as const;

/** Error codes the screens react to. The client (lib/api.ts) normalizes the real API's spellings
 *  (large_group_confirmation_required, too_old) onto these constants. */
export const ERROR_CODES = {
  unauthorized: 'unauthorized',
  largeGroup: 'large_group_confirm_required',     // PATCH chat to autopilot on a group over LARGE_GROUP members
  killSwitch: 'kill_switch',                      // send refused because the kill switch is on
  tooLate: 'too_late',                            // delete-for-everyone outside WhatsApp's window
} as const;

/** Groups with more members than this need an extra confirmation before autopilot. */
export const LARGE_GROUP = 100;
