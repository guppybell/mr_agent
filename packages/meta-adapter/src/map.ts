// Webhook payload -> CloudEvent[] (Meta Cloud API, coexistence). Pure: no I/O, never throws.
// Contract: packages/meta-adapter/test/map.test.ts (header comment) and docs/CONTRACTS.md.
import type { NormalizedMessage, NormalizedType } from '@mr-agent/core';
import { bsuidJid, phoneJid, META_CODES } from './types';
import type { CloudEvent, CloudRaw, WebhookChange } from './types';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** First element of an array field as an object, else null. */
const firstObj = (v: unknown): Obj | null => {
  const first = arr(v)[0];
  return isObj(first) ? first : null;
};

/** Digits only ('+971 50 000 0000' -> '971500000000'); null when there is no digit. */
const digits = (v: unknown): string | null => {
  const s = str(v);
  if (s === null) return null;
  const d = s.replace(/\D/g, '');
  return d === '' ? null : d;
};

/** Number when v is a finite number or numeric string, else 0 (mirrors core's timestamp rule). */
const num = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return 0;
    const n = Number(t);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
};

const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------- splitWebhook

/** Flattens body.entry[].changes[] in order. Anything malformed is skipped. */
export function splitWebhook(body: unknown): WebhookChange[] {
  if (!isObj(body) || body.object !== 'whatsapp_business_account') return [];
  const out: WebhookChange[] = [];
  for (const entry of arr(body.entry)) {
    if (!isObj(entry)) continue;
    const wabaId = str(entry.id);
    for (const change of arr(entry.changes)) {
      if (!isObj(change)) continue;
      const field = str(change.field);
      if (field === null) continue;
      const value = change.value;
      const metadata = isObj(value) && isObj(value.metadata) ? value.metadata : null;
      const phoneNumberId = metadata ? str(metadata.phone_number_id) : null;
      const displayPhone = metadata ? digits(metadata.display_phone_number) : null;
      out.push({ wabaId, field, phoneNumberId, displayPhone, value });
    }
  }
  return out;
}

// ---------------------------------------------------------------- message mapping

const MEDIA_FIELDS = {
  image: 'image',
  video: 'video',
  audio: 'audio',
  document: 'document',
  sticker: 'sticker',
} as const;

type MediaKey = keyof typeof MEDIA_FIELDS;

const mediaKey = (type: string | null): MediaKey | null =>
  type !== null && Object.prototype.hasOwnProperty.call(MEDIA_FIELDS, type) ? (type as MediaKey) : null;

/** Type/text/media for one Cloud API message object (same rules for inbound, echoes and history). */
function mapContent(m: Obj): { type: NormalizedType; text: string | null; media: NormalizedMessage['media'] } {
  const t = str(m.type);
  switch (t) {
    case 'text': {
      const body = isObj(m.text) ? m.text : null;
      return { type: 'text', text: body ? str(body.body) : null, media: null };
    }
    case 'image':
    case 'video':
    case 'document': {
      const media = isObj(m[t]) ? m[t] : null;
      return {
        type: t,
        text: media ? str(media.caption) : null,
        media: {
          mimetype: media ? str(media.mime_type) ?? null : null,
          fileName: t === 'document' && media ? str(media.filename) ?? null : null,
          sizeBytes: null,
          seconds: null,
        },
      };
    }
    case 'audio': {
      const media = isObj(m.audio) ? m.audio : null;
      return {
        type: media && media.voice === true ? 'voice' : 'audio',
        text: null,
        media: {
          mimetype: media ? str(media.mime_type) ?? null : null,
          fileName: null,
          sizeBytes: null,
          seconds: null,
        },
      };
    }
    case 'sticker': {
      const media = isObj(m.sticker) ? m.sticker : null;
      return {
        type: 'sticker',
        text: null,
        media: {
          mimetype: media ? str(media.mime_type) ?? null : null,
          fileName: null,
          sizeBytes: null,
          seconds: null,
        },
      };
    }
    case 'reaction': {
      const r = isObj(m.reaction) ? m.reaction : null;
      return { type: 'reaction', text: r ? str(r.emoji) ?? '' : '', media: null };
    }
    case 'button': {
      const b = isObj(m.button) ? m.button : null;
      return { type: 'text', text: b ? str(b.text) : null, media: null };
    }
    case 'interactive': {
      const i = isObj(m.interactive) ? m.interactive : null;
      let text: string | null = null;
      if (i) {
        if (isObj(i.button_reply)) text = str(i.button_reply.title);
        else if (isObj(i.list_reply)) text = str(i.list_reply.title);
      }
      return { type: 'text', text, media: null };
    }
    default:
      // location, contacts, unsupported, order, ...
      return { type: 'unsupported', text: null, media: null };
  }
}

/** Reaction/revoke/edit target ids, read from the message. */
function targetOf(m: Obj): string | null {
  const type = str(m.type);
  if (type === 'reaction') return isObj(m.reaction) ? str(m.reaction.message_id) : null;
  if (type === 'revoke') return isObj(m.revoke) ? str(m.revoke.original_message_id) : null;
  if (type === 'edit') return isObj(m.edit) ? str(m.edit.original_message_id) : null;
  return null;
}

/** The text of an echo edit: the new message body or its caption. */
function editText(m: Obj): string | null {
  const edit = isObj(m.edit) ? m.edit : null;
  if (!edit || !isObj(edit.message)) return null;
  const inner = edit.message;
  if (isObj(inner.text)) return str(inner.text.body);
  for (const key of ['image', 'video', 'document'] as const) {
    if (isObj(inner[key])) return str(inner[key].caption);
  }
  return null;
}

/** mediaId for CloudRaw: the media object's id for media types, else null. */
function mediaIdOf(m: Obj): string | null {
  const key = mediaKey(str(m.type));
  if (key === null) return null;
  const media = isObj(m[key]) ? m[key] : null;
  return media ? str(media.id) : null;
}

interface MessageCtx {
  chatJid: string;
  source: 'live' | 'history';
  fromMe: boolean;
  senderJid: string | null;
  senderAltJid: string | null;
  pushName: string | null;
  phoneNumberId: string | null;
}

function buildMessage(m: Obj, ctx: MessageCtx): NormalizedMessage {
  const type = str(m.type);
  const content = mapContent(m);
  // Echo revoke/edit map to their own types on top of the common mapping.
  let outType: NormalizedType = content.type;
  let text = content.text;
  if (type === 'revoke') {
    outType = 'revoke';
    text = null;
  } else if (type === 'edit') {
    outType = 'edit';
    text = editText(m);
  }
  const quoted = isObj(m.context) ? str(m.context.id) : null;
  return {
    waId: str(m.id) ?? '',
    chatJid: ctx.chatJid,
    isGroup: false,
    fromMe: ctx.fromMe,
    senderJid: ctx.senderJid,
    senderAltJid: ctx.senderAltJid,
    tsSec: num(m.timestamp),
    pushName: ctx.pushName,
    type: outType,
    text,
    quotedId: quoted,
    mentions: [],
    media: content.media,
    viewOnce: false,
    ephemeral: false,
    targetId: targetOf(m),
    expirationSec: null,
  };
}

function messageEvent(
  message: NormalizedMessage,
  ctx: Pick<MessageCtx, 'source' | 'phoneNumberId'>,
  raw: Obj,
): CloudEvent | null {
  if (message.waId === '') return null;
  const rawOut: CloudRaw = { phoneNumberId: ctx.phoneNumberId, mediaId: mediaIdOf(raw), message: raw };
  return { type: 'message', source: ctx.source, message, raw: rawOut };
}

/** The bare BSUID user id of a message (from_user_id), ignoring the jid suffix. */
const userIdOf = (m: Obj): string | null => {
  const uid = str(m.from_user_id);
  return uid === null || uid === '' ? null : uid;
};

/** Splits a chat address out of a message-like object: `from` -> phone, else `<idField>` -> bsuid. */
function chatOf(m: Obj, fromField: string, userIdField: string): { chatJid: string; phone: string | null } | null {
  const phone = digits(m[fromField]);
  if (phone !== null) return { chatJid: phoneJid(phone), phone };
  const uid = str(m[userIdField]);
  if (uid !== null && uid !== '') return { chatJid: bsuidJid(uid), phone: null };
  return null;
}

/** The contacts[] entry for a message: by wa_id === from, else by user_id === from_user_id. */
function contactFor(contacts: unknown[], from: string | null, fromUserId: string | null): Obj | null {
  for (const c of contacts) {
    if (!isObj(c)) continue;
    const waId = str(c.wa_id);
    const uid = str(c.user_id);
    if (from !== null && waId === from) return c;
    if (fromUserId !== null && uid === fromUserId) return c;
  }
  // second pass: any entry whose user_id matches the message's from_user_id
  if (fromUserId !== null) {
    for (const c of contacts) {
      if (isObj(c) && str(c.user_id) === fromUserId) return c;
    }
  }
  return null;
}

function mapInboundMessages(value: Obj, change: WebhookChange, source: 'live' | 'history', phoneNumberId: string | null): CloudEvent[] {
  const contacts = arr(value.contacts);
  const out: CloudEvent[] = [];
  const inbound = (m: Obj): CloudEvent[] => {
    const res: CloudEvent[] = [];
    const from = str(m.from);
    const fromUserId = userIdOf(m);
    const chat = from !== null || fromUserId !== null
      ? { chatJid: from !== null ? phoneJid(from) : bsuidJid(fromUserId as string), phone: from }
      : null;
    if (!chat) return res;
    const contact = contactFor(contacts, from, fromUserId);
    // senderAltJid: the BSUID when the phone is known (from present) and a user id is known.
    const altUid = from !== null ? fromUserId ?? (contact ? str(contact.user_id) : null) : null;
    const profile = contact && isObj(contact.profile) ? str(contact.profile.name) : null;
    const message = buildMessage(m, {
      chatJid: chat.chatJid,
      source,
      fromMe: false,
      senderJid: chat.chatJid,
      senderAltJid: altUid !== null && altUid !== '' ? bsuidJid(altUid) : null,
      pushName: profile,
      phoneNumberId,
    });
    const ev = messageEvent(message, { source, phoneNumberId }, m);
    if (!ev) return res;
    res.push(ev);
    const err = firstObj(m.errors);
    const code = err ? numOrNull(err.code) : null;
    if (code !== null) {
      res.push({
        type: 'unsupported_notice',
        waMessageId: message.waId,
        code,
        firstContact: code === META_CODES.firstContactOrCompanion,
      });
    }
    return res;
  };

  for (const m of arr(value.messages)) {
    if (isObj(m)) out.push(...inbound(m));
  }
  if (change.field === 'history') {
    // media asset webhooks on the history field: inbound mapping, source 'history'
    return out;
  } else {
    for (const s of arr(value.statuses)) {
      if (isObj(s)) out.push(...mapStatus(s));
    }
  }
  return out;
}

function mapStatus(s: Obj): CloudEvent[] {
  const id = str(s.id);
  if (id === null || id === '') return [];
  const phone = digits(s.recipient_id);
  const uid = str(s.recipient_user_id);
  const chatJid = phone !== null ? phoneJid(phone) : uid !== null && uid !== '' ? bsuidJid(uid) : null;
  if (chatJid === null) return [];
  const status = str(s.status);
  switch (status) {
    case 'delivered':
    case 'read':
    case 'played':
      return [{ type: 'receipt', chatJid, waMessageId: id, status, byJid: null }];
    case 'sent':
      return [{ type: 'sent', waMessageId: id, chatJid }];
    case 'failed': {
      const err = firstObj(s.errors);
      const code = err ? numOrNull(err.code) : null;
      return [{ type: 'send_failed', waMessageId: id, chatJid, code, templateRequired: code === META_CODES.reengagement }];
    }
    default:
      return [];
  }
}

function mapEchoes(value: Obj, phoneNumberId: string | null): CloudEvent[] {
  const out: CloudEvent[] = [];
  for (const m of arr(value.message_echoes)) {
    if (!isObj(m)) continue;
    const chat = chatOf(m, 'to', 'to_user_id');
    if (!chat) continue;
    const message = buildMessage(m, {
      chatJid: chat.chatJid,
      source: 'live',
      fromMe: true,
      senderJid: null,
      senderAltJid: null,
      pushName: null,
      phoneNumberId,
    });
    const ev = messageEvent(message, { source: 'live', phoneNumberId }, m);
    if (ev) out.push(ev);
  }
  return out;
}

function mapHistory(value: Obj, change: WebhookChange): CloudEvent[] {
  const out: CloudEvent[] = [];
  for (const item of arr(value.history)) {
    if (!isObj(item)) continue;
    for (const err of arr(item.errors)) {
      if (isObj(err) && numOrNull(err.code) === META_CODES.historyDeclined) {
        out.push({ type: 'history_declined', code: META_CODES.historyDeclined });
      }
    }
    const threads = arr(item.threads);
    for (const thread of threads) {
      if (!isObj(thread)) continue;
      const phone = digits(thread.id);
      const ctxUid = isObj(thread.context) ? str(thread.context.user_id) : null;
      const chatJid =
        phone !== null ? phoneJid(phone) : ctxUid !== null && ctxUid !== '' ? bsuidJid(ctxUid) : null;
      if (chatJid === null) continue;
      const messages = arr(thread.messages);
      for (const m of messages) {
        if (!isObj(m)) continue;
        const from = digits(m.from);
        // fromMe when the business number wrote it; history never says that explicitly.
        const fromMe = from !== null && change.displayPhone !== null && from === change.displayPhone;
        if (str(m.type) === 'media_placeholder') {
          const message: NormalizedMessage = {
            waId: str(m.id) ?? '',
            chatJid,
            isGroup: false,
            fromMe,
            senderJid: fromMe ? null : chatJid,
            senderAltJid: null,
            tsSec: num(m.timestamp),
            pushName: null,
            type: 'unsupported',
            text: null,
            quotedId: isObj(m.context) ? str(m.context.id) : null,
            mentions: [],
            media: null,
            viewOnce: false,
            ephemeral: false,
            targetId: null,
            expirationSec: null,
          };
          const ev = messageEvent(message, { source: 'history', phoneNumberId: change.phoneNumberId }, m);
          if (ev) out.push(ev);
          continue;
        }
        const message = buildMessage(m, {
          chatJid,
          source: 'history',
          fromMe,
          senderJid: fromMe ? null : chatJid,
          senderAltJid: null,
          pushName: null,
          phoneNumberId: change.phoneNumberId,
        });
        const ev = messageEvent(message, { source: 'history', phoneNumberId: change.phoneNumberId }, m);
        if (ev) out.push(ev);
      }
    }
    if (isObj(item.metadata)) {
      const percent = numOrNull(item.metadata.progress);
      out.push({ type: 'history_progress', percent, done: percent === 100 });
    }
  }
  return out;
}

function mapStateSync(value: Obj): CloudEvent[] {
  const out: CloudEvent[] = [];
  for (const s of arr(value.state_sync)) {
    if (!isObj(s) || s.type !== 'contact') continue;
    const c = isObj(s.contact) ? s.contact : null;
    const action = str(s.action);
    if (action !== 'add' && action !== 'remove') continue;
    out.push({
      type: 'contact_sync',
      action,
      userId: c ? str(c.user_id) : null,
      phone: c ? str(c.phone_number) : null,
      name: c ? str(c.full_name) : null,
    });
  }
  return out;
}

function mapAccountUpdate(value: Obj, change: WebhookChange): CloudEvent[] {
  const event = str(value.event);
  if (event === null) return [];
  const info = isObj(value.disconnection_info) ? value.disconnection_info : null;
  const wabaInfo = isObj(value.waba_info) ? value.waba_info : null;
  return [
    {
      type: 'account_update',
      event,
      reason: info ? str(info.reason) : null,
      initiatedBy: info ? str(info.initiated_by) : null,
      wabaId: wabaInfo ? str(wabaInfo.waba_id) ?? change.wabaId : change.wabaId,
    },
  ];
}

// ---------------------------------------------------------------- mapChange / mapWebhook

/** One flattened change -> its events. Unknown fields and malformed values give []. */
export function mapChange(change: WebhookChange): CloudEvent[] {
  try {
    if (!isObj(change) || typeof change.field !== 'string') return [];
    const value = change.value;
    if (!isObj(value)) return [];
    const phoneNumberId = str(change.phoneNumberId);
    switch (change.field) {
      case 'messages':
        return mapInboundMessages(value, change, 'live', phoneNumberId);
      case 'smb_message_echoes':
        return mapEchoes(value, phoneNumberId);
      case 'history': {
        const out = mapHistory(value, change);
        // media asset webhooks may carry messages[] directly on the history value
        if (arr(value.messages).length > 0) out.push(...mapInboundMessages(value, change, 'history', phoneNumberId));
        return out;
      }
      case 'smb_app_state_sync':
        return mapStateSync(value);
      case 'account_update':
        return mapAccountUpdate(value, change);
      default:
        return [];
    }
  } catch {
    return [];
  }
}

export function mapWebhook(body: unknown): CloudEvent[] {
  try {
    return splitWebhook(body).flatMap(mapChange);
  } catch {
    return [];
  }
}
