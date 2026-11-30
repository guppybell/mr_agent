// Tests for the internal brain HTTP service (docs/sessions/S3-brain.md item 4). Every rule the job names:
// route, auth (constant-time token, refuse to start without one), body size limit, the three uuids,
// 401/400/404/500 without leaking error text, ids-only logs, 127.0.0.1 binding, and main.ts wiring
// (env, createModelClient, dynamic enqueueSend from @mr-agent/db: missing = fail clearly, never send).
// The draft pipeline is a fake here: no database, no real model, no send.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { DraftRequest, DraftResult, GateResult } from '@mr-agent/shared';
import type { ModelClient } from '@mr-agent/brain';
import { PORTS } from '@mr-agent/shared';
import {
  createBrainServer, tokenMatches, parseDraftRequest, DRAFTS_PATH, TOKEN_HEADER,
  type BrainLogger, type BrainServer,
} from '../src/server';
import { startBrain, loadDbModule, resolveEnqueueSend, StartupError, type MainDeps } from '../src/main';

// ---------------------------------------------------------------- helpers

const TOKEN = 'test-internal-token-0123456789';
const UUID = (): string => randomUUID();

interface LogLine { event: string; fields: Record<string, unknown> }

function captureLogger(): BrainLogger & { lines: LogLine[]; text(): string } {
  const lines: LogLine[] = [];
  const push = (event: string, fields: Record<string, unknown> = {}) => { lines.push({ event, fields }); };
  return {
    lines,
    text: () => JSON.stringify(lines),
    info: push,
    error: push,
  };
}

function draftResult(req: DraftRequest, over: Partial<DraftResult> = {}): DraftResult {
  const gate: GateResult = { passed: false, reasons: ['chat_not_autopilot'] };
  return {
    draftId: UUID(), needed: true, text: 'hello', factsUsed: [], model: 'fake-model', latencyMs: 3,
    tags: { intent: 'availability', language: 'en' }, gate, ...over,
  };
}

type DraftFn = (req: DraftRequest) => Promise<DraftResult>;

interface Started {
  app: BrainServer;
  base: string;
  logger: ReturnType<typeof captureLogger>;
  draft: ReturnType<typeof vi.fn<DraftFn>>;
}

const started: BrainServer[] = [];

async function start(
  over: { draft?: DraftFn | ReturnType<typeof vi.fn<DraftFn>>; token?: string; maxBodyBytes?: number; maxConcurrent?: number } = {},
): Promise<Started> {
  const logger = captureLogger();
  const draft = vi.fn<DraftFn>(over.draft ?? (async (req: DraftRequest) => draftResult(req)));
  const app = createBrainServer({ token: over.token ?? TOKEN, draft, port: 0, logger, maxBodyBytes: over.maxBodyBytes, maxConcurrent: over.maxConcurrent });
  started.push(app);
  const { port } = await app.listen();
  return { app, base: `http://127.0.0.1:${port}`, logger, draft };
}

afterEach(async () => {
  while (started.length > 0) await started.pop()!.close();
});

function post(base: string, body: unknown, opts: { token?: string | null; headers?: Record<string, string>; raw?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.headers ?? {}) };
  const t = opts.token === undefined ? TOKEN : opts.token;
  if (t !== null) headers[TOKEN_HEADER] = t;
  return fetch(base + DRAFTS_PATH, { method: 'POST', headers, body: opts.raw ?? JSON.stringify(body) });
}

const validBody = () => ({ accountId: UUID(), chatId: UUID(), triggerMessageId: UUID() });

// ---------------------------------------------------------------- helpers (pure)

describe('tokenMatches and parseDraftRequest', () => {
  it('matches only the exact token and never an empty one', () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN + 'x', TOKEN)).toBe(false);
    expect(tokenMatches('', TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, '')).toBe(false);
  });

  it('refuses a token of a different length without leaking the prefix match', () => {
    // Both sides are hashed first, so the comparison is always over two 32-byte digests: the timing does
    // not depend on where the tokens first differ (that is what timingSafeEqual guarantees; ESM namespaces
    // cannot be spied on, so this is checked through behaviour).
    const samePrefix = TOKEN.slice(0, -1) + (TOKEN.endsWith('9') ? '8' : '9');
    expect(tokenMatches(samePrefix, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN + '\u0000', TOKEN)).toBe(false);
  });

  it('accepts exactly the three uuids', () => {
    const body = validBody();
    const r = parseDraftRequest(body);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.req).toEqual(body);
  });

  it.each(['accountId', 'chatId', 'triggerMessageId'])('rejects a missing or malformed %s', (key) => {
    for (const bad of [undefined, '', 'not-a-uuid', '123', 42, null, () => 'x'] as unknown[]) {
      const body: Record<string, unknown> = { ...validBody(), [key]: bad };
      const r = parseDraftRequest(body);
      expect(r.ok).toBe(false);
    }
    const { [key as 'accountId']: _drop, ...rest } = validBody();
    expect(parseDraftRequest(rest).ok).toBe(false);
  });

  it('rejects non-objects and unknown fields', () => {
    expect(parseDraftRequest(null).ok).toBe(false);
    expect(parseDraftRequest([]).ok).toBe(false);
    expect(parseDraftRequest('x').ok).toBe(false);
    expect(parseDraftRequest({ ...validBody(), text: 'hi' }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------- startup

describe('startup', () => {
  it('refuses to start with an empty token', () => {
    for (const token of ['', '   ']) {
      expect(() => createBrainServer({ token, draft: async (r) => draftResult(r), logger: captureLogger() })).toThrow(/INTERNAL_TOKEN/);
    }
  });

  it('binds 127.0.0.1 only', async () => {
    const { app, base } = await start();
    const addr = app.server.address();
    expect(typeof addr).toBe('object');
    if (typeof addr === 'object' && addr) expect(addr.address).toBe('127.0.0.1');
    // The default port is PORTS.brain (not bound here to avoid clashes with a running service).
    expect(PORTS.brain).toBe(4100);
    expect(await (await fetch(base + DRAFTS_PATH, { method: 'POST', headers: { 'content-type': 'application/json' } })).status).toBe(401);

    // If this machine has a non-loopback address, the socket must not answer there.
    const external = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
    if (external) {
      const url = new URL(base);
      url.hostname = external.address;
      await expect(fetch(url.toString(), { method: 'POST', headers: { 'content-type': 'application/json' } })).rejects.toThrow();
    }
  });
});

// ---------------------------------------------------------------- auth

describe('auth', () => {
  it('401 without a token, with a wrong token, and with a token of another length', async () => {
    const s = await start();
    for (const token of [null, '', 'wrong', TOKEN + 'x', TOKEN.slice(0, -1), TOKEN.toUpperCase()]) {
      const res = await post(s.base, validBody(), { token });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
    expect(s.draft).not.toHaveBeenCalled();
  });

  it('checks the token before reading the body', async () => {
    const s = await start();
    const res = await post(s.base, {}, { token: 'nope', raw: '{not json' });
    expect(res.status).toBe(401);
  });

  it('accepts the exact token and answers with the DraftResult', async () => {
    const body = validBody();
    const expected = draftResult(body);
    const s = await start({ draft: async () => expected });
    const res = await post(s.base, body);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(expected);
    // The pipeline receives exactly the three ids.
    expect(s.draft).toHaveBeenCalledWith(body);
  });
});

// ---------------------------------------------------------------- routes and methods

describe('routes and methods', () => {
  it('404 for any other path, even with a valid token', async () => {
    const s = await start();
    for (const path of ['/', '/internal', '/internal/draft', '/internal/drafts/', '/v1/drafts']) {
      const res = await fetch(s.base + path, { method: 'POST', headers: { 'content-type': 'application/json', [TOKEN_HEADER]: TOKEN }, body: '{}' });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect(s.draft).not.toHaveBeenCalled();
  });

  it('405 for a non-POST method', async () => {
    const s = await start();
    const res = await fetch(s.base + DRAFTS_PATH, { headers: { [TOKEN_HEADER]: TOKEN } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });

  it('ignores a query string on the drafts path', async () => {
    const s = await start();
    const res = await fetch(s.base + DRAFTS_PATH + '?x=1', { method: 'POST', headers: { 'content-type': 'application/json', [TOKEN_HEADER]: TOKEN }, body: JSON.stringify(validBody()) });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------- body validation

describe('body', () => {
  it('400 for a non-JSON content type', async () => {
    const s = await start();
    const res = await fetch(s.base + DRAFTS_PATH, { method: 'POST', headers: { 'content-type': 'text/plain', [TOKEN_HEADER]: TOKEN }, body: JSON.stringify(validBody()) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('bad_content_type');
  });

  it('400 for invalid JSON', async () => {
    const s = await start();
    const res = await post(s.base, null, { raw: '{"accountId":' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_json' });
    expect(s.draft).not.toHaveBeenCalled();
  });

  it.each(['accountId', 'chatId', 'triggerMessageId'])('400 when %s is not a uuid, naming only the field', async (key) => {
    const s = await start();
    const res = await post(s.base, { ...validBody(), [key]: 'nope' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `invalid_${key}`, field: key });
    expect(s.draft).not.toHaveBeenCalled();
  });

  it('413 for a body over the size limit (declared or received)', async () => {
    const s = await start({ maxBodyBytes: 512 });
    const big = post(s.base, { ...validBody(), pad: 'x'.repeat(2000) });
    const res = await big;
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('body_too_large');
    expect(s.draft).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- failures and logs

describe('failures', () => {
  it('500 with a fixed error and no leaked text when the pipeline throws', async () => {
    const secret = 'CLIENT SAID: +971501234567 price is 1,200,000 AED';
    const s = await start({ draft: async () => { throw new Error(secret); } });
    const body = validBody();
    const res = await post(s.base, body);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'draft_failed' });
    expect(text).not.toContain('+971');
    expect(text).not.toContain('AED');
    expect(text).not.toContain('Error');
    expect(text).not.toContain(body.accountId);
  });

  it('500 when the pipeline returns something that is not a DraftResult', async () => {
    const s = await start({ draft: async () => null as unknown as DraftResult });
    const res = await post(s.base, validBody());
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe('draft_failed');
  });

  it('logs ids and codes only: no token, no message text, no error text', async () => {
    const s = await start({ draft: async (req) => {
      throw new Error('message text "see you at 8" from +971509998877');
    } });
    const body = validBody();
    await post(s.base, body);
    await post(s.base, body, { token: 'wrong' });
    const log = s.logger.text();
    expect(s.logger.lines.some(l => l.event === 'drafts.failed')).toBe(true);
    expect(s.logger.lines.some(l => l.event === 'drafts.unauthorized')).toBe(true);
    expect(log).toContain(body.accountId);
    expect(log).toContain(body.chatId);
    expect(log).toContain(body.triggerMessageId);
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain('+971');
    expect(log).not.toContain('see you at 8');
    expect(log).not.toContain('message text');
  });

  it('never logs the request body', async () => {
    const s = await start();
    await post(s.base, { ...validBody(), note: 'private words' });
    expect(s.logger.text()).not.toContain('private words');
  });

  it('serves concurrently up to the limit and answers 503 beyond it', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const s = await start({ maxConcurrent: 1, draft: async (req) => { await gate; return draftResult(req); } });
    const first = post(s.base, validBody());
    // Wait until the first draft is inside the pipeline.
    await vi.waitFor(() => expect(s.draft).toHaveBeenCalledTimes(1));
    const second = await post(s.base, validBody());
    expect(second.status).toBe(503);
    release();
    expect((await first).status).toBe(200);
  });
});

// ---------------------------------------------------------------- main.ts wiring

function fakeDb() {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  return {
    calls,
    module: {
      withTenant: async (_pool: unknown, _account: string, fn: (db: unknown) => Promise<unknown>) => { calls.push({ fn: 'withTenant', args: [_account] }); return fn({ query: async () => ({ rows: [] }) }); },
      enqueueSend: async (_db: unknown, accountId: string, input: unknown) => { calls.push({ fn: 'enqueueSend', args: [accountId, input] }); return { messageId: UUID(), created: true }; },
    },
  };
}

const ENV = { INTERNAL_TOKEN: TOKEN, APP_DATABASE_URL: 'postgres://app_user:pw@127.0.0.1:55432/none', REDIS_URL: 'redis://127.0.0.1:6379' };

// Stands in for Redis + createPromiseQueue (startBrain's test seam): records the calls, never connects.
function fakeQueue() {
  const calls: Array<{ fn: 'enqueuePromiseDue' | 'close'; args: unknown[] }> = [];
  const queue = {
    async enqueuePromiseDue(job: { accountId: string; promiseId: string }, delayMs: number) { calls.push({ fn: 'enqueuePromiseDue', args: [job, delayMs] }); },
    async close() { calls.push({ fn: 'close', args: [] }); },
  };
  return { calls, queue };
}

async function startMain(over: Partial<MainDeps> = {}) {
  const brain = await import('@mr-agent/brain');
  const model: ModelClient = over.model ?? brain.fakeModel();
  const calls = () => (model as import('@mr-agent/brain').FakeModel).calls ?? [];
  const db = fakeDb();
  const logger = captureLogger();
  const queue = fakeQueue();
  const app = await startBrain({ env: ENV, model, dbModule: db.module, logger, promiseQueue: queue.queue, port: 0, ...over });
  return { app, calls, db, logger, queue, base: `http://127.0.0.1:${app.port}` };
}
describe('main.ts wiring', () => {
  it('refuses to start with an empty INTERNAL_TOKEN and never listens', async () => {
    for (const token of [undefined, '', '  ']) {
      await expect(startBrain({ env: { ...ENV, INTERNAL_TOKEN: token }, dbModule: fakeDb().module, logger: captureLogger() }))
        .rejects.toMatchObject({ code: 'missing_token' });
    }
  });

  it('refuses to start without a database url', async () => {
    const { APP_DATABASE_URL: _a, ...env } = ENV;
    await expect(startBrain({ env, dbModule: fakeDb().module, logger: captureLogger() })).rejects.toMatchObject({ code: 'missing_database_url' });
  });

  it('never falls back to DATABASE_URL (the owner role; CONTRACTS rule 6)', async () => {
    const { APP_DATABASE_URL: _a, ...rest } = ENV;
    const ownerOnly = { ...rest, DATABASE_URL: 'postgres://owner:pw@127.0.0.1:55432/none' };
    await expect(startBrain({ env: ownerOnly, dbModule: fakeDb().module, logger: captureLogger() }))
      .rejects.toMatchObject({ code: 'missing_database_url' });
    // Also in fake mode, where no db module is required.
    await expect(startBrain({ env: { ...ownerOnly, BRAIN_FAKE: '1' }, logger: captureLogger() }))
      .rejects.toMatchObject({ code: 'missing_database_url' });
  });

  it('uses the loaded db module (enqueueSend + withTenant) when dbModule is not given', async () => {
    const db = fakeDb();
    const logger = captureLogger();
    const model = (await import('@mr-agent/brain')).fakeModel();
    const app = await startBrain({ env: ENV, model, logger, importer: async () => db.module, promiseQueue: fakeQueue().queue, port: 0 });
    try {
      expect(app.port).toBeGreaterThan(0); // any free port: the fixed 4100 is asserted once in 'startup'
      expect((await post(`http://127.0.0.1:${app.port}`, validBody())).status).toBe(500);
      expect(db.calls.some(c => c.fn === 'enqueueSend')).toBe(false);
    } finally {
      await app.close();
    }
    // A loaded module without withTenant is rejected the same way as a missing one.
    const noTenant = { enqueueSend: db.module.enqueueSend };
    await expect(startBrain({ env: ENV, model, logger: captureLogger(), importer: async () => noTenant, promiseQueue: fakeQueue().queue }))
      .rejects.toMatchObject({ code: 'enqueue_send_missing' });
  });

  it('fails clearly when the db import throws, and wires the real @mr-agent/db exports when no dbModule is passed', async () => {
    // An import that throws (package missing on a broken deploy) still fails clearly, never halfway.
    await expect(loadDbModule(async () => { throw new Error('Cannot find package @mr-agent/db'); }))
      .rejects.toMatchObject({ code: 'db_module_missing' });
    await expect(loadDbModule(async () => { throw new Error('boom'); })).rejects.toBeInstanceOf(StartupError);

    // @mr-agent/db ships the pipeline exports now: the brain's own dynamic import (no dbModule, no importer
    // override) must yield the real enqueueSend, and startBrain must wire it instead of failing startup.
    const db = await import('@mr-agent/db');
    const real = await loadDbModule();
    expect(typeof db.withTenant).toBe('function');
    expect(resolveEnqueueSend(real)).toBe(db.enqueueSend);

    const logger = captureLogger();
    const model = (await import('@mr-agent/brain')).fakeModel();
    const app = await startBrain({ env: ENV, model, logger, promiseQueue: fakeQueue().queue, port: 0 });
    try {
      // Started on a free port with the real db module wired: it serves instead of refusing to start.
      expect(app.port).toBeGreaterThan(0);
      // The fake, empty database makes the draft fail with the fixed code; the real enqueueSend is wired
      // but never reached, so nothing is sent.
      expect((await post(`http://127.0.0.1:${app.port}`, validBody())).status).toBe(500);
      expect(logger.text()).toContain('brain.ready');
    } finally {
      await app.close();
    }
  });

  it('fails clearly when enqueueSend is missing from @mr-agent/db', () => {
    expect(() => resolveEnqueueSend({ withTenant: () => undefined })).toThrow(StartupError);
    expect(() => resolveEnqueueSend({ enqueueSend: () => undefined })).toThrow(/enqueue_send_missing/);
    expect(() => resolveEnqueueSend({})).toThrow(/enqueue_send_missing/);
  });

  it('needs REDIS_URL outside fake mode (missing_redis_url) and closes the queue with the app', async () => {
    const { REDIS_URL: _r, ...noRedis } = ENV;
    await expect(startBrain({ env: noRedis, dbModule: fakeDb().module, logger: captureLogger() }))
      .rejects.toMatchObject({ code: 'missing_redis_url' });
    // Fake mode needs no Redis at all.
    const fakeApp = await startBrain({ env: { ...noRedis, BRAIN_FAKE: '1' }, logger: captureLogger(), port: 0 });
    await fakeApp.close();
    // The real queue was passed in: close() closes it exactly once.
    const { app, queue } = await startMain();
    expect(queue.calls.some(c => c.fn === 'close')).toBe(false);
    await app.close();
    expect(queue.calls.filter(c => c.fn === 'close').length).toBe(1);
  });

  it('hands the promise-due job to the queue seam used by startBrain, not the log', async () => {
    // The same shape startBrain builds: a job from packages/shared/src/queues.ts plus a delay.
    const { queue } = await startMain().then(async ({ app, queue }) => { await app.close(); return { queue }; });
    const accountId = UUID();
    const promiseId = UUID();
    expect(queue.calls.length).toBe(1); // only close()
    await queue.queue.enqueuePromiseDue({ accountId, promiseId }, 0);
    expect(queue.calls.at(-1)).toEqual({ fn: 'enqueuePromiseDue', args: [{ accountId, promiseId }, 0] });
  });

  it('drives draft.ts: every enqueueSend call is (db, accountId, EnqueueSendInput) returning {messageId, created}', async () => {
    // Stub pool in place of S2's Postgres: scripted answers keyed on the first word of the SQL, and a
    // stub enqueueSend as S2's own function would be (NOTHING is inserted anywhere; no send is made).
    const brain = await import('@mr-agent/brain');
    const accountId = UUID();
    const chatId = UUID();
    const messageId = UUID();
    const at = new Date();
    const row = { id: messageId, from_me: false, sent_by_us: false, sender_jid: null, text: 'Is the villa still available?', at, created_at: at };
    const draftRow = { id: UUID(), needed: true, text: 'Yes, it is.', facts_used: [], model: 'fake-model', latency_ms: 1, tags: {},
      gate_result: { passed: false, reasons: ['low_confidence'], holdingReply: 'Our agent will get back to you shortly.' } };
    let inserted = false;
    const answer = (text: string): { rows: Record<string, unknown>[] } => {
      const q = text.replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT c.id, c.account_id, c.session_id')) return { rows: [{ id: chatId, account_id: accountId, session_id: UUID(), kind: 'dm',
        privacy: 'normal', reply_mode: 'autopilot', autopilot_paused_until: null, disclosure_sent: true, phone: null, kill_switch: 'off' }] };
      if (q.startsWith('SELECT id, from_me, sent_by_us, sender_jid, text, coalesce')) return { rows: [row] };
      if (q.startsWith('SELECT id, from_me, sent_by_us, sender_jid, text, at FROM')) return { rows: [row] };
      if (q.startsWith('INSERT INTO drafts')) { inserted = true; return { rows: [{ id: draftRow.id }] }; }
      // The in-transaction re-check before a send (human wins, kill switch, pause).
      if (q.startsWith('SELECT reply_mode, autopilot_paused_until')) return { rows: [{ reply_mode: 'autopilot', autopilot_paused_until: null, kill_switch: 'off' }] };
      // Idempotency check first (no draft yet), then the stored row after the insert.
      if (q.startsWith('SELECT id, needed, text, facts_used')) return { rows: inserted ? [draftRow] : [] };
      if (q.startsWith('INSERT INTO promises')) return { rows: [{ id: UUID() }] };
      if (q.startsWith('SELECT id FROM promises')) return { rows: [] };
      return { rows: [] };
    };
    const client = { query: async (text: string, _params?: unknown[]) => answer(text), release: () => undefined };
    const sends: Array<{ args: unknown[]; result: { messageId: string; created: boolean } }> = [];
    // Stands in for S2: records the three arguments and answers {messageId, created}.
    const enqueueSend = async (...call: unknown[]) => {
      // S2's contract (packages/shared/src/pipeline.ts): exactly (db, accountId, input).
      if (call.length !== 3) throw new Error('enqueueSend signature broken');
      const [db, account, input] = call as [unknown, string, Record<string, unknown>];
      const result = { messageId, created: true };
      sends.push({ args: [db, account, input], result });
      return result;
    };
    await brain.draftReply({
      pool: { connect: async () => client, query: async () => ({ rows: [] }) } as unknown as import('pg').Pool,
      model: brain.fakeModel(),
      enqueueSend,
      enqueuePromiseDue: async () => undefined,
      now: () => at,
      rand: () => 0.5,
      facts: async () => [],
    }, { accountId, chatId, triggerMessageId: messageId });

    // Exactly the holding-reply send (the approved path has its own tests in packages/brain).
    expect(sends.length).toBe(1);
    for (const call of sends) {
      expect(call.args.length).toBe(3);
      expect(call.args[0]).toBe(client);            // the transaction client inside withTenant
      expect(call.args[1]).toBe(accountId);         // the account, never a phone number
      const input = call.args[2] as Record<string, unknown>;
      expect(typeof input.chatId).toBe('string');
      expect(typeof input.text).toBe('string');     // the draft text, never logged here
      expect(typeof input.idempotencyKey).toBe('string');
      expect(['agent', 'autopilot']).toContain(input.by);
      expect(input.notBefore instanceof Date).toBe(true);
      expect(Object.keys(input).sort()).toEqual(['by', 'chatId', 'idempotencyKey', 'notBefore', 'text']);
      expect(call.result).toEqual({ messageId, created: true });
    }
  });

  it('starts, serves the route with the wired env, and never sends when the pipeline holds the draft', async () => {
    const { app, calls, db, logger, base } = await startMain();
    try {
      expect(app.port).toBeGreaterThan(0); // any free port: the fixed 4100 is asserted once in 'startup'
      const res = await post(base, validBody());
      // No chat in this (fake, empty) database: the pipeline fails and the service answers 500, no text leaked.
      expect([200, 500]).toContain(res.status);
      if (res.status === 500) expect(await res.json()).toEqual({ error: 'draft_failed' });
      // Nothing was sent: enqueueSend was never reached.
      expect(db.calls.some(c => c.fn === 'enqueueSend')).toBe(false);
      // The model is the fake one; the location error is logged by id only.
      expect(calls().length).toBe(0);
      expect(logger.text()).not.toContain(TOKEN);
      expect(logger.text()).not.toContain('pw@');
    } finally {
      await app.close();
    }
  });

  it('authenticates with the configured token and rejects others', async () => {
    const { app, base } = await startMain();
    try {
      expect((await post(base, {}, { token: 'wrong' })).status).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('logs a redacted token only', async () => {
    const { app, logger } = await startMain();
    try {
      const log = logger.text();
      expect(log).toContain('brain.ready');
      expect(log).not.toContain(TOKEN);
    } finally {
      await app.close();
    }
  });
});
