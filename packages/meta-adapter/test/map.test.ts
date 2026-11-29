// Lead-written contract for src/map.ts (webhook payload -> CloudEvent[]). Pure, no I/O, never throws.
//
// export function splitWebhook(body: unknown): WebhookChange[]
//   Flattens body.entry[].changes[] in order. Only body.object === 'whatsapp_business_account'.
//   wabaId = entry.id (string) or null; field = change.field; value = change.value;
//   phoneNumberId = value.metadata.phone_number_id or null; displayPhone = digits of
//   value.metadata.display_phone_number ('+971 50 000 0000' -> '971500000000') or null.
//   Anything malformed (not an object, entry not an array, change without a string field) is skipped.
//
// export function mapChange(change: WebhookChange): CloudEvent[]
// export function mapWebhook(body: unknown): CloudEvent[]   // = splitWebhook(body).flatMap(mapChange)
//
// field 'messages', value.messages[] (inbound, source 'live'):
//   chat: `from` present -> phoneJid(from); else `from_user_id` -> bsuidJid(from_user_id); neither, or no id -> skip.
//   message: NormalizedMessage with waId=id, chatJid, isGroup=false, fromMe=false, senderJid=chatJid,
//     senderAltJid = bsuidJid(user id) when `from` is present and a user id is known (message.from_user_id,
//     or the contacts[] entry whose wa_id === from), else null;
//     tsSec = Number(timestamp) or 0; pushName = matching contacts[] entry (wa_id === from, or
//     user_id === from_user_id) profile.name, else null; quotedId = context.id or null; mentions [];
//     viewOnce false; ephemeral false; expirationSec null.
//   types: text (text.body); image / video / document (caption -> text); audio -> 'voice' when audio.voice === true
//     else 'audio' (text null); sticker (text null); reaction -> text = emoji or '' when removed,
//     targetId = reaction.message_id; button -> 'text' with button.text; interactive -> 'text' with
//     interactive.button_reply.title or interactive.list_reply.title; anything else (location, contacts,
//     unsupported, order, ...) -> 'unsupported' with text null.
//   media (image/video/audio/document/sticker): { mimetype: mime_type ?? null, fileName: document.filename ?? null,
//     sizeBytes: null, seconds: null }; other types media null.
//   raw: CloudRaw { phoneNumberId, mediaId: <type object>.id for media types else null, message: <the raw message object> }.
//   An inbound message with errors[0].code also yields, right AFTER its message event,
//     { type:'unsupported_notice', waMessageId, code, firstContact: code === 131060 }.
// field 'messages', value.statuses[]:
//   chat: recipient_id -> phoneJid, else recipient_user_id -> bsuidJid; neither or no id -> skip.
//   delivered | read | played -> { type:'receipt', chatJid, waMessageId:id, status, byJid:null }
//   sent -> { type:'sent', waMessageId, chatJid }
//   failed -> { type:'send_failed', waMessageId, chatJid, code: errors[0].code ?? null, templateRequired: code === 131047 }
//   other statuses -> nothing.
//   Within one value: all messages[] events first, then statuses[] events.
// field 'smb_message_echoes', value.message_echoes[] (phone-sent by the agent, source 'live'):
//   chat: `to` -> phoneJid, else to_user_id -> bsuidJid; fromMe=true, senderJid=null, senderAltJid=null, pushName=null.
//   Same type mapping as inbound, plus: revoke -> type 'revoke', targetId = revoke.original_message_id, text null;
//   edit -> type 'edit', targetId = edit.original_message_id, text = edit.message.text.body or the caption of
//   edit.message.<type> or null.
// field 'history', value.history[] (each item in order):
//   item.errors[] with code 2593109 -> { type:'history_declined', code:2593109 } (other error codes: nothing).
//   item.threads[]: chat = thread.id -> phoneJid, else thread.context.user_id -> bsuidJid; skip thread if neither.
//     each thread message -> { type:'message', source:'history', ... } with
//     fromMe = (`from` present and digits(from) === change.displayPhone); senderJid = fromMe ? null : chatJid;
//     senderAltJid null; pushName null; type 'media_placeholder' -> 'unsupported'; otherwise inbound mapping.
//   then, when item.metadata exists: { type:'history_progress', percent: metadata.progress (number) ?? null,
//     done: metadata.progress === 100 }.
//   value.messages[] directly on a history value (media asset webhooks): inbound mapping but source 'history'.
// field 'smb_app_state_sync', value.state_sync[] with type 'contact':
//   { type:'contact_sync', action, userId: contact.user_id ?? null, phone: contact.phone_number ?? null,
//     name: contact.full_name ?? null }
// field 'account_update': { type:'account_update', event: value.event, reason: value.disconnection_info?.reason ?? null,
//   initiatedBy: value.disconnection_info?.initiated_by ?? null, wabaId: value.waba_info?.waba_id ?? change.wabaId }
//   (no event string -> nothing).
// any other field: [].
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitWebhook, mapChange, mapWebhook } from '../src/map';
import type { CloudEvent } from '../src/types';

const fx = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, 'fixtures', name + '.json'), 'utf8'));
type Msg = Extract<CloudEvent, { type: 'message' }>;
const msgs = (evs: CloudEvent[]) => evs.filter((e): e is Msg => e.type === 'message');

describe('splitWebhook', () => {
  it('flattens entries and changes in order, with metadata', () => {
    const ch = splitWebhook(fx('multi-entry'));
    expect(ch.map(c => [c.wabaId, c.field, c.phoneNumberId, c.displayPhone])).toEqual([
      ['WABA1', 'messages', 'PNID1', '971500000000'],
      ['WABA1', 'messages', 'PNID1', '971500000000'],
      ['WABA2', 'messages', 'PNID2', '971509999999'],
    ]);
  });
  it('account_update has no metadata', () => {
    const [c] = splitWebhook(fx('account-update-partner-removed'));
    expect(c).toMatchObject({ wabaId: 'WABA1', field: 'account_update', phoneNumberId: null, displayPhone: null });
  });
  it('never throws on junk', () => {
    for (const j of [null, 1, 'x', [], {}, { object: 'page', entry: [] }, { object: 'whatsapp_business_account', entry: 5 },
      { object: 'whatsapp_business_account', entry: [null, { changes: [null, { field: 3 }, {}] }] }]) {
      expect(splitWebhook(j)).toEqual([]);
      expect(mapWebhook(j)).toEqual([]);
    }
  });
});

describe('inbound messages', () => {
  it('maps a text message', () => {
    const evs = mapWebhook(fx('inbound-text'));
    expect(evs).toHaveLength(1);
    const e = evs[0] as Msg;
    expect(e.source).toBe('live');
    expect(e.message).toEqual({
      waId: 'wamid.IN1', chatJid: '971501111111@s.whatsapp.net', isGroup: false, fromMe: false,
      senderJid: '971501111111@s.whatsapp.net', senderAltJid: 'AE.BSUID111@bsuid', tsSec: 1764400000, pushName: 'Sara',
      type: 'text', text: 'Is the Marina flat still free?', quotedId: null, mentions: [], media: null,
      viewOnce: false, ephemeral: false, targetId: null, expirationSec: null,
    });
    expect(e.raw).toEqual({ phoneNumberId: 'PNID1', mediaId: null, message: (fx('inbound-text') as any).entry[0].changes[0].value.messages[0] });
  });
  it('maps media, voice, sticker, reactions and unknown types', () => {
    const m = msgs(mapWebhook(fx('inbound-media')));
    const by = Object.fromEntries(m.map(e => [e.message.waId, e]));
    expect(by['wamid.IMG1'].message).toMatchObject({ type: 'image', text: 'this one', quotedId: 'wamid.OUT0',
      media: { mimetype: 'image/jpeg', fileName: null, sizeBytes: null, seconds: null } });
    expect((by['wamid.IMG1'].raw as any).mediaId).toBe('MEDIA_IMG1');
    expect(by['wamid.DOC1'].message).toMatchObject({ type: 'document', text: null, media: { mimetype: 'application/pdf', fileName: 'passport.pdf' } });
    expect(by['wamid.VOICE1'].message).toMatchObject({ type: 'voice', text: null });
    expect((by['wamid.VOICE1'].raw as any).mediaId).toBe('MEDIA_AUD1');
    expect(by['wamid.AUD2'].message.type).toBe('audio');
    expect(by['wamid.VID1'].message).toMatchObject({ type: 'video', media: { mimetype: 'video/mp4' } });
    expect(by['wamid.STK1'].message).toMatchObject({ type: 'sticker', text: null, media: { mimetype: 'image/webp' } });
    expect(by['wamid.REACT1'].message).toMatchObject({ type: 'reaction', text: '\u{1F44D}', targetId: 'wamid.OUT0', media: null });
    expect(by['wamid.REACT2'].message).toMatchObject({ type: 'reaction', text: '', targetId: 'wamid.OUT0' });
    expect(by['wamid.LOC1'].message).toMatchObject({ type: 'unsupported', text: null, media: null });
    expect((by['wamid.LOC1'].raw as any).mediaId).toBeNull();
    expect(m.map(e => e.message.pushName)).toEqual(Array(9).fill('Sara'));
    // senderAltJid comes from contacts[] when the message has no from_user_id
    expect(by['wamid.IMG1'].message.senderAltJid).toBe('AE.BSUID111@bsuid');
  });
  it('maps a contact whose phone is hidden (BSUID only)', () => {
    const [e] = msgs(mapWebhook(fx('inbound-bsuid-only')));
    expect(e.message).toMatchObject({ chatJid: 'AE.BSUID222@bsuid', senderJid: 'AE.BSUID222@bsuid', senderAltJid: null, pushName: 'Hidden', text: 'hi' });
  });
  it('131060 gives an unsupported message plus a first-contact notice, no alarm', () => {
    const evs = mapWebhook(fx('unsupported-131060'));
    expect(evs.map(e => e.type)).toEqual(['message', 'unsupported_notice']);
    expect((evs[0] as Msg).message.type).toBe('unsupported');
    expect(evs[1]).toEqual({ type: 'unsupported_notice', waMessageId: 'wamid.UNS1', code: 131060, firstContact: true });
  });
  it('button and interactive replies become text', () => {
    const base = { object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: {
      metadata: { display_phone_number: '1', phone_number_id: 'P' }, messages: [
        { from: '1', id: 'b1', timestamp: '1', type: 'button', button: { text: 'Yes please', payload: 'Y' } },
        { from: '1', id: 'b2', timestamp: '1', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'x', title: 'Book viewing' } } },
        { from: '1', id: 'b3', timestamp: '1', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'y', title: 'JVC' } } },
        { from: '1', timestamp: '1', type: 'text', text: { body: 'no id' } },
      ] } }] }] };
    expect(msgs(mapWebhook(base)).map(e => [e.message.type, e.message.text])).toEqual([['text', 'Yes please'], ['text', 'Book viewing'], ['text', 'JVC']]);
  });
});

describe('statuses', () => {
  it('maps receipts, sent, and failures with the template flag', () => {
    expect(mapWebhook(fx('statuses'))).toEqual([
      { type: 'sent', waMessageId: 'wamid.OUT1', chatJid: '971501111111@s.whatsapp.net' },
      { type: 'receipt', chatJid: '971501111111@s.whatsapp.net', waMessageId: 'wamid.OUT1', status: 'delivered', byJid: null },
      { type: 'receipt', chatJid: '971501111111@s.whatsapp.net', waMessageId: 'wamid.OUT1', status: 'read', byJid: null },
      { type: 'receipt', chatJid: '971501111111@s.whatsapp.net', waMessageId: 'wamid.OUT2', status: 'played', byJid: null },
      { type: 'send_failed', waMessageId: 'wamid.OUT3', chatJid: '971501111111@s.whatsapp.net', code: 131047, templateRequired: true },
      { type: 'send_failed', waMessageId: 'wamid.OUT4', chatJid: '971501111111@s.whatsapp.net', code: 131026, templateRequired: false },
      { type: 'receipt', chatJid: 'AE.BSUID222@bsuid', waMessageId: 'wamid.OUT5', status: 'delivered', byJid: null },
    ]);
  });
  it('multi-entry: messages before statuses, entries in order', () => {
    const evs = mapWebhook(fx('multi-entry'));
    expect(evs.map(e => e.type === 'message' ? e.message.waId : e.type === 'receipt' ? e.waMessageId : e.type))
      .toEqual(['wamid.M1', 'wamid.OUT9', 'wamid.M2']);
  });
});

describe('echoes (agent sent from the phone)', () => {
  it('maps text, revoke, edit and media echoes as fromMe', () => {
    const m = msgs(mapWebhook(fx('echoes')));
    expect(m.map(e => e.message.waId)).toEqual(['wamid.ECHO1', 'wamid.ECHO2', 'wamid.ECHO3', 'wamid.ECHO4']);
    for (const e of m) expect(e.message).toMatchObject({ fromMe: true, senderJid: null, senderAltJid: null, pushName: null, isGroup: false });
    expect(m[0].source).toBe('live');
    expect(m[0].message).toMatchObject({ chatJid: '971501111111@s.whatsapp.net', type: 'text', text: 'Yes, viewing at 5?', tsSec: 1764400400 });
    expect(m[1].message).toMatchObject({ type: 'revoke', targetId: 'wamid.ECHO1', text: null });
    expect(m[2].message).toMatchObject({ type: 'edit', targetId: 'wamid.ECHO0', text: 'Viewing at 6 instead' });
    expect(m[3].message).toMatchObject({ chatJid: 'AE.BSUID222@bsuid', type: 'image', text: 'floor plan', media: { mimetype: 'image/png' } });
    expect((m[3].raw as any).mediaId).toBe('MEDIA_E4');
  });
});

describe('history', () => {
  it('maps history threads with fromMe by business number, then progress', () => {
    const evs = mapWebhook(fx('history'));
    expect(evs.map(e => e.type)).toEqual(['message', 'message', 'message', 'history_progress']);
    const [h1, h2, h3] = msgs(evs);
    expect(h1.source).toBe('history');
    expect(h1.message).toMatchObject({ waId: 'wamid.H1', chatJid: '971501111111@s.whatsapp.net', fromMe: false, senderJid: '971501111111@s.whatsapp.net', text: 'Hello', tsSec: 1760000000 });
    expect(h2.message).toMatchObject({ waId: 'wamid.H2', fromMe: true, senderJid: null, text: 'Hi Sara' });
    expect(h3.message).toMatchObject({ waId: 'wamid.H3', type: 'unsupported', text: null });
    expect(evs[3]).toEqual({ type: 'history_progress', percent: 40, done: false });
  });
  it('progress 100 means done', () => {
    expect(mapWebhook(fx('history-complete'))).toEqual([{ type: 'history_progress', percent: 100, done: true }]);
  });
  it('2593109 means the agent declined history sharing', () => {
    expect(mapWebhook(fx('history-declined'))).toEqual([{ type: 'history_declined', code: 2593109 }]);
  });
});

describe('contacts sync and account updates', () => {
  it('maps contact add and remove', () => {
    expect(mapWebhook(fx('state-sync'))).toEqual([
      { type: 'contact_sync', action: 'add', userId: 'AE.BSUID111', phone: '971501111111', name: 'Sara Khan' },
      { type: 'contact_sync', action: 'remove', userId: 'AE.BSUID222', phone: null, name: null },
    ]);
  });
  it('maps PARTNER_REMOVED with its reason', () => {
    expect(mapWebhook(fx('account-update-partner-removed'))).toEqual([
      { type: 'account_update', event: 'PARTNER_REMOVED', reason: 'PRIMARY_INACTIVITY', initiatedBy: 'SYSTEM', wabaId: 'WABA1' },
    ]);
  });
  it('maps ACCOUNT_OFFBOARDED using entry.id as the WABA', () => {
    expect(mapWebhook(fx('account-update-offboarded'))).toEqual([
      { type: 'account_update', event: 'ACCOUNT_OFFBOARDED', reason: null, initiatedBy: null, wabaId: 'WABA1' },
    ]);
  });
  it('unknown fields map to nothing', () => {
    expect(mapChange({ wabaId: 'W', field: 'message_template_status_update', phoneNumberId: null, displayPhone: null, value: { event: 'APPROVED' } })).toEqual([]);
  });
});
