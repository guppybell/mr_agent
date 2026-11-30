// Workers side jobs (plan 8.2 step 7, S2 session brief). Covers, off real Redis (fake queue factory) and
// with a fake brain HTTP server plus a fake push sender:
// - draft: POST {brainUrl}/internal/drafts with x-internal-token and {accountId, chatId, triggerMessageId};
//   429 -> RateLimitedError with retryAfterMs and the processor delays the job without using an attempt;
//   other non-2xx and the 60 s timeout throw;
// - notify: devices read inside withTenant (only userId's if given); payload only {kind, refId}; 404/410
//   delete the device; https/localhost/bare-IP/.local/.internal and expo are skipped; one failure does not
//   stop the others; another tenant's devices are never touched;
// - queues: QUEUES names, JOB_DEFAULTS, deterministic jobIds, enableOfflineQueue:false, uuid validation;
// - replay: listDeadLetters / replayAll through replayDeadLetter (ids and attempts only).
// Nothing here prints message text, phones, endpoints or tokens.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import type { QueryResultRow } from 'pg';
import { JOB_DEFAULTS, QUEUES } from '@mr-agent/shared';
import type { NotifyJob } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import { RateLimitedError, handleDraftJob } from '../src/draft';
import { handleNotifyJob } from '../src/notify';
import type { PushDevice, PushSender } from '../src/notify';
import {
  PRODUCER_CONNECTION, DraftQueue, NotifyQueue, draftRateLimitDelay, jobIds, parseDraftJob, parseNotifyJob,
  processDraftJob, processNotifyJob, redisProducerOptions, startConsumers,
} from '../src/queues';
import { listDeadLetters, replayAll } from '../src/replay';
import { parseReplayArgs, runReplay } from '../src/cli/replay';
import { pushConfig, readEnv, startWorkers } from '../src/main';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';

const INTERNAL_TOKEN = 'tok-test';
// Several test files run in parallel against Postgres 55432: give database setup room (hooks only, never
// a database test body).
const DB_HOOK_TIMEOUT = 120_000;

const a1 = '11111111-1111-4111-8111-111111111111';
const c1 = '22222222-2222-4222-8222-222222222222';
const m1 = '33333333-3333-4333-8333-333333333333';

// ---------------------------------------------------------------- fake brain

interface Seen { path: string; token: string | undefined; body: unknown }
interface Reply { status: number; headers?: Record<string, string>; body?: unknown; hang?: boolean }

let server: Server;
let brainUrl = '';
let seen: Seen[] = [];
let reply: Reply = { status: 200, body: { draftId: m1, needed: true } };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const raw = await readBody(req);
      let body: unknown = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      seen.push({ path: req.url ?? '', token: req.headers['x-internal-token'] as string | undefined, body });
      if (reply.hang) return;                       // never answer: exercises the timeout
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
      res.end(JSON.stringify(reply.body ?? {}));
    })();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  brainUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

describe('handleDraftJob', () => {
  const job = { accountId: a1, chatId: c1, messageId: m1 };

  beforeEach(() => {
    seen = [];
    reply = { status: 200, body: { draftId: m1, needed: true } };
  });

  it('POSTs {brainUrl}/internal/drafts with the token and DraftRequest ids only', async () => {
    const out = await handleDraftJob(job, { brainUrl, internalToken: INTERNAL_TOKEN });
    expect(out.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].path).toBe('/internal/drafts');
    expect(seen[0].token).toBe(INTERNAL_TOKEN);
    expect(seen[0].body).toEqual({ accountId: a1, chatId: c1, triggerMessageId: m1 });
    // ids only: no text field of any kind is sent to the brain
    expect(Object.keys(seen[0].body as object).sort()).toEqual(['accountId', 'chatId', 'triggerMessageId']);
  });

  it('tolerates a trailing slash in brainUrl', async () => {
    await handleDraftJob(job, { brainUrl: `${brainUrl}/`, internalToken: INTERNAL_TOKEN });
    expect(seen[0].path).toBe('/internal/drafts');
  });

  it('429 throws RateLimitedError with retryAfterMs from Retry-After seconds', async () => {
    reply = { status: 429, headers: { 'retry-after': '7' } };
    const err = await handleDraftJob(job, { brainUrl, internalToken: INTERNAL_TOKEN }).catch(e => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfterMs).toBe(7000);
  });

  it('429 without Retry-After still gives a positive default delay', async () => {
    reply = { status: 429 };
    const err = await handleDraftJob(job, { brainUrl, internalToken: INTERNAL_TOKEN }).catch(e => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfterMs).toBeGreaterThan(0);
  });

  it('other non-2xx throws a plain error (not RateLimitedError)', async () => {
    for (const status of [400, 401, 500, 503]) {
      reply = { status };
      const err = await handleDraftJob(job, { brainUrl, internalToken: INTERNAL_TOKEN }).catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(RateLimitedError);
    }
  });

  it('a network failure throws', async () => {
    const err = await handleDraftJob(job, { brainUrl: 'http://127.0.0.1:1', internalToken: INTERNAL_TOKEN }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
  });

  it('gives up after 60 s (timeout) instead of hanging', async () => {
    // The real timer never fires in the test, so the injected fetch receives the 60 s abort signal.
    let signal: AbortSignal | null = null;
    let aborted: Promise<unknown> | null = null;
    const hanging: typeof fetch = (_url, init) => {
      signal = init?.signal ?? null;
      aborted = new Promise((_, reject) => signal?.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'TimeoutError';
        reject(e);
      }));
      return aborted as Promise<Response>;
    };
    const pending = handleDraftJob(job, { brainUrl, internalToken: INTERNAL_TOKEN, fetch: hanging }).catch(e => e);
    await vi.waitFor(() => expect(signal).not.toBeNull());
    expect(aborted).not.toBeNull();
    signal!.dispatchEvent(new Event('abort'));
    const err = await pending;
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RateLimitedError);
    expect((err as Error).message).toBe('brain_timeout');
  });
});

// ---------------------------------------------------------------- fake jobs

interface FakeJob {
  data: unknown;
  attemptsMade: number;
  opts: { attempts?: number };
  token: string;
  moveToDelayed: ReturnType<typeof vi.fn>;
}

function fakeJob(data: unknown, attemptsMade = 0, attempts = JOB_DEFAULTS.attempts): FakeJob {
  return {
    data, attemptsMade, opts: { attempts }, token: 'tok',
    moveToDelayed: vi.fn(async () => undefined),
  };
}

describe('draft job in the processor', () => {
  const job = { accountId: a1, chatId: c1, messageId: m1 };

  it('delays a 429 without failing the job (no attempt used)', async () => {
    reply = { status: 429, headers: { 'retry-after': '2' } };
    const j = fakeJob(job, 1);
    const err = await processDraftJob(j, { brainUrl, internalToken: INTERNAL_TOKEN }).catch(e => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(j.moveToDelayed).toHaveBeenCalledTimes(1);
    const when = j.moveToDelayed.mock.calls[0][0] as number;
    expect(when).toBeGreaterThan(Date.now() + 1000);
    expect(when).toBeLessThanOrEqual(Date.now() + 2000 + 100);
    expect(j.moveToDelayed.mock.calls[0][1]).toBe('tok');
    reply = { status: 200, body: {} };
  });

  it('does not delay other failures; it throws for the normal retry', async () => {
    reply = { status: 500 };
    const j = fakeJob(job);
    await expect(processDraftJob(j, { brainUrl, internalToken: INTERNAL_TOKEN })).rejects.toThrow();
    expect(j.moveToDelayed).not.toHaveBeenCalled();
    reply = { status: 200, body: {} };
  });

  it('on the last attempt a 429 is not delayed forever', () => {
    expect(draftRateLimitDelay(0, 5, 1000)).toBe(1000);
    expect(draftRateLimitDelay(3, 5, 1000)).toBe(1000);
    expect(draftRateLimitDelay(4, 5, 1000)).toBe(0);
  });

  it('rejects job data that is not uuids before calling the brain', async () => {
    seen = [];
    const j = fakeJob({ accountId: 'x', chatId: c1, messageId: m1 });
    await expect(processDraftJob(j, { brainUrl, internalToken: INTERNAL_TOKEN })).rejects.toThrow(/invalid_job_data/);
    expect(seen).toHaveLength(0);
  });
});

describe('job data validation', () => {
  it('parseDraftJob accepts exactly the contract fields', () => {
    expect(parseDraftJob({ accountId: a1, chatId: c1, messageId: m1 })).toEqual({ accountId: a1, chatId: c1, messageId: m1 });
    expect(() => parseDraftJob(null)).toThrow();
    expect(() => parseDraftJob({ accountId: a1, chatId: c1 })).toThrow();
    expect(() => parseDraftJob({ accountId: 'not-a-uuid', chatId: c1, messageId: m1 })).toThrow();
  });
  it('parseNotifyJob requires a uuid accountId and refId, a known kind and an optional uuid userId', () => {
    const ok: NotifyJob = { accountId: a1, kind: 'draft', refId: m1 };
    expect(parseNotifyJob(ok)).toEqual(ok);
    expect(parseNotifyJob({ ...ok, userId: c1 })).toEqual({ ...ok, userId: c1 });
    expect(() => parseNotifyJob({ ...ok, refId: 'nope' })).toThrow();
    expect(() => parseNotifyJob({ ...ok, userId: 'nope' })).toThrow();
    expect(() => parseNotifyJob({ ...ok, kind: 'spam' })).toThrow();
    expect(() => parseNotifyJob({ kind: 'draft', refId: m1 })).toThrow();
  });
});

describe('queues (BullMQ producer without Redis)', () => {
  interface Added { name: string; data: unknown; opts: Record<string, unknown> }
  function capture() {
    const added: Added[] = [];
    const queueNames: string[] = [];
    const opts: unknown[] = [];
    const factory = (name: string, o: unknown) => {
      queueNames.push(name);
      opts.push(o);
      return { add: async (n: string, d: unknown, op: Record<string, unknown>) => { added.push({ name: n, data: d, opts: op }); return {}; }, close: async () => {} };
    };
    return { added, queueNames, opts, factory };
  }

  it('uses the contract queue names and JOB_DEFAULTS with deterministic job ids', async () => {
    const cap = capture();
    const draft = new DraftQueue(cap.factory);
    const notify = new NotifyQueue(cap.factory);
    await draft.add({ accountId: a1, chatId: c1, messageId: m1 });
    await notify.add({ accountId: a1, userId: c1, kind: 'draft', refId: m1 });

    expect(cap.queueNames).toEqual([QUEUES.draft, QUEUES.notify]);
    expect(cap.added[0].name).toBe(QUEUES.draft);
    expect(cap.added[0].opts.jobId).toBe(`draft-${m1}`);
    expect(cap.added[0].opts.attempts).toBe(JOB_DEFAULTS.attempts);
    expect(cap.added[0].opts.backoff).toEqual(JOB_DEFAULTS.backoff);
    expect(cap.added[0].data).toEqual({ accountId: a1, chatId: c1, messageId: m1 });
    expect(cap.added[1].name).toBe(QUEUES.notify);
    expect(cap.added[1].opts.jobId).toBe(`notify-draft-${m1}`);
    expect(jobIds.draft(m1)).toBe(`draft-${m1}`);
  });

  it('refuses to enqueue job data that is not uuids', async () => {
    const cap = capture();
    await expect(new DraftQueue(cap.factory).add({ accountId: 'x', chatId: c1, messageId: m1 })).rejects.toThrow();
    await expect(new NotifyQueue(cap.factory).add({ accountId: a1, kind: 'draft', refId: 'x' })).rejects.toThrow();
    expect(cap.added).toHaveLength(0);
  });

  it('producer connections never buffer (enableOfflineQueue: false)', () => {
    expect(PRODUCER_CONNECTION.enableOfflineQueue).toBe(false);
    const o = redisProducerOptions('redis://localhost:6379') as unknown as { connection: { enableOfflineQueue?: boolean; url?: string } };
    expect(o.connection.enableOfflineQueue).toBe(false);
    expect(o.connection.url).toBe('redis://localhost:6379');
  });
});

// ---------------------------------------------------------------- notify

type SendOutcome = 'sent' | 'gone' | { error: string } | 'throw';

interface DeviceRow {
  userId: string;
  platform: 'web' | 'expo';
  endpoint: string;
  p256dh?: string;
  auth?: string;
}

describe('handleNotifyJob', () => {
  let db: TestDb;
  let tenant: { accountId: string; sessionId: string };
  let userA: string;
  let userB: string;
  let other: { accountId: string; sessionId: string };
  let otherUser: string;

  async function owner(sql: string, params: unknown[]): Promise<void> {
    await db.owner.query(sql, params);
  }
  async function ownerRows<T extends QueryResultRow>(sql: string, params: unknown[]): Promise<T[]> {
    return (await db.owner.query<T>(sql, params)).rows;
  }
  async function addDevice(accountId: string, d: DeviceRow): Promise<string> {
    const r = await ownerRows<{ id: string }>(
      `INSERT INTO push_devices (account_id, user_id, platform, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [accountId, d.userId, d.platform, d.endpoint, d.p256dh ?? null, d.auth ?? null]);
    return r[0].id;
  }
  async function devices(accountId: string): Promise<string[]> {
    return ownerRows<{ endpoint: string }>('SELECT endpoint FROM push_devices WHERE account_id = $1 ORDER BY endpoint', [accountId])
      .then(rows => rows.map(r => r.endpoint));
  }
  beforeEach(async () => {
    await db.owner.query('TRUNCATE push_devices');
  });

  beforeAll(async () => {
    db = await createTestDb();
    tenant = await seedAccount(db, 'Agent');
    other = await seedAccount(db, 'Other');
    const mk = async (accountId: string) => ownerRows<{ id: string }>(
      'INSERT INTO users (account_id, email) VALUES ($1, $2) RETURNING id',
      [accountId, `${accountId.slice(0, 8)}-${Math.random().toString(16).slice(2)}@example.com`]);
    userA = (await mk(tenant.accountId))[0].id;
    userB = (await mk(tenant.accountId))[0].id;
    otherUser = (await mk(other.accountId))[0].id;
  }, DB_HOOK_TIMEOUT);

  afterAll(async () => {
    if (db) await db.drop();
  }, DB_HOOK_TIMEOUT);

  interface Sent { device: PushDevice; payload: { kind: string; refId: string } }
  function fakeSender(results: Map<string, SendOutcome>) {
    const sent: Sent[] = [];
    const send: PushSender = async (device, payload) => {
      sent.push({ device, payload });
      const r = results.get(device.endpoint) ?? 'sent';
      if (r === 'throw') throw new Error('boom');
      return r;
    };
    return { sent, send };
  }

  it('sends {kind, refId} only, to https public endpoints of the account', async () => {
    const e1 = 'https://push.example.com/send/one';
    const e2 = 'https://fcm.googleapis.com/send/two';
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: e1, p256dh: 'k', auth: 'a' });
    await addDevice(tenant.accountId, { userId: userB, platform: 'web', endpoint: e2, p256dh: 'k', auth: 'a' });
    const s = fakeSender(new Map());
    const job: NotifyJob = { accountId: tenant.accountId, kind: 'draft', refId: m1 };
    const out = await handleNotifyJob(job, { pool: db.app, send: s.send });
    expect(out).toMatchObject({ devices: 2, sent: 2, gone: 0, failed: 0, skipped: 0 });
    expect(s.sent.map(x => x.device.endpoint).sort()).toEqual([e1, e2].sort());
    for (const x of s.sent) {
      expect(x.payload).toEqual({ kind: 'draft', refId: m1 });
      expect(Object.keys(x.payload).sort()).toEqual(['kind', 'refId']);
      expect(x.device.p256dh).toBe('k');
    }
  });

  it("with a userId sends only that user's devices", async () => {
    const e1 = 'https://push.example.com/send/userA';
    const e2 = 'https://push.example.com/send/userB';
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: e1, p256dh: 'k', auth: 'a' });
    await addDevice(tenant.accountId, { userId: userB, platform: 'web', endpoint: e2, p256dh: 'k', auth: 'a' });
    const s = fakeSender(new Map());
    const out = await handleNotifyJob({ accountId: tenant.accountId, userId: userA, kind: 'held', refId: c1 }, { pool: db.app, send: s.send });
    expect(out.devices).toBe(1);
    expect(s.sent.map(x => x.device.endpoint)).toEqual([e1]);
  });

  it('deletes a device on 404 or 410 and keeps the rest', async () => {
    const gone404 = 'https://push.example.com/send/gone404';
    const gone410 = 'https://push.example.com/send/gone410';
    const alive = 'https://push.example.com/send/alive';
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: gone404, p256dh: 'k', auth: 'a' });
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: gone410, p256dh: 'k', auth: 'a' });
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: alive, p256dh: 'k', auth: 'a' });
    const s = fakeSender(new Map([[gone404, 'gone'], [gone410, 'gone']]));
    const out = await handleNotifyJob({ accountId: tenant.accountId, userId: userA, kind: 'draft', refId: m1 }, { pool: db.app, send: s.send });
    expect(out).toMatchObject({ devices: 3, sent: 1, gone: 2 });
    expect(await devices(tenant.accountId)).toEqual([alive]);
  });

  it('skips non-https, localhost, bare IPs, .local, .internal and expo devices without calling the sender', async () => {
    const bad = [
      'http://push.example.com/send/plain', 'https://localhost/send', 'https://127.0.0.1/send',
      'https://159.203.10.1/send', 'https://[::1]/send', 'https://printer.local/send', 'https://svc.internal/send',
      'not a url',
    ];
    for (const endpoint of bad) {
      await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint, p256dh: 'k', auth: 'a' });
    }
    const expo = await addDevice(tenant.accountId, { userId: userA, platform: 'expo', endpoint: 'ExponentPushToken[abcDEF123]' });
    const good = 'https://push.example.com/send/good';
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: good, p256dh: 'k', auth: 'a' });
    const s = fakeSender(new Map());
    const out = await handleNotifyJob({ accountId: tenant.accountId, userId: userA, kind: 'draft', refId: m1 }, { pool: db.app, send: s.send });
    expect(out.devices).toBe(bad.length + 2);
    expect(out.skipped).toBe(bad.length + 1);
    expect(out.sent).toBe(1);
    expect(s.sent.map(x => x.device.endpoint)).toEqual([good]);
    // a skipped device is not deleted: it may become valid later (expo app, fixed endpoint)
    const rows = await ownerRows<{ id: string }>('SELECT id FROM push_devices WHERE id = $1', [expo]);
    expect(rows).toHaveLength(1);
  });

  it('one failing device does not stop the others', async () => {
    const bad = 'https://push.example.com/send/fails';
    const throws = 'https://push.example.com/send/throws';
    const good = 'https://push.example.com/send/good';
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: bad, p256dh: 'k', auth: 'a' });
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: throws, p256dh: 'k', auth: 'a' });
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: good, p256dh: 'k', auth: 'a' });
    const s = fakeSender(new Map<string, SendOutcome>([[bad, { error: 'status_500' }], [throws, 'throw']]));
    const out = await handleNotifyJob({ accountId: tenant.accountId, userId: userA, kind: 'draft', refId: m1 }, { pool: db.app, send: s.send });
    expect(out).toMatchObject({ devices: 3, sent: 1, failed: 2, gone: 0 });
    expect(s.sent).toHaveLength(3);
    expect(await devices(tenant.accountId)).toHaveLength(3);
  });

  it("never touches another tenant's devices", async () => {
    await addDevice(tenant.accountId, { userId: userA, platform: 'web', endpoint: 'https://push.example.com/send/ours', p256dh: 'k', auth: 'a' });
    await addDevice(other.accountId, { userId: otherUser, platform: 'web', endpoint: 'https://push.example.com/send/theirs', p256dh: 'k', auth: 'a' });
    const s = fakeSender(new Map([['https://push.example.com/send/theirs', 'gone']]));
    await handleNotifyJob({ accountId: tenant.accountId, kind: 'draft', refId: m1 }, { pool: db.app, send: s.send });
    expect(s.sent.map(x => x.device.endpoint)).toEqual(['https://push.example.com/send/ours']);
    expect(await devices(other.accountId)).toEqual(['https://push.example.com/send/theirs']);
    // RLS: another tenant's rows are invisible inside withTenant, too
    const leaked = await withTenant(db.app, other.accountId, c =>
      c.query('SELECT 1 FROM push_devices WHERE endpoint = $1', ['https://push.example.com/send/ours']));
    expect(leaked.rowCount).toBe(0);
  });

  it('a job with no devices is a no-op', async () => {
    const s = fakeSender(new Map());
    const out = await handleNotifyJob({ accountId: other.accountId, kind: 'relink', refId: m1 }, { pool: db.app, send: s.send });
    expect(out).toEqual({ devices: 0, sent: 0, gone: 0, failed: 0, skipped: 0 });
    expect(s.sent).toHaveLength(0);
  });

  it('the notify processor validates job data first', async () => {
    const s = fakeSender(new Map());
    await expect(processNotifyJob(fakeJob({ accountId: 'x', kind: 'draft', refId: m1 }), { pool: db.app, send: s.send }))
      .rejects.toThrow(/invalid_job_data/);
    expect(s.sent).toHaveLength(0);
  });

  void owner;
});

// ---------------------------------------------------------------- replay + database side

describe('dead-letter replay', () => {
  let db: TestDb;
  let tenant: { accountId: string; sessionId: string };
  let other: { accountId: string; sessionId: string };

  async function ownerRows<T extends QueryResultRow>(sql: string, params: unknown[]): Promise<T[]> {
    return (await db.owner.query<T>(sql, params)).rows;
  }

  /** One stored message with an inbox_work row, as ingest would leave it. */
  async function message(accountId: string, sessionId: string): Promise<{ chatId: string; messageId: string }> {
    const jid = `9715${Math.floor(Math.random() * 1e8)}@s.whatsapp.net`;
    const chat = (await ownerRows<{ id: string }>(
      'INSERT INTO chats (account_id, session_id, jid, kind) VALUES ($1, $2, $3, $4) RETURNING id',
      [accountId, sessionId, jid, 'dm']))[0].id;
    const messageId = crypto.randomUUID();
    await db.owner.query(
      `INSERT INTO messages (id, account_id, session_id, chat_id, wa_message_id, seq, sender_jid, from_me,
                             sent_by_us, source, type, text, status, wa_ts)
       VALUES ($1, $2, $3, $4, $5, 1, $6, false, false, 'live', 'text', 'hello', 'received', now())`,
      [messageId, accountId, sessionId, chat, `wamid-${messageId}`, jid]);
    await db.owner.query(
      `INSERT INTO inbox_work (message_id, account_id, chat_id, seq, status) VALUES ($1, $2, $3, 1, 'pending')`,
      [messageId, accountId, chat]);
    return { chatId: chat, messageId };
  }

  /** The first four attempts fail; the fifth dead-letters the row (plan 8.2 retries). */
  async function deadLetter(accountId: string, sessionId: string): Promise<string> {
    const { messageId } = await message(accountId, sessionId);
    for (let i = 0; i < 5; i += 1) {
      await withTenant(db.app, accountId, c => failWork(c, messageId, 'boom'));
    }
    return messageId;
  }

  beforeEach(async () => {
    await db.owner.query('TRUNCATE inbox_work, inbox_dead_letters');
  });

  beforeAll(async () => {
    db = await createTestDb();
    tenant = await seedAccount(db, 'Agent');
    other = await seedAccount(db, 'Other');
  }, DB_HOOK_TIMEOUT);

  afterAll(async () => {
    if (db) await db.drop();
  }, DB_HOOK_TIMEOUT);

  it('lists dead letters of the tenant only, with ids and attempts', async () => {
    const mine = await deadLetter(tenant.accountId, tenant.sessionId);
    const theirs = await deadLetter(other.accountId, other.sessionId);
    const list = await listDeadLetters(db.app, tenant.accountId);
    expect(list.map(r => r.messageId)).toEqual([mine]);
    expect(list[0].attempts).toBe(5);
    expect(Object.keys(list[0]).sort()).toEqual(['attempts', 'chatId', 'deadAt', 'messageId']);
    expect((await listDeadLetters(db.app, other.accountId)).map(r => r.messageId)).toEqual([theirs]);
  });

  it('replayAll puts every dead letter back with a fresh attempt count', async () => {
    const one = await deadLetter(tenant.accountId, tenant.sessionId);
    const two = await deadLetter(tenant.accountId, tenant.sessionId);
    const out = await replayAll(db.app, tenant.accountId);
    expect(out.listed).toBe(2);
    expect(out.replayed.sort()).toEqual([one, two].sort());
    expect(out.skipped).toEqual([]);
    expect(await listDeadLetters(db.app, tenant.accountId)).toEqual([]);
    const rows = await ownerRows<{ message_id: string; attempts: number; status: string; seq: number }>(
      'SELECT message_id, attempts, status, seq FROM inbox_work WHERE message_id = ANY($1::uuid[]) ORDER BY seq',
      [[one, two]]);
    expect(rows.map(r => r.message_id)).toEqual([one, two]);
    expect(rows.every(r => r.attempts === 0 && r.status === 'pending')).toBe(true);
    expect(rows.map(r => Number(r.seq))).toEqual([1, 1]);   // original per-chat seq is kept
  });

  it('replayAll(pool, accountId, messageId) replays exactly one message', async () => {
    const keep = await deadLetter(tenant.accountId, tenant.sessionId);
    const pick = await deadLetter(tenant.accountId, tenant.sessionId);
    const out = await replayAll(db.app, tenant.accountId, pick);
    expect(out.replayed).toEqual([pick]);
    expect((await listDeadLetters(db.app, tenant.accountId)).map(r => r.messageId)).toEqual([keep]);
  });

  it('another tenant cannot replay or see our dead letters', async () => {
    const mine = await deadLetter(tenant.accountId, tenant.sessionId);
    const out = await replayAll(db.app, other.accountId, mine);
    expect(out).toEqual({ listed: 0, replayed: [], skipped: [] });
    expect((await listDeadLetters(db.app, tenant.accountId)).map(r => r.messageId)).toEqual([mine]);
  });

  it('a non-uuid account id is refused (withTenant rule)', async () => {
    await expect(listDeadLetters(db.app, 'not-a-uuid')).rejects.toThrow();
  });
});

describe('replay CLI', () => {
  it('parses --account [--message] [--list] and rejects bad ids', () => {
    expect(parseReplayArgs(['--account', a1])).toEqual({ account: a1, list: false });
    expect(parseReplayArgs(['--account', a1, '--message', m1, '--list'])).toEqual({ account: a1, message: m1, list: true });
    expect(() => parseReplayArgs([])).toThrow(/usage/);
    expect(() => parseReplayArgs(['--account', 'nope'])).toThrow(/uuid/);
    expect(() => parseReplayArgs(['--account', a1, '--message', 'nope'])).toThrow(/uuid/);
  });

  it('needs APP_DATABASE_URL', async () => {
    await expect(runReplay(['--account', a1, '--list'], {})).rejects.toThrow(/APP_DATABASE_URL/);
  });
});

describe('main: env, push config, wiring', () => {
  const base = {
    APP_DATABASE_URL: 'postgres://app_user@localhost:55432/x', REDIS_URL: 'redis://localhost:6379',
    BRAIN_URL: 'http://localhost:4100', INTERNAL_TOKEN: INTERNAL_TOKEN,
  };

  it('readEnv requires the connection values and keeps optional VAPID', () => {
    const env = readEnv({ ...base, DIRECT_DATABASE_URL: 'postgres://app_user@localhost:55432/x' });
    expect(env.APP_DATABASE_URL).toBe(base.APP_DATABASE_URL);
    expect(env.DIRECT_DATABASE_URL).toBe('postgres://app_user@localhost:55432/x');
    expect(env.VAPID_PUBLIC_KEY).toBeUndefined();
    for (const missing of ['APP_DATABASE_URL', 'REDIS_URL', 'BRAIN_URL', 'INTERNAL_TOKEN'] as const) {
      const e: Record<string, string | undefined> = { ...base };
      delete e[missing];
      expect(() => readEnv(e)).toThrow(new RegExp(missing));
    }
  });

  it('web push is disabled without all VAPID values', () => {
    expect(pushConfig({})).toBeNull();
    expect(pushConfig({ VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 's' })).toBeNull();
    expect(pushConfig({ VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 's', VAPID_SUBJECT: 'mailto:a@example.com' }))
      .toEqual({ publicKey: 'p', privateKey: 's', subject: 'mailto:a@example.com' });
  });

  it('startConsumers builds the draft and notify workers with the job defaults (no Redis needed)', async () => {
    const rig = vi.spyOn(BullWorker.prototype, 'close').mockResolvedValue(undefined);
    try {
      const workers = startConsumers({
        pool: null as unknown as pg.Pool, brainUrl: 'http://127.0.0.1:1', internalToken: INTERNAL_TOKEN,
        send: async () => 'sent', connection: { host: '127.0.0.1', port: 1, lazyConnect: true, maxRetriesPerRequest: 1 },
      });
      expect(workers).toHaveLength(2);
      expect(workers.map(w => w.name)).toEqual([QUEUES.draft, QUEUES.notify]);
      for (const w of workers) {
        expect((w.opts as { attempts?: number }).attempts).toBe(JOB_DEFAULTS.attempts);
        expect((w.opts as { backoff?: unknown }).backoff).toEqual(JOB_DEFAULTS.backoff);
        await w.close();
      }
      expect(rig).toHaveBeenCalledTimes(2);
    } finally {
      rig.mockRestore();
    }
  });

  it('startWorkers builds its pool and queues, then closes both workers on shutdown', async () => {
    let closed = 0;
    const rig = vi.spyOn(BullWorker.prototype, 'close').mockImplementation(async () => { closed += 1; });
    const queueRig = vi.spyOn(BullQueue.prototype, 'close').mockResolvedValue(undefined);
    try {
      const running = await startWorkers(base);
      await running.close();
      await running.close();                         // idempotent: a second signal closes nothing twice
      expect(closed).toBe(2);
      expect(queueRig).toHaveBeenCalledTimes(2);
    } finally {
      rig.mockRestore();
      queueRig.mockRestore();
    }
  });
});

// Imported last so the mocks above only apply inside their own tests.
import { Queue as BullQueue, Worker as BullWorker } from 'bullmq';
import { failWork } from '../../../packages/db/src/inbox';
