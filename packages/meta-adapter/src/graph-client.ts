// Graph API client for the WhatsApp Cloud API (plan 5 / S6-meta).
// Contract: packages/meta-adapter/test/graph-client.test.ts header comment.
// Rules honoured here:
//  - only opts.fetch is used (never global fetch), so tests and prod inject their own transport;
//  - the access token, the app secret and message text never appear in error messages;
//  - a 131047 answer to a send means the 24 h window is closed -> TemplateRequiredError.
import {
  GRAPH_BASE,
  GraphError,
  META_CODES,
  TemplateRequiredError,
  phoneJid,
  type FetchFn,
  type GraphApi,
  type GraphClientOptions,
  type MediaInfo,
  type PhoneStatus,
} from './types';

type Json = Record<string, unknown>;

/** What opts.fetch returns (kept narrow on purpose: no Response API needed). */
type FetchResponse = Awaited<ReturnType<FetchFn>>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Reads an error body without ever letting a parse failure escape. */
async function errorFields(res: { json(): Promise<unknown> }): Promise<{ code: number | null; details: string | null; fbtraceId: string | null }> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { code: null, details: null, fbtraceId: null };
  }
  const err = isObj(body) && isObj(body.error) ? body.error : null;
  if (!err) return { code: null, details: null, fbtraceId: null };
  const errorData = isObj(err.error_data) ? err.error_data : null;
  return {
    code: num(err.code),
    details: (errorData ? str(errorData.details) : null) ?? str(err.message),
    fbtraceId: str(err.fbtrace_id),
  };
}

export class GraphClient implements GraphApi {
  private readonly base: string;

  constructor(private readonly opts: GraphClientOptions) {
    this.base = opts.base ?? GRAPH_BASE;
  }

  // ------------------------------------------------------------ transport

  /** Every request goes through the injected fetch; the bearer token is added unless `auth` is false. */
  private async request(method: 'GET' | 'POST', url: string, payload?: unknown, auth = true): Promise<FetchResponse> {
    const headers: Record<string, string> = {};
    if (auth) headers.Authorization = `Bearer ${this.opts.accessToken}`;
    const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(payload);
    }
    let res: FetchResponse;
    try {
      res = await this.opts.fetch(url, init);
    } catch {
      // network failure: never echo the underlying error (it may hold a URL or token)
      throw new GraphError(0, null, null, null);
    }
    if (!res.ok) {
      const { code, details, fbtraceId } = await errorFields(res);
      throw new GraphError(res.status, code, details, fbtraceId);
    }
    return res;
  }

  /** Parses a successful JSON answer; a body that is not JSON is an error too. */
  private async json(res: FetchResponse): Promise<Json> {
    try {
      const body: unknown = await res.json();
      return isObj(body) ? body : {};
    } catch {
      throw new GraphError(res.status, null, null, null);
    }
  }

  private messagesUrl(phoneNumberId: string): string {
    return `${this.base}/${encodeURIComponent(phoneNumberId)}/messages`;
  }

  // ------------------------------------------------------------ GraphApi

  async sendText(phoneNumberId: string, to: string, text: string, opts?: { quotedId?: string }): Promise<{ waMessageId: string }> {
    const payload: Json = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: text },
    };
    if (opts?.quotedId) payload.context = { message_id: opts.quotedId };
    let res: FetchResponse;
    try {
      res = await this.request('POST', this.messagesUrl(phoneNumberId), payload);
    } catch (e) {
      // 131047: the client has not written in 24 h, only a template may be sent (META_CODES.reengagement)
      if (e instanceof GraphError && e.code === META_CODES.reengagement) {
        throw new TemplateRequiredError(phoneJid(to), 'meta_131047');
      }
      throw e;
    }
    const body = await this.json(res);
    const first = Array.isArray(body.messages) && isObj(body.messages[0]) ? body.messages[0] : null;
    const id = first ? str(first.id) : null;
    if (!id) throw new GraphError(res.status, null, 'no message id', null);
    return { waMessageId: id };
  }

  async markRead(phoneNumberId: string, waMessageId: string): Promise<void> {
    await this.request('POST', this.messagesUrl(phoneNumberId), {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: waMessageId,
    });
  }

  async typing(phoneNumberId: string, waMessageId: string): Promise<void> {
    await this.request('POST', this.messagesUrl(phoneNumberId), {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: waMessageId,
      typing_indicator: { type: 'text' },
    });
  }

  async getMedia(mediaId: string): Promise<MediaInfo> {
    const res = await this.request('GET', `${this.base}/${encodeURIComponent(mediaId)}`);
    const body = await this.json(res);
    return {
      id: str(body.id) ?? mediaId,
      url: str(body.url) ?? '',
      mimeType: str(body.mime_type),
      sha256: str(body.sha256),
      fileSize: num(body.file_size),
    };
  }

  async downloadUrl(url: string): Promise<Buffer> {
    const res = await this.request('GET', url);
    try {
      return Buffer.from(await res.arrayBuffer());
    } catch {
      throw new GraphError(res.status, null, null, null);
    }
  }

  async smbAppData(phoneNumberId: string, syncType: 'smb_app_state_sync' | 'history'): Promise<{ requestId: string }> {
    const res = await this.request('POST', `${this.base}/${encodeURIComponent(phoneNumberId)}/smb_app_data`, {
      messaging_product: 'whatsapp',
      sync_type: syncType,
    });
    const body = await this.json(res);
    return { requestId: str(body.request_id) ?? '' };
  }

  async phoneStatus(phoneNumberId: string): Promise<PhoneStatus> {
    const res = await this.request('GET', `${this.base}/${encodeURIComponent(phoneNumberId)}?fields=is_on_biz_app,platform_type`);
    const body = await this.json(res);
    return { isOnBizApp: body.is_on_biz_app === true, platformType: str(body.platform_type) };
  }

  async exchangeCode(code: string): Promise<{ accessToken: string }> {
    const { appId, appSecret } = this.opts;
    if (!appId || !appSecret) throw new Error('appId and appSecret required');
    // Embedded Signup code exchange: no bearer token, credentials go in the query string.
    const query = new URLSearchParams({ client_id: appId, client_secret: appSecret, code });
    const res = await this.request('GET', `${this.base}/oauth/access_token?${query.toString()}`, undefined, false);
    const body = await this.json(res);
    return { accessToken: str(body.access_token) ?? '' };
  }

  async subscribeApp(wabaId: string): Promise<void> {
    // No body on this POST, so no Content-Type header is sent.
    await this.request('POST', `${this.base}/${encodeURIComponent(wabaId)}/subscribed_apps`);
  }
}
