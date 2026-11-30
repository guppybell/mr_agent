// Typed REST client for the Mr. Agent API. Built only from ROUTES (packages/shared/src/api.ts) plus
// EXTRA_ROUTES (contract requests). The base URL is the only thing that differs between the mock and
// the real API, so switching is configuration, never code.
import { ROUTES } from '@mr-agent/shared';
import type { ChatSummary, DraftView, MessageView, Page, SessionView, UiEventEnvelope } from '@mr-agent/shared';
import { EXTRA_ROUTES } from './extras';
import type {
  AutopilotEntry, Health, KillLevel, LoginResult, Me, PushSubscribeBody, Settings, StartLinkResult, TokenPair, VerifyBody,
} from './extras';

export type RouteName = keyof typeof ROUTES | keyof typeof EXTRA_ROUTES;
const ALL_ROUTES: Record<RouteName, string> = { ...ROUTES, ...EXTRA_ROUTES };

/** Turn a route name plus params into a method and a path. Missing params throw; values are URL-encoded. */
export function apiPath(name: RouteName, params: Record<string, string> = {}, query: Record<string, string | null | undefined> = {}): { method: string; path: string } {
  const spec = ALL_ROUTES[name];
  if (!spec) throw new Error(`unknown route ${String(name)}`);
  const [method, template] = spec.split(' ');
  const path = template.replace(/:([A-Za-z]+)/g, (_, key: string) => {
    const v = params[key];
    if (v === undefined || v === '') throw new Error(`route ${String(name)} needs :${key}`);
    return encodeURIComponent(v);
  });
  const qs = Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
  return { method, path: qs ? `${path}?${qs}` : path };
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); this.name = 'ApiError'; }
}

export interface TokenStore { get(): TokenPair | null; set(t: TokenPair | null): void }

export function memoryTokenStore(initial: TokenPair | null = null): TokenStore {
  let t = initial;
  return { get: () => t, set: (v) => { t = v; } };
}

export interface ApiOptions {
  baseUrl: string;
  tokens?: TokenStore;
  fetch?: typeof fetch;
  /** Called when the session cannot be refreshed (the screen should go to sign-in). */
  onSignedOut?: () => void;
  /** Idempotency keys; injectable for tests. */
  newKey?: () => string;
}

const NO_AUTH: RouteName[] = ['login', 'verify', 'refresh', 'health'];

export class Api {
  readonly baseUrl: string;
  readonly tokens: TokenStore;
  private fetchFn: typeof fetch;
  private refreshing: Promise<boolean> | null = null;

  constructor(private opts: ApiOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.tokens = opts.tokens ?? memoryTokenStore();
    this.fetchFn = opts.fetch ?? ((...a) => fetch(...a));
  }

  newKey(): string { return this.opts.newKey ? this.opts.newKey() : crypto.randomUUID(); }

  /**
   * A second client with the same options (base URL, token store, fetch) but overrides on top.
   * Screens use it so a test can inject its own fetch while the client keeps working with the shared
   * token store. No new route names: the HTTP behaviour is identical to this client.
   */
  with(overrides: Partial<ApiOptions> = {}): Api {
    return new Api({ ...this.opts, ...overrides });
  }

  /** Low-level call. Retries once after a 401 if a refresh token works. */
  async call<T>(name: RouteName, o: { params?: Record<string, string>; query?: Record<string, string | null | undefined>; body?: unknown } = {}): Promise<T> {
    const { method, path } = apiPath(name, o.params, o.query);
    const auth = !NO_AUTH.includes(name);
    let res = await this.raw(method, path, o.body, auth);
    if (res.status === 401 && auth && this.tokens.get()?.refreshToken) {
      if (await this.refresh()) res = await this.raw(method, path, o.body, auth);
    }
    if (res.status === 401 && auth) { this.tokens.set(null); this.opts.onSignedOut?.(); }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = data?.error ?? {};
      throw new ApiError(res.status, err.code ?? `http_${res.status}`, err.message ?? res.statusText ?? 'request failed');
    }
    return data as T;
  }

  private raw(method: string, path: string, body: unknown, auth: boolean): Promise<Response> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const tok = this.tokens.get();
    if (auth && tok) headers.authorization = `Bearer ${tok.accessToken}`;
    return this.fetchFn(this.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  private refresh(): Promise<boolean> {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const rt = this.tokens.get()?.refreshToken;
        if (!rt) return false;
        const { method, path } = apiPath('refresh');
        const res = await this.raw(method, path, { refreshToken: rt }, false);
        if (!res.ok) return false;
        this.tokens.set(await res.json() as TokenPair);
        return true;
      })().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  // ---- auth ----
  login(email: string) { return this.call<LoginResult>('login', { body: { email } }); }
  async verify(body: VerifyBody) { const t = await this.call<TokenPair>('verify', { body }); this.tokens.set(t); return t; }
  signOut() { this.tokens.set(null); }
  isSignedIn() { return !!this.tokens.get(); }
  me() { return this.call<Me>('me'); }

  // ---- sessions ----
  sessions() { return this.call<SessionView[]>('sessions'); }
  startLink(phone: string, method: 'code' | 'qr') { return this.call<StartLinkResult>('startLink', { body: { phone, method } }); }
  session(id: string) { return this.call<SessionView>('session', { params: { id } }); }
  privacy(id: string, body: { privateChatJids: string[]; aiOffChatJids: string[] }) { return this.call<{ ok: true }>('privacy', { params: { id }, body }); }
  killSwitch(id: string, level: KillLevel) { return this.call<SessionView>('killSwitch', { params: { id }, body: { level } }); }

  // ---- chats and messages ----
  chats(cursor?: string | null) { return this.call<Page<ChatSummary>>('chats', { query: { cursor } }); }
  updateChat(id: string, patch: { replyMode?: 'approve' | 'autopilot'; privacy?: ChatSummary['privacy']; watched?: boolean; largeGroupConfirmed?: boolean }) {
    return this.call<ChatSummary>('chat', { params: { id }, body: patch });
  }
  messages(chatId: string, before?: string | null) { return this.call<Page<MessageView>>('messages', { params: { id: chatId }, query: { before } }); }
  send(chatId: string, text: string, opts: { quotedId?: string; idempotencyKey?: string } = {}) {
    return this.call<{ messageId: string }>('send', { params: { id: chatId }, body: { text, idempotencyKey: opts.idempotencyKey ?? this.newKey(), quotedId: opts.quotedId } });
  }
  drafts(chatId: string) { return this.call<DraftView[]>('drafts', { params: { id: chatId } }); }
  /** Approve a draft (text given = edited). Returns the queued message id. */
  draftSend(draftId: string, opts: { text?: string; idempotencyKey?: string } = {}) {
    return this.call<{ messageId: string }>('draftSend', { params: { id: draftId }, body: { text: opts.text, idempotencyKey: opts.idempotencyKey ?? this.newKey() } });
  }
  draftDiscard(draftId: string) { return this.call<{ ok: true }>('draftDiscard', { params: { id: draftId }, body: {} }); }
  cancelQueued(messageId: string) { return this.call<{ ok: true }>('cancelQueued', { params: { id: messageId }, body: {} }); }
  deleteForEveryone(messageId: string) { return this.call<{ ok: true }>('deleteForEveryone', { params: { id: messageId }, body: {} }); }
  autopilotLog(cursor?: string | null) { return this.call<Page<AutopilotEntry>>('autopilotLog', { query: { cursor } }); }

  // ---- live, push, settings, health ----
  events(sessionId: string, since: number) { return this.call<UiEventEnvelope[]>('events', { query: { sessionId, since: String(since) } }); }
  pushSubscribe(sub: PushSubscribeBody) { return this.call<{ ok: true }>('pushSubscribe', { body: sub }); }
  settings() { return this.call<Settings>('settings'); }
  updateSettings(patch: Partial<Settings>) { return this.call<Settings>('settingsUpdate', { body: patch }); }
  health() { return this.call<Health>('health'); }
}
