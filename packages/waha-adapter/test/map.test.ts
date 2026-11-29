// Spec for packages/waha-adapter/src/map.ts (S7 lead-written). Fixtures follow WAHA's documented webhook
// shapes (docs: how-to/events, how-to/receive-messages) and the GOWS group shape (whatsmeow GroupInfo).
import { describe, it, expect } from 'vitest';
import {
  toBaileysJid, toWahaJid, parseWahaMessageId, serializeWahaId, mapStatus, restrictionFromMe,
  mapMessage, mapGroup, mapWebhook,
} from '../src/map';

const DM = '971501234567@c.us';
const DM_B = '971501234567@s.whatsapp.net';
const GRP = '120363000000000000@g.us';

describe('jids', () => {
  it('converts c.us <-> s.whatsapp.net and leaves the rest alone', () => {
    expect(toBaileysJid(DM)).toBe(DM_B);
    expect(toWahaJid(DM_B)).toBe(DM);
    for (const j of [GRP, '123456789@lid', '1203@newsletter', 'status@broadcast', '']) {
      expect(toBaileysJid(j)).toBe(j);
      expect(toWahaJid(j)).toBe(j);
    }
    expect(toBaileysJid(DM_B)).toBe(DM_B);
    expect(toWahaJid(DM)).toBe(DM);
  });
});

describe('message ids', () => {
  it('parses a one-to-one id', () => {
    expect(parseWahaMessageId(`false_${DM}_3EB0AB`)).toEqual({ fromMe: false, chatJid: DM_B, keyId: '3EB0AB', participant: null });
  });
  it('parses a group id with a participant suffix', () => {
    expect(parseWahaMessageId(`true_${GRP}_ABC_971509999999@c.us`))
      .toEqual({ fromMe: true, chatJid: GRP, keyId: 'ABC', participant: '971509999999@s.whatsapp.net' });
  });
  it('reads {_serialized} objects', () => {
    expect(parseWahaMessageId({ _serialized: `false_${DM}_X1` })?.keyId).toBe('X1');
  });
  it('returns null for anything else', () => {
    for (const v of ['3EB0AB', '', null, undefined, 42, {}, 'maybe_x@c.us_1']) expect(parseWahaMessageId(v)).toBeNull();
  });
  it('serializeWahaId is the inverse', () => {
    expect(serializeWahaId(false, DM_B, '3EB0AB')).toBe(`false_${DM}_3EB0AB`);
    expect(serializeWahaId(true, GRP, 'ABC', '971509999999@s.whatsapp.net')).toBe(`true_${GRP}_ABC_971509999999@c.us`);
    const s = `true_${GRP}_ABC_971509999999@c.us`;
    const p = parseWahaMessageId(s)!;
    expect(serializeWahaId(p.fromMe, p.chatJid, p.keyId, p.participant)).toBe(s);
  });
});

describe('status and restriction', () => {
  it('maps session statuses', () => {
    expect(mapStatus('WORKING')).toBe('open');
    expect(mapStatus('FAILED')).toBe('close');
    expect(mapStatus('STOPPED')).toBe('close');
    for (const s of ['STARTING', 'SCAN_QR_CODE', 'PASSKEY_REQUIRED', 'weird', undefined]) expect(mapStatus(s)).toBe('connecting');
  });
  it('reads capping and time-lock with the documented precedence', () => {
    expect(restrictionFromMe({ id: DM })).toBeNull();
    expect(restrictionFromMe(null)).toBeNull();
    expect(restrictionFromMe({ messageCapping: { cappingStatus: 'NONE' } })).toBe('none');
    expect(restrictionFromMe({ reachoutTimelock: { isActive: false } })).toBe('none');
    expect(restrictionFromMe({ messageCapping: { cappingStatus: 'FIRST_WARNING' } })).toBe('first_warning');
    expect(restrictionFromMe({ messageCapping: { cappingStatus: 'FIRST_WARNING' }, reachoutTimelock: { isActive: true } })).toBe('timelock');
    expect(restrictionFromMe({ messageCapping: { cappingStatus: 'SECOND_WARNING' }, reachoutTimelock: { isActive: true } })).toBe('second_warning');
    expect(restrictionFromMe({ messageCapping: { cappingStatus: 'CAPPED' }, reachoutTimelock: { isActive: true } })).toBe('capped');
  });
});

const textMsg = {
  id: `false_${DM}_3EB0AB`, timestamp: 1764400000, from: DM, fromMe: false, source: 'app', to: '971500000000@c.us',
  body: 'Is the 2BR in Marina still available?', hasMedia: false, media: null, ack: 1, participant: null,
  replyTo: null, _data: { Info: { PushName: 'Sara' } },
};

describe('mapMessage', () => {
  it('maps an incoming one-to-one text', () => {
    expect(mapMessage(textMsg)).toEqual({
      waId: '3EB0AB', chatJid: DM_B, isGroup: false, fromMe: false, senderJid: DM_B, senderAltJid: null,
      tsSec: 1764400000, pushName: 'Sara', type: 'text', text: 'Is the 2BR in Marina still available?', quotedId: null,
      mentions: [], media: null, viewOnce: false, ephemeral: false, targetId: null, expirationSec: null,
    });
  });
  it('maps our own message: chat is "to", sender null', () => {
    const m = mapMessage({ ...textMsg, id: `true_${DM}_OWN1`, fromMe: true, from: '971500000000@c.us', to: DM, _data: {} })!;
    expect(m.fromMe).toBe(true);
    expect(m.chatJid).toBe(DM_B);
    expect(m.senderJid).toBeNull();
    expect(m.pushName).toBeNull();
  });
  it('maps a group message: sender is the participant; reads notifyName/pushName too', () => {
    const m = mapMessage({ ...textMsg, id: `false_${GRP}_G1_971509999999@c.us`, from: GRP, participant: '971509999999@c.us',
      _data: undefined, notifyName: 'Omar', mentionedIds: [DM] })!;
    expect(m.isGroup).toBe(true);
    expect(m.chatJid).toBe(GRP);
    expect(m.senderJid).toBe('971509999999@s.whatsapp.net');
    expect(m.waId).toBe('G1');
    expect(m.pushName).toBe('Omar');
    expect(m.mentions).toEqual([DM_B]);
  });
  it('accepts millisecond timestamps and a missing timestamp', () => {
    expect(mapMessage({ ...textMsg, timestamp: 1764400000123 })!.tsSec).toBe(1764400000);
    expect(mapMessage({ ...textMsg, timestamp: undefined })!.tsSec).toBe(0);
  });
  it('maps the quoted id', () => {
    expect(mapMessage({ ...textMsg, replyTo: { id: `true_${DM}_Q9`, body: 'x' } })!.quotedId).toBe('Q9');
    expect(mapMessage({ ...textMsg, replyTo: { body: 'no id' } })!.quotedId).toBeNull();
  });
  it('maps media types from the mimetype', () => {
    const media = (mimetype: string | null, extra: Record<string, unknown> = {}) => mapMessage({ ...textMsg, body: '', hasMedia: true,
      media: { url: 'http://waha/api/files/x', mimetype, filename: 'f.bin', error: null }, ...extra })!;
    expect(media('image/jpeg').type).toBe('image');
    expect(media('image/webp').type).toBe('sticker');
    expect(media('video/mp4').type).toBe('video');
    expect(media('audio/mpeg').type).toBe('audio');
    expect(media('audio/ogg; codecs=opus').type).toBe('voice');
    expect(media('application/pdf').type).toBe('document');
    expect(media(null).type).toBe('document');
    const img = media('image/jpeg');
    expect(img.media).toEqual({ mimetype: 'image/jpeg', fileName: 'f.bin', sizeBytes: null, seconds: null });
    expect(img.text).toBeNull();
    expect(mapMessage({ ...textMsg, body: 'caption here', hasMedia: true, media: { url: null, mimetype: 'image/png' } })!.text).toBe('caption here');
  });
  it('empty body without media is unsupported; view-once flag is read', () => {
    expect(mapMessage({ ...textMsg, body: '' })!.type).toBe('unsupported');
    expect(mapMessage({ ...textMsg, body: null })!.type).toBe('unsupported');
    expect(mapMessage({ ...textMsg, isViewOnce: true })!.viewOnce).toBe(true);
    expect(mapMessage({ ...textMsg, viewOnce: true })!.viewOnce).toBe(true);
  });
  it('returns null without a usable id, and never throws on junk', () => {
    expect(mapMessage({ ...textMsg, id: undefined })).toBeNull();
    for (const j of [null, undefined, 1, 'x', [], {}, { id: {} }]) expect(() => mapMessage(j)).not.toThrow();
  });
  it('a plain (unprefixed) string id is kept as waId and the chat comes from from/to', () => {
    const m = mapMessage({ ...textMsg, id: 'PLAIN123' })!;
    expect(m.waId).toBe('PLAIN123');
    expect(m.chatJid).toBe(DM_B);
  });
});

describe('mapGroup', () => {
  const gows = {
    JID: GRP, Name: 'Marina buyers', Topic: 'x', IsAnnounce: true, DisappearingTimer: 604800, LinkedParentJID: '120363111@g.us',
    Participants: [
      { JID: '111@lid', PhoneNumber: '971500000000@s.whatsapp.net', IsAdmin: true, IsSuperAdmin: false },
      { JID: '971509999999@s.whatsapp.net', LID: '222@lid', IsAdmin: true, IsSuperAdmin: true },
      { JID: '971508888888@s.whatsapp.net', IsAdmin: false, IsSuperAdmin: false },
    ],
  };
  it('maps the GOWS (whatsmeow) shape', () => {
    expect(mapGroup(gows, '971500000000@s.whatsapp.net')).toEqual({
      jid: GRP, subject: 'Marina buyers', size: 3, announce: true, agentIsAdmin: true,
      participants: [
        { jid: '111@lid', altJid: '971500000000@s.whatsapp.net', admin: 'admin' },
        { jid: '971509999999@s.whatsapp.net', altJid: '222@lid', admin: 'superadmin' },
        { jid: '971508888888@s.whatsapp.net', altJid: null, admin: null },
      ],
      ephemeralSec: 604800, parentJid: '120363111@g.us',
    });
    expect(mapGroup(gows, '971508888888@c.us')!.agentIsAdmin).toBe(false);
    expect(mapGroup(gows)!.agentIsAdmin).toBe(false);
    expect(mapGroup({ ...gows, DisappearingTimer: 0, LinkedParentJID: '' })).toMatchObject({ ephemeralSec: null, parentJid: null });
  });
  it('maps the v2 shape (id may be {_serialized}, roles as strings, c.us jids)', () => {
    const g = mapGroup({ id: { _serialized: GRP }, subject: 'Leads', announce: false,
      participants: [{ id: '971500000000@c.us', role: 'superadmin' }, { id: '971501111111@c.us', role: 'participant' }, { id: '971502222222@c.us', role: 'left' }] },
      '971500000000@s.whatsapp.net')!;
    expect(g).toEqual({
      jid: GRP, subject: 'Leads', size: 2, announce: false, agentIsAdmin: true,
      participants: [
        { jid: '971500000000@s.whatsapp.net', altJid: null, admin: 'superadmin' },
        { jid: '971501111111@s.whatsapp.net', altJid: null, admin: null },
      ],
      ephemeralSec: null, parentJid: null,
    });
  });
  it('null without a group jid; never throws', () => {
    expect(mapGroup({ Name: 'x' })).toBeNull();
    for (const j of [null, 1, 'x', []]) expect(mapGroup(j)).toBeNull();
  });
});

const env = (event: string, payload: unknown, extra: Record<string, unknown> = {}) =>
  ({ id: 'evt_1', timestamp: 1764400000000, event, session: 'agent1', engine: 'GOWS', me: { id: '971500000000@c.us' }, payload, ...extra });

describe('mapWebhook', () => {
  it('message and message.any become live message events with the payload as raw', () => {
    for (const ev of ['message', 'message.any']) {
      const out = mapWebhook(env(ev, textMsg));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ type: 'message', source: 'live', raw: textMsg });
      expect((out[0] as { message: { waId: string } }).message.waId).toBe('3EB0AB');
    }
    expect(mapWebhook(env('message', { junk: true }))).toEqual([]);
  });
  it('message.ack becomes a receipt for DEVICE/READ/PLAYED only', () => {
    const ack = (ack: number, extra: Record<string, unknown> = {}) =>
      mapWebhook(env('message.ack', { id: `true_${DM}_S1`, from: DM, fromMe: true, ack, participant: null, ...extra }));
    expect(ack(2)).toEqual([{ type: 'receipt', chatJid: DM_B, waMessageId: 'S1', status: 'delivered', byJid: null }]);
    expect(ack(3)[0]).toMatchObject({ status: 'read' });
    expect(ack(4)[0]).toMatchObject({ status: 'played' });
    for (const a of [-1, 0, 1]) expect(ack(a)).toEqual([]);
    expect(mapWebhook(env('message.ack', { id: `true_${GRP}_S2_971509999999@c.us`, from: GRP, fromMe: true, ack: 3, participant: '971509999999@c.us' })))
      .toEqual([{ type: 'receipt', chatJid: GRP, waMessageId: 'S2', status: 'read', byJid: '971509999999@s.whatsapp.net' }]);
  });
  it('message.edited becomes an edit pointing at the original', () => {
    const out = mapWebhook(env('message.edited', { ...textMsg, id: `false_${DM}_E1`, body: 'new text', editedMessageId: `false_${DM}_3EB0AB` }));
    expect(out).toHaveLength(1);
    expect((out[0] as { message: unknown }).message).toMatchObject({ waId: 'E1', type: 'edit', text: 'new text', targetId: '3EB0AB', chatJid: DM_B });
  });
  it('message.revoked becomes a revoke pointing at the deleted message', () => {
    const before = { ...textMsg };
    const out = mapWebhook(env('message.revoked', { before, after: null, revokedMessageId: '3EB0AB' }));
    expect(out).toHaveLength(1);
    expect((out[0] as { message: unknown }).message).toMatchObject({ type: 'revoke', text: null, targetId: '3EB0AB', chatJid: DM_B, waId: 'revoke-3EB0AB' });
    const out2 = mapWebhook(env('message.revoked', { before: null, after: { ...textMsg, id: `false_${DM}_R7`, body: '' }, revokedMessageId: `false_${DM}_3EB0AB` }));
    expect((out2[0] as { message: unknown }).message).toMatchObject({ type: 'revoke', waId: 'R7', targetId: '3EB0AB' });
    expect(mapWebhook(env('message.revoked', { before: null, after: null }))).toEqual([]);
  });
  it('session.status becomes a connection event, plus a restriction event when me carries one', () => {
    expect(mapWebhook(env('session.status', { status: 'WORKING', statuses: [] }))).toEqual([{ type: 'connection', state: 'open' }]);
    expect(mapWebhook(env('session.status', { status: 'SCAN_QR_CODE' }))).toEqual([{ type: 'connection', state: 'connecting' }]);
    expect(mapWebhook(env('session.status', { status: 'WORKING' }, { me: { id: 'x', messageCapping: { cappingStatus: 'CAPPED' } } })))
      .toEqual([{ type: 'connection', state: 'open' }, { type: 'restriction', restriction: 'capped' }]);
  });
  it('group.v2.* with a group becomes group_update with the fields present', () => {
    const out = mapWebhook(env('group.v2.update', { group: { id: GRP, subject: 'Renamed' } }));
    expect(out).toEqual([{ type: 'group_update', group: { jid: GRP, subject: 'Renamed' } }]);
    const join = mapWebhook(env('group.v2.join', { group: { id: GRP, subject: 'New', participants: [{ id: DM, role: 'admin' }] } }));
    expect(join).toEqual([{ type: 'group_update', group: { jid: GRP, subject: 'New', size: 1,
      participants: [{ jid: DM_B, altJid: null, admin: 'admin' }] } }]);
    expect(mapWebhook(env('group.v2.participants', { group: { id: GRP } }))).toEqual([{ type: 'group_update', group: { jid: GRP } }]);
    expect(mapWebhook(env('group.v2.update', { nogroup: 1 }))).toEqual([]);
  });
  it('unknown events and junk give []', () => {
    expect(mapWebhook(env('presence.update', {}))).toEqual([]);
    expect(mapWebhook(env('call.received', {}))).toEqual([]);
    for (const j of [null, undefined, 1, 'x', [], {}, { event: 'message' }]) expect(mapWebhook(j)).toEqual([]);
  });
});
