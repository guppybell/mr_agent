// Lead-written contract for src/graph-client.ts.
//
// export class GraphClient implements GraphApi { constructor(opts: GraphClientOptions) }
//   base = opts.base ?? GRAPH_BASE. Every request goes through opts.fetch (never global fetch).
//   Every request sends header Authorization: `Bearer ${accessToken}` EXCEPT exchangeCode (no Authorization header).
//   JSON POSTs send Content-Type: application/json and body JSON.stringify(payload).
//   sendText:  POST `${base}/${pnid}/messages` body
//     { messaging_product:'whatsapp', recipient_type:'individual', to, type:'text', text:{ preview_url:false, body:text } }
//     plus context:{ message_id: quotedId } when opts.quotedId is given. Returns { waMessageId: json.messages[0].id };
//     a 2xx answer without that id -> GraphError(status, null, 'no message id', null).
//   markRead:  POST `${base}/${pnid}/messages` { messaging_product:'whatsapp', status:'read', message_id }
//   typing:    POST `${base}/${pnid}/messages` { messaging_product:'whatsapp', status:'read', message_id, typing_indicator:{ type:'text' } }
//   getMedia:  GET `${base}/${mediaId}` -> { id, url, mimeType: mime_type ?? null, sha256 ?? null, fileSize: file_size ?? null }
//   downloadUrl: GET url (as given) with the Authorization header; returns Buffer of arrayBuffer().
//   smbAppData: POST `${base}/${pnid}/smb_app_data` { messaging_product:'whatsapp', sync_type } -> { requestId: json.request_id }
//   phoneStatus: GET `${base}/${pnid}?fields=is_on_biz_app,platform_type` -> { isOnBizApp: json.is_on_biz_app === true, platformType: json.platform_type ?? null }
//   exchangeCode: GET `${base}/oauth/access_token?client_id=..&client_secret=..&code=..` (URLSearchParams, in that order),
//     throws Error('appId and appSecret required') if either option is missing; returns { accessToken: json.access_token }.
//   subscribeApp: POST `${base}/${wabaId}/subscribed_apps` with no body (no Content-Type).
//   Path segments (pnid, mediaId, wabaId) are encodeURIComponent-ed.
//   Errors: any non-ok response -> GraphError(httpStatus, json.error.code ?? null, json.error.error_data.details ?? json.error.message ?? null,
//     json.error.fbtrace_id ?? null). If the body is not JSON, all three are null. A fetch rejection (network) is rethrown as
//     GraphError(0, null, null, null). Error messages never contain the token or the request body.
//   sendText that fails with code 131047 throws TemplateRequiredError(phoneJid(to), 'meta_131047') instead of GraphError.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GraphClient } from '../src/graph-client';
import { GraphError, TemplateRequiredError, GRAPH_BASE, type FetchFn } from '../src/types';

const fx = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, 'fixtures', name + '.json'), 'utf8'));

interface Call { url: string; method: string; headers: Record<string, string>; body?: string }
function fakeFetch(responses: { status?: number; json?: unknown; bytes?: Buffer; throws?: boolean; notJson?: boolean }[]) {
  const calls: Call[] = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body });
    const r = responses.shift() ?? { json: {} };
    if (r.throws) throw new Error('ECONNRESET token=EAAG-secret');
    const status = r.status ?? 200;
    return {
      ok: status >= 200 && status < 300, status,
      json: async () => { if (r.notJson) throw new SyntaxError('bad json'); return r.json; },
      arrayBuffer: async () => { const b = r.bytes ?? Buffer.alloc(0); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; },
    };
  };
  return { fetch, calls };
}
const TOKEN = 'EAAG-secret';
const mk = (f: FetchFn, extra: object = {}) => new GraphClient({ accessToken: TOKEN, fetch: f, ...extra });

describe('GraphClient requests', () => {
  it('sendText posts the documented body and returns the wamid', async () => {
    const { fetch, calls } = fakeFetch([{ json: fx('graph-send-ok') }]);
    const r = await mk(fetch).sendText('PNID1', '971501111111', 'Viewing at 5 works');
    expect(r).toEqual({ waMessageId: 'wamid.SENT1' });
    expect(calls[0].url).toBe(`${GRAPH_BASE}/PNID1/messages`);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(calls[0].body!)).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '971501111111', type: 'text', text: { preview_url: false, body: 'Viewing at 5 works' } });
  });
  it('sendText adds context when quoting', async () => {
    const { fetch, calls } = fakeFetch([{ json: fx('graph-send-ok') }]);
    await mk(fetch).sendText('PNID1', '971501111111', 'yes', { quotedId: 'wamid.IN1' });
    expect(JSON.parse(calls[0].body!).context).toEqual({ message_id: 'wamid.IN1' });
  });
  it('sendText without an id in the answer is an error', async () => {
    const { fetch } = fakeFetch([{ json: { messages: [] } }]);
    await expect(mk(fetch).sendText('P', '1', 'x')).rejects.toBeInstanceOf(GraphError);
  });
  it('markRead and typing', async () => {
    const { fetch, calls } = fakeFetch([{ json: { success: true } }, { json: { success: true } }]);
    const c = mk(fetch);
    await c.markRead('PNID1', 'wamid.IN1');
    await c.typing('PNID1', 'wamid.IN1');
    expect(JSON.parse(calls[0].body!)).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.IN1' });
    expect(JSON.parse(calls[1].body!)).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.IN1', typing_indicator: { type: 'text' } });
    expect(calls.every(c => c.url === `${GRAPH_BASE}/PNID1/messages` && c.method === 'POST')).toBe(true);
  });
  it('getMedia then downloadUrl', async () => {
    const bytes = Buffer.from([1, 2, 3, 4]);
    const { fetch, calls } = fakeFetch([{ json: fx('graph-media') }, { bytes }]);
    const c = mk(fetch);
    const m = await c.getMedia('MEDIA_IMG1');
    expect(m).toEqual({ id: 'MEDIA_IMG1', url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=MEDIA_IMG1', mimeType: 'image/jpeg', sha256: 'abc', fileSize: 12345 });
    expect(calls[0]).toMatchObject({ url: `${GRAPH_BASE}/MEDIA_IMG1`, method: 'GET' });
    const b = await c.downloadUrl(m.url);
    expect(Buffer.isBuffer(b)).toBe(true);
    expect([...b]).toEqual([1, 2, 3, 4]);
    expect(calls[1].url).toBe(m.url);
    expect(calls[1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });
  it('smbAppData, phoneStatus, subscribeApp', async () => {
    const { fetch, calls } = fakeFetch([{ json: fx('graph-smb-app-data') }, { json: fx('graph-phone-status') }, { json: { success: true } }]);
    const c = mk(fetch);
    expect(await c.smbAppData('PNID1', 'smb_app_state_sync')).toEqual({ requestId: 'REQ_CONTACTS_1' });
    expect(calls[0].url).toBe(`${GRAPH_BASE}/PNID1/smb_app_data`);
    expect(JSON.parse(calls[0].body!)).toEqual({ messaging_product: 'whatsapp', sync_type: 'smb_app_state_sync' });
    expect(await c.phoneStatus('PNID1')).toEqual({ isOnBizApp: true, platformType: 'CLOUD_API' });
    expect(calls[1]).toMatchObject({ url: `${GRAPH_BASE}/PNID1?fields=is_on_biz_app,platform_type`, method: 'GET' });
    await c.subscribeApp('WABA1');
    expect(calls[2]).toMatchObject({ url: `${GRAPH_BASE}/WABA1/subscribed_apps`, method: 'POST' });
    expect(calls[2].body).toBeUndefined();
  });
  it('phoneStatus is false unless is_on_biz_app is exactly true', async () => {
    const { fetch } = fakeFetch([{ json: { is_on_biz_app: 'true' } }]);
    expect(await mk(fetch).phoneStatus('P')).toEqual({ isOnBizApp: false, platformType: null });
  });
  it('exchangeCode needs app id and secret and sends no bearer token', async () => {
    const { fetch, calls } = fakeFetch([{ json: fx('graph-token') }]);
    await expect(mk(fetch).exchangeCode('CODE')).rejects.toThrow('appId and appSecret required');
    const c = mk(fetch, { appId: 'APP1', appSecret: 'SEC1' });
    expect(await c.exchangeCode('CODE 1')).toEqual({ accessToken: 'EAAG-test-token' });
    expect(calls[0].url).toBe(`${GRAPH_BASE}/oauth/access_token?client_id=APP1&client_secret=SEC1&code=CODE+1`);
    expect(calls[0].headers.Authorization).toBeUndefined();
  });
  it('encodes path segments and honours a custom base', async () => {
    const { fetch, calls } = fakeFetch([{ json: { success: true } }]);
    await mk(fetch, { base: 'http://mock/v1' }).markRead('a/b', 'x');
    expect(calls[0].url).toBe('http://mock/v1/a%2Fb/messages');
  });
});

describe('GraphClient errors', () => {
  it('131047 on send is TemplateRequiredError', async () => {
    const { fetch } = fakeFetch([{ status: 400, json: fx('graph-error-131047') }]);
    const err = await mk(fetch).sendText('PNID1', '971501111111', 'hi').catch(e => e);
    expect(err).toBeInstanceOf(TemplateRequiredError);
    expect(err).toMatchObject({ chatJid: '971501111111@s.whatsapp.net', reason: 'meta_131047' });
  });
  it('131047 on markRead stays a GraphError', async () => {
    const { fetch } = fakeFetch([{ status: 400, json: fx('graph-error-131047') }]);
    const err = await mk(fetch).markRead('PNID1', 'w').catch(e => e);
    expect(err).toBeInstanceOf(GraphError);
    expect(err.code).toBe(131047);
  });
  it('rate limit is a retryable GraphError with details and trace id', async () => {
    const { fetch } = fakeFetch([{ status: 400, json: fx('graph-error-130429') }]);
    const err = await mk(fetch).sendText('P', '1', 'x').catch(e => e);
    expect(err).toBeInstanceOf(GraphError);
    expect(err).toMatchObject({ httpStatus: 400, code: 130429, details: 'Cloud API message throughput has been reached.', fbtraceId: 'TRACE2' });
    expect(err.retryable).toBe(true);
  });
  it('5xx with a non-JSON body', async () => {
    const { fetch } = fakeFetch([{ status: 503, notJson: true }]);
    const err = await mk(fetch).getMedia('M').catch(e => e);
    expect(err).toMatchObject({ httpStatus: 503, code: null, details: null, fbtraceId: null });
    expect(err.retryable).toBe(true);
  });
  it('network failure is GraphError(0) and never leaks the token or text', async () => {
    const { fetch } = fakeFetch([{ throws: true }]);
    const err = await mk(fetch).sendText('P', '1', 'private client text').catch(e => e);
    expect(err).toBeInstanceOf(GraphError);
    expect(err.httpStatus).toBe(0);
    expect(String(err.message)).not.toContain(TOKEN);
    expect(String(err.message)).not.toContain('private client text');
  });
});
