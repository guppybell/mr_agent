// Mock WAHA server for tests (S7 lead-written). Implements the subset of WAHA's HTTP API that WahaEngine uses,
// following WAHA's documented paths (docs how-to/sessions, send-messages, groups, receive-messages, security):
//   GET    /api/sessions/:s                    404 if unknown
//   POST   /api/sessions                       { name, start, config: { webhooks: [...] } }
//   PUT    /api/sessions/:s                    { config }
//   POST   /api/sessions/:s/start | stop | logout
//   GET    /api/sessions/:s/timelock           { isActive, timeEnforcementEnds }
//   GET    /api/sessions/:s/capping            { cappingStatus, totalQuota, usedQuota, cycleEnd }
//   GET    /api/:s/auth/qr?format=raw          { value }
//   POST   /api/:s/auth/request-code           { phoneNumber } -> { code }
//   POST   /api/sendText                       { session, chatId, text, reply_to?, mentions? } -> message object with id
//   POST   /api/sendSeen                       { session, chatId, messageIds }
//   POST   /api/startTyping | /api/stopTyping  { session, chatId }
//   DELETE /api/:s/chats/:chatId/messages/:id
//   GET    /api/:s/groups                      GOWS shape list
//   GET    /api/files/:name                    media bytes
// Every request must carry X-Api-Key, else 401 { message: 'Unauthorized', statusCode: 401 }.
// Not covered: the exact sendText response of every engine (docs did not show it). We return the documented
// message shape { id: 'true_<chat>_<key>', ... }; the engine also accepts { id: { _serialized } } and { key: { id } }.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signBody } from '../src/hmac';

export interface RecordedRequest { method: string; path: string; query: URLSearchParams; body: unknown; apiKey: string | undefined }

export interface MockWahaSession {
  name: string;
  status: 'STOPPED' | 'STARTING' | 'SCAN_QR_CODE' | 'WORKING' | 'FAILED';
  config: { webhooks?: { url: string; events: string[]; hmac?: { key: string } }[] };
}

export class MockWaha {
  readonly apiKey: string;
  server: Server | null = null;
  url = '';
  requests: RecordedRequest[] = [];
  sessions = new Map<string, MockWahaSession>();
  timelock = { isActive: false, timeEnforcementEnds: 0 };
  capping = { cappingStatus: 'NONE', totalQuota: 0, usedQuota: 0, cycleEnd: 0 };
  groups: unknown[] = [];
  files = new Map<string, Buffer>();
  qrValue = '2@mockQRvalue';
  pairingCode = 'ABCD-EFGH';
  /** sendText fails with this HTTP status and message (once each) */
  sendFailures: { status: number; message: string }[] = [];
  /** sendText response shape */
  sendShape: 'string' | 'serialized' | 'key' = 'string';
  private seq = 0;

  constructor(apiKey = 'test-key') { this.apiKey = apiKey; }

  async listen(): Promise<string> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(r => this.server!.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }
  async close(): Promise<void> { await new Promise<void>(r => this.server ? this.server.close(() => r()) : r()); }

  calls(method: string, path: string | RegExp): RecordedRequest[] {
    return this.requests.filter(q => q.method === method && (typeof path === 'string' ? q.path === path : path.test(q.path)));
  }

  /** Builds the raw body + headers WAHA would POST to a webhook for this session, signed with its hmac key. */
  webhook(session: string, event: string, payload: unknown, me: unknown = { id: '971500000000@c.us', pushName: 'Agent' }, opts: { key?: string; now?: number } = {}) {
    const key = opts.key ?? this.sessions.get(session)?.config.webhooks?.[0]?.hmac?.key ?? '';
    const body = JSON.stringify({ id: `evt_${++this.seq}`, timestamp: opts.now ?? Date.now(), event, session, me, payload, engine: 'GOWS', environment: { tier: 'CORE' } });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-webhook-request-id': `req_${this.seq}`,
      'x-webhook-timestamp': String(opts.now ?? Date.now()),
      'x-webhook-hmac': signBody(body, key),
      'x-webhook-hmac-algorithm': 'sha512',
    };
    return { body, headers };
  }

  private send(res: ServerResponse, status: number, body: unknown) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' });
    res.end(buf);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const u = new URL(req.url ?? '/', 'http://x');
    const path = decodeURIComponent(u.pathname);
    const method = req.method ?? 'GET';
    const apiKey = req.headers['x-api-key'] as string | undefined;
    this.requests.push({ method, path, query: u.searchParams, body, apiKey });
    if (apiKey !== this.apiKey) return this.send(res, 401, { message: 'Unauthorized', statusCode: 401 });
    const b = (body ?? {}) as Record<string, unknown>;
    let m: RegExpMatchArray | null;

    if (method === 'GET' && (m = path.match(/^\/api\/sessions\/([^/]+)$/))) {
      const s = this.sessions.get(m[1]);
      return s ? this.send(res, 200, { name: s.name, status: s.status, config: s.config, engine: { engine: 'GOWS' } })
        : this.send(res, 404, { message: 'Session not found', statusCode: 404 });
    }
    if (method === 'POST' && path === '/api/sessions') {
      const name = String(b.name ?? 'default');
      if (this.sessions.has(name)) return this.send(res, 422, { message: 'Session already exists' });
      const s: MockWahaSession = { name, status: b.start === false ? 'STOPPED' : 'STARTING', config: (b.config ?? {}) as MockWahaSession['config'] };
      this.sessions.set(name, s);
      return this.send(res, 201, { name, status: s.status, config: s.config });
    }
    if (method === 'PUT' && (m = path.match(/^\/api\/sessions\/([^/]+)$/))) {
      const s = this.sessions.get(m[1]);
      if (!s) return this.send(res, 404, { message: 'Session not found' });
      s.config = (b.config ?? {}) as MockWahaSession['config'];
      return this.send(res, 200, { name: s.name, status: s.status, config: s.config });
    }
    if (method === 'POST' && (m = path.match(/^\/api\/sessions\/([^/]+)\/(start|stop|logout|restart)$/))) {
      const s = this.sessions.get(m[1]);
      if (!s) return this.send(res, 404, { message: 'Session not found' });
      s.status = m[2] === 'start' || m[2] === 'restart' ? 'STARTING' : 'STOPPED';
      return this.send(res, 201, { name: s.name, status: s.status });
    }
    if (method === 'GET' && (m = path.match(/^\/api\/sessions\/([^/]+)\/timelock$/))) return this.send(res, 200, this.timelock);
    if (method === 'GET' && (m = path.match(/^\/api\/sessions\/([^/]+)\/capping$/))) return this.send(res, 200, this.capping);
    if (method === 'GET' && (m = path.match(/^\/api\/([^/]+)\/auth\/qr$/))) {
      return u.searchParams.get('format') === 'raw' ? this.send(res, 200, { value: this.qrValue }) : this.send(res, 200, Buffer.from('PNG'));
    }
    if (method === 'POST' && (m = path.match(/^\/api\/([^/]+)\/auth\/request-code$/))) {
      if (typeof b.phoneNumber !== 'string' || !/^\d+$/.test(b.phoneNumber)) return this.send(res, 400, { message: 'bad phoneNumber' });
      return this.send(res, 201, { code: this.pairingCode });
    }
    if (method === 'POST' && path === '/api/sendText') {
      const fail = this.sendFailures.shift();
      if (fail) return this.send(res, fail.status, { statusCode: fail.status, message: fail.message, exception: { message: fail.message } });
      if (!this.sessions.has(String(b.session))) return this.send(res, 404, { message: 'Session not found' });
      const keyId = `MOCK${++this.seq}`;
      const id = `true_${String(b.chatId)}_${keyId}`;
      const msg = { from: '971500000000@c.us', to: b.chatId, body: b.text, fromMe: true, timestamp: Math.floor(Date.now() / 1000) };
      if (this.sendShape === 'serialized') return this.send(res, 201, { ...msg, id: { fromMe: true, remote: b.chatId, id: keyId, _serialized: id } });
      if (this.sendShape === 'key') return this.send(res, 201, { key: { id: keyId, remoteJid: b.chatId, fromMe: true }, ...msg });
      return this.send(res, 201, { ...msg, id });
    }
    if (method === 'POST' && (path === '/api/sendSeen' || path === '/api/startTyping' || path === '/api/stopTyping')) return this.send(res, 201, {});
    if (method === 'DELETE' && (m = path.match(/^\/api\/([^/]+)\/chats\/([^/]+)\/messages\/([^/]+)$/))) return this.send(res, 200, {});
    if (method === 'GET' && (m = path.match(/^\/api\/([^/]+)\/groups$/))) return this.send(res, 200, this.groups);
    if (method === 'GET' && (m = path.match(/^\/api\/files\/([^/]+)$/))) {
      const f = this.files.get(m[1]);
      return f ? this.send(res, 200, f) : this.send(res, 404, { message: 'not found' });
    }
    return this.send(res, 404, { message: `mock: no route ${method} ${path}` });
  }
}
