// Spec for packages/waha-adapter/src/engine.ts (S7 lead-written), run against test/mock-waha.ts.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { EngineEvent } from '@mr-agent/shared';
import { MockWaha } from './mock-waha';
import { WahaEngine, WahaSendError, WAHA_EVENTS } from '../src/engine';

const DM = '971501234567@c.us';
const DM_B = '971501234567@s.whatsapp.net';
const GRP = '120363000000000000@g.us';
const HMAC = 'hook-secret';

let waha: MockWaha;
let engine: WahaEngine;
let events: EngineEvent[];

beforeEach(async () => {
  waha = new MockWaha('test-key');
  await waha.listen();
  engine = new WahaEngine({ baseUrl: waha.url, apiKey: 'test-key', session: 'agent1', webhookUrl: 'http://127.0.0.1:9/hook', webhookHmacKey: HMAC, restrictionPollMs: 0 });
  events = [];
  engine.on(e => events.push(e));
});
afterEach(async () => { await engine.stop().catch(() => {}); await waha.close(); });

const incoming = (keyId: string, chat = DM, extra: Record<string, unknown> = {}) => ({
  id: `false_${chat}_${keyId}`, timestamp: 1764400000, from: chat, fromMe: false, to: '971500000000@c.us',
  body: 'hello', hasMedia: false, media: null, ack: 1, replyTo: null, ...extra,
});

describe('lifecycle', () => {
  it('start creates the session with signed webhooks for our events, then the session is starting', async () => {
    await engine.start();
    const created = waha.calls('POST', '/api/sessions');
    expect(created).toHaveLength(1);
    const body = created[0].body as { name: string; start: boolean; config: { webhooks: { url: string; events: string[]; hmac: { key: string } }[] } };
    expect(body.name).toBe('agent1');
    expect(body.start).toBe(true);
    expect(body.config.webhooks[0].url).toBe('http://127.0.0.1:9/hook');
    expect(body.config.webhooks[0].hmac.key).toBe(HMAC);
    expect(body.config.webhooks[0].events).toEqual(WAHA_EVENTS);
    for (const e of ['message.any', 'message.ack', 'message.revoked', 'message.edited', 'session.status', 'group.v2.join', 'group.v2.update', 'group.v2.participants'])
      expect(WAHA_EVENTS).toContain(e);
    expect(WAHA_EVENTS).not.toContain('message');   // message.any already includes incoming; both would double every event
    expect(events[0]).toEqual({ type: 'connection', state: 'connecting' });
    expect(waha.requests.every(r => r.apiKey === 'test-key')).toBe(true);
  });
  it('start on an existing stopped session updates its config and starts it (no second create)', async () => {
    waha.sessions.set('agent1', { name: 'agent1', status: 'STOPPED', config: {} });
    await engine.start();
    expect(waha.calls('POST', '/api/sessions')).toHaveLength(0);
    expect(waha.calls('PUT', '/api/sessions/agent1')).toHaveLength(1);
    expect((waha.calls('PUT', '/api/sessions/agent1')[0].body as { config: { webhooks: unknown[] } }).config.webhooks).toHaveLength(1);
    expect(waha.calls('POST', '/api/sessions/agent1/start')).toHaveLength(1);
  });
  it('start on a WORKING session does not restart it', async () => {
    waha.sessions.set('agent1', { name: 'agent1', status: 'WORKING', config: {} });
    await engine.start();
    expect(waha.calls('POST', '/api/sessions/agent1/start')).toHaveLength(0);
  });
  it('stop and logout call the session endpoints', async () => {
    await engine.start();
    await engine.stop();
    expect(waha.calls('POST', '/api/sessions/agent1/stop')).toHaveLength(1);
    await engine.logout();
    expect(waha.calls('POST', '/api/sessions/agent1/logout')).toHaveLength(1);
  });
  it('requests a pairing code', async () => {
    await engine.start();
    expect(await engine.requestPairingCode('971500000000')).toBe('ABCD-EFGH');
    expect(waha.calls('POST', '/api/agent1/auth/request-code')[0].body).toEqual({ phoneNumber: '971500000000' });
  });
  it('a wrong api key surfaces as an error', async () => {
    const bad = new WahaEngine({ baseUrl: waha.url, apiKey: 'nope', session: 'agent1', webhookUrl: 'x', webhookHmacKey: HMAC, restrictionPollMs: 0 });
    await expect(bad.start()).rejects.toThrow(/401/);
  });
});

describe('webhooks', () => {
  beforeEach(async () => { await engine.start(); events.length = 0; });

  it('verifies the signature and emits mapped events', async () => {
    const { body, headers } = waha.webhook('agent1', 'message.any', incoming('K1'));
    expect(await engine.handleWebhook(body, headers)).toEqual({ status: 200 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'message', source: 'live', message: { waId: 'K1', chatJid: DM_B, text: 'hello' } });
  });
  it('rejects a bad or missing signature with 401 and emits nothing', async () => {
    const { body, headers } = waha.webhook('agent1', 'message.any', incoming('K2'), undefined, { key: 'wrong' });
    expect(await engine.handleWebhook(body, headers)).toEqual({ status: 401 });
    const h2 = { ...waha.webhook('agent1', 'message.any', incoming('K3')).headers };
    delete (h2 as Record<string, string>)['x-webhook-hmac'];
    expect(await engine.handleWebhook(body, h2)).toEqual({ status: 401 });
    const tampered = waha.webhook('agent1', 'message.any', incoming('K4'));
    expect(await engine.handleWebhook(tampered.body.replace('hello', 'HELLO'), tampered.headers)).toEqual({ status: 401 });
    expect(events).toHaveLength(0);
  });
  it('rejects a replayed (stale) webhook', async () => {
    const { body, headers } = waha.webhook('agent1', 'message.any', incoming('K5'), undefined, { now: Date.now() - 10 * 60_000 });
    expect(await engine.handleWebhook(body, headers)).toEqual({ status: 401 });
  });
  it('ignores events for another session (200, nothing emitted) and bad JSON (400)', async () => {
    const other = waha.webhook('agent1', 'message.any', incoming('K6'));
    const forOther = other.body.replace('"session":"agent1"', '"session":"agent2"');
    const { signBody } = await import('../src/hmac');
    expect(await engine.handleWebhook(forOther, { ...other.headers, 'x-webhook-hmac': signBody(forOther, HMAC) })).toEqual({ status: 200 });
    expect(events).toHaveLength(0);
    const junk = 'not json';
    expect(await engine.handleWebhook(junk, { ...other.headers, 'x-webhook-hmac': signBody(junk, HMAC) })).toEqual({ status: 400 });
  });
  it('on SCAN_QR_CODE it fetches the raw QR and emits it', async () => {
    const { body, headers } = waha.webhook('agent1', 'session.status', { status: 'SCAN_QR_CODE' });
    await engine.handleWebhook(body, headers);
    expect(events).toContainEqual({ type: 'connection', state: 'connecting', qr: '2@mockQRvalue' });
    expect(waha.calls('GET', '/api/agent1/auth/qr')[0].query.get('format')).toBe('raw');
  });
  it('a handler that throws does not break delivery to other handlers or the 200', async () => {
    const seen: EngineEvent[] = [];
    engine.on(() => { throw new Error('boom'); });
    engine.on(e => seen.push(e));
    const { body, headers } = waha.webhook('agent1', 'message.any', incoming('K7'));
    expect(await engine.handleWebhook(body, headers)).toEqual({ status: 200 });
    expect(seen).toHaveLength(1);
  });
  it('unsubscribe stops delivery', async () => {
    const seen: EngineEvent[] = [];
    const off = engine.on(e => seen.push(e));
    off();
    const { body, headers } = waha.webhook('agent1', 'message.any', incoming('K8'));
    await engine.handleWebhook(body, headers);
    expect(seen).toHaveLength(0);
  });
});

describe('sending', () => {
  beforeEach(async () => { await engine.start(); events.length = 0; });

  it('sendText converts the jid and returns the key id; all three response shapes work', async () => {
    for (const shape of ['string', 'serialized', 'key'] as const) {
      waha.sendShape = shape;
      const r = await engine.sendText(DM_B, 'Yes, still available');
      expect(r.waMessageId).toMatch(/^MOCK\d+$/);
    }
    const b = waha.calls('POST', '/api/sendText')[0].body as Record<string, unknown>;
    expect(b).toEqual({ session: 'agent1', chatId: DM, text: 'Yes, still available' });
  });
  it('sendText passes reply_to as the full serialized id when the quoted message was seen, and mentions in WAHA form', async () => {
    const { body, headers } = waha.webhook('agent1', 'message.any', incoming('Q1', GRP, { participant: '971509999999@c.us', id: `false_${GRP}_Q1_971509999999@c.us` }));
    await engine.handleWebhook(body, headers);
    await engine.sendText(GRP, 'hi @971509999999', { quotedId: 'Q1', mentions: ['971509999999@s.whatsapp.net'] });
    const b = waha.calls('POST', '/api/sendText')[0].body as Record<string, unknown>;
    expect(b.reply_to).toBe(`false_${GRP}_Q1_971509999999@c.us`);
    expect(b.mentions).toEqual(['971509999999@c.us']);
    expect(b.chatId).toBe(GRP);
  });
  it('an unseen quoted id falls back to a rebuilt incoming id', async () => {
    await engine.sendText(DM_B, 'x', { quotedId: 'ZZ' });
    expect((waha.calls('POST', '/api/sendText')[0].body as Record<string, unknown>).reply_to).toBe(`false_${DM}_ZZ`);
  });
  it('error 463 -> WahaSendError with timelock, and a restriction event', async () => {
    waha.sendFailures.push({ status: 500, message: 'server returned error 463' });
    const err = await engine.sendText(DM_B, 'x').catch(e => e);
    expect(err).toBeInstanceOf(WahaSendError);
    expect(err).toMatchObject({ status: 500, code: 463, restriction: 'timelock' });
    expect(events).toContainEqual({ type: 'restriction', restriction: 'timelock', detail: 'send_error_463' });
  });
  it('error 475 -> capped', async () => {
    waha.sendFailures.push({ status: 500, message: 'server returned error 475' });
    const err = await engine.sendText(DM_B, 'x').catch(e => e);
    expect(err).toMatchObject({ code: 475, restriction: 'capped' });
    expect(events).toContainEqual({ type: 'restriction', restriction: 'capped', detail: 'send_error_475' });
  });
  it('other failures -> WahaSendError without restriction, no event; the error never contains the message text', async () => {
    waha.sendFailures.push({ status: 503, message: 'engine unavailable' });
    const err = await engine.sendText(DM_B, 'secret client text').catch(e => e);
    expect(err).toMatchObject({ status: 503, code: null, restriction: null });
    expect(String(err.message)).not.toContain('secret client text');
    expect(events).toHaveLength(0);
  });
  it('markRead sends serialized ids (seen or rebuilt); presence maps to typing endpoints; delete uses the own-message id', async () => {
    const { body, headers } = waha.webhook('agent1', 'message.any', incoming('R1'));
    await engine.handleWebhook(body, headers);
    await engine.markRead(DM_B, ['R1', 'R2']);
    expect(waha.calls('POST', '/api/sendSeen')[0].body).toEqual({ session: 'agent1', chatId: DM, messageIds: [`false_${DM}_R1`, `false_${DM}_R2`] });
    await engine.sendPresence(DM_B, 'composing');
    await engine.sendPresence(DM_B, 'paused');
    expect(waha.calls('POST', '/api/startTyping')[0].body).toEqual({ session: 'agent1', chatId: DM });
    expect(waha.calls('POST', '/api/stopTyping')[0].body).toEqual({ session: 'agent1', chatId: DM });
    const sent = await engine.sendText(DM_B, 'oops');
    await engine.deleteForEveryone(DM_B, sent.waMessageId);
    expect(waha.calls('DELETE', /^\/api\/agent1\/chats\//)[0].path).toBe(`/api/agent1/chats/${DM}/messages/true_${DM}_${sent.waMessageId}`);
  });
});

describe('groups, media, restriction polling', () => {
  beforeEach(async () => { await engine.start(); events.length = 0; });

  it('fetchGroups maps the GOWS list', async () => {
    waha.groups = [{ JID: GRP, Name: 'Marina buyers', IsAnnounce: false, Participants: [{ JID: '971500000000@s.whatsapp.net', IsAdmin: true, IsSuperAdmin: false }] }];
    const g = await engine.fetchGroups();
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ jid: GRP, subject: 'Marina buyers', size: 1 });
  });
  it('fetchGroups accepts an object keyed by jid too', async () => {
    waha.groups = { [GRP]: { JID: GRP, Name: 'A', Participants: [] } } as unknown as unknown[];
    expect((await engine.fetchGroups()).map(g => g.jid)).toEqual([GRP]);
  });
  it('downloadMedia fetches media.url with the api key; no url -> throws', async () => {
    waha.files.set('abc.jpg', Buffer.from([1, 2, 3]));
    const buf = await engine.downloadMedia({ ...incoming('M1'), hasMedia: true, media: { url: `${waha.url}/api/files/abc.jpg`, mimetype: 'image/jpeg' } });
    expect([...buf]).toEqual([1, 2, 3]);
    expect(waha.calls('GET', '/api/files/abc.jpg')[0].apiKey).toBe('test-key');
    await expect(engine.downloadMedia({ ...incoming('M2'), hasMedia: true, media: { url: null } })).rejects.toThrow();
    await expect(engine.downloadMedia(null)).rejects.toThrow();
  });
  it('downloadMedia refuses a url on another host (no key leak)', async () => {
    await expect(engine.downloadMedia({ hasMedia: true, media: { url: 'http://evil.example/x.jpg' } })).rejects.toThrow(/host/);
    expect(waha.requests.some(r => r.path === '/x.jpg')).toBe(false);
  });
  it('checkRestriction reads time-lock and capping and emits only on change', async () => {
    expect(await engine.checkRestriction()).toBe('none');
    expect(events).toHaveLength(0);                       // first reading 'none' is not news
    waha.timelock = { isActive: true, timeEnforcementEnds: 1764500000 };
    expect(await engine.checkRestriction()).toBe('timelock');
    expect(await engine.checkRestriction()).toBe('timelock');
    waha.capping = { cappingStatus: 'CAPPED', totalQuota: 10, usedQuota: 10, cycleEnd: 0 };
    expect(await engine.checkRestriction()).toBe('capped');
    waha.timelock = { isActive: false, timeEnforcementEnds: 0 };
    waha.capping = { cappingStatus: 'NONE', totalQuota: 10, usedQuota: 0, cycleEnd: 0 };
    expect(await engine.checkRestriction()).toBe('none');
    expect(events).toEqual([
      { type: 'restriction', restriction: 'timelock' },
      { type: 'restriction', restriction: 'capped' },
      { type: 'restriction', restriction: 'none' },
    ]);
  });
});
