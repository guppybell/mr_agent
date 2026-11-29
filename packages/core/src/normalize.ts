// Message normaliser: turns one Baileys `WAMessage`-shaped plain object into our internal shape.
// Pure logic only: no baileys import, no I/O. Unknown input must never throw, so every field is
// read defensively from `unknown`.
// Contract: packages/core/test/normalize.test.ts (header comment).

export type NormalizedType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'voice'
  | 'document'
  | 'sticker'
  | 'reaction'
  | 'revoke'
  | 'edit'
  | 'ephemeral_setting'
  | 'unsupported';

export interface NormalizedMedia {
  mimetype: string | null;
  fileName: string | null;
  sizeBytes: number | null;
  seconds: number | null;
}

export interface NormalizedMessage {
  waId: string;
  chatJid: string;
  isGroup: boolean;
  fromMe: boolean;
  /** null when fromMe; group: key.participant; one-to-one: key.remoteJid */
  senderJid: string | null;
  /** group: key.participantAlt; one-to-one: key.remoteJidAlt; else null */
  senderAltJid: string | null;
  /** messageTimestamp in seconds; 0 if missing */
  tsSec: number;
  pushName: string | null;
  type: NormalizedType;
  /** text, caption, reaction emoji, or the new text of an edit; null when none */
  text: string | null;
  quotedId: string | null;
  mentions: string[];
  media: NormalizedMedia | null;
  viewOnce: boolean;
  ephemeral: boolean;
  /** reaction / revoke / edit: the id of the message it points at */
  targetId: string | null;
  /** ephemeral_setting: the new timer in seconds (0 = off) */
  expirationSec: number | null;
}

/** Minimal local view of a Baileys-shaped input object; fields are read defensively from it. */
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const bool = (v: unknown): boolean => v === true;

// Containers that hold a nested `.message` (each may be wrapped in any other).
const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
] as const;
const VIEW_ONCE_WRAPPERS = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']);

/**
 * Reads a numeric value that may be a number, a numeric string, or a protobuf Long-like object
 * ({low, high}). Long: low is read as unsigned 32-bit, value = low + high * 2^32.
 */
function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  if (isObj(v)) {
    const { low, high } = v;
    if (typeof low !== 'number' && typeof high !== 'number') return null;
    const lo = typeof low === 'number' && Number.isFinite(low) ? low >>> 0 : 0;
    const hi = typeof high === 'number' && Number.isFinite(high) ? high : 0;
    return lo + hi * 2 ** 32;
  }
  return null;
}

function timestampSec(v: unknown): number {
  return toNumber(v) ?? 0;
}

/** Returns the content object plus the booleans implied by the wrappers it was found in. */
function unwrap(content: Obj): { content: Obj; viewOnce: boolean; ephemeral: boolean } {
  let current = content;
  let viewOnce = false;
  let ephemeral = false;
  // Bounded loop so a (theoretical) self-referencing wrapper can never hang us.
  for (let i = 0; i < 64; i++) {
    const wrapper = WRAPPERS.find((name) => isObj(current[name]));
    if (!wrapper) break;
    const inner = current[wrapper] as Obj;
    if (VIEW_ONCE_WRAPPERS.has(wrapper)) viewOnce = true;
    if (wrapper === 'ephemeralMessage') ephemeral = true;
    if (!isObj(inner.message)) break;
    current = inner.message;
  }
  return { content: current, viewOnce, ephemeral };
}

function emptyResult(): NormalizedMessage {
  return {
    waId: '',
    chatJid: '',
    isGroup: false,
    fromMe: false,
    senderJid: null,
    senderAltJid: null,
    tsSec: 0,
    pushName: null,
    type: 'unsupported',
    text: null,
    quotedId: null,
    mentions: [],
    media: null,
    viewOnce: false,
    ephemeral: false,
    targetId: null,
    expirationSec: null,
  };
}

/** Normalises one Baileys-shaped message; returns null when the message is unusable. */
export function normalizeMessage(m: unknown): NormalizedMessage | null {
  if (!isObj(m)) return null;

  const key = isObj(m.key) ? m.key : null;
  if (!key) return null;
  const waId = str(key.id);
  const chatJid = str(key.remoteJid);
  if (!waId || !chatJid) return null;
  // Status updates are broadcast stories, not chat messages.
  if (chatJid === 'status@broadcast') return null;
  if (!isObj(m.message) || Object.keys(m.message).length === 0) return null;

  const isGroup = chatJid.endsWith('@g.us');
  const fromMe = bool(key.fromMe);
  const { content, viewOnce: wrappedViewOnce, ephemeral: wrappedEphemeral } = unwrap(m.message);

  const out = emptyResult();
  out.waId = waId;
  out.chatJid = chatJid;
  out.isGroup = isGroup;
  out.fromMe = fromMe;
  const participant = str(key.participant);
  const participantAlt = str(key.participantAlt);
  const remoteJidAlt = str(key.remoteJidAlt);
  if (!fromMe) {
    out.senderJid = isGroup ? participant : chatJid;
    out.senderAltJid = isGroup ? participantAlt : remoteJidAlt;
  }
  out.tsSec = timestampSec(m.messageTimestamp);
  out.pushName = str(m.pushName);
  out.viewOnce = wrappedViewOnce;

  // contextInfo lives on whichever content message we ended up with.
  const anyContent = content as Obj;
  const contextInfo = Object.values(anyContent).find(isObj)?.contextInfo;
  const ctx = isObj(contextInfo) ? contextInfo : null;
  out.quotedId = ctx ? str(ctx.stanzaId) : null;
  out.mentions = ctx && Array.isArray(ctx.mentionedJid)
    ? ctx.mentionedJid.filter((j): j is string => typeof j === 'string')
    : [];
  const expiration = ctx ? toNumber(ctx.expiration) : null;
  out.ephemeral = wrappedEphemeral || (expiration !== null && expiration > 0);

  mapContent(out, anyContent);
  if (out.viewOnce) out.viewOnce = true;

  return out;
}

function mediaOf(content: Obj): NormalizedMedia {
  return {
    mimetype: str(content.mimetype),
    fileName: str(content.fileName),
    sizeBytes: toNumber(content.fileLength),
    seconds: toNumber(content.seconds),
  };
}

function mapContent(out: NormalizedMessage, content: Obj): void {
  const conversation = str(content.conversation);
  if (conversation !== null) {
    out.type = 'text';
    out.text = conversation;
  } else if (isObj(content.extendedTextMessage)) {
    out.type = 'text';
    out.text = str(content.extendedTextMessage.text);
  } else if (isObj(content.imageMessage)) {
    out.type = 'image';
    out.text = str(content.imageMessage.caption);
    out.media = mediaOf(content.imageMessage);
    if (bool(content.imageMessage.viewOnce)) out.viewOnce = true;
  } else if (isObj(content.videoMessage)) {
    out.type = 'video';
    out.text = str(content.videoMessage.caption);
    out.media = mediaOf(content.videoMessage);
    if (bool(content.videoMessage.viewOnce)) out.viewOnce = true;
  } else if (isObj(content.audioMessage)) {
    out.type = bool(content.audioMessage.ptt) ? 'voice' : 'audio';
    out.text = null;
    out.media = mediaOf(content.audioMessage);
  } else if (isObj(content.documentMessage)) {
    out.type = 'document';
    out.text = str(content.documentMessage.caption);
    out.media = mediaOf(content.documentMessage);
  } else if (isObj(content.stickerMessage)) {
    out.type = 'sticker';
    out.text = null;
    out.media = mediaOf(content.stickerMessage);
  } else if (isObj(content.reactionMessage)) {
    const r = content.reactionMessage;
    out.type = 'reaction';
    // "" means the reaction was removed: keep it as "".
    out.text = str(r.text) ?? '';
    out.targetId = isObj(r.key) ? str(r.key.id) : null;
  } else if (isObj(content.protocolMessage)) {
    mapProtocol(out, content.protocolMessage);
  } else {
    out.type = 'unsupported';
    out.text = null;
  }
}

function mapProtocol(out: NormalizedMessage, p: Obj): void {
  const type = toNumber(p.type);
  if (type === 0) {
    // REVOKE
    out.type = 'revoke';
    out.targetId = isObj(p.key) ? str(p.key.id) : null;
  } else if (type === 14) {
    // MESSAGE_EDIT: new text comes from .editedMessage
    out.type = 'edit';
    out.targetId = isObj(p.key) ? str(p.key.id) : null;
    out.text = editedText(p.editedMessage);
  } else if (type === 3) {
    // EPHEMERAL_SETTING: new disappearing-messages timer, 0 = off
    out.type = 'ephemeral_setting';
    out.expirationSec = toNumber(p.ephemeralExpiration) ?? 0;
  } else {
    out.type = 'unsupported';
    out.text = null;
  }
}

function editedText(edited: unknown): string | null {
  if (!isObj(edited)) return null;
  const conversation = str(edited.conversation);
  if (conversation !== null) return conversation;
  if (isObj(edited.extendedTextMessage)) return str(edited.extendedTextMessage.text);
  for (const field of ['imageMessage', 'videoMessage', 'documentMessage', 'audioMessage']) {
    const media = edited[field];
    if (isObj(media) && typeof media.caption === 'string') return media.caption;
  }
  return null;
}
