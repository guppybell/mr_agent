// Contract: apps/wa-session-host/test/fake-mode.test.ts. WA_ENGINE=fake runs the session host on the
// FakeEngine (no phone, no socket) and marks it connected; only in that mode does the internal control
// API (127.0.0.1, INTERNAL_TOKEN) expose POST /dev/inject (a live message) and GET /dev/sent (what the
// engine was asked to send). Every other mode answers 404 for /dev/*.
// Offline: no Baileys socket is opened; startHost() stops after building the host.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { createClient } from 'redis';
import { S3Client } from '@aws-sdk/client-s3';
import { DataKeys, keyWrapperFromEnv } from '@mr-agent/wa-engine';
import type { FakeEngine } from '@mr-agent/wa-engine';
import type { EngineEvent } from '@mr-agent/shared';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { createQuarantineS3 } from '../src/quarantine-s3';
import type { QuarantineS3 } from '../src/quarantine-s3';
import { createControlApi } from '../src/control-api';
import type { ControlApi, ControlHost } from '../src/control-api';
import { buildHost, controlHost, parseEnv, startHost } from '../src/main';
import type { Started } from '../src/main';

const PREFIX = `test-fake-mode-${Date.now()}`;
const TOKEN = `fake-mode-test-token-${PREFIX}`;
const MASTER = 'f'.repeat(64);
const PN = '971505556677@s.whatsapp.net';

const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

const baseEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  APP_DATABASE_URL: 'postgres://app_user:app_user_dev@localhost:55432/x',
  INTERNAL_TOKEN: TOKEN,
  ACCOUNT_ID: '11111111-1111-4111-8111-111111111111',
  SESSION_ID: '22222222-2222-4222-8222-222222222222',
  KMS_MODE: 'local', LOCAL_MASTER_KEY: MASTER,
  ...over,
});

interface Reply { status: number; body: Record<string, unknown>; headers: IncomingHttpHeaders }

/** One control API call against 127.0.0.1 (the only interface it listens on). */
const call = (port: number, method: string, path: string, body?: unknown, token = TOKEN): Promise<Reply> =>
  new Promise<Reply>((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        authorization: `Bearer ${token}`,
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
      },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.end(payload ?? undefined);
  });

/** A control host stub: the dev route tests never touch the session, only health is read. */
const stubHost = (): ControlHost => ({
  start: async () => true,
  stop: async () => {},
  requestPairingCode: async () => '12345678',
  listQuarantineChats: async () => [],
  releaseQuarantine: async () => ({ released: 0, quarantined: 0, chats: [] } as never),
  downloadGroupMedia: async () => null,
  health: async () => ({ state: 'running', privacyDone: true, releasing: false }),
});

let db: TestDb;
let A: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let s3client: S3Client;
let s3: QuarantineS3;

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'Fake');
  redis = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' });
  await redis.connect();
  const creds = s3Creds();
  s3client = new S3Client({
    region: 'us-east-1', endpoint: 'http://localhost:9000', forcePathStyle: true,
    credentials: { accessKeyId: creds.accessKey, secretAccessKey: creds.secretKey },
  });
  s3 = createQuarantineS3({ prefix: PREFIX, client: s3client });
  await s3.store.ensureBucket();
}, 90_000);

afterAll(async () => {
  s3?.close();
  await redis?.quit().catch(() => {});
  await db?.drop();
});

describe('WA_ENGINE selects the engine', () => {
  it("WA_ENGINE=fake parses as 'fake'; anything else (even a typo) stays real Baileys", () => {
    expect(parseEnv(baseEnv({ WA_ENGINE: 'fake' })).engine).toBe('fake');
    expect(parseEnv(baseEnv({ WA_ENGINE: ' FAKE ' })).engine).toBe('fake');
    expect(parseEnv(baseEnv()).engine).toBe('baileys');
    expect(parseEnv(baseEnv({ WA_ENGINE: 'baileys' })).engine).toBe('baileys');
    expect(parseEnv(baseEnv({ WA_ENGINE: 'faky' })).engine).toBe('baileys');
  });

  it('startHost() wires a FakeEngine into the host when WA_ENGINE=fake', async () => {
    const env = { ...parseEnv(baseEnv({ WA_ENGINE: 'fake' })), accountId: A.accountId, sessionId: A.sessionId };
    const started = await startHost(env, { pool: db.app, quarantines3: s3, pipeline: sqlPipeline });
    expect(started.engine).toBeTypeOf('object');
    expect(started.wired?.engine).toBe(started.engine);
    expect(started.wired?.engine.channel).toBe('web');
  });
});

describe('fake mode: the session host comes up connected, the dev routes drive it', () => {
  let started: Started & { engine: FakeEngine };
  let api: ControlApi;
  let port: number;

  beforeAll(async () => {
    const env = {
      ...parseEnv(baseEnv({ WA_ENGINE: 'fake' })), accountId: A.accountId, sessionId: A.sessionId, controlPort: 0,
    };
    // startHost() builds the host (and its FakeEngine) offline; the control API is then built over it.
    started = await startHost(env, { pool: db.app, quarantines3: s3, pipeline: sqlPipeline }) as never;
    const keys = new DataKeys(keyWrapperFromEnv(env.kms));
    const host = buildHost({
      env, pool: db.app, redis, pipeline: sqlPipeline, engine: started.engine,
      quarantines3: s3, keys, wipe: async () => {},
    });
    api = createControlApi({ host: controlHost(host), token: TOKEN, port: 0, dev: started.engine });
    port = await api.listen();
  }, 90_000);

  afterAll(async () => {
    await api?.close();
  });

  it('POST /dev/inject delivers a live message to the FakeEngine, even with no phone', async () => {
    const seen: EngineEvent[] = [];
    const off = started.engine.on(e => seen.push(e));
    try {
      const r = await call(port, 'POST', '/dev/inject', { chatJid: PN, text: 'hello from the fake phone' });
      expect(r.status).toBe(200);
      expect(r.body.ok).toBe(true);
      expect(r.body.injected).toMatchObject({ chatJid: PN, fromMe: false });
      expect(seen).toHaveLength(1);
      const ev = seen[0];
      expect(ev.type).toBe('message');
      if (ev.type !== 'message') throw new Error('unreachable');
      expect(ev.source).toBe('live');
      expect(ev.message.text).toBe('hello from the fake phone');
      expect(ev.message.fromMe).toBe(false);
      expect(ev.message.senderJid).toBe(PN);
    } finally {
      off();
    }
  });

  it('POST /dev/inject honours fromMe and waId; a bad body is refused', async () => {
    const seen: EngineEvent[] = [];
    const off = started.engine.on(e => seen.push(e));
    try {
      const r = await call(port, 'POST', '/dev/inject', { chatJid: PN, text: 'my own', fromMe: true, waId: 'WA-INJ-1' });
      expect(r.status).toBe(200);
      expect(r.body.injected).toMatchObject({ waId: 'WA-INJ-1', fromMe: true });
      const ev = seen[0];
      if (ev.type !== 'message') throw new Error('expected a message event');
      expect(ev.message.waId).toBe('WA-INJ-1');
      expect(ev.message.fromMe).toBe(true);
      expect(ev.message.senderJid).toBeNull();
      // Generated wa ids are unique.
      const a = await call(port, 'POST', '/dev/inject', { chatJid: PN, text: 'one' });
      const b = await call(port, 'POST', '/dev/inject', { chatJid: PN, text: 'two' });
      expect(a.body.injected).not.toEqual(b.body.injected);
      expect((await call(port, 'POST', '/dev/inject', { text: 'no chat' })).status).toBe(400);
      expect((await call(port, 'POST', '/dev/inject', { chatJid: PN })).status).toBe(400);
    } finally {
      off();
    }
  });

  it('GET /dev/sent lists what the FakeEngine was asked to send (wa ids, chat jids, text)', async () => {
    await started.engine.start();
    const sent = await started.engine.sendText(PN, 'reply from the agent');
    const r = await call(port, 'GET', '/dev/sent');
    expect(r.status).toBe(200);
    const list = r.body.sent as { waMessageId: string; chatJid: string; text: string }[];
    expect(Array.isArray(list)).toBe(true);
    expect(list.at(-1)).toEqual({ waMessageId: sent.waMessageId, chatJid: PN, text: 'reply from the agent' });
  });

  it('the dev routes still need the token and the loopback Host', async () => {
    expect((await call(port, 'GET', '/dev/sent', undefined, 'wrong-token-wrong-token')).status).toBe(401);
    expect((await call(port, 'POST', '/dev/inject', { chatJid: PN, text: 'x' }, 'short')).status).toBe(401);
  });
});

describe('dev routes do not exist in any other mode', () => {
  it('without a dev engine every /dev/* path is a plain 404', async () => {
    const api = createControlApi({ host: stubHost(), token: TOKEN, port: 0 });
    const port = await api.listen();
    try {
      const a = await call(port, 'POST', '/dev/inject', { chatJid: PN, text: 'hello' });
      expect(a.status).toBe(404);
      expect(a.body).toEqual({ ok: false, error: 'not_found' });
      const b = await call(port, 'GET', '/dev/sent');
      expect(b.status).toBe(404);
      expect(b.body).toEqual({ ok: false, error: 'not_found' });
    } finally {
      await api.close();
    }
  });

  it('a host started without WA_ENGINE=fake hands the control API no dev engine', async () => {
    // The wiring in start(): only fake mode passes `dev`. A non-fake host must leave it unset.
    const env = { ...parseEnv(baseEnv()), accountId: A.accountId, sessionId: A.sessionId };
    const keys = new DataKeys(keyWrapperFromEnv(env.kms));
    const { FakeEngine: Fake } = await import('@mr-agent/wa-engine');
    const engine = new Fake({ echoSends: false });
    const host = buildHost({ env, pool: db.app, redis, pipeline: sqlPipeline, engine, quarantines3: s3, keys, wipe: async () => {} });
    try {
      expect(env.engine).toBe('baileys');
      const api = createControlApi({ host: controlHost(host), token: TOKEN, port: 0 });
      const port = await api.listen();
      try {
        expect((await call(port, 'GET', '/dev/sent')).status).toBe(404);
        expect((await call(port, 'POST', '/dev/inject', { chatJid: PN, text: 'x' })).status).toBe(404);
        // The ordinary routes are still there.
        expect((await call(port, 'GET', '/health')).status).toBe(200);
      } finally {
        await api.close();
      }
    } finally {
      await host.stop();
    }
  });
});
