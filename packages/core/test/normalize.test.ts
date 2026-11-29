// Contract: packages/core/src/normalize.ts
// Turns one Baileys `WAMessage`-shaped plain object into our internal shape. Do NOT import baileys:
// declare the minimal input type you need locally (fields below). Unknown input must never throw.
//
// export type NormalizedType = 'text' | 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker'
//   | 'reaction' | 'revoke' | 'edit' | 'ephemeral_setting' | 'unsupported';
// export interface NormalizedMessage {
//   waId: string; chatJid: string; isGroup: boolean;     // isGroup = chatJid ends with '@g.us'
//   fromMe: boolean;
//   senderJid: string | null;     // null when fromMe; group: key.participant; one-to-one: key.remoteJid
//   senderAltJid: string | null;  // group: key.participantAlt; one-to-one: key.remoteJidAlt; else null
//   tsSec: number;                // messageTimestamp: number | numeric string | Long-like {low, high} (low + high * 2^32, low read as unsigned); 0 if missing
//   pushName: string | null;
//   type: NormalizedType;
//   text: string | null;          // text, caption, reaction emoji, or the new text of an edit; null when none
//   quotedId: string | null;      // contextInfo.stanzaId of the content message
//   mentions: string[];           // contextInfo.mentionedJid of the content message, [] when none
//   media: { mimetype: string | null; fileName: string | null; sizeBytes: number | null; seconds: number | null } | null;
//   viewOnce: boolean;            // wrapped in viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension, or the media has viewOnce: true
//   ephemeral: boolean;           // wrapped in ephemeralMessage, or contextInfo.expiration > 0
//   targetId: string | null;      // reaction / revoke / edit: the id of the message it points at
//   expirationSec: number | null; // ephemeral_setting: the new timer in seconds (0 = off)
// }
// export function normalizeMessage(m: unknown): NormalizedMessage | null
//   Returns null when key.id or key.remoteJid is missing, when remoteJid is 'status@broadcast',
//   or when m.message is missing/empty (e.g. a stub).
// Unwrap these containers (recursively, any order): ephemeralMessage, viewOnceMessage, viewOnceMessageV2,
//   viewOnceMessageV2Extension, documentWithCaptionMessage, editedMessage — each has a `.message` inside.
// Content mapping:
//   conversation -> text; extendedTextMessage.text -> text; imageMessage -> image (caption);
//   videoMessage -> video (caption, seconds); audioMessage -> 'voice' when ptt is true, else 'audio' (seconds);
//   documentMessage -> document (caption, fileName); stickerMessage -> sticker;
//   reactionMessage -> reaction (text = .text, targetId = .key.id; an empty text means "reaction removed", keep "");
//   protocolMessage type 0 (REVOKE) -> revoke (targetId = .key.id);
//   protocolMessage type 14 (MESSAGE_EDIT) -> edit (targetId = .key.id, text from .editedMessage: conversation or extendedTextMessage.text or caption);
//   protocolMessage type 3 (EPHEMERAL_SETTING) -> ephemeral_setting (expirationSec = .ephemeralExpiration ?? 0);
//   anything else -> 'unsupported' (text null).
// sizeBytes: fileLength may be number, numeric string or Long-like; seconds from .seconds.
import { describe, it, expect } from 'vitest';
import { normalizeMessage } from '../src/normalize';

const dmKey = { remoteJid: '971501234567@s.whatsapp.net', fromMe: false, id: 'ABC1', remoteJidAlt: '123456789@lid' };
const grpKey = { remoteJid: '120363000000000001@g.us', fromMe: false, id: 'G1', participant: '987654@lid', participantAlt: '971509999999@s.whatsapp.net' };

describe('normalizeMessage', () => {
  it('maps a plain one-to-one text', () => {
    const n = normalizeMessage({ key: dmKey, messageTimestamp: 1710000000, pushName: 'Ahmed', message: { conversation: 'Hello' } });
    expect(n).toEqual({
      waId: 'ABC1', chatJid: '971501234567@s.whatsapp.net', isGroup: false, fromMe: false,
      senderJid: '971501234567@s.whatsapp.net', senderAltJid: '123456789@lid', tsSec: 1710000000, pushName: 'Ahmed',
      type: 'text', text: 'Hello', quotedId: null, mentions: [], media: null, viewOnce: false, ephemeral: false,
      targetId: null, expirationSec: null,
    });
  });

  it('maps a group reply with quote and mentions, Long timestamps and string timestamps', () => {
    const n = normalizeMessage({
      key: grpKey, messageTimestamp: { low: 1710000001, high: 0, unsigned: true },
      message: { extendedTextMessage: { text: '@Sara is it free?', contextInfo: { stanzaId: 'Q9', mentionedJid: ['555@lid'] } } },
    })!;
    expect(n).toMatchObject({ isGroup: true, senderJid: '987654@lid', senderAltJid: '971509999999@s.whatsapp.net', tsSec: 1710000001, type: 'text', quotedId: 'Q9', mentions: ['555@lid'], pushName: null });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: '1710000002', message: { conversation: 'x' } })!.tsSec).toBe(1710000002);
    expect(normalizeMessage({ key: dmKey, messageTimestamp: { low: -1, high: 0 }, message: { conversation: 'x' } })!.tsSec).toBe(4294967295);
    expect(normalizeMessage({ key: dmKey, messageTimestamp: { low: 5, high: 1 }, message: { conversation: 'x' } })!.tsSec).toBe(4294967301);
    expect(normalizeMessage({ key: dmKey, message: { conversation: 'x' } })!.tsSec).toBe(0);
  });

  it('own messages have no sender', () => {
    const n = normalizeMessage({ key: { ...dmKey, fromMe: true }, messageTimestamp: 1, message: { conversation: 'hi' } })!;
    expect(n.fromMe).toBe(true);
    expect(n.senderJid).toBeNull();
    expect(n.senderAltJid).toBeNull();
  });

  it('maps media types with captions and sizes', () => {
    const img = normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { imageMessage: { caption: 'Living room', mimetype: 'image/jpeg', fileLength: '204800' } } })!;
    expect(img).toMatchObject({ type: 'image', text: 'Living room', media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: 204800, seconds: null } });
    const voice = normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { audioMessage: { ptt: true, seconds: 12, mimetype: 'audio/ogg; codecs=opus', fileLength: { low: 9000, high: 0 } } } })!;
    expect(voice).toMatchObject({ type: 'voice', text: null, media: { sizeBytes: 9000, seconds: 12 } });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { audioMessage: { ptt: false } } })!.type).toBe('audio');
    const doc = normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'Brochure.pdf', caption: 'Plans', mimetype: 'application/pdf', fileLength: 1000 } } } } })!;
    expect(doc).toMatchObject({ type: 'document', text: 'Plans', media: { fileName: 'Brochure.pdf', sizeBytes: 1000 } });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { videoMessage: { seconds: 30, caption: 'Tour' } } })).toMatchObject({ type: 'video', text: 'Tour', media: { seconds: 30 } });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { stickerMessage: { mimetype: 'image/webp' } } })!.type).toBe('sticker');
  });

  it('unwraps ephemeral and view-once containers', () => {
    const e = normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'secret', contextInfo: { expiration: 604800 } } } } } })!;
    expect(e).toMatchObject({ type: 'text', text: 'secret', ephemeral: true, viewOnce: false });
    const v = normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } } })!;
    expect(v).toMatchObject({ type: 'image', viewOnce: true });
    const both = normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { ephemeralMessage: { message: { viewOnceMessage: { message: { videoMessage: { seconds: 3 } } } } } } })!;
    expect(both).toMatchObject({ type: 'video', viewOnce: true, ephemeral: true });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { imageMessage: { viewOnce: true } } })!.viewOnce).toBe(true);
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { conversation: 'x', contextInfo: undefined } })!.ephemeral).toBe(false);
  });

  it('maps reactions, revokes, edits and timer changes', () => {
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { reactionMessage: { key: { id: 'T1' }, text: '👍' } } })).toMatchObject({ type: 'reaction', text: '👍', targetId: 'T1' });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { reactionMessage: { key: { id: 'T1' }, text: '' } } })).toMatchObject({ type: 'reaction', text: '', targetId: 'T1' });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { protocolMessage: { type: 0, key: { id: 'T2' } } } })).toMatchObject({ type: 'revoke', targetId: 'T2', text: null });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { protocolMessage: { type: 14, key: { id: 'T3' }, editedMessage: { conversation: 'fixed price' } } } })).toMatchObject({ type: 'edit', targetId: 'T3', text: 'fixed price' });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { editedMessage: { message: { protocolMessage: { type: 14, key: { id: 'T4' }, editedMessage: { extendedTextMessage: { text: 'v2' } } } } } } })).toMatchObject({ type: 'edit', targetId: 'T4', text: 'v2' });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { protocolMessage: { type: 3, ephemeralExpiration: 86400 } } })).toMatchObject({ type: 'ephemeral_setting', expirationSec: 86400 });
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { protocolMessage: { type: 3 } } })).toMatchObject({ type: 'ephemeral_setting', expirationSec: 0 });
  });

  it('returns unsupported for unknown content and null for unusable input, never throwing', () => {
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: { pollCreationMessageV3: { name: 'x' } } })).toMatchObject({ type: 'unsupported', text: null });
    expect(normalizeMessage({ key: { ...dmKey, remoteJid: 'status@broadcast' }, messageTimestamp: 1, message: { conversation: 'story' } })).toBeNull();
    expect(normalizeMessage({ key: { remoteJid: 'x@s.whatsapp.net' }, message: { conversation: 'no id' } })).toBeNull();
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1 })).toBeNull();
    expect(normalizeMessage({ key: dmKey, messageTimestamp: 1, message: {} })).toBeNull();
    for (const junk of [null, undefined, 42, 'str', [], { key: null }, { key: dmKey, message: null }, { key: dmKey, message: { ephemeralMessage: null } }]) {
      expect(() => normalizeMessage(junk)).not.toThrow();
    }
  });
});
