// CONTRACT (S7 lead): WahaEngine implements ChannelAdapter over WAHA's HTTP API. Tests: test/engine.test.ts
// against the mock server in test/mock-waha.ts (they are the spec; read both).
//
// export interface WahaEngineOptions {
//   baseUrl: string;            // e.g. 'http://localhost:3000' (no trailing slash needed)
//   apiKey: string;             // sent as X-Api-Key on every request
//   session: string;            // WAHA session name, one per agent number
//   webhookUrl: string;         // where WAHA posts events (our receiver, which calls handleWebhook)
//   webhookHmacKey: string;     // WAHA signs webhooks with it (HMAC-SHA512)
//   fetch?: typeof fetch;       // default globalThis.fetch
//   restrictionPollMs?: number; // default 60_000; 0 disables polling (tests use 0)
// }
// export const WAHA_EVENTS: string[]   // events we subscribe to
// export class WahaSendError extends Error { status: number; code: number | null; restriction: Restriction | null }
// export class WahaEngine implements ChannelAdapter {
//   constructor(opts: WahaEngineOptions)
//   handleWebhook(rawBody: string, headers: HeaderBag): Promise<{ status: number }>
//   checkRestriction(): Promise<Restriction>
//   ...every ChannelAdapter method
// }
import type { NormalizedMessage, Restriction } from '@mr-agent/core';
import type { ChannelAdapter, EngineEvent, GroupInfo, SendTextOptions } from '@mr-agent/shared';
import { verifyWebhook, type HeaderBag } from './hmac';
import { mapGroup, mapWebhook, parseWahaMessageId, restrictionFromMe, serializeWahaId, toWahaJid } from './map';

export interface WahaEngineOptions {
  baseUrl: string;
  apiKey: string;
  session: string;
  webhookUrl: string;
  webhookHmacKey: string;
  fetch?: typeof fetch;
  restrictionPollMs?: number;
}

/** Events we subscribe to. 'message.any' already covers incoming messages; also subscribing to 'message' would double events. */
export const WAHA_EVENTS: string[] = [
  'message.any',
  'message.ack',
  'message.revoked',
  'message.edited',
  'session.status',
  'group.v2.join',
  'group.v2.leave',
  'group.v2.update',
  'group.v2.participants',
];

/** Cap on the id-remembering map (oldest entries are dropped first). */
const ID_CACHE_MAX = 5000;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export class WahaSendError extends Error {
  readonly status: number;
  readonly code: number | null;
  readonly restriction: Restriction | null;

  constructor(status: number, code: number | null = null, restriction: Restriction | null = null) {
    super(`waha sendText failed: HTTP ${status}`);
    this.name = 'WahaSendError';
    this.status = status;
    this.code = code;
    this.restriction = restriction;
  }
}

export class WahaEngine implements ChannelAdapter {
  readonly channel = 'web' as const;

  private readonly opts: WahaEngineOptions;
  private readonly base: string;
  private readonly handlers = new Set<(e: EngineEvent) => void>();
  /** keyId -> full WAHA id string (insertion order = oldest first). */
  private readonly idCache = new Map<string, string>();
  private lastMeJid: string | null = null;
  private lastRestriction: Restriction = 'none';
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollRunning = false;

  constructor(opts: WahaEngineOptions) {
    this.opts = opts;
    this.base = opts.baseUrl.replace(/\/+$/, '');
  }

  // ---------------------------------------------------------------- events

  /** Registers a handler; returns an unsubscribe function. */
  on(handler: (e: EngineEvent) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  /** Each handler is isolated: one throwing handler never stops delivery to the others. */
  private emit(event: EngineEvent): void {
    for (const handler of [...this.handlers]) {
      try {
        handler(event);
      } catch {
        // swallowed on purpose (never log)
      }
    }
  }

  // ------------------------------------------------------------- HTTP layer

  private url(path: string): string {
    return `${this.base}${path}`;
  }

  private headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = { 'X-Api-Key': this.opts.apiKey };
    if (json) h['content-type'] = 'application/json';
    return h;
  }

  private doFetch(input: string, init?: RequestInit): Promise<Response> {
    const f = this.opts.fetch ?? globalThis.fetch;
    return f(input, init);
  }

  /** Sends a request; non-2xx becomes an Error carrying the HTTP status (never the body text). */
  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const init: RequestInit = { method, headers: this.headers(body !== undefined) };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await this.doFetch(this.url(path), init);
    if (!res.ok) throw new Error(`waha ${method} ${path} failed: HTTP ${res.status}`);
    return res;
  }

  private async requestJson(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.request(method, path, body);
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  private p(path: string): string {
    return encodeURIComponent(path);
  }

  private webhookConfig(): Obj {
    return {
      webhooks: [{
        url: this.opts.webhookUrl,
        events: WAHA_EVENTS,
        hmac: { key: this.opts.webhookHmacKey },
        retries: { policy: 'exponential', delaySeconds: 2, attempts: 10 },
      }],
    };
  }

  // ------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    const session = this.p(this.opts.session);
    const res = await this.doFetch(this.url(`/api/sessions/${session}`), { method: 'GET', headers: this.headers(false) });
    const config = this.webhookConfig();
    if (res.status === 404) {
      const created = await this.doFetch(this.url('/api/sessions'), {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify({ name: this.opts.session, start: true, config }),
      });
      if (!created.ok) throw new Error(`waha POST /api/sessions failed: HTTP ${created.status}`);
    } else {
      if (!res.ok) throw new Error(`waha GET /api/sessions/${session} failed: HTTP ${res.status}`);
      let status: string | null = null;
      try {
        const info = await res.json() as Obj;
        status = isObj(info) ? str(info.status) : null;
      } catch {
        status = null;
      }
      await this.request('PUT', `/api/sessions/${session}`, { config });
      if (status === 'STOPPED' || status === 'FAILED') {
        await this.request('POST', `/api/sessions/${session}/start`);
      }
    }

    this.emit({ type: 'connection', state: 'connecting' });

    const pollMs = this.opts.restrictionPollMs ?? 60_000;
    if (pollMs > 0 && this.pollTimer === null) {
      this.pollTimer = setInterval(() => {
        if (this.pollRunning) return;
        this.pollRunning = true;
        void this.checkRestriction()
          .catch(() => undefined)
          .finally(() => { this.pollRunning = false; });
      }, pollMs);
      if (typeof this.pollTimer === 'object' && this.pollTimer !== null && 'unref' in this.pollTimer) {
        (this.pollTimer as { unref: () => void }).unref();
      }
    }
  }

  async stop(): Promise<void> {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    await this.request('POST', `/api/sessions/${this.p(this.opts.session)}/stop`);
  }

  async logout(): Promise<void> {
    await this.request('POST', `/api/sessions/${this.p(this.opts.session)}/logout`);
  }

  async requestPairingCode(phoneE164Digits: string): Promise<string> {
    const body = await this.requestJson('POST', `/api/${this.p(this.opts.session)}/auth/request-code`, { phoneNumber: phoneE164Digits });
    const code = isObj(body) ? str(body.code) : null;
    if (code === null) throw new Error('waha request-code: no code in response');
    return code;
  }

  // --------------------------------------------------------------- webhooks

  /** Remember the full WAHA id of a message payload, capped at ID_CACHE_MAX (oldest dropped). */
  private remember(id: unknown): void {
    const parsed = parseWahaMessageId(id);
    if (parsed === null) return;
    const full = isObj(id) ? str(id._serialized) : str(id);
    if (full === null) return;
    this.idCache.delete(parsed.keyId);
    this.idCache.set(parsed.keyId, full);
    while (this.idCache.size > ID_CACHE_MAX) {
      const oldest = this.idCache.keys().next();
      if (oldest.done) break;
      this.idCache.delete(oldest.value);
    }
  }

  /** Full WAHA id for a key id: remembered when seen, else rebuilt from the chat. */
  private serializedFor(chatJid: string, keyId: string, fromMe: boolean): string {
    return this.idCache.get(keyId) ?? serializeWahaId(fromMe, chatJid, keyId);
  }

  async handleWebhook(rawBody: string, headers: HeaderBag): Promise<{ status: number }> {
    if (!verifyWebhook(rawBody, headers, this.opts.webhookHmacKey).ok) return { status: 401 };

    let envelope: unknown;
    try {
      envelope = JSON.parse(rawBody);
    } catch {
      return { status: 400 };
    }
    if (!isObj(envelope)) return { status: 400 };
    if (envelope.session !== this.opts.session) return { status: 200 };

    const me = isObj(envelope.me) ? envelope.me : null;
    const meId = me ? str(me.id) : null;
    if (meId !== null) this.lastMeJid = meId;

    const payload = envelope.payload;
    const event = str(envelope.event);
    if (payload !== null && payload !== undefined) this.remember(isObj(payload) ? payload.id : payload);

    const mapped = mapWebhook(envelope);
    if (event === 'session.status' && isObj(payload) && payload.status === 'SCAN_QR_CODE') {
      // Replace the plain connection event with one carrying the QR (fall back to the mapped events when the fetch fails).
      try {
        const body = await this.requestJson('GET', `/api/${this.p(this.opts.session)}/auth/qr?format=raw`);
        const qr = isObj(body) ? str(body.value) : null;
        if (qr === null) throw new Error('waha qr: no value');
        this.emit({ type: 'connection', state: 'connecting', qr });
        for (const e of mapped) {
          if (e.type !== 'connection') this.emit(e);
        }
      } catch {
        for (const e of mapped) this.emit(e);
      }
      return { status: 200 };
    }

    for (const e of mapped) this.emit(e);
    return { status: 200 };
  }

  // ---------------------------------------------------------------- sending

  async sendText(chatJid: string, text: string, opts: SendTextOptions = {}): Promise<{ waMessageId: string }> {
    const chatId = toWahaJid(chatJid);
    const body: Obj = { session: this.opts.session, chatId, text };
    if (opts.quotedId !== undefined) {
      body.reply_to = this.serializedFor(chatJid, opts.quotedId, false);
    }
    if (opts.mentions !== undefined) {
      body.mentions = opts.mentions.map(m => toWahaJid(m));
    }

    const res = await this.doFetch(this.url('/api/sendText'), {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const status = res.status;
      let responseText = '';
      try {
        responseText = await res.text();
      } catch {
        responseText = '';
      }
      let code: number | null = null;
      let restriction: Restriction | null = null;
      if (responseText.includes('463')) {
        code = 463;
        restriction = 'timelock';
        this.emit({ type: 'restriction', restriction, detail: 'send_error_463' });
      } else if (responseText.includes('475')) {
        code = 475;
        restriction = 'capped';
        this.emit({ type: 'restriction', restriction, detail: 'send_error_475' });
      }
      throw new WahaSendError(status, code, restriction);
    }

    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    const keyId = this.keyIdOf(parsed);
    if (keyId === null) throw new Error(`waha sendText: no message id in response (HTTP ${res.status})`);
    this.idCache.delete(keyId);
    this.idCache.set(keyId, serializeWahaId(true, chatJid, keyId));
    while (this.idCache.size > ID_CACHE_MAX) {
      const oldest = this.idCache.keys().next();
      if (oldest.done) break;
      this.idCache.delete(oldest.value);
    }
    return { waMessageId: keyId };
  }

  /** The message key id from a send response: { id: string } | { id: { _serialized } } | { key: { id } }. */
  private keyIdOf(response: unknown): string | null {
    if (!isObj(response)) return null;
    const id = response.id;
    const fromId = isObj(id) ? parseWahaMessageId(id)?.keyId ?? null : typeof id === 'string' ? (parseWahaMessageId(id)?.keyId ?? id) : null;
    if (fromId !== null && fromId !== '') return fromId;
    const key = isObj(response.key) ? response.key : null;
    const keyId = key ? str(key.id) : null;
    if (keyId !== null && keyId !== '') {
      return parseWahaMessageId(keyId)?.keyId ?? keyId;
    }
    return null;
  }

  async markRead(chatJid: string, waMessageIds: string[]): Promise<void> {
    const chatId = toWahaJid(chatJid);
    await this.request('POST', '/api/sendSeen', {
      session: this.opts.session,
      chatId,
      messageIds: waMessageIds.map(id => this.serializedFor(chatJid, id, false)),
    });
  }

  async sendPresence(chatJid: string, kind: 'composing' | 'paused'): Promise<void> {
    const path = kind === 'composing' ? '/api/startTyping' : '/api/stopTyping';
    await this.request('POST', path, { session: this.opts.session, chatId: toWahaJid(chatJid) });
  }

  async deleteForEveryone(chatJid: string, waMessageId: string): Promise<void> {
    const chatId = this.p(toWahaJid(chatJid));
    const messageId = this.p(this.serializedFor(chatJid, waMessageId, true));
    await this.request('DELETE', `/api/${this.p(this.opts.session)}/chats/${chatId}/messages/${messageId}`);
  }

  // ------------------------------------------------------- groups and media

  async fetchGroups(): Promise<GroupInfo[]> {
    const body = await this.requestJson('GET', `/api/${this.p(this.opts.session)}/groups`);
    const list: unknown[] = Array.isArray(body) ? body : isObj(body) ? Object.values(body) : [];
    const out: GroupInfo[] = [];
    for (const raw of list) {
      const group = mapGroup(raw, this.lastMeJid);
      if (group !== null) out.push(group);
    }
    return out;
  }

  async downloadMedia(raw: unknown): Promise<Buffer> {
    const media = isObj(raw) && isObj(raw.media) ? raw.media : null;
    const urlRaw = media ? str(media.url) : null;
    if (urlRaw === null || urlRaw === '') throw new Error('waha downloadMedia: no media url');

    let target: URL;
    let base: URL;
    try {
      target = new URL(urlRaw);
      base = new URL(this.base);
    } catch {
      throw new Error('waha downloadMedia: invalid media url');
    }
    // The API key must never travel to another host.
    if (target.host !== base.host) throw new Error('waha downloadMedia: media url host does not match the WAHA host');

    const res = await this.doFetch(target.toString(), { method: 'GET', headers: this.headers(false) });
    if (!res.ok) throw new Error(`waha GET media failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  // ---------------------------------------------------------- restrictions

  async checkRestriction(): Promise<Restriction> {
    const session = this.p(this.opts.session);
    const timelock = await this.requestJson('GET', `/api/sessions/${session}/timelock`);
    const capping = await this.requestJson('GET', `/api/sessions/${session}/capping`);
    const r = restrictionFromMe({ reachoutTimelock: timelock, messageCapping: capping }) ?? 'none';
    if (r !== this.lastRestriction) {
      this.lastRestriction = r;
      this.emit({ type: 'restriction', restriction: r });
    }
    return r;
  }
}

/** Message payload shape carried by message.* webhooks (see ./map mapMessage). */
export type WahaMessagePayload = NormalizedMessage;

