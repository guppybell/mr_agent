// CONTRACT (S7 lead): pure mapping from WAHA (GOWS engine) shapes to our engine seam types.
// No I/O, never throws on unknown input. Tests: test/map.test.ts (they are the spec; read them).
//
// Canonical jids are Baileys-style, so rows stored through WAHA match rows stored through Baileys:
//   '971501234567@c.us'  <->  '971501234567@s.whatsapp.net';  '@g.us', '@lid', '@newsletter' unchanged.
//
// export function toBaileysJid(jid: string): string
// export function toWahaJid(jid: string): string
// export interface ParsedWahaId { fromMe: boolean; chatJid: string; keyId: string; participant: string | null }
// export function parseWahaMessageId(id: unknown): ParsedWahaId | null
//   'false_971501234567@c.us_3EB0AB'                 -> { fromMe:false, chatJid:'971501234567@s.whatsapp.net', keyId:'3EB0AB', participant:null }
//   'true_120363000000000000@g.us_ABC_971509999999@c.us' -> { fromMe:true, chatJid:'120363000000000000@g.us', keyId:'ABC', participant:'971509999999@s.whatsapp.net' }
//   an object { _serialized: '...' } is read like the string; anything else (no 'true_'/'false_' prefix) -> null
// export function serializeWahaId(fromMe: boolean, chatJid: string, keyId: string, participant?: string | null): string
//   inverse of parseWahaMessageId (jids converted back to WAHA form)
// export function mapStatus(status: unknown): ConnectionState
//   'WORKING' -> 'open'; 'FAILED' | 'STOPPED' -> 'close'; everything else -> 'connecting'
// export function restrictionFromMe(me: unknown): Restriction | null
//   reads me.messageCapping.cappingStatus and me.reachoutTimelock.isActive; null when neither field is present.
//   precedence: CAPPED -> 'capped', SECOND_WARNING -> 'second_warning', timelock active -> 'timelock',
//   FIRST_WARNING -> 'first_warning', else 'none'
// export function mapMessage(payload: unknown): NormalizedMessage | null      (null when there is no usable id)
// export function mapGroup(raw: unknown, meJid?: string | null): GroupInfo | null   (GOWS and v2 shapes)
// export function mapWebhook(envelope: unknown): EngineEvent[]                 (unknown events -> [])
import type { NormalizedMessage, Restriction } from '@mr-agent/core';
import type { EngineEvent, GroupInfo, ConnectionState } from '@mr-agent/shared';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const WAHA_DM = '@c.us';
const BAILEYS_DM = '@s.whatsapp.net';

/** '9715...@c.us' -> '9715...@s.whatsapp.net'; every other domain is left alone. */
export function toBaileysJid(jid: string): string {
  return jid.endsWith(WAHA_DM) ? `${jid.slice(0, -WAHA_DM.length)}${BAILEYS_DM}` : jid;
}

/** '9715...@s.whatsapp.net' -> '9715...@c.us'; every other domain is left alone. */
export function toWahaJid(jid: string): string {
  return jid.endsWith(BAILEYS_DM) ? `${jid.slice(0, -BAILEYS_DM.length)}${WAHA_DM}` : jid;
}

export interface ParsedWahaId {
  fromMe: boolean;
  chatJid: string;
  keyId: string;
  participant: string | null;
}

const isJid = (v: string): boolean => /^[^@\s]+@[^@\s]+$/.test(v);

/** WAHA serialised ids: '<true|false>_<chatJid>_<keyId>[_<participantJid>]'. */
export function parseWahaMessageId(id: unknown): ParsedWahaId | null {
  const raw = isObj(id) ? str(id._serialized) : str(id);
  if (raw === null) return null;
  const parts = raw.split('_');
  if (parts.length < 3) return null;
  const [prefix, chatJid, keyId, participantJid] = parts;
  if (prefix !== 'true' && prefix !== 'false') return null;
  if (!chatJid || !keyId || !isJid(chatJid)) return null;
  const participant = participantJid && isJid(participantJid) ? participantJid : null;
  return {
    fromMe: prefix === 'true',
    chatJid: toBaileysJid(chatJid),
    keyId,
    participant: participant === null ? null : toBaileysJid(participant),
  };
}

/** Inverse of parseWahaMessageId (jids written back in WAHA form). */
export function serializeWahaId(fromMe: boolean, chatJid: string, keyId: string, participant?: string | null): string {
  const base = `${fromMe ? 'true' : 'false'}_${toWahaJid(chatJid)}_${keyId}`;
  return participant ? `${base}_${toWahaJid(participant)}` : base;
}

/** WAHA session statuses -> our connection states. */
export function mapStatus(status: unknown): ConnectionState {
  if (status === 'WORKING') return 'open';
  if (status === 'FAILED' || status === 'STOPPED') return 'close';
  return 'connecting';
}

/**
 * Reads the account-level restrictions WAHA reports in `me` (message capping + reachout time-lock).
 * Returns null when neither field is present; precedence as documented in the header.
 */
export function restrictionFromMe(me: unknown): Restriction | null {
  if (!isObj(me)) return null;
  const capping = isObj(me.messageCapping) ? me.messageCapping : null;
  const timelock = isObj(me.reachoutTimelock) ? me.reachoutTimelock : null;
  if (capping === null && timelock === null) return null;
  const status = capping ? str(capping.cappingStatus) : null;
  const timelockActive = timelock !== null && timelock.isActive === true;
  if (status === 'CAPPED') return 'capped';
  if (status === 'SECOND_WARNING') return 'second_warning';
  if (timelockActive) return 'timelock';
  if (status === 'FIRST_WARNING') return 'first_warning';
  return 'none';
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Milliseconds (WAHA/Baileys timestamps) -> seconds. */
function timestampSec(v: unknown): number {
  const n = toNumber(v);
  if (n === null || n <= 0) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

function pushNameOf(p: Obj): string | null {
  const direct = str(p.notifyName) ?? str(p.pushName);
  if (direct !== null) return direct;
  const data = isObj(p._data) ? p._data : null;
  if (data) {
    const info = isObj(data.Info) ? data.Info : null;
    if (info && typeof info.PushName === 'string') return info.PushName;
  }
  return null;
}

function mediaTypeOf(mimetype: string | null): NormalizedMessage['type'] {
  const mime = mimetype ?? '';
  if (mime === 'image/webp') return 'sticker';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return mime.includes('ogg') || mime.includes('opus') ? 'voice' : 'audio';
  return 'document';
}

/** Base fields shared by every mapped message; null when the id is unusable. */
function baseMessage(payload: unknown): NormalizedMessage | null {
  if (!isObj(payload)) return null;
  const parsed = parseWahaMessageId(payload.id);
  const plainId = typeof payload.id === 'string' && payload.id !== '' && !parseWahaMessageId(payload.id) ? payload.id : null;
  const keyId = parsed ? parsed.keyId : plainId;
  if (keyId === null) return null;

  const fromMe = payload.fromMe === true || (parsed ? parsed.fromMe : false);
  const chatRaw = parsed
    ? parsed.chatJid
    : str(fromMe ? payload.to : payload.from) ?? str(payload.from) ?? str(payload.to) ?? '';
  const chatJid = toBaileysJid(chatRaw);
  const isGroup = chatJid.endsWith('@g.us');

  const participantRaw = parsed && parsed.participant ? parsed.participant : str(payload.participant) ?? str(payload.author);
  const participant = participantRaw ? toBaileysJid(participantRaw) : null;
  const senderJid = fromMe ? null : isGroup ? participant : chatJid;

  const mentionsRaw = Array.isArray(payload.mentionedIds) ? payload.mentionedIds : [];
  const mentions = mentionsRaw.filter((j): j is string => typeof j === 'string').map(toBaileysJid);

  return {
    waId: keyId,
    chatJid,
    isGroup,
    fromMe,
    senderJid,
    senderAltJid: null,
    tsSec: timestampSec(payload.timestamp),
    pushName: pushNameOf(payload),
    type: 'unsupported',
    text: null,
    quotedId: null,
    mentions,
    media: null,
    viewOnce: payload.isViewOnce === true || payload.viewOnce === true,
    ephemeral: payload.isEphemeral === true,
    targetId: null,
    expirationSec: null,
  };
}

/** One WAHA message payload (how-to/receive-messages shape) -> our normalised message. */
export function mapMessage(payload: unknown): NormalizedMessage | null {
  const out = baseMessage(payload);
  if (!isObj(payload)) return out;
  if (!out) return null;

  const reply = isObj(payload.replyTo) ? payload.replyTo : null;
  if (reply) out.quotedId = parseWahaMessageId(reply.id)?.keyId ?? null;

  const body = str(payload.body);
  const media = isObj(payload.media) ? payload.media : null;
  if (payload.hasMedia === true && media) {
    const mimetype = str(media.mimetype);
    out.type = mediaTypeOf(mimetype);
    out.text = body !== null && body !== '' ? body : null;
    out.media = {
      mimetype,
      fileName: str(media.filename) ?? str(media.fileName),
      sizeBytes: toNumber(media.filesize) ?? toNumber(media.fileLength),
      seconds: toNumber(media.seconds),
    };
  } else if (body !== null && body !== '') {
    out.type = 'text';
    out.text = body;
  }
  return out;
}

function groupJidOf(raw: Obj): string | null {
  const jid = str(raw.JID) ?? str(raw.id);
  if (jid !== null) return jid;
  const idObj = isObj(raw.id) ? raw.id : null;
  return idObj ? str(idObj._serialized) : null;
}

function mapV2Participants(list: unknown[]): GroupInfo['participants'] {
  const out: GroupInfo['participants'] = [];
  for (const p of list) {
    if (!isObj(p)) continue;
    const rawId = str(p.id) ?? (isObj(p.id) ? str(p.id._serialized) : null);
    if (rawId === null) continue;
    const role = str(p.role);
    if (role === 'left') continue;
    const admin = role === 'admin' || role === 'superadmin' ? (role as 'admin' | 'superadmin') : null;
    out.push({ jid: toBaileysJid(rawId), altJid: null, admin });
  }
  return out;
}

function mapGowsParticipants(list: unknown[]): GroupInfo['participants'] {
  const out: GroupInfo['participants'] = [];
  for (const p of list) {
    if (!isObj(p)) continue;
    const jid = str(p.JID);
    if (jid === null) continue;
    const altJid = str(p.PhoneNumber) ?? str(p.LID);
    const admin = p.IsSuperAdmin === true ? 'superadmin' : p.IsAdmin === true ? 'admin' : null;
    out.push({ jid: toBaileysJid(jid), altJid: altJid === null ? null : toBaileysJid(altJid), admin });
  }
  return out;
}

/** GOWS (whatsmeow GroupInfo) and WAHA v2 group shapes -> GroupInfo. */
export function mapGroup(raw: unknown, meJid?: string | null): GroupInfo | null {
  if (!isObj(raw)) return null;
  const jidRaw = groupJidOf(raw);
  if (jidRaw === null) return null;
  const jid = toBaileysJid(jidRaw);

  const gows = Array.isArray(raw.Participants);
  const listRaw = gows ? (raw.Participants as unknown[]) : Array.isArray(raw.participants) ? raw.participants : [];
  const participants = gows ? mapGowsParticipants(listRaw) : mapV2Participants(listRaw);

  const me = meJid ? toBaileysJid(meJid) : null;
  const agentIsAdmin = me !== null && participants.some(
    (p) => (p.jid === me || p.altJid === me) && p.admin !== null,
  );

  const announce = gows ? raw.IsAnnounce === true : raw.announce === true;
  const ephemeral = toNumber(gows ? raw.DisappearingTimer : raw.ephemeral);
  const parent = str(gows ? raw.LinkedParentJID : raw.parentJid);

  return {
    jid,
    subject: str(raw.Name) ?? str(raw.subject) ?? '',
    size: participants.length,
    announce,
    agentIsAdmin,
    participants,
    ephemeralSec: ephemeral !== null && ephemeral > 0 ? ephemeral : null,
    parentJid: parent !== null && parent !== '' ? toBaileysJid(parent) : null,
  };
}

const RECEIPT_STATUS: Record<number, 'delivered' | 'read' | 'played'> = {
  2: 'delivered',
  3: 'read',
  4: 'played',
};

/** A webhook envelope { event, payload, me } -> zero or more engine events. */
export function mapWebhook(envelope: unknown): EngineEvent[] {
  if (!isObj(envelope)) return [];
  const event = str(envelope.event);
  const payload = envelope.payload;
  if (event === null || !isObj(payload)) return [];
  const out: EngineEvent[] = [];

  switch (event) {
    case 'message':
    case 'message.any': {
      const message = mapMessage(payload);
      if (message) out.push({ type: 'message', source: 'live', message, raw: payload });
      break;
    }
    case 'message.ack': {
      const parsed = parseWahaMessageId(payload.id);
      const ack = toNumber(payload.ack);
      const status = ack === null ? undefined : RECEIPT_STATUS[ack];
      if (parsed && status) {
        const byRaw = str(payload.participant);
        out.push({
          type: 'receipt',
          chatJid: parsed.chatJid,
          waMessageId: parsed.keyId,
          status,
          byJid: byRaw ? toBaileysJid(byRaw) : null,
        });
      }
      break;
    }
    case 'message.edited': {
      const message = mapMessage(payload);
      if (message) {
        message.type = 'edit';
        message.targetId = parseWahaMessageId(payload.editedMessageId)?.keyId ?? null;
        out.push({ type: 'message', source: 'live', message, raw: payload });
      }
      break;
    }
    case 'message.revoked': {
      const after = isObj(payload.after) ? payload.after : null;
      const before = isObj(payload.before) ? payload.before : null;
      const base = after ?? before;
      const parsedBase = base ? parseWahaMessageId(base.id) : null;
      if (base && parsedBase) {
        const message = mapMessage(base) ?? baseMessage(base);
        if (message) {
          const parsedRevoked = parseWahaMessageId(payload.revokedMessageId);
          const beforeParsed = parseWahaMessageId(before?.id);
          message.type = 'revoke';
          message.text = null;
          message.targetId = parsedRevoked?.keyId ?? beforeParsed?.keyId ?? null;
          message.waId = after ? parsedBase.keyId : `revoke-${message.targetId ?? parsedBase.keyId}`;
          out.push({ type: 'message', source: 'live', message, raw: payload });
        }
      }
      break;
    }
    case 'session.status': {
      out.push({ type: 'connection', state: mapStatus(payload.status) });
      const restriction = restrictionFromMe(envelope.me);
      if (restriction !== null && restriction !== 'none') {
        out.push({ type: 'restriction', restriction });
      }
      break;
    }
    default:
      break;
  }

  if (event.startsWith('group.v2.')) {
    const group = isObj(payload.group) ? payload.group : null;
    const jidRaw = group ? groupJidOf(group) : null;
    if (group && jidRaw !== null) {
      const update: Partial<GroupInfo> & { jid: string } = { jid: toBaileysJid(jidRaw) };
      const subject = str(group.subject) ?? str(group.Name);
      if (subject !== null) update.subject = subject;
      if (Array.isArray(group.participants)) {
        const participants = mapV2Participants(group.participants);
        update.size = participants.length;
        update.participants = participants;
      }
      out.push({ type: 'group_update', group: update });
    }
  }

  return out;
}
