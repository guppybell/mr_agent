// In-memory mock of the Mr. Agent REST API + Socket.IO live updates, for the web screens and tests.
// Speaks exactly ROUTES (packages/shared/src/api.ts) + EXTRA_ROUTES (src/lib/extras.ts).
// node:http + socket.io only. Never logs message text, phone numbers or secrets.
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Server as SocketServer } from 'socket.io';
import type { Socket } from 'socket.io';
import { ROUTES } from '@mr-agent/shared';
import type { ChatSummary, DraftView, MessageView, Page, SessionView, UiEvent, UiEventEnvelope } from '@mr-agent/shared';
import { SOCKET_CATCHUP, SOCKET_EVENT } from '@mr-agent/shared';
import { EXTRA_ROUTES, LARGE_GROUP } from '../src/lib/extras';
import type { Health, KillLevel, Settings, StartLinkResult, TokenPair, VerifyBody } from '../src/lib/extras';
import { MOCK_CODE, MOCK_EMAIL, SESSION_ID, seedStore } from './data';
import type { MockStore } from './data';

export interface MockServerOptions {
  port?: number;         // default 4001; 0 = random
  host?: string;         // default '127.0.0.1'
  sendDelayMs?: number;  // default 5000: queued -> sent
  linkDelayMs?: number;  // default 3000: new session pairing -> open
  draftDelayMs?: number; // default 800: inbound message -> draft.ready
  pageSize?: number;     // default 50
}

export interface MockServer {
  url: string;
  port: number;
  readonly store: MockStore;
  reset(): void;
  expireTokens(): void;
  emit(event: UiEvent, sessionId?: string): UiEventEnvelope;
  simulateInbound(chatId: string, text: string): { messageId: string; draftId: string };
  close(): Promise<void>;
}

type Body = Record<string, unknown>;
type Handler = (ctx: { params: Record<string, string>; query: URLSearchParams; body: Body }) => void;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
};

const DRAFTS: Record<string, string> = { ...ROUTES, ...EXTRA_ROUTES };
const PUBLIC: Array<keyof typeof DRAFTS> = ['login', 'verify', 'refresh', 'health'];

class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) { super(message ?? code); }
}
const bad = (m?: string) => new HttpError(400, 'bad_request', m ?? 'bad request');
const notFound = (m?: string) => new HttpError(404, 'not_found', m ?? 'not found');

const isObj = (v: unknown): v is Body => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');

/** Match "METHOD /path/:id" templates against a request; ':id' segments are decoded. */
function matchRoutes(method: string, path: string): { name: string; params: Record<string, string> } | null {
  const segs = path.split('/').filter(Boolean);
  for (const [name, spec] of Object.entries(DRAFTS)) {
    const [m, template] = spec.split(' ');
    if (m !== method) continue;
    const tsegs = template.split('/').filter(Boolean);
    if (tsegs.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < tsegs.length; i++) {
      const t = tsegs[i];
      if (t.startsWith(':')) {
        try { params[t.slice(1)] = decodeURIComponent(segs[i]); } catch { ok = false; break; }
      } else if (t !== segs[i]) { ok = false; break; }
    }
    if (ok) return { name, params };
  }
  return null;
}

function paged<T>(items: T[], pageSize: number, cursor: string | null): Page<T> {
  let start = 0;
  if (cursor) { start = Number.parseInt(cursor, 10); if (!Number.isFinite(start) || start < 0) start = 0; }
  const page = items.slice(start, start + pageSize);
  const nextIdx = start + page.length;
  return { items: page, next: nextIdx < items.length ? String(nextIdx) : null };
}

export async function startMockServer(opts: MockServerOptions = {}): Promise<MockServer> {
  const host = opts.host ?? '127.0.0.1';
  const sendDelayMs = opts.sendDelayMs ?? 5000;
  const linkDelayMs = opts.linkDelayMs ?? 3000;
  const draftDelayMs = opts.draftDelayMs ?? 800;
  const pageSize = opts.pageSize ?? 50;

  let store: MockStore = seedStore();
  let accessTokens = new Set<string>();
  let refreshTokens = new Set<string>();
  let log = new Map<string, UiEventEnvelope[]>();
  let seqs = new Map<string, number>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  // idempotencyKey -> messageId for sends; `${draftId}|${key}` -> messageId for draft sends.
  let sendKeys = new Map<string, string>();
  let draftKeys = new Map<string, string>();
  // messageId -> draftId (draft-approved messages, or autopilot messages)
  const draftOfMessage = new Map<string, string>();
  let sessionSeq = 1;
  let messageSeq = 0;
  let draftSeq = 0;

  const httpServer: HttpServer = createServer();
  const io = new SocketServer(httpServer, { cors: { origin: '*' } });

  const schedule = (fn: () => void, ms: number) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
  };
  const cancelTimers = () => { for (const t of timers) clearTimeout(t); timers.clear(); };

  function emit(event: UiEvent, sessionId: string = SESSION_ID): UiEventEnvelope {
    const seq = (seqs.get(sessionId) ?? 0) + 1;
    seqs.set(sessionId, seq);
    const env: UiEventEnvelope = { sessionId, seq, at: new Date().toISOString(), event };
    const list = log.get(sessionId) ?? [];
    list.push(env);
    log.set(sessionId, list);
    io.emit(SOCKET_EVENT, env);
    return env;
  }

  function chatOf(chatId: string): ChatSummary {
    const c = store.chats.find(x => x.id === chatId);
    if (!c) throw notFound('chat not found');
    return c;
  }
  function draftMsg(id: string): MessageView {
    for (const list of Object.values(store.messages)) {
      const m = list.find(x => x.id === id);
      if (m) return m;
    }
    throw notFound('message not found');
  }
  function sessionOf(id: string): SessionView {
    const s = store.sessions.find(x => x.id === id);
    if (!s) throw notFound('session not found');
    return s;
  }
  function nextMsgId(): string { return `msg-${++messageSeq}`; }
  function nextDraftId(): string { return `draft-${++draftSeq}`; }

  function queueMessage(chatId: string, text: string): { messageId: string; timer: ReturnType<typeof setTimeout> } {
    const chat = chatOf(chatId);
    const id = nextMsgId();
    const now = Date.now();
    const msg: MessageView = {
      id, chatId, fromMe: true, sentByUs: true, by: 'agent', senderName: null, type: 'text', text,
      status: 'queued', waTs: new Date(now).toISOString(), edited: false,
    };
    (store.messages[chatId] ??= []).push(msg);
    chat.lastMessageAt = msg.waTs;
    chat.lastMessagePreview = text;
    emit({ type: 'message.new', chatId, messageId: id }, chat.sessionId);
    const sendAt = new Date(now + sendDelayMs).toISOString();
    emit({ type: 'message.queued', chatId, messageId: id, sendAt }, chat.sessionId);
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (msg.status !== 'queued') return;
      msg.status = 'sent';
      emit({ type: 'message.updated', chatId, messageId: id, status: 'sent' }, chat.sessionId);
    }, sendDelayMs);
    timers.add(timer);
    return { messageId: id, timer };
  }

  // ---- auth helpers ----
  function newTokenPair(): TokenPair {
    const pair = { accessToken: `acc-${randomUUID()}`, refreshToken: `ref-${randomUUID()}` };
    accessTokens.add(pair.accessToken);
    refreshTokens.add(pair.refreshToken);
    return pair;
  }
  function validAccess(token: string | undefined): boolean {
    return !!token && accessTokens.has(token);
  }
  function bearer(req: IncomingMessage): string | undefined {
    const h = req.headers.authorization;
    if (!h) return undefined;
    const m = /^Bearer\s+(.+)$/i.exec(h);
    return m ? m[1].trim() : undefined;
  }

  // ---- routes ----
  const handlers: Record<keyof typeof DRAFTS, Handler> = {
    login: ({ body }) => {
      if (!nonEmpty(body.email)) throw bad('email required');
      return ok({
        methods: ['code', 'passkey'],
        passkeyOptions: { challenge: randomUUID().replace(/-/g, ''), rpId: 'localhost', allowCredentials: [], timeout: 60000 },
      });
    },
    verify: ({ body }) => {
      const v = body as unknown as VerifyBody;
      // Discriminate the union on the presence of the passkey assertion.
      if ('passkey' in v && isObj(v.passkey)) return ok(newTokenPair());
      if (!('code' in v) || v.code !== MOCK_CODE) throw new HttpError(401, 'bad_code', 'wrong code');
      return ok(newTokenPair());
    },
    refresh: ({ body }) => {
      const rt = body.refreshToken;
      if (typeof rt !== 'string' || !refreshTokens.has(rt)) throw new HttpError(401, 'unauthorized', 'unknown refresh token');
      refreshTokens.delete(rt);
      return ok(newTokenPair());
    },
    health: () => ok({ ok: true, time: new Date().toISOString(), version: 'mock' } as Health),
    me: () => ok(store.me),
    sessions: () => ok(store.sessions),
    startLink: ({ body }) => {
      if (!nonEmpty(body.phone)) throw bad('phone required');
      const method = body.method;
      if (method !== 'code' && method !== 'qr') throw bad('method must be code or qr');
      let id = '';
      do { id = `sess-${++sessionSeq}`; } while (id === SESSION_ID || store.sessions.some(s => s.id === id));
      const sess: SessionView = {
        id, phone: body.phone, state: 'pairing', restriction: 'none', killSwitch: 'off', privacyDone: false,
        lastInboundAt: null, historyPercent: null, daysSinceLink: null,
      };
      store.sessions.push(sess);
      const pairingCode = method === 'code' ? randomCode(8) : null;
      const qr = method === 'qr' ? `2@${randomBase64(40)}` : null;
      schedule(() => {
        const cur = store.sessions.find(s => s.id === id);
        if (!cur || cur.state !== 'pairing') return;
        cur.state = 'open';
        emit({ type: 'session.state', sessionId: id, state: 'open', restriction: 'none' }, id);
        cur.historyPercent = 50;
        emit({ type: 'history.progress', sessionId: id, percent: 50, done: false }, id);
        cur.historyPercent = 100;
        cur.daysSinceLink = 0;
        emit({ type: 'history.progress', sessionId: id, percent: 100, done: true }, id);
      }, linkDelayMs);
      const res: StartLinkResult = { sessionId: id, pairingCode, qr };
      return ok(res);
    },
    session: ({ params }) => ok(sessionOf(params.id)),
    privacy: ({ params, body }) => {
      const sess = sessionOf(params.id);
      if (!isStrArray(body.privateChatJids) || !isStrArray(body.aiOffChatJids)) throw bad('arrays expected');
      const privateChatJids = body.privateChatJids;
      const aiOffChatJids = body.aiOffChatJids;
      store.privacyCalls.push({ sessionId: sess.id, privateChatJids, aiOffChatJids });
      sess.privacyDone = true;
      for (const c of store.chats) {
        const p = privateChatJids.includes(c.id) ? 'private' : aiOffChatJids.includes(c.id) ? 'ai_off' : null;
        if (p && c.privacy !== p) { c.privacy = p; emit({ type: 'chat.updated', chatId: c.id }, c.sessionId); }
      }
      return ok({ ok: true });
    },
    killSwitch: ({ params, body }) => {
      const sess = sessionOf(params.id);
      const level = body.level;
      if (level !== 'off' && level !== 'approve_only' && level !== 'view_only') throw bad('bad level');
      sess.killSwitch = level as KillLevel;
      emit({ type: 'session.state', sessionId: sess.id, state: sess.state, restriction: sess.restriction }, sess.id);
      return ok(sess);
    },
    chats: ({ query }) => {
      const items = [...store.chats].sort((a, b) => {
        if (a.lastMessageAt === b.lastMessageAt) return 0;
        if (a.lastMessageAt === null) return 1;
        if (b.lastMessageAt === null) return -1;
        return b.lastMessageAt.localeCompare(a.lastMessageAt);
      });
      return ok(paged(items, pageSize, query.get('cursor')) satisfies Page<ChatSummary>);
    },
    chat: ({ params, body }) => {
      const chat = chatOf(params.id);
      const { replyMode, privacy, watched, largeGroupConfirmed } = body;
      if (replyMode !== undefined && replyMode !== 'approve' && replyMode !== 'autopilot') throw bad('bad replyMode');
      if (privacy !== undefined && privacy !== 'normal' && privacy !== 'private' && privacy !== 'ai_off') throw bad('bad privacy');
      if (watched !== undefined && typeof watched !== 'boolean') throw bad('bad watched');
      if (largeGroupConfirmed !== undefined && typeof largeGroupConfirmed !== 'boolean') throw bad('bad largeGroupConfirmed');
      if (replyMode === 'autopilot' && chat.kind === 'group' && (chat.memberCount ?? 0) > LARGE_GROUP && largeGroupConfirmed !== true) {
        throw new HttpError(409, 'large_group_confirm_required', 'confirm autopilot for a large group');
      }
      if (replyMode !== undefined) chat.replyMode = replyMode;
      if (privacy !== undefined) chat.privacy = privacy;
      if (watched !== undefined) chat.watched = watched;
      emit({ type: 'chat.updated', chatId: chat.id }, chat.sessionId);
      return ok(chat);
    },
    messages: ({ params, query }) => {
      const chat = chatOf(params.id);
      const all = store.messages[chat.id] ?? [];
      const before = query.get('before');
      let end = all.length;
      if (before) {
        const idx = all.findIndex(m => m.id === before);
        end = idx >= 0 ? idx : Math.max(0, all.length - pageSize);
      }
      const start = Math.max(0, end - pageSize);
      const items = all.slice(start, end);
      return ok({ items, next: start > 0 && items.length > 0 ? items[0].id : null } satisfies Page<MessageView>);
    },
    send: ({ params, body }) => {
      const chat = chatOf(params.id);
      if (!nonEmpty(body.text)) throw bad('text required');
      if (!nonEmpty(body.idempotencyKey)) throw bad('idempotencyKey required');
      if (chat.sessionId && sessionOf(chat.sessionId).killSwitch === 'view_only') throw new HttpError(423, 'kill_switch', 'kill switch is view_only');
      const prev = sendKeys.get(body.idempotencyKey);
      if (prev) return ok({ messageId: prev });
      const { messageId } = queueMessage(chat.id, body.text);
      sendKeys.set(body.idempotencyKey, messageId);
      return ok({ messageId });
    },
    drafts: ({ params }) => {
      const chat = chatOf(params.id);
      return ok(store.drafts.filter(d => d.chatId === chat.id));
    },
    draftSend: ({ params, body }) => {
      let draft: DraftView | undefined;
      let chat: ChatSummary | undefined;
      for (const d of store.drafts) {
        if (d.id === params.id) { draft = d; chat = chatOf(d.chatId); break; }
      }
      if (!draft || !chat) throw notFound('draft not found');
      const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '';
      const dkey = `${draft.id}|${key}`;
      if (chat.sessionId && sessionOf(chat.sessionId).killSwitch === 'view_only') throw new HttpError(423, 'kill_switch', 'kill switch is view_only');
      if (draft.verdict !== 'pending') {
        const prev = key ? draftKeys.get(dkey) : undefined;
        if (prev) return ok({ messageId: prev });
        throw new HttpError(409, 'not_pending', 'draft is not pending');
      }
      const text = nonEmpty(body.text) ? body.text : (draft.text ?? '');
      draft.verdict = text === draft.text ? 'approved' : 'edited';
      chat.pendingDraftId = null;
      const { messageId } = queueMessage(chat.id, text);
      if (key) draftKeys.set(dkey, messageId);
      draftOfMessage.set(messageId, draft.id);
      return ok({ messageId });
    },
    draftDiscard: ({ params }) => {
      let draft: DraftView | undefined;
      let chat: ChatSummary | undefined;
      for (const d of store.drafts) {
        if (d.id === params.id) { draft = d; chat = chatOf(d.chatId); break; }
      }
      if (!draft || !chat) throw notFound('draft not found');
      draft.verdict = 'discarded';
      if (chat.pendingDraftId === draft.id) chat.pendingDraftId = null;
      emit({ type: 'chat.updated', chatId: chat.id }, chat.sessionId);
      return ok({ ok: true });
    },
    cancelQueued: ({ params }) => {
      const msg = draftMsg(params.id);
      if (msg.status !== 'queued') throw new HttpError(409, 'too_late', 'already sent');
      msg.status = 'cancelled';
      emit({ type: 'message.updated', chatId: msg.chatId, messageId: msg.id, status: 'cancelled' }, chatOf(msg.chatId).sessionId);
      const draftId = draftOfMessage.get(msg.id);
      if (draftId) {
        const d = store.drafts.find(x => x.id === draftId);
        if (d) {
          d.verdict = 'pending';
          const chat = chatOf(d.chatId);
          chat.pendingDraftId = d.id;
          emit({ type: 'draft.ready', chatId: chat.id, draftId: d.id }, chat.sessionId);
        }
      }
      return ok({ ok: true });
    },
    deleteForEveryone: ({ params }) => {
      const msg = draftMsg(params.id);
      if (!msg.fromMe || !msg.sentByUs) throw new HttpError(403, 'not_allowed', 'not our message');
      if (!msg.waTs || Date.now() - Date.parse(msg.waTs) > 48 * 3600_000) throw new HttpError(409, 'too_late', 'outside 48 hours');
      msg.status = 'deleted';
      msg.text = null;
      emit({ type: 'message.updated', chatId: msg.chatId, messageId: msg.id, status: 'deleted' }, chatOf(msg.chatId).sessionId);
      return ok({ ok: true });
    },
    autopilotLog: ({ query }) => {
      const sent: Array<MessageView & { draftId: string }> = [];
      for (const list of Object.values(store.messages)) {
        for (const m of list) if (m.by === 'autopilot') sent.push({ ...m, draftId: store.autopilotDraftOf[m.id] ?? draftOfMessage.get(m.id) ?? '' });
      }
      const held: Array<MessageView & { draftId: string }> = store.drafts.filter(d => d.verdict === 'held').map(d => ({
        id: `held-${d.id}`, chatId: d.chatId, fromMe: true, sentByUs: false, by: 'autopilot', senderName: null,
        type: 'text', text: d.text, status: 'held', waTs: d.createdAt, edited: false, draftId: d.id,
      }));
      const rows = [...sent, ...held].sort((a, b) => (b.waTs ?? '').localeCompare(a.waTs ?? ''));
      return ok(paged(rows, pageSize, query.get('cursor')));
    },
    libraryUpload: () => { throw notFound('not available in the mock'); },
    exportUpload: () => { throw notFound('not available in the mock'); },
    events: ({ query }) => {
      const sessionId = query.get('sessionId') ?? SESSION_ID;
      const since = Number(query.get('since') ?? '0');
      const from = Number.isFinite(since) ? since : 0;
      return ok((log.get(sessionId) ?? []).filter(e => e.seq > from));
    },
    pushSubscribe: ({ body }) => {
      const keys = isObj(body) ? body.keys : undefined;
      if (!nonEmpty(body.endpoint) || !isObj(keys) || !nonEmpty(keys.p256dh) || !nonEmpty(keys.auth)) throw bad('endpoint and keys required');
      if (!store.pushSubs.some(s => s.endpoint === body.endpoint)) {
        store.pushSubs.push({ endpoint: body.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
      }
      return ok({ ok: true });
    },
    settings: () => ok(store.settings),
    settingsUpdate: ({ body }) => {
      const patch: Partial<Settings> = {};
      for (const [k, v] of Object.entries(body)) {
        switch (k) {
          case 'defaultReplyMode':
            if (v !== 'approve' && v !== 'autopilot') throw bad('bad defaultReplyMode');
            patch.defaultReplyMode = v; break;
          case 'nightReplies':
          case 'typingIndicator':
            if (typeof v !== 'boolean') throw bad(`bad ${k}`);
            patch[k] = v; break;
          case 'autopilotPauseMinutes':
            if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1440) throw bad('bad autopilotPauseMinutes');
            patch.autopilotPauseMinutes = v; break;
          case 'disclosureLine':
            if (typeof v !== 'string') throw bad('bad disclosureLine');
            patch.disclosureLine = v; break;
          default: break; // unknown keys are ignored
        }
      }
      store.settings = { ...store.settings, ...patch };
      return ok(store.settings);
    },
  };

  // Handlers return JSON through `ok`; the handler runner reads it back.
  let lastCtx: unknown = null;
  function ok(body: unknown) { lastCtx = body; }

  function readBody(req: IncomingMessage): Promise<Body> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('error', reject);
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) return resolve({});
        try {
          const parsed: unknown = JSON.parse(raw);
          resolve(isObj(parsed) ? parsed : {});
        } catch { reject(bad('invalid JSON')); }
      });
    });
  }

  function sendJson(res: ServerResponse, status: number, body: unknown) {
    const text = JSON.stringify(body ?? null);
    res.writeHead(status, { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? host}`);
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    try {
      const path = url.pathname;
      // test-control routes (Playwright), no auth
      if (method === 'POST' && path === '/__mock/reset') {
        api.reset();
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && path === '/__mock/inbound') {
        const body = await readBody(req);
        if (!nonEmpty(body.chatId) || typeof body.text !== 'string') throw bad('chatId and text required');
        return sendJson(res, 200, api.simulateInbound(body.chatId, body.text));
      }
      const route = matchRoutes(method, path);
      if (!route) throw notFound('unknown route');
      const name = route.name as keyof typeof DRAFTS;
      if (!PUBLIC.includes(name) && !validAccess(bearer(req))) throw new HttpError(401, 'unauthorized', 'missing or invalid token');
      const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req);
      lastCtx = null;
      handlers[name]({ params: route.params, query: url.searchParams, body });
      return sendJson(res, 200, lastCtx);
    } catch (e) {
      if (e instanceof HttpError) return sendJson(res, e.status, { error: { code: e.code, message: e.message } });
      return sendJson(res, 500, { error: { code: 'internal', message: 'mock error' } });
    }
  }

  httpServer.on('request', (req, res) => { void handle(req, res); });

  // Socket auth: only valid access tokens may connect.
  io.use((socket: Socket, next: (err?: Error) => void) => {
    const token = (socket.handshake.auth as { token?: unknown }).token;
    if (typeof token === 'string' && validAccess(token)) return next();
    next(new Error('unauthorized'));
  });
  io.on('connection', (socket: Socket) => {
    socket.on(SOCKET_CATCHUP, (payload: unknown) => {
      const p = isObj(payload) ? payload : {};
      const sessionId = typeof p.sessionId === 'string' ? p.sessionId : SESSION_ID;
      const since = typeof p.sinceSeq === 'number' ? p.sinceSeq : 0;
      for (const env of log.get(sessionId) ?? []) if (env.seq > since) socket.emit(SOCKET_EVENT, env);
    });
  });

  const api: MockServer = {
    url: '',
    port: 0,
    get store() { return store; },
    reset() {
      cancelTimers();
      store = seedStore();
      log = new Map();
      seqs = new Map();
      sendKeys = new Map();
      draftKeys = new Map();
      draftOfMessage.clear();
      messageSeq = 0;
      draftSeq = 0;
    },
    expireTokens() { accessTokens = new Set(); },
    emit,
    simulateInbound(chatId: string, text: string) {
      const chat = chatOf(chatId);
      const id = nextMsgId();
      const draftId = nextDraftId();
      const now = new Date().toISOString();
      const msg: MessageView = {
        id, chatId, fromMe: false, sentByUs: false, by: 'contact',
        senderName: chat.kind === 'group' ? 'Guest' : null, type: 'text', text, status: 'delivered', waTs: now, edited: false,
      };
      (store.messages[chatId] ??= []).push(msg);
      chat.unread += 1;
      chat.lastMessageAt = now;
      chat.lastMessagePreview = text;
      emit({ type: 'message.new', chatId, messageId: id }, chat.sessionId);
      emit({ type: 'chat.updated', chatId }, chat.sessionId);
      schedule(() => {
        const cur = store.chats.find(c => c.id === chatId);
        if (!cur) return;
        const draft: DraftView = {
          id: draftId, chatId, text: 'Thanks for your message. I will check and come back to you shortly.',
          gate: { passed: true, reasons: [] }, createdAt: new Date().toISOString(), verdict: 'pending',
        };
        store.drafts.push(draft);
        cur.pendingDraftId = draftId;
        emit({ type: 'draft.ready', chatId, draftId }, cur.sessionId);
      }, draftDelayMs);
      return { messageId: id, draftId };
    },
    close() {
      cancelTimers();
      return new Promise<void>((resolve) => {
        io.close(() => {
          if (httpServer.listening) httpServer.close(() => resolve());
          else resolve();
        });
      });
    },
  };

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port ?? 4001, host, () => resolve());
  });
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 4001);
  api.port = port;
  api.url = `http://${host}:${port}`;
  return api;
}

const B36 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function randomCode(n: number): string {
  let out = '';
  for (let i = 0; i < n; i++) out += B36[Math.floor(Math.random() * B36.length)];
  return out;
}
function randomBase64(n: number): string {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Buffer.from(bytes).toString('base64').replace(/=+$/, '').slice(0, n);
}

// Run directly: `tsx mock/server.ts` serves the mock for the web dev server.
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const port = Number(process.env.MOCK_PORT ?? 4001);
  const sendDelay = Number(process.env.MOCK_SEND_DELAY_MS ?? 5000);
  startMockServer({ port, sendDelayMs: sendDelay }).then(srv => {
    console.log(`mock api on ${srv.url}`);
  }).catch(() => {
    process.exitCode = 1;
  });
}
