// Spec for apps/web/mock/server.ts: the mock API + Socket.IO server the screens run against.
// It must speak exactly ROUTES (packages/shared/src/api.ts) + EXTRA_ROUTES (src/lib/extras.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { io as ioc, type Socket } from 'socket.io-client';
import type { UiEventEnvelope } from '@mr-agent/shared';
import { SOCKET_CATCHUP, SOCKET_EVENT } from '@mr-agent/shared';
import { startMockServer, type MockServer } from '../mock/server';
import { MOCK_CODE, MOCK_EMAIL, SESSION_ID } from '../mock/data';
import { Api, ApiError, memoryTokenStore } from '../src/lib/api';
import { ERROR_CODES } from '../src/lib/extras';

let srv: MockServer;
let api: Api;
const sockets: Socket[] = [];

beforeAll(async () => { srv = await startMockServer({ port: 0, sendDelayMs: 150, linkDelayMs: 100 }); });
afterAll(async () => { sockets.forEach(s => s.close()); await srv.close(); });
beforeEach(async () => {
  srv.reset();
  api = new Api({ baseUrl: srv.url, tokens: memoryTokenStore() });
  await api.verify({ email: MOCK_EMAIL, code: MOCK_CODE });
});

async function http(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(srv.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return e instanceof ApiError ? `${e.status}:${e.code}` : String(e); } };

function connect(token: string | undefined): Promise<Socket> {
  const s = ioc(srv.url, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  return new Promise((resolve, reject) => { s.on('connect', () => resolve(s)); s.on('connect_error', reject); });
}
function collect(s: Socket): UiEventEnvelope[] { const got: UiEventEnvelope[] = []; s.on(SOCKET_EVENT, (e: UiEventEnvelope) => got.push(e)); return got; }
const until = async (fn: () => boolean, ms = 2000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)); } };

describe('basics', () => {
  it('listens on a random port when port 0 and exposes url', () => {
    expect(srv.url).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/);
    expect(srv.port).toBeGreaterThan(0);
  });
  it('answers CORS preflight for any origin with Authorization allowed', async () => {
    const res = await fetch(srv.url + '/v1/chats', { method: 'OPTIONS', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'authorization,content-type' } });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get('access-control-allow-origin')).toBeTruthy();
    expect((res.headers.get('access-control-allow-headers') ?? '').toLowerCase()).toContain('authorization');
    expect((res.headers.get('access-control-allow-methods') ?? '').toUpperCase()).toContain('PATCH');
  });
  it('adds CORS headers to normal responses too', async () => {
    const r = await http('GET', '/v1/health');
    expect(r.headers.get('access-control-allow-origin')).toBeTruthy();
  });
  it('health is public', async () => {
    const r = await http('GET', '/v1/health');
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(typeof r.json.time).toBe('string');
  });
  it('unknown route is 404 with the error shape', async () => {
    const r = await http('GET', '/v1/nope', undefined, api.tokens.get()!.accessToken);
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
  });
});

describe('auth', () => {
  it('login lists both methods and passkey options with a challenge', async () => {
    const r = await api.login(MOCK_EMAIL);
    expect(r.methods).toEqual(['code', 'passkey']);
    expect(typeof r.passkeyOptions?.challenge).toBe('string');
  });
  it('login with a missing email is 400 bad_request', async () => {
    const r = await http('POST', '/v1/auth/login', {});
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('bad_request');
  });
  it('verify rejects a wrong code with 401 bad_code', async () => {
    const r = await http('POST', '/v1/auth/verify', { email: MOCK_EMAIL, code: '000000' });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('bad_code');
  });
  it('verify accepts any passkey assertion object for the mock email', async () => {
    const r = await http('POST', '/v1/auth/verify', { email: MOCK_EMAIL, passkey: { id: 'x', rawId: 'x', type: 'public-key', response: { clientDataJSON: 'a', authenticatorData: 'b', signature: 'c', userHandle: null } } });
    expect(r.status).toBe(200);
    expect(typeof r.json.accessToken).toBe('string');
    expect(typeof r.json.refreshToken).toBe('string');
  });
  it('signed-in routes need a valid bearer token', async () => {
    expect((await http('GET', '/v1/me')).status).toBe(401);
    expect((await http('GET', '/v1/me', undefined, 'garbage')).json.error.code).toBe('unauthorized');
    expect((await api.me()).email).toBe(MOCK_EMAIL);
  });
  it('expireTokens() invalidates access tokens; the client refreshes and retries transparently', async () => {
    const old = api.tokens.get()!;
    srv.expireTokens();
    expect((await http('GET', '/v1/me', undefined, old.accessToken)).status).toBe(401);
    const me = await api.me();
    expect(me.accountId).toBe('acc-1');
    expect(api.tokens.get()!.accessToken).not.toBe(old.accessToken);
  });
  it('refresh with an unknown refresh token is 401', async () => {
    expect((await http('POST', '/v1/auth/refresh', { refreshToken: 'nope' })).status).toBe(401);
  });
});

describe('sessions and linking', () => {
  it('lists the seeded session', async () => {
    const s = await api.sessions();
    expect(s.map(x => x.id)).toEqual([SESSION_ID]);
    expect((await api.session(SESSION_ID)).state).toBe('open');
    expect(await code(api.session('nope'))).toBe('404:not_found');
  });
  it('startLink with code returns an 8-character pairing code; with qr returns a qr string', async () => {
    const a = await api.startLink('+971500000002', 'code');
    expect(a.sessionId).toBeTruthy();
    expect(a.pairingCode).toMatch(/^[A-Z0-9]{8}$/);
    const b = await api.startLink('+971500000003', 'qr');
    expect(typeof b.qr).toBe('string');
    expect(b.qr!.length).toBeGreaterThan(10);
  });
  it('startLink without phone for method code is 400', async () => {
    expect(await code(api.call('startLink', { body: { method: 'code' } }))).toBe('400:bad_request');
  });
  it('a new session starts as pairing, then goes open after linkDelayMs and emits session.state and history.progress', async () => {
    const s = await connect(api.tokens.get()!.accessToken);
    const got = collect(s);
    const { sessionId } = await api.startLink('+971500000002', 'code');
    const fresh = await api.session(sessionId);
    expect(fresh.state).toBe('pairing');
    expect(fresh.privacyDone).toBe(false);
    await until(() => got.some(e => e.event.type === 'session.state' && e.sessionId === sessionId && (e.event as { state: string }).state === 'open'));
    await until(() => got.some(e => e.event.type === 'history.progress' && (e.event as { done: boolean }).done));
    expect((await api.session(sessionId)).state).toBe('open');
  });
  it('privacy stores the picks, sets privacyDone, marks chats private / ai_off by id', async () => {
    const { sessionId } = await api.startLink('+971500000002', 'code');
    await api.privacy(sessionId, { privateChatJids: ['c-ahmed'], aiOffChatJids: ['c-omar'] });
    expect((await api.session(sessionId)).privacyDone).toBe(true);
    expect(srv.store.privacyCalls.at(-1)).toEqual({ sessionId, privateChatJids: ['c-ahmed'], aiOffChatJids: ['c-omar'] });
    const chats = (await api.chats()).items;
    expect(chats.find(c => c.id === 'c-ahmed')!.privacy).toBe('private');
    expect(chats.find(c => c.id === 'c-omar')!.privacy).toBe('ai_off');
  });
  it('kill switch sets the level and returns the session; bad level is 400', async () => {
    const v = await api.killSwitch(SESSION_ID, 'approve_only');
    expect(v.killSwitch).toBe('approve_only');
    expect(await code(api.call('killSwitch', { params: { id: SESSION_ID }, body: { level: 'boom' } }))).toBe('400:bad_request');
  });
});

describe('chats', () => {
  it('lists chats newest first, nulls last, as a Page', async () => {
    const p = await api.chats();
    expect(p.next).toBeNull();
    expect(p.items.length).toBe(8);
    expect(p.items[0].id).toBe('c-ahmed');
    expect(p.items.at(-1)!.lastMessageAt).toBeNull();
    const times = p.items.map(c => c.lastMessageAt).filter(Boolean) as string[];
    expect([...times].sort().reverse()).toEqual(times);
  });
  it('pages with cursor when there are more than pageSize chats', async () => {
    const small = await startMockServer({ port: 0, pageSize: 3 });
    try {
      const a = new Api({ baseUrl: small.url });
      await a.verify({ email: MOCK_EMAIL, code: MOCK_CODE });
      const p1 = await a.chats();
      expect(p1.items.length).toBe(3);
      expect(p1.next).toBeTruthy();
      const p2 = await a.chats(p1.next);
      expect(p2.items[0].id).not.toBe(p1.items[0].id);
      const ids = new Set([...p1.items, ...p2.items].map(c => c.id));
      expect(ids.size).toBe(6);
    } finally { await small.close(); }
  });
  it('PATCH replyMode on a DM works and emits chat.updated', async () => {
    const s = await connect(api.tokens.get()!.accessToken);
    const got = collect(s);
    const c = await api.updateChat('c-ahmed', { replyMode: 'autopilot' });
    expect(c.replyMode).toBe('autopilot');
    await until(() => got.some(e => e.event.type === 'chat.updated' && (e.event as { chatId: string }).chatId === 'c-ahmed'));
  });
  it('autopilot on a group over 100 members needs largeGroupConfirmed (409 large_group_confirm_required)', async () => {
    expect(await code(api.updateChat('c-leads', { replyMode: 'autopilot' }))).toBe(`409:${ERROR_CODES.largeGroup}`);
    expect((await api.chats()).items.find(c => c.id === 'c-leads')!.replyMode).toBe('approve');
    const ok = await api.updateChat('c-leads', { replyMode: 'autopilot', largeGroupConfirmed: true });
    expect(ok.replyMode).toBe('autopilot');
  });
  it('a small group needs no confirmation', async () => {
    expect((await api.updateChat('c-team', { replyMode: 'autopilot' })).replyMode).toBe('autopilot');
  });
  it('PATCH watched and privacy; unknown chat 404; bad replyMode 400', async () => {
    expect((await api.updateChat('c-team', { watched: false })).watched).toBe(false);
    expect((await api.updateChat('c-team', { privacy: 'ai_off' })).privacy).toBe('ai_off');
    expect(await code(api.updateChat('nope', { watched: true }))).toBe('404:not_found');
    expect(await code(api.call('chat', { params: { id: 'c-team' }, body: { replyMode: 'x' } }))).toBe('400:bad_request');
  });
});

describe('messages', () => {
  it('returns messages oldest first', async () => {
    const p = await api.messages('c-ahmed');
    expect(p.items.map(m => m.id)).toEqual(['c-ahmed-m1', 'c-ahmed-m2', 'c-ahmed-m3', 'c-ahmed-m4']);
    expect(p.next).toBeNull();
  });
  it('pages backwards with before= (pageSize newest before that id, oldest first, next = oldest id when more exist)', async () => {
    const small = await startMockServer({ port: 0, pageSize: 2 });
    try {
      const a = new Api({ baseUrl: small.url });
      await a.verify({ email: MOCK_EMAIL, code: MOCK_CODE });
      const p1 = await a.messages('c-ahmed');
      expect(p1.items.map(m => m.id)).toEqual(['c-ahmed-m3', 'c-ahmed-m4']);
      expect(p1.next).toBe('c-ahmed-m3');
      const p2 = await a.messages('c-ahmed', p1.next);
      expect(p2.items.map(m => m.id)).toEqual(['c-ahmed-m1', 'c-ahmed-m2']);
      expect(p2.next).toBeNull();
    } finally { await small.close(); }
  });
  it('unknown chat is 404', async () => { expect(await code(api.messages('nope'))).toBe('404:not_found'); });
  it('send queues a message by agent, emits message.new + message.queued, then sent after sendDelayMs', async () => {
    const s = await connect(api.tokens.get()!.accessToken);
    const got = collect(s);
    const { messageId } = await api.send('c-ahmed', 'On my way', { idempotencyKey: 'k-1' });
    let m = (await api.messages('c-ahmed')).items.at(-1)!;
    expect(m).toMatchObject({ id: messageId, fromMe: true, sentByUs: true, by: 'agent', text: 'On my way', status: 'queued' });
    await until(() => got.some(e => e.event.type === 'message.queued' && (e.event as { messageId: string }).messageId === messageId));
    const q = got.find(e => e.event.type === 'message.queued')!.event as { sendAt: string };
    expect(Date.parse(q.sendAt)).toBeGreaterThan(Date.now() - 1000);
    expect(got.some(e => e.event.type === 'message.new')).toBe(true);
    await until(() => got.some(e => e.event.type === 'message.updated' && (e.event as { status?: string }).status === 'sent'));
    m = (await api.messages('c-ahmed')).items.at(-1)!;
    expect(m.status).toBe('sent');
  });
  it('send is idempotent by idempotencyKey', async () => {
    const a = await api.send('c-ahmed', 'Hello', { idempotencyKey: 'same' });
    const b = await api.send('c-ahmed', 'Hello', { idempotencyKey: 'same' });
    expect(b.messageId).toBe(a.messageId);
    expect((await api.messages('c-ahmed')).items.filter(m => m.text === 'Hello').length).toBe(1);
  });
  it('send without text or key is 400', async () => {
    expect(await code(api.call('send', { params: { id: 'c-ahmed' }, body: { text: '' , idempotencyKey: 'x' } }))).toBe('400:bad_request');
    expect(await code(api.call('send', { params: { id: 'c-ahmed' }, body: { text: 'hi' } }))).toBe('400:bad_request');
  });
  it('cancel before sendAt marks it cancelled and it is never sent', async () => {
    const { messageId } = await api.send('c-ahmed', 'Wait', { idempotencyKey: 'k-c' });
    await api.cancelQueued(messageId);
    await new Promise(r => setTimeout(r, 300));
    expect((await api.messages('c-ahmed')).items.find(m => m.id === messageId)!.status).toBe('cancelled');
  });
  it('cancel after it was sent is 409 too_late; unknown is 404', async () => {
    const { messageId } = await api.send('c-ahmed', 'Gone', { idempotencyKey: 'k-g' });
    await new Promise(r => setTimeout(r, 300));
    expect(await code(api.cancelQueued(messageId))).toBe(`409:${ERROR_CODES.tooLate}`);
    expect(await code(api.cancelQueued('nope'))).toBe('404:not_found');
  });
  it('view_only kill switch refuses sends with 423 kill_switch', async () => {
    await api.killSwitch(SESSION_ID, 'view_only');
    expect(await code(api.send('c-ahmed', 'x'))).toBe(`423:${ERROR_CODES.killSwitch}`);
    expect(await code(api.draftSend('d-ahmed'))).toBe(`423:${ERROR_CODES.killSwitch}`);
  });
});

describe('drafts', () => {
  it('lists drafts of a chat (all verdicts)', async () => {
    const d = await api.drafts('c-ahmed');
    expect(d.map(x => x.id)).toEqual(['d-ahmed']);
    expect(d[0].verdict).toBe('pending');
  });
  it('approve as-is: verdict approved, chat pendingDraftId cleared, message queued with the draft text', async () => {
    const { messageId } = await api.draftSend('d-ahmed', { idempotencyKey: 'a1' });
    expect((await api.drafts('c-ahmed'))[0].verdict).toBe('approved');
    const chat = (await api.chats()).items.find(c => c.id === 'c-ahmed')!;
    expect(chat.pendingDraftId).toBeNull();
    const m = (await api.messages('c-ahmed')).items.find(x => x.id === messageId)!;
    expect(m.text).toContain('Marina Gate');
    expect(m.by).toBe('agent');
  });
  it('approve with edited text: verdict edited, message has the new text', async () => {
    const { messageId } = await api.draftSend('d-ahmed', { text: 'Yes, still available.', idempotencyKey: 'a2' });
    expect((await api.drafts('c-ahmed'))[0].verdict).toBe('edited');
    expect((await api.messages('c-ahmed')).items.find(x => x.id === messageId)!.text).toBe('Yes, still available.');
  });
  it('approving twice is 409 (not pending); unknown draft 404', async () => {
    await api.draftSend('d-ahmed', { idempotencyKey: 'a3' });
    expect(await code(api.draftSend('d-ahmed', { idempotencyKey: 'a4' }))).toMatch(/^409:/);
    expect(await code(api.draftSend('nope'))).toBe('404:not_found');
  });
  it('approving twice with the SAME idempotencyKey returns the same message id', async () => {
    const a = await api.draftSend('d-ahmed', { idempotencyKey: 'same-k' });
    const b = await api.draftSend('d-ahmed', { idempotencyKey: 'same-k' });
    expect(b.messageId).toBe(a.messageId);
  });
  it('cancelling the queued message from a draft puts the draft back to pending', async () => {
    const { messageId } = await api.draftSend('d-ahmed', { idempotencyKey: 'a5' });
    await api.cancelQueued(messageId);
    expect((await api.drafts('c-ahmed'))[0].verdict).toBe('pending');
    expect((await api.chats()).items.find(c => c.id === 'c-ahmed')!.pendingDraftId).toBe('d-ahmed');
  });
  it('discard: verdict discarded and pendingDraftId cleared', async () => {
    await api.draftDiscard('d-omar');
    expect((await api.drafts('c-omar'))[0].verdict).toBe('discarded');
    expect((await api.chats()).items.find(c => c.id === 'c-omar')!.pendingDraftId).toBeNull();
  });
});

describe('autopilot activity and delete for everyone', () => {
  it('lists autopilot-sent messages and held drafts, newest first, each with draftId', async () => {
    const p = await api.autopilotLog();
    expect(p.items.map(e => e.draftId)).toEqual(['d-sara', 'd-priya-held', 'd-priya']);
    expect(p.items[0]).toMatchObject({ id: 'c-sara-m2', by: 'autopilot', chatId: 'c-sara' });
    const held = p.items[1];
    expect(held).toMatchObject({ status: 'held', chatId: 'c-priya', by: 'autopilot', fromMe: true });
    expect(held.text).toContain('4 cheques');
  });
  it('delete for everyone on our recent message: status deleted, text null, emits message.updated', async () => {
    const s = await connect(api.tokens.get()!.accessToken);
    const got = collect(s);
    await api.deleteForEveryone('c-sara-m2');
    const m = (await api.messages('c-sara')).items.find(x => x.id === 'c-sara-m2')!;
    expect(m.status).toBe('deleted');
    expect(m.text).toBeNull();
    await until(() => got.some(e => e.event.type === 'message.updated' && (e.event as { messageId: string }).messageId === 'c-sara-m2'));
  });
  it('refuses for messages older than 48 hours (409 too_late), for contact messages (403 not_allowed), unknown 404', async () => {
    expect(await code(api.deleteForEveryone('c-priya-m2'))).toBe(`409:${ERROR_CODES.tooLate}`);
    expect(await code(api.deleteForEveryone('c-ahmed-m1'))).toBe('403:not_allowed');
    expect(await code(api.deleteForEveryone('nope'))).toBe('404:not_found');
  });
});

describe('settings and push', () => {
  it('reads and patches settings; rejects wrong types with 400', async () => {
    expect((await api.settings()).defaultReplyMode).toBe('approve');
    const s = await api.updateSettings({ nightReplies: true, autopilotPauseMinutes: 45 });
    expect(s.nightReplies).toBe(true);
    expect(s.autopilotPauseMinutes).toBe(45);
    expect((await api.settings()).nightReplies).toBe(true);
    expect(await code(api.updateSettings({ nightReplies: 'yes' as unknown as boolean }))).toBe('400:bad_request');
    expect(await code(api.updateSettings({ defaultReplyMode: 'x' as 'approve' }))).toBe('400:bad_request');
  });
  it('stores push subscriptions (once per endpoint); missing keys is 400', async () => {
    const sub = { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } };
    await api.pushSubscribe(sub);
    await api.pushSubscribe(sub);
    expect(srv.store.pushSubs).toEqual([sub]);
    expect(await code(api.call('pushSubscribe', { body: { endpoint: 'x' } }))).toBe('400:bad_request');
  });
});

describe('live events', () => {
  it('rejects a socket without a valid token', async () => {
    await expect(connect('bad')).rejects.toBeTruthy();
  });
  it('simulateInbound adds a contact message, then a draft; events carry ids only, seq rises by 1 per session', async () => {
    const s = await connect(api.tokens.get()!.accessToken);
    const got = collect(s);
    const r = srv.simulateInbound('c-team', 'Who is free for a viewing at 5?');
    await until(() => got.some(e => e.event.type === 'draft.ready'));
    expect(got.map(e => e.event.type)).toEqual(expect.arrayContaining(['message.new', 'chat.updated', 'draft.ready']));
    const seqs = got.map(e => e.seq);
    seqs.forEach((v, i) => { if (i) expect(v).toBe(seqs[i - 1] + 1); });
    for (const e of got) { expect(JSON.stringify(e)).not.toContain('viewing at 5'); expect(e.sessionId).toBe(SESSION_ID); expect(typeof e.at).toBe('string'); }
    const msgs = (await api.messages('c-team')).items;
    expect(msgs.at(-1)).toMatchObject({ id: r.messageId, by: 'contact', text: 'Who is free for a viewing at 5?' });
    const chat = (await api.chats()).items.find(c => c.id === 'c-team')!;
    expect(chat.pendingDraftId).toBe(r.draftId);
    expect(chat.unread).toBe(1);
    expect(chat.lastMessagePreview).toBe('Who is free for a viewing at 5?');
    expect((await api.drafts('c-team')).find(d => d.id === r.draftId)!.verdict).toBe('pending');
  });
  it('GET /v1/events returns envelopes after since, in order', async () => {
    srv.simulateInbound('c-team', 'one');
    await until(() => srv.store.drafts.some(d => d.chatId === 'c-team'));
    const all = await api.events(SESSION_ID, 0);
    expect(all.length).toBeGreaterThanOrEqual(3);
    const later = await api.events(SESSION_ID, all[0].seq);
    expect(later.map(e => e.seq)).toEqual(all.slice(1).map(e => e.seq));
  });
  it('catchup replays missed envelopes as ui events, in order', async () => {
    srv.emit({ type: 'chat.updated', chatId: 'c-ahmed' });
    srv.emit({ type: 'chat.updated', chatId: 'c-omar' });
    srv.emit({ type: 'alert', level: 'warn', code: 'phone_offline', sessionId: SESSION_ID });
    const all = await api.events(SESSION_ID, 0);
    const s = await connect(api.tokens.get()!.accessToken);
    const got = collect(s);
    s.emit(SOCKET_CATCHUP, { sessionId: SESSION_ID, sinceSeq: all[0].seq });
    await until(() => got.length >= 2);
    expect(got.map(e => e.seq)).toEqual(all.slice(1).map(e => e.seq));
  });
  it('reset() restores the seed and clears the event log', async () => {
    await api.draftDiscard('d-ahmed');
    srv.reset();
    const a = new Api({ baseUrl: srv.url });
    await a.verify({ email: MOCK_EMAIL, code: MOCK_CODE });
    expect((await a.drafts('c-ahmed'))[0].verdict).toBe('pending');
    expect(await a.events(SESSION_ID, 0)).toEqual([]);
  });
  it('test-control HTTP routes work for Playwright: POST /__mock/reset and /__mock/inbound', async () => {
    const r = await http('POST', '/__mock/inbound', { chatId: 'c-team', text: 'ping' });
    expect(r.status).toBe(200);
    expect(r.json.messageId).toBeTruthy();
    expect(r.json.draftId).toBeTruthy();
    expect((await http('POST', '/__mock/reset')).status).toBe(200);
    expect(srv.store.drafts.some(d => d.chatId === 'c-team')).toBe(false);
  });
});
