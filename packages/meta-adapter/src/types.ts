// Lead-written contract for packages/meta-adapter. Every module in this package codes against these
// types. Shapes follow Meta's Cloud API docs as read on 2026-11-29 (Graph API v27.0).
import type { EngineEvent } from '@mr-agent/shared';

export const GRAPH_VERSION = 'v27.0';
export const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

/** Meta error codes we act on. */
export const META_CODES = {
  reengagement: 131047,        // more than 24 h since the client last wrote: a template is required
  rateLimit: 130429,           // throughput limit hit: retry later
  pairRateLimit: 131056,       // too many messages to one recipient: retry later
  unsupportedType: 131051,
  firstContactOrCompanion: 131060, // coexistence: first message from a new lead, or unsupported companion. Expected, not an alarm.
  historyDeclined: 2593109,    // agent did not tap Confirm to share history
  invalidMessageId: 131009,
} as const;

// ---------------------------------------------------------------- errors

/** Any non-2xx answer from the Graph API. Message text never contains message bodies or tokens. */
export class GraphError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number | null,
    readonly details: string | null,
    readonly fbtraceId: string | null,
  ) {
    super(`graph error http=${httpStatus} code=${code ?? 'none'}`);
    this.name = 'GraphError';
  }
  /** true for rate limits and 5xx: the outbox should retry later. */
  get retryable(): boolean {
    return this.httpStatus >= 500 || this.code === META_CODES.rateLimit || this.code === META_CODES.pairRateLimit;
  }
}

/** The 24-hour window is closed (known locally, or Meta answered 131047): only a template may be sent. */
export class TemplateRequiredError extends Error {
  constructor(readonly chatJid: string, readonly reason: 'window_closed' | 'no_window' | 'meta_131047') {
    super(`template required: ${reason}`);
    this.name = 'TemplateRequiredError';
  }
}

/** The Cloud API cannot do this (groups, delete for everyone, pairing codes, logout of a coexistence number). */
export class CapabilityError extends Error {
  constructor(readonly capability: string) {
    super(`not supported on the cloud channel: ${capability}`);
    this.name = 'CapabilityError';
  }
}

// ---------------------------------------------------------------- Graph client

/** Injected fetch so tests never reach Meta. Same signature as global fetch. */
export type FetchFn = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface MediaInfo { id: string; url: string; mimeType: string | null; sha256: string | null; fileSize: number | null }

export interface PhoneStatus { isOnBizApp: boolean; platformType: string | null }

export interface GraphApi {
  /** POST /{phoneNumberId}/messages type text. `to` is digits only (no +). Returns the wamid. */
  sendText(phoneNumberId: string, to: string, text: string, opts?: { quotedId?: string }): Promise<{ waMessageId: string }>;
  /** POST /{phoneNumberId}/messages {status:'read', message_id}. */
  markRead(phoneNumberId: string, waMessageId: string): Promise<void>;
  /** POST /{phoneNumberId}/messages {status:'read', message_id, typing_indicator:{type:'text'}}. */
  typing(phoneNumberId: string, waMessageId: string): Promise<void>;
  /** GET /{mediaId}. */
  getMedia(mediaId: string): Promise<MediaInfo>;
  /** GET the short-lived media url with the bearer token; returns the bytes. */
  downloadUrl(url: string): Promise<Buffer>;
  /** POST /{phoneNumberId}/smb_app_data {messaging_product, sync_type}. Returns request_id. Runs ONCE per sync type. */
  smbAppData(phoneNumberId: string, syncType: 'smb_app_state_sync' | 'history'): Promise<{ requestId: string }>;
  /** GET /{phoneNumberId}?fields=is_on_biz_app,platform_type */
  phoneStatus(phoneNumberId: string): Promise<PhoneStatus>;
  /** GET /oauth/access_token?client_id&client_secret&code. Code from Embedded Signup, valid 5 minutes. */
  exchangeCode(code: string): Promise<{ accessToken: string }>;
  /** POST /{wabaId}/subscribed_apps */
  subscribeApp(wabaId: string): Promise<void>;
}

export interface GraphClientOptions {
  accessToken: string;
  fetch: FetchFn;
  /** needed only for exchangeCode */
  appId?: string;
  appSecret?: string;
  base?: string;          // default GRAPH_BASE
}

// ---------------------------------------------------------------- webhook mapping

/** Events that exist only on the cloud channel. Not part of EngineEvent (see notes, contract requests). */
export type CloudOnlyEvent =
  | { type: 'account_update'; event: string; reason: string | null; initiatedBy: string | null; wabaId: string | null }
  | { type: 'history_declined'; code: number }
  | { type: 'contact_sync'; action: 'add' | 'remove'; userId: string | null; phone: string | null; name: string | null }
  | { type: 'unsupported_notice'; waMessageId: string; code: number; firstContact: boolean }
  | { type: 'send_failed'; waMessageId: string; chatJid: string; code: number | null; templateRequired: boolean }
  /** a 'sent' status: Meta accepted our message (no EngineEvent receipt for 'sent') */
  | { type: 'sent'; waMessageId: string; chatJid: string };

export type CloudEvent = EngineEvent | CloudOnlyEvent;

/** `EngineEvent.message.raw` on the cloud channel: what downloadMedia needs. */
export interface CloudRaw { phoneNumberId: string | null; mediaId: string | null; message: unknown }

/** One `entry[].changes[]` item, flattened, ready to store and process. */
export interface WebhookChange {
  wabaId: string | null;          // entry.id
  field: string;                  // 'messages' | 'smb_message_echoes' | 'history' | 'smb_app_state_sync' | 'account_update' | ...
  phoneNumberId: string | null;   // value.metadata.phone_number_id (account_update has none)
  displayPhone: string | null;    // value.metadata.display_phone_number, digits only
  value: unknown;                 // the raw change value
}

// ---------------------------------------------------------------- jids

/** Phone digits -> '971501234567@s.whatsapp.net' (same jid Baileys uses, so both channels dedupe). */
export const phoneJid = (digits: string): string => `${digits}@s.whatsapp.net`;
/** BSUID (business-scoped user id, when Meta hides the phone) -> '<bsuid>@bsuid'. */
export const bsuidJid = (userId: string): string => `${userId}@bsuid`;

// ---------------------------------------------------------------- 24-hour window

export interface WindowState {
  open: boolean;
  /** ms epoch when the window closes; null when there is no window */
  expiresAtMs: number | null;
  reason: 'open' | 'window_closed' | 'no_window';
}

// ---------------------------------------------------------------- switch state machine (plan 5.3, R11)

export type SwitchState =
  | 'web_linked'          // Web (Baileys) mode, normal
  | 'unlink_pending'      // agent started Embedded Signup; Meta will unlink our Web session; sends held
  | 'coexist_onboarded'   // signup finished; syncing contacts/history and verifying; sends held
  | 'api_active'          // official mode: the Cloud API is the only sender
  | 'observer_relinked'   // optional: Web session re-linked READ-ONLY next to the Cloud API; cloud still the only sender
  | 'web_relink_needed';  // way back: partner removed; Web mode again but needs a FRESH link (never old creds)

/** Which channel may send right now. Exactly one, or none while switching (R11). */
export type SendChannel = 'web' | 'cloud' | 'none';

export interface SwitchSnapshot {
  state: SwitchState;
  sendChannel: SendChannel;
  wabaId: string | null;
  phoneNumberId: string | null;
  signupStartedAtMs: number | null;
  onboardedAtMs: number | null;
  contactsRequestId: string | null;
  historyRequestId: string | null;
  historyDeclined: boolean;
  verified: boolean;
  syncDeadlineMissed: boolean;
  /** the Web socket closed while switching: the old Web login is dead and must never be reused */
  webUnlinked: boolean;
  /** last account_update reason that sent us back to web (e.g. PRIMARY_INACTIVITY), for the banner */
  lastRemovalReason: string | null;
}

export type SwitchEvent =
  | { type: 'start_signup'; checklistAccepted: boolean }
  | { type: 'signup_cancelled' }
  | { type: 'web_closed'; code: number | null }
  | { type: 'signup_finished'; wabaId: string; phoneNumberId: string }
  | { type: 'contacts_sync_requested'; requestId: string }
  | { type: 'history_sync_requested'; requestId: string }
  | { type: 'history_declined' }
  | { type: 'verified'; isOnBizApp: boolean; platformType: string | null }
  | { type: 'account_update'; event: string; reason: string | null }
  | { type: 'observer_linked'; allowed: boolean }
  | { type: 'observer_unlinked' }
  | { type: 'fresh_web_linked' }
  | { type: 'tick' };

export type SwitchEffect =
  | 'hold_sends'                  // outbox: pause sends for this number
  | 'resume_sends'                // outbox: send on snapshot.sendChannel
  | 'expect_web_close'            // connector: the coming socket close is expected, raise no alarm
  | 'request_contacts_sync'       // run smb_app_data smb_app_state_sync (once)
  | 'request_history_sync'        // run smb_app_data history (once)
  | 'verify_number'               // GET is_on_biz_app, platform_type
  | 'alert_sync_deadline_missed'  // 24 h passed without both syncs: agent must re-onboard
  | 'warn_history_declined'       // tell the agent history was not shared
  | 'discard_web_creds'           // delete the logged-out Web login; never reuse it
  | 'start_fresh_web_link'        // show a fresh QR / pairing code
  | 'web_read_only'               // connector: observer mode, never send from Web
  | 'web_send_enabled'            // connector: Web may send again
  | 'stop_web_observer'
  | 'banner_account_update';      // show the account_update banner

export type SwitchResult =
  | { ok: true; snapshot: SwitchSnapshot; effects: SwitchEffect[] }
  | { ok: false; snapshot: SwitchSnapshot; error: string };

export const SYNC_WINDOW_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- send rate (T8)

/** Coexistence numbers: vendor-stated ceiling of 20 messages per second. */
export const MAX_SENDS_PER_SEC = 20;
