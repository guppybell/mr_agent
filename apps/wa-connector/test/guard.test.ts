// Contract: apps/wa-connector/src/guard.ts (Stage 0 safety fixes, BUILD-PLAN.md section 14;
// r19 findings 1 and 2).
//
// Rules covered:
//  1. CONTROL_TOKEN is required; the process refuses to start if it is missing or shorter than
//     16 characters.
//  2. The control API needs `Authorization: Bearer <CONTROL_TOKEN>`, compared with
//     crypto.timingSafeEqual.
//  3. Any request with an Origin header is refused, even with a valid token.
//  4. A non-local Host header is refused.
//  5. Request bodies are limited in size and must be JSON.
//  6. Error replies are generic (no exception text, paths or payload echoed).
//  7. No message text, phone numbers, pairing codes or jids reach logs or data/events.jsonl;
//     ids and lengths only. The pairing code may go to the console once.
//  8. A source scan of src/index.ts: it must not log message text.
//
// These tests never import baileys: src/index.ts is inspected as text, guard.ts is pure logic.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  GENERIC_ERRORS,
  JSON_CONTENT_TYPE,
  MAX_BODY_BYTES,
  MIN_TOKEN_LEN,
  TOKEN_ENV,
  bearerToken,
  checkBody,
  contentTypeValue,
  errorReply,
  guardRequest,
  hasOrigin,
  hostName,
  idSuffix,
  isAuthorized,
  isBodySizeOk,
  isJsonContentType,
  isLocalHost,
  jidSummary,
  labelAssociationLine,
  labelAssociationRecord,
  labelEditRecord,
  messageRecord,
  pairingRecord,
  parseJsonBody,
  readControlToken,
  redactJid,
  safeEqual,
} from '../src/guard';

// A stand-in token: long enough to pass, generated per run so it is never a real secret.
const TOKEN = 'test-token-' + 'a'.repeat(24);
const OTHER = 'test-token-' + 'b'.repeat(24);

const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const indexSource = () => src('../src/index.ts');

type H = Record<string, string | string[] | undefined>;
const req = (method: string, url: string, headers: H = {}) => ({ method, url, headers });
const okHeaders = (extra: H = {}): H => ({
  host: '127.0.0.1:3001',
  authorization: `Bearer ${TOKEN}`,
  ...extra,
});

describe('startup: CONTROL_TOKEN is required and strong enough', () => {
  it('refuses to start when the token is missing', () => {
    const r = readControlToken({});
    expect('error' in r).toBe(true);
    if ('error' in r) expect(r.error).toContain(TOKEN_ENV);
  });

  it('refuses to start when the token is empty or blank', () => {
    expect('error' in readControlToken({ [TOKEN_ENV]: '' })).toBe(true);
    expect('error' in readControlToken({ [TOKEN_ENV]: '      ' })).toBe(true);
  });

  it(`refuses a token shorter than ${MIN_TOKEN_LEN} characters`, () => {
    expect(MIN_TOKEN_LEN).toBe(16);
    const short = 'a'.repeat(MIN_TOKEN_LEN - 1);
    const r = readControlToken({ [TOKEN_ENV]: short });
    expect('error' in r).toBe(true);
    // The error names the problem but never the token itself.
    if ('error' in r) expect(r.error).not.toContain(short);
  });

  it('accepts a token of exactly the minimum length and longer ones', () => {
    const r = readControlToken({ [TOKEN_ENV]: 'b'.repeat(MIN_TOKEN_LEN) });
    expect('error' in r).toBe(false);
    if (!('error' in r)) expect(r.token).toBe('b'.repeat(MIN_TOKEN_LEN));
    const long = readControlToken({ [TOKEN_ENV]: TOKEN });
    if (!('error' in long)) expect(long.token).toBe(TOKEN);
  });

  it('index.ts reads the token through the guard and exits when it is bad', () => {
    const code = indexSource();
    expect(code).toMatch(/readControlToken\(/);
    expect(code).toMatch(/process\.exit\(1\)/);
    // No fallback default token and no token literal in the source.
    expect(code).not.toMatch(/CONTROL_TOKEN\s*\?\?/);
    expect(code).not.toMatch(/Bearer\s+[A-Za-z0-9]{16,}/);
  });
});

describe('bearer token', () => {
  it('parses "Bearer <token>" case-insensitively and trims', () => {
    expect(bearerToken(`Bearer ${TOKEN}`)).toBe(TOKEN);
    expect(bearerToken(`bearer ${TOKEN}`)).toBe(TOKEN);
    expect(bearerToken(`  BEARER   ${TOKEN}  `)).toBe(TOKEN);
  });

  it('returns null for missing or malformed headers', () => {
    expect(bearerToken(undefined)).toBeNull();
    expect(bearerToken(['Bearer ' + TOKEN])).toBeNull();
    expect(bearerToken(TOKEN)).toBeNull();
    expect(bearerToken('Basic ' + TOKEN)).toBeNull();
    expect(bearerToken('Bearer')).toBeNull();
    expect(bearerToken('Bearer   ')).toBeNull();
  });

  it('safeEqual is a pure equality check that never throws on length mismatch', () => {
    expect(safeEqual(TOKEN, TOKEN)).toBe(true);
    expect(safeEqual(TOKEN, OTHER)).toBe(false);
    expect(safeEqual(TOKEN, TOKEN.slice(0, -1))).toBe(false);
    expect(safeEqual('', '')).toBe(true);
    expect(safeEqual('€', 'x' + '€')).toBe(false);
  });

  it('guard.ts compares with crypto.timingSafeEqual on fixed-length hashes', () => {
    const g = src('../src/guard.ts');
    expect(g).toMatch(/import\s*\{\s*createHash,\s*timingSafeEqual\s*\}\s*from\s*'node:crypto'/);
    expect(g).toMatch(/timingSafeEqual\(/);
    expect(g).toMatch(/createHash\('sha256'\)/);
    // No plain string comparison of the token anywhere.
    expect(g).not.toMatch(/=== *expectedToken/);
    expect(g).not.toMatch(/expectedToken *===/);
  });

  it('isAuthorized accepts the right token only', () => {
    expect(isAuthorized(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAuthorized(`Bearer ${OTHER}`, TOKEN)).toBe(false);
    expect(isAuthorized(undefined, TOKEN)).toBe(false);
    expect(isAuthorized(`Bearer ${TOKEN}`, '')).toBe(false);
  });

  it('index.ts uses the guard on every request', () => {
    expect(indexSource()).toMatch(/guardRequest\(/);
  });
});

describe('Origin and Host checks', () => {
  it('hasOrigin is true for any Origin value, including "null" and empty', () => {
    expect(hasOrigin(undefined)).toBe(false);
    expect(hasOrigin('https://evil.example')).toBe(true);
    expect(hasOrigin('http://localhost:3000')).toBe(true);
    expect(hasOrigin('null')).toBe(true);
    expect(hasOrigin('')).toBe(true);
    expect(hasOrigin(['https://evil.example'])).toBe(true);
  });

  it('an empty Origin header is still refused by the gate', () => {
    const r = guardRequest(req('GET', '/status', okHeaders({ origin: '' })), TOKEN);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(403);
  });

  it('refuses a request with an Origin header even with a valid token', () => {
    for (const origin of ['https://evil.example', 'http://127.0.0.1:3001', 'null']) {
      const r = guardRequest(req('GET', '/status', okHeaders({ origin })), TOKEN);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(403);
    }
  });

  it('index.ts refuses requests that carry an Origin header', () => {
    const code = indexSource();
    // The gate (not the handler) does the check, and the gate is called for every request.
    expect(code).toMatch(/guardRequest\(/);
    expect(code).toMatch(/if \(!gate\.ok\)/);
    // The Origin rule lives in the gate only; the handler never re-implements it.
    expect(code).not.toMatch(/headers\[['"]origin['"]\]|headers\.origin/);
    expect(code).not.toMatch(/['"]Origin['"]/);
  });

  it('hostName strips the port, lower-cases, handles IPv6 brackets', () => {
    expect(hostName('127.0.0.1:3001')).toBe('127.0.0.1');
    expect(hostName('LOCALHOST')).toBe('localhost');
    expect(hostName('[::1]:3001')).toBe('[::1]');
    expect(hostName('[::1]')).toBe('[::1]');
    expect(hostName('example.com:80')).toBe('example.com');
    expect(hostName(undefined)).toBeNull();
    expect(hostName('')).toBeNull();
    expect(hostName(['127.0.0.1'])).toBeNull();
  });

  it('isLocalHost allows loopback names only', () => {
    for (const h of ['127.0.0.1', '127.0.0.1:3001', 'localhost', 'localhost:1', '[::1]:3001', '::1']) {
      expect(isLocalHost(h)).toBe(true);
    }
    for (const h of ['evil.example', 'evil.example:3001', '127.0.0.1.evil.example', '10.0.0.5:3001', undefined, '']) {
      expect(isLocalHost(h)).toBe(false);
    }
  });

  it('refuses a non-local Host (DNS rebinding) with a valid token', () => {
    for (const host of ['evil.example', 'evil.example:3001', '127.0.0.1.evil.example']) {
      const r = guardRequest(req('GET', '/status', okHeaders({ host })), TOKEN);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(403);
    }
  });

  it('refuses a missing Host header', () => {
    const r = guardRequest(req('GET', '/status', { authorization: `Bearer ${TOKEN}` }), TOKEN);
    expect(r.ok).toBe(false);
  });
});

describe('body size and content type', () => {
  it(`MAX_BODY_BYTES is ${MAX_BODY_BYTES} (64 KiB)`, () => {
    expect(MAX_BODY_BYTES).toBe(64 * 1024);
  });

  it('contentTypeValue drops parameters; isJsonContentType is exact', () => {
    expect(contentTypeValue('application/json')).toBe('application/json');
    expect(contentTypeValue('Application/JSON; charset=utf-8')).toBe('application/json');
    expect(contentTypeValue(undefined)).toBeNull();
    expect(contentTypeValue('')).toBeNull();
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true);
    expect(isJsonContentType('text/plain')).toBe(false);
    expect(isJsonContentType('application/x-www-form-urlencoded')).toBe(false);
    expect(isJsonContentType('application/jsonp')).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);
    expect(JSON_CONTENT_TYPE).toBe('application/json');
  });

  it('isBodySizeOk rejects oversized and non-numeric Content-Length', () => {
    expect(isBodySizeOk(undefined)).toBe(true);
    expect(isBodySizeOk('')).toBe(true);
    expect(isBodySizeOk('0')).toBe(true);
    expect(isBodySizeOk(String(MAX_BODY_BYTES))).toBe(true);
    expect(isBodySizeOk(String(MAX_BODY_BYTES + 1))).toBe(false);
    expect(isBodySizeOk('-1')).toBe(false);
    expect(isBodySizeOk('12abc')).toBe(false);
    expect(isBodySizeOk('1e9')).toBe(false);
    expect(isBodySizeOk(['10'])).toBe(false);
  });

  it('checkBody measures the real body size (multi-byte safe) and the declared one', () => {
    expect(checkBody('{"a":1}')).toBeNull();
    expect(checkBody('x'.repeat(MAX_BODY_BYTES))).toBeNull();
    expect(checkBody('x'.repeat(MAX_BODY_BYTES + 1))).toBe('tooLarge');
    // 3-byte characters: byte length, not code point count
    expect(checkBody('€'.repeat(Math.floor(MAX_BODY_BYTES / 3) + 1))).toBe('tooLarge');
    expect(checkBody('{}', { declaredLength: String(MAX_BODY_BYTES + 1) })).toBe('tooLarge');
    expect(checkBody('{}', { max: 1 })).toBe('tooLarge');
  });

  it('the gate refuses oversized bodies with 413 before reading them', () => {
    const r = guardRequest(
      req('POST', '/send', okHeaders({ 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1) })),
      TOKEN,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(413);
  });

  it('the gate refuses a non-JSON content type (the cross-site text/plain trick)', () => {
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      const r = guardRequest(req('POST', '/send', okHeaders({ 'content-type': ct })), TOKEN);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(415);
    }
    const missing = guardRequest(req('POST', '/send', okHeaders()), TOKEN);
    expect(missing.ok).toBe(false);
  });

  it('index.ts streams the body under the cap and replies 413', () => {
    const code = indexSource();
    expect(code).toMatch(/MAX_BODY_BYTES/);
    expect(code).toMatch(/413/);
    // No unbounded read into an array without a size check in the same function.
    const readBody = code.slice(code.indexOf('async function readBody'), code.indexOf('createServer('));
    expect(readBody).toMatch(/size > MAX_BODY_BYTES/);
    expect(readBody.length).toBeGreaterThan(0);
  });

  it('parseJsonBody accepts objects only', () => {
    expect(parseJsonBody('{"to":"971500000000","text":"hi"}')).toEqual({ to: '971500000000', text: 'hi' });
    expect(parseJsonBody('{}')).toEqual({});
    expect(parseJsonBody('')).toBeNull();
    expect(parseJsonBody('not json')).toBeNull();
    expect(parseJsonBody('[1,2]')).toBeNull();
    expect(parseJsonBody('"text"')).toBeNull();
    expect(parseJsonBody('null')).toBeNull();
  });
});

describe('guardRequest: full gate', () => {
  it('passes a well-formed authenticated GET to the loopback API', () => {
    const r = guardRequest(req('GET', '/status', okHeaders()), TOKEN);
    expect(r).toEqual({ ok: true, path: '/status' });
  });

  it('passes a well-formed authenticated POST with a JSON body', () => {
    const r = guardRequest(
      req('POST', '/send?x=1', okHeaders({ 'content-type': 'application/json; charset=utf-8', 'content-length': '20' })),
      TOKEN,
    );
    expect(r).toEqual({ ok: true, path: '/send' });
  });

  it('replies 401 without a token or with a wrong one', () => {
    const none = guardRequest(req('GET', '/status', { host: '127.0.0.1' }), TOKEN);
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.status).toBe(401);
      expect(none.error).toBe(GENERIC_ERRORS.unauthorized);
    }
    const wrong = guardRequest(req('GET', '/status', okHeaders({ authorization: `Bearer ${OTHER}` })), TOKEN);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.status).toBe(401);
    // Empty expected token never authorizes.
    expect(guardRequest(req('GET', '/status', okHeaders()), '').ok).toBe(false);
  });

  it('refuses methods other than GET and POST', () => {
    for (const m of ['PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
      const r = guardRequest(req(m, '/status', okHeaders()), TOKEN);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(405);
    }
  });

  it('Origin is refused before the token check (no oracle for wrong tokens)', () => {
    const r = guardRequest(req('GET', '/status', { host: '127.0.0.1', origin: 'https://evil.example' }), TOKEN);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(403);
  });

  it('only ever returns generic error strings', () => {
    const generic = new Set<string>(Object.values(GENERIC_ERRORS));
    const cases = [
      req('GET', '/status', okHeaders({ origin: 'null' })),
      req('GET', '/status', okHeaders({ host: 'evil.example' })),
      req('GET', '/status', { host: '127.0.0.1' }),
      req('POST', '/send', okHeaders({ 'content-type': 'text/plain' })),
      req('POST', '/send', okHeaders({ 'content-type': 'application/json', 'content-length': '999999999' })),
      req('TRACE', '/status', okHeaders()),
    ];
    for (const c of cases) {
      const r = guardRequest(c, TOKEN);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(generic.has(r.error)).toBe(true);
    }
  });

  it('errorReply never carries the exception message', () => {
    const reply = errorReply(new Error('boom: 971500000000@ s.whatsapp.net secret text'));
    expect(reply).toEqual({ error: GENERIC_ERRORS.internal });
    expect(JSON.stringify(reply)).not.toContain('boom');
    expect(JSON.stringify(reply)).not.toContain('971500000000');
  });

  it('index.ts answers errors generically (no e.message)', () => {
    const code = indexSource();
    expect(code).toMatch(/errorReply\(/);
    expect(code).not.toMatch(/\.message\s*\?\?/);
    expect(code).not.toMatch(/error:\s*e\.message/);
    expect(code).not.toMatch(/JSON\.stringify\(e\)/);
  });
});

describe('privacy: nothing personal in logs or data/events.jsonl', () => {
  const PHONE = '971501234567';
  const JID = `${PHONE}@s.whatsapp.net`;
  const GROUP = '120363000000000001@g.us';
  const TEXT = 'Meet me at Marina Mall, AED 2500 deposit';

  it('redactJid keeps only the server and length', () => {
    expect(redactJid(JID)).toBe('…@s.whatsapp.net#' + JID.length);
    expect(redactJid(JID)).not.toContain(PHONE);
    expect(redactJid(GROUP)).not.toContain('120363000000000001');
    expect(redactJid(undefined)).toBeNull();
    // No '@': there is no server part to keep, and the value may be a bare phone number.
    expect(redactJid(PHONE)).toBeNull();
    expect(redactJid('noello-971501234567')).toBeNull();
  });

  it('jidSummary exposes the server and length only', () => {
    expect(jidSummary(JID)).toEqual({ server: 's.whatsapp.net', len: JID.length });
    expect(jidSummary('')).toBeNull();
  });

  it('idSuffix shows at most the last 4 characters', () => {
    expect(idSuffix('3EB0A1B2C3D4E5F6')).toBe('…E5F6');
    expect(idSuffix('ab')).toBe('#2');
    expect(idSuffix('')).toBeNull();
    expect(idSuffix(undefined)).toBeNull();
  });

  it('a message record carries ids and lengths, never text, jids or names', () => {
    const rec = messageRecord({
      upsertType: 'notify',
      id: '3EB0A1B2C3D4E5F6',
      chatJid: JID,
      isGroup: false,
      fromMe: false,
      senderJid: JID,
      senderAltJid: '123456789012345@lid',
      tsSec: 1764500000,
      pushName: 'Ahmed Al Mansoori',
      type: 'text',
      text: TEXT,
      quotedId: null,
      targetId: null,
      viewOnce: false,
      ephemeral: false,
      media: null,
    });
    const json = JSON.stringify(rec);
    expect(json).not.toContain(TEXT);
    expect(json).not.toContain(PHONE);
    expect(json).not.toContain('Ahmed');
    expect(json).not.toContain(JID);
    expect(rec.id).toBe('3EB0A1B2C3D4E5F6');
    expect(rec.textLen).toBe(TEXT.length);
    expect(rec.type).toBe('text');
    expect(rec.pushNameLen).toBe('Ahmed Al Mansoori'.length);
    expect(rec.chat).toEqual({ server: 's.whatsapp.net', len: JID.length });
    expect(rec.group).toBe(false);
    expect(rec.hasMedia).toBe(false);
    expect(rec.ts).toBe(1764500000);
  });

  it('a group message record never shows the group jid digits', () => {
    const json = JSON.stringify(
      messageRecord({ id: 'X1', chatJid: GROUP, isGroup: true, fromMe: false, senderJid: JID, text: TEXT }),
    );
    expect(json).not.toContain('120363000000000001');
    expect(json).not.toContain(PHONE);
    expect(json).not.toContain(TEXT);
  });

  it('messageRecord is defensive about junk input', () => {
    const rec = messageRecord({ id: 42, chatJid: null, pushName: 7, text: undefined, tsSec: Number.NaN });
    expect(rec.id).toBeNull();
    expect(rec.chat).toBeNull();
    expect(rec.pushNameLen).toBeNull();
    expect(rec.textLen).toBeNull();
    expect(rec.ts).toBe(0);
    expect(rec.group).toBe(false);
  });

  it('the pairing record holds the phone length, not the phone', () => {
    const rec = pairingRecord(PHONE);
    expect(rec).toEqual({ phoneLen: PHONE.length });
    expect(JSON.stringify(rec)).not.toContain(PHONE);
    expect(pairingRecord(undefined)).toEqual({ phoneLen: null });
  });
});

describe('source scan of src/index.ts', () => {
  const code = indexSource();
  // Console calls must not interpolate message text. Static strings and the pairing code (which
  // the owner must type) are the only exceptions, and the code is printed exactly once.
  const consoleCalls = () =>
    (code.match(/console\.(?:log|error|warn|info)\([^;]*?\);/g) ?? []).map((c) => c.replace(/\s+/g, ' '));

  it('has no textOf helper and does not log message text', () => {
    expect(code).not.toMatch(/function textOf/);
    expect(code).not.toMatch(/textOf\(/);
    expect(consoleCalls().length).toBeGreaterThan(0);
    for (const call of consoleCalls()) {
      expect(call).not.toMatch(/\btext\b/);
      expect(call).not.toMatch(/\bentry\./);
      expect(call).not.toMatch(/\.message\b/);
      // No text length either: even the length is only written to events.jsonl.
      expect(call).not.toMatch(/textLen/);
    }
    // The message event is normalised once; its text is only forwarded to messageRecord,
    // which keeps the length, so nothing else reads the text back.
    expect(code).toMatch(/text: n\?\.text \?\? null,/);
    const textReads = code.match(/n\??\.text\b/g) ?? [];
    expect(textReads.length).toBe(1);
  });

  it('does not log or record jids, phone numbers or push names', () => {
    for (const call of consoleCalls()) {
      expect(call).not.toMatch(/remoteJid|senderJid|chatJid/);
      expect(call).not.toMatch(/\+\s*jid\b|\$\{jid\}/);
      expect(call).not.toMatch(/pushName/);
      expect(call).not.toMatch(/PAIR_PHONE/);
      expect(call).not.toMatch(/\bTOKEN\b/);
      expect(call).not.toMatch(/label\.name/);
    }
  });

  it('writes only sanitised payloads to data/events.jsonl', () => {
    // record('message', ...) goes through messageRecord (ids, lengths, flags only).
    expect(code).toMatch(/record\('message', entry\)/);
    expect(code).toMatch(/const entry = messageRecord\(\{/);
    expect(code).not.toMatch(/record\('message', \{\s*upsertType/);
    expect(code).not.toMatch(/record\('sent_by_api',\s*\{\s*to: jid/);
    expect(code).toMatch(/sent_by_api', \{ to: redactJid\(jid\), id: sent\?\.key\.id, textLen: text\.length \}/);
    expect(code).toMatch(/record\('pairing_code', pairingRecord\(PAIR_PHONE\)\)/);
    // Connected/echo lines use the masked id.
    expect(code).toMatch(/state\.me = redactJid\(/);
    // No event payload carries a raw jid value.
    expect(code).not.toMatch(/record\([^;]*chat: (jid|u\.key\.remoteJid)/);
    expect(code).not.toMatch(/record\('label_set_by_api', \{ chat: jid/);
  });

  it('prints the pairing code to the console once, because the owner types it', () => {
    const pairingLogs = consoleCalls().filter((c) => /PAIRING CODE/.test(c));
    expect(pairingLogs.length).toBe(1);
    expect(pairingLogs[0]).toContain('${code}');
    // ... and the code itself is never passed to record().
    const recordCalls = code.match(/record\([^;]*\)/g) ?? [];
    for (const call of recordCalls) {
      expect(call).not.toContain('code}');
      expect(call).not.toMatch(/\bcode\b/);
    }
  });

  it('does not dump socket error objects (they can embed jids and payloads)', () => {
    expect(code).not.toMatch(/console\.error\(e\)/);
    expect(code).not.toMatch(/\.error\?\.message/);
    for (const call of consoleCalls()) {
      expect(call).not.toMatch(/\$\(\{?e\}?\)/);
      expect(call).not.toMatch(/\$\{e\}/);
    }
  });

  it('index.ts imports the guard and nothing in the test imports baileys', () => {
    expect(code).toMatch(/from '\.\/guard'/);
    // Read the test file by path so this scan does not match its own source.
    const testSource = readFileSync(new URL('./guard.test.ts', import.meta.url), 'utf8');
    const importLines = testSource.split('\n').filter((l) => /^\s*import\b/.test(l));
    expect(importLines.length).toBeGreaterThan(0);
    for (const line of importLines) {
      expect(line).not.toContain('bai' + 'leys');
    }
  });
});

describe('labels: no jid leak in label records or logs', () => {
  const PHONE = '971501234567';
  const JID = `${PHONE}@s.whatsapp.net`;
  const GROUP = '120363000000000001@g.us';
  const LABEL_NAME = 'VIP 971501234567';
  const MSG_ID = '3EB0A1B2C3D4E5F6';
  const consoleCalls = () =>
    (indexSource().match(/console\.(?:log|error|warn|info)\([^;]*?\);/g) ?? []).map((c) => c.replace(/\s+/g, ' '));

  it('a label_edit record keeps the id, colour, flag and name length, never the name', () => {
    const rec = labelEditRecord({ id: '12', name: LABEL_NAME, color: 3, deleted: false });
    const json = JSON.stringify(rec);
    expect(json).not.toContain(LABEL_NAME);
    expect(json).not.toContain(PHONE);
    expect(json).not.toContain('"name"');
    expect(rec.id).toBe('12');
    expect(rec.color).toBe(3);
    expect(rec.deleted).toBe(false);
    expect(rec.nameLen).toBe(LABEL_NAME.length);
  });

  it('a label_edit record is defensive about junk input', () => {
    const rec = labelEditRecord({ id: 7, name: 42, color: Number.NaN, deleted: 'yes' });
    expect(rec.id).toBeNull();
    expect(rec.nameLen).toBeNull();
    expect(rec.color).toBeNull();
    expect(rec.deleted).toBe(false);
    expect(rec.predefinedId).toBeNull();
  });

  it('a chat label_association record never holds the chat jid', () => {
    const rec = labelAssociationRecord({
      type: 'add',
      association: { associationType: 'label_jid', chatId: JID, labelId: '12' },
    });
    const json = JSON.stringify(rec);
    expect(json).not.toContain(PHONE);
    expect(json).not.toContain(JID);
    expect(json).not.toContain('chatId');
    expect(rec.type).toBe('add');
    expect(rec.associationType).toBe('label_jid');
    expect(rec.labelId).toBe('12');
    expect(rec.chat).toBe(redactJid(JID));
    expect(rec.messageId).toBeNull();
  });

  it('a group label_association record hides the group jid too', () => {
    const rec = labelAssociationRecord({
      type: 'remove',
      association: { associationType: 'label_jid', chatId: GROUP, labelId: '3' },
    });
    expect(JSON.stringify(rec)).not.toContain('120363000000000001');
    expect(rec.chat).toBe(redactJid(GROUP));
  });

  it('a message label_association record keeps only a message id suffix', () => {
    const rec = labelAssociationRecord({
      type: 'add',
      association: {
        associationType: 'label_message',
        chatId: JID,
        messageId: MSG_ID,
        labelId: '5',
      },
    });
    const json = JSON.stringify(rec);
    expect(json).not.toContain(PHONE);
    expect(json).not.toContain(MSG_ID);
    expect(rec.messageId).toBe(idSuffix(MSG_ID));
  });

  it('a label_association record is defensive about junk input', () => {
    const rec = labelAssociationRecord({
      association: { associationType: 1, chatId: PHONE, labelId: 9 },
    });
    expect(rec.type).toBeNull();
    expect(rec.associationType).toBeNull();
    expect(rec.labelId).toBeNull();
    // A bare phone number has no server part: no summary at all, never the digits.
    expect(rec.chat).toBeNull();
    expect(JSON.stringify(rec)).not.toContain(PHONE);
    expect(rec.messageId).toBeNull();
    // A missing association object is treated as empty, never spread into the record.
    expect(labelAssociationRecord({ type: 'add' })).toEqual({
      type: 'add',
      associationType: null,
      labelId: null,
      chat: null,
      messageId: null,
    });
  });

  it('the label_association console line has no jid, message id or association object', () => {
    const line = labelAssociationLine({ type: 'add', association: { associationType: 'label_jid', labelId: '12' } });
    expect(line).toContain('add');
    expect(line).toContain('label_jid');
    expect(line).toContain('12');
    expect(line).not.toMatch(/chatId|messageId|undefined|\[object/);
    expect(labelAssociationLine({})).not.toMatch(/undefined|\[object/);
  });

  it('index.ts goes through the guard helpers for label records and logs', () => {
    const code = indexSource();
    expect(code).toMatch(/record\('label_edit', labelEditRecord\(label\)\)/);
    expect(code).toMatch(/record\('label_association', labelAssociationRecord\(event\)\)/);
    expect(code).toMatch(/console\.log\(labelEditLine\(label\)\)/);
    expect(code).toMatch(/console\.log\(labelAssociationLine\(event\)\)/);
    // The record payload (second argument) is a guard helper result, never the raw association
    // object or the label name.
    const recordCalls = code.match(/record\([^;]*\)/g) ?? [];
    expect(recordCalls.length).toBeGreaterThan(0);
    for (const call of recordCalls) {
      const payload = call.slice(call.indexOf(',') + 1).replace(/\s+/g, ' ');
      expect(payload).not.toMatch(/(?<![A-Za-z])association(?!Record\()/);
      expect(payload).not.toMatch(/label\.name/);
      expect(payload).not.toMatch(/chatId|messageId/);
    }
    for (const call of consoleCalls()) {
      expect(call).not.toMatch(/label\.name|chatId|messageId/);
      expect(call).not.toMatch(/(?<![A-Za-z])association(?!Line\()/);
    }
    // Every record() payload is built by a guard helper or is plain ids/flags.
    expect(code).not.toMatch(/record\('label_association', \{ type, association \}\)/);
    expect(code).not.toMatch(/record\('label_edit', \{ id: label\.id, name: label\.name/);
  });
});
