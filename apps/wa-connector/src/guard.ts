// Stage 0 safety checks for the prototype control API (BUILD-PLAN.md section 14, Stage 0;
// docs/research/r19-spike-gap-analysis.md findings 1 and 2).
//
// Why: 127.0.0.1 is not a security boundary. Any web page the agent visits can POST to the
// control API (as `text/plain`, so no CORS preflight), and the prototype then sends WhatsApp
// messages from the agent's real number. So the API requires a bearer token, refuses every
// request that carries an Origin header (browsers always send one on cross-origin fetches), and
// refuses a non-local Host (defeats DNS rebinding). Bodies are capped, content type must be
// JSON, and error replies are generic so nothing internal leaks back to the caller.
//
// Pure functions only: no I/O, no imports from baileys, no config reads. Node built-ins only.
import { createHash, timingSafeEqual } from 'node:crypto';

/** Env var holding the control API bearer token; required, at least 16 characters. */
export const TOKEN_ENV = 'CONTROL_TOKEN';
/** Minimum token length. Shorter tokens are refused at startup (a guess we can defend). */
export const MIN_TOKEN_LEN = 16;
/** Maximum request body we accept (64 KiB, as proposed in r19). */
export const MAX_BODY_BYTES = 64 * 1024;
/** The only content type the control API accepts (r19: reject text/plain form-style posts). */
export const JSON_CONTENT_TYPE = 'application/json';

/** Generic replies: never echo the error message, paths or payloads back. */
export const GENERIC_ERRORS = {
  badRequest: 'bad request',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'not found',
  tooLarge: 'payload too large',
  notConnected: 'not connected',
  invalidJson: 'invalid json',
  internal: 'internal error',
} as const;

/** A header value as node passes it: string, array (duplicates) or undefined. */
export type HeaderValue = string | string[] | undefined;

// ---- startup -------------------------------------------------------------------------------

/**
 * Reads and validates the control token from env.
 * Refuses (returns an error) when it is missing, blank, not a string, or shorter than
 * MIN_TOKEN_LEN characters. The token itself is never included in the error message.
 */
export function readControlToken(env: Record<string, string | undefined>): { token: string } | { error: string } {
  const raw = env[TOKEN_ENV];
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { error: `${TOKEN_ENV} is required (refusing to start the control API without it)` };
  }
  const token = raw.trim();
  if (token.length < MIN_TOKEN_LEN) {
    return { error: `${TOKEN_ENV} must be at least ${MIN_TOKEN_LEN} characters (got ${token.length})` };
  }
  return { token };
}

// ---- authorization -------------------------------------------------------------------------

/** Extracts the token from an `Authorization: Bearer <token>` header; null when absent/malformed. */
export function bearerToken(header: HeaderValue): string | null {
  if (typeof header !== 'string') return null;
  const m = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header.trim());
  return m ? m[1] : null;
}

/** Constant-time string compare: hash both sides to a fixed length, then crypto.timingSafeEqual. */
export function safeEqual(provided: string, expected: string): boolean {
  // Hashing first keeps the comparison length-independent and never throws on length mismatch.
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** True when the request carries a valid bearer token. */
export function isAuthorized(authorizationHeader: HeaderValue, expectedToken: string): boolean {
  if (!expectedToken) return false;
  const provided = bearerToken(authorizationHeader);
  if (provided === null) return false;
  return safeEqual(provided, expectedToken);
}

// ---- origin / host -------------------------------------------------------------------------

/** True when the request carries an Origin header of any value (including empty or 'null'). */
export function hasOrigin(originHeader: HeaderValue): boolean {
  // Any Origin header at all: browsers only add one for cross-origin requests, so its mere
  // presence means the caller is a web page, not our backend. 'null' (sandboxed iframes) too.
  return originHeader !== undefined && originHeader !== null;
}

/** Host names the control API may be addressed as. Anything else is refused (DNS rebinding). */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Strips the port from a Host header value and lower-cases it. */
export function hostName(hostHeader: HeaderValue): string | null {
  if (typeof hostHeader !== 'string') return null;
  const h = hostHeader.trim().toLowerCase();
  if (h === '') return null;
  // IPv6 in brackets: [::1] or [::1]:3001
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? null : h.slice(0, end + 1);
  }
  // Bare IPv6 (::1) has several colons and no port; IPv4/hostname:port has exactly one.
  if (h.split(':').length > 2) return h;
  const colon = h.indexOf(':');
  return colon === -1 ? h : h.slice(0, colon);
}

/** True when the Host header names this machine's loopback interface. */
export function isLocalHost(hostHeader: HeaderValue): boolean {
  const name = hostName(hostHeader);
  return name !== null && LOCAL_HOSTS.has(name);
}

// ---- body ----------------------------------------------------------------------------------

/** Parsed Content-Type value without parameters; null when missing. */
export function contentTypeValue(contentTypeHeader: HeaderValue): string | null {
  if (typeof contentTypeHeader !== 'string') return null;
  const v = contentTypeHeader.split(';')[0].trim().toLowerCase();
  return v === '' ? null : v;
}

/** True only for `application/json` (params such as charset are ignored). */
export function isJsonContentType(contentTypeHeader: HeaderValue): boolean {
  return contentTypeValue(contentTypeHeader) === JSON_CONTENT_TYPE;
}

/**
 * Checks a declared body size (Content-Length). `null`/undefined means unknown but allowed
 * (chunked uploads are caught by checkBody). True when the size is acceptable.
 */
export function isBodySizeOk(contentLength: HeaderValue, max = MAX_BODY_BYTES): boolean {
  if (contentLength === undefined || contentLength === null || contentLength === '') return true;
  if (typeof contentLength !== 'string' || !/^\d+$/.test(contentLength.trim())) return false;
  const n = Number(contentLength.trim());
  return Number.isSafeInteger(n) && n >= 0 && n <= max;
}

/**
 * Checks an already-read body. Returns an error name or null when fine.
 * `'tooLarge'` also covers a body that grew past the cap while streaming.
 */
export function checkBody(body: string, opts: { max?: number; declaredLength?: HeaderValue } = {}): 'tooLarge' | null {
  const max = opts.max ?? MAX_BODY_BYTES;
  if (!isBodySizeOk(opts.declaredLength, max)) return 'tooLarge';
  if (Buffer.byteLength(body, 'utf8') > max) return 'tooLarge';
  return null;
}

/** Parses a JSON object body; returns null for invalid JSON or a non-object value. */
export function parseJsonBody(body: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---- the whole gate ------------------------------------------------------------------------

export interface GuardRequest {
  method: string;
  /** Request target, e.g. '/send?x=1'. */
  url: string;
  headers: Record<string, HeaderValue>;
}

export type GuardResult =
  | { ok: true; path: string }
  | { ok: false; status: 400 | 401 | 403 | 405 | 413 | 415; error: string };

/** Lower-cased header lookup (node lower-cases, but tests may not). */
function header(headers: Record<string, HeaderValue>, name: string): HeaderValue {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return v;
  return undefined;
}

/**
 * The control API gate, in the order r19 lists it: Origin refused outright (no exception, even
 * with a valid token), then local Host only, then bearer token, then JSON content type for
 * writes. Returns 400/401/403/405/413/415 with a generic error string, or ok with the path.
 */
export function guardRequest(req: GuardRequest, expectedToken: string): GuardResult {
  const headers = req.headers;
  if (hasOrigin(header(headers, 'origin'))) {
    return { ok: false, status: 403, error: GENERIC_ERRORS.forbidden };
  }
  if (!isLocalHost(header(headers, 'host'))) {
    return { ok: false, status: 403, error: GENERIC_ERRORS.forbidden };
  }
  if (!isAuthorized(header(headers, 'authorization'), expectedToken)) {
    return { ok: false, status: 401, error: GENERIC_ERRORS.unauthorized };
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return { ok: false, status: 405, error: GENERIC_ERRORS.badRequest };
  }
  if (req.method === 'POST') {
    if (!isBodySizeOk(header(headers, 'content-length'))) {
      return { ok: false, status: 413, error: GENERIC_ERRORS.tooLarge };
    }
    if (!isJsonContentType(header(headers, 'content-type'))) {
      return { ok: false, status: 415, error: GENERIC_ERRORS.badRequest };
    }
  }
  let path: string;
  try {
    path = new URL(req.url, 'http://localhost').pathname;
  } catch {
    return { ok: false, status: 400, error: GENERIC_ERRORS.badRequest };
  }
  return { ok: true, path };
}

/** Maps any thrown value to a generic reply body; internal messages never reach the caller. */
export function errorReply(_e: unknown): { error: string } {
  return { error: GENERIC_ERRORS.internal };
}

// ---- privacy: what may be logged or written to data/events.jsonl ---------------------------

/** Length of a string, or null; used instead of the value itself. */
export function len(v: unknown): number | null {
  return typeof v === 'string' ? v.length : null;
}

/** The part of a jid before '@' is a phone number or LID; keep only the server part and length. */
export function jidSummary(jid: unknown): { server: string; len: number } | null {
  if (typeof jid !== 'string' || jid === '') return null;
  const at = jid.lastIndexOf('@');
  // Without an '@' there is no server part to keep, and the whole value may be a phone number.
  if (at === -1 || at === jid.length - 1) return null;
  return { server: jid.slice(at + 1), len: jid.length };
}

/** The phone part of a jid (digits) is personal data: never log it, not even a prefix. */
export function redactJid(jid: unknown): string | null {
  const s = jidSummary(jid);
  return s === null ? null : `…@${s.server}#${s.len}`;
}

/** Last 4 characters only, for debugging ids; empty for short values. */
export function idSuffix(id: unknown): string | null {
  if (typeof id !== 'string' || id.length === 0) return null;
  return id.length <= 4 ? '#' + id.length : '…' + id.slice(-4);
}

/**
 * Builds the `message` line for events.jsonl: ids, types, lengths, flags. Never text, phone
 * numbers, jids as-is, or push names.
 */
export function messageRecord(m: {
  upsertType?: unknown;
  id?: unknown;
  chatJid?: unknown;
  isGroup?: unknown;
  fromMe?: unknown;
  senderJid?: unknown;
  senderAltJid?: unknown;
  tsSec?: unknown;
  pushName?: unknown;
  type?: unknown;
  text?: unknown;
  quotedId?: unknown;
  targetId?: unknown;
  viewOnce?: unknown;
  ephemeral?: unknown;
  media?: unknown;
}): Record<string, unknown> {
  return {
    upsertType: typeof m.upsertType === 'string' ? m.upsertType : null,
    id: typeof m.id === 'string' ? m.id : null,
    chat: jidSummary(m.chatJid),
    group: m.isGroup === true,
    fromMe: m.fromMe === true,
    sender: jidSummary(m.senderJid),
    senderAlt: jidSummary(m.senderAltJid),
    ts: typeof m.tsSec === 'number' && Number.isFinite(m.tsSec) ? m.tsSec : 0,
    pushNameLen: len(m.pushName),
    type: typeof m.type === 'string' ? m.type : null,
    textLen: len(m.text),
    quotedId: typeof m.quotedId === 'string' ? m.quotedId : null,
    targetId: typeof m.targetId === 'string' ? m.targetId : null,
    viewOnce: m.viewOnce === true,
    ephemeral: m.ephemeral === true,
    hasMedia: m.media !== null && m.media !== undefined,
  };
}

/** The pairing-code record: the code goes to the console once, never to a file. */
export function pairingRecord(phone: unknown): { phoneLen: number | null } {
  return { phoneLen: typeof phone === 'string' ? phone.length : null };
}

/**
 * The `label_edit` record: a labels.edit event carries a `Label` ({ id, name, color, deleted });
 * the name is owner content and a phone number can end up in it, so keep ids, flags and the
 * name length only (r19 finding 2, same rule as messageRecord).
 */
export function labelEditRecord(label: {
  id?: unknown;
  name?: unknown;
  color?: unknown;
  deleted?: unknown;
  predefinedId?: unknown;
}): Record<string, unknown> {
  return {
    id: typeof label.id === 'string' ? label.id : null,
    nameLen: len(label.name),
    color: typeof label.color === 'number' && Number.isFinite(label.color) ? label.color : null,
    deleted: label.deleted === true,
    predefinedId: typeof label.predefinedId === 'string' ? label.predefinedId : null,
  };
}

/**
 * The `labels.edit` console line: the event, the label id and the name length only (the id is
 * ours; the name is owner content and may hold a phone number).
 */
export function labelEditLine(label: { id?: unknown; name?: unknown; deleted?: unknown }): string {
  const id = typeof label.id === 'string' ? label.id : '';
  const action = label.deleted === true ? 'deleted' : 'edit';
  return `[label] ${action} ${id} nameLen=${len(label.name) ?? 'null'}`;
}

/**
 * The `label_association` record: the association holds `chatId` (a jid, i.e. a phone number for
 * one-to-one chats) and, for message labels, a `messageId`. Keep the association type, the label
 * id, and summaries/lengths only, never the raw association object.
 */
export function labelAssociationRecord(event: {
  type?: unknown;
  association?: { associationType?: unknown; chatId?: unknown; messageId?: unknown; labelId?: unknown };
}): Record<string, unknown> {
  const association = event.association ?? {};
  return {
    type: typeof event.type === 'string' ? event.type : null,
    associationType: typeof association.associationType === 'string' ? association.associationType : null,
    labelId: typeof association.labelId === 'string' ? association.labelId : null,
    chat: redactJid(association.chatId),
    messageId: idSuffix(association.messageId),
  };
}

/**
 * Prints a jid-free summary of a label association: the event type, the association type and the
 * label id only (the chat jid and the message id at most as their presence).
 */
export function labelAssociationLine(event: {
  type?: unknown;
  association?: { associationType?: unknown; labelId?: unknown };
}): string {
  const association = event.association ?? {};
  const kind = typeof event.type === 'string' ? event.type : '?';
  const at = typeof association.associationType === 'string' ? association.associationType : '?';
  const label = typeof association.labelId === 'string' ? association.labelId : '';
  return `[label] ${kind} ${at} ${label}`;
}
