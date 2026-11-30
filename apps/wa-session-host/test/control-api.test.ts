// Contract: apps/wa-session-host/test/control-api.test.ts. Plan 4.2 (pairing code), 4.5 (privacy picker chat
// list, release), 4.8 (group media on demand), 8.1 (internal control API, 127.0.0.1 only, INTERNAL_TOKEN).
// Contract docs/sessions/S1-connector.md. The host is an injected interface that SessionHost satisfies.
//
// Rules:
//  - bound to 127.0.0.1 only; every request needs `authorization: Bearer <INTERNAL_TOKEN>` (timingSafeEqual);
//  - an Origin header, or a Host that is not 127.0.0.1 / localhost[:port], is refused;
//  - bodies above BODY_LIMIT are refused; error replies and logs carry ids and generic codes only;
//  - creating an API with a token shorter than MIN_TOKEN_LEN throws.
// Offline: local Postgres 55432 (FakeEngine, the SQL pipeline stand-in, local key wrapper), Redis 6379 and
// S3 :9000 (connected, then closed in afterAll), an injected clock, no timers. This test writes no files.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import { createClient } from 'redis';
import type { PoolClient } from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
import { withTenant } from '@mr-agent/db';
import { FakeEngine, LocalKeyWrapper, DataKeys } from '@mr-agent/wa-engine';
import type { NormalizedMessage } from '@mr-agent/core';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { createQuarantineS3 } from '../src/quarantine-s3';
import type { QuarantineS3 } from '../src/quarantine-s3';
import { SessionHost, SessionQueries } from '../src/session-host';
import { tenantRunner } from '../src/pipeline-port';
import { createControlApi, BODY_LIMIT, MIN_TOKEN_LEN } from '../src/control-api';
import type { ControlApi, ControlHost } from '../src/control-api';

const s3Creds = (): { accessKey: string; secretKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKey: c.accessKey, secretKey: c.secretKey };
};

const PREFIX = `test-control-api-${Date.now()}`;
const TOKEN = `control-token-${PREFIX}`;
const DM = '971505556677@s.whatsapp.net';
const GROUP = '120363077777@g.us';
const MSG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EMPTY: number[] = [];
const clockMs = Date.UTC(2026, 10, 30, 5, 0, 0);

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: string }

/** One request to the bound API; the client keeps no sockets open. */
const call = (port: number, method: string, path: string, o: {
  token?: string | null; origin?: string; host?: string; body?: string;
} = {}): Promise<Reply> => new Promise((resolve, reject) => {
  const headers: Record<string, string | number> = {};
  if (o.token !== null) headers.authorization = `Bearer ${o.token ?? TOKEN}`;
  if (o.origin !== undefined) headers.origin = o.origin;
  if (o.host !== undefined) headers.host = o.host;
  let body = o.body;
  if (body !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(body); }
  const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, res => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => { text += chunk; });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
  });
  req.on('error', reject);
  req.end(body);
});

/**
 * The real SessionHost as the control API's injected interface. The only adaptations are the two reads the
 * class exposes under other names (its state getter, SessionQueries) and the on-demand media call it takes
 * through Inbound.downloadMedia; every action is the host's own method.
 */
function realHost(h: SessionHost): ControlHost {
  return {
    start: () => h.start(),
    stop: () => h.stop(),
    requestPairingCode: phone => h.o.engine.requestPairingCode(phone),
    listQuarantineChats: () => h.quarantine.list(tenantRunner(h.o.pool, h.o.accountId), h.o),
    releaseQuarantine: (priv, aiOff) => h.releaseQuarantine(priv, aiOff),
    downloadGroupMedia: messageId => h.inbound.downloadMedia(messageId),
    health: async () => ({ state: h.state, privacyDone: await SessionQueries.privacyDone(h.o), releasing: h.releasing }),
  };
}

let db: TestDb;
let A: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let keys: DataKeys;
let s3client: S3Client;
let s3: QuarantineS3;

const tx = <T>(fn: (c: PoolClient) => Promise<T>) => withTenant(db.app, A.accountId, fn);

const msg = (n: number, chatJid = DM): NormalizedMessage => ({
  waId: `CA-${n}`, chatJid, isGroup: chatJid.endsWith('@g.us'), fromMe: false, senderJid: chatJid,
  senderAltJid: null, tsSec: 1_700_000_000 + n, pushName: 'Sender', type: 'text',
  text: `secret control text ${n}`, quotedId: null, mentions: [], media: null, viewOnce: false,
  ephemeral: false, targetId: null, expirationSec: null,
});

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'Control');
  // The picker runs before privacy_done: the host holds history and live messages until the release.
  await db.owner.query('UPDATE wa_sessions SET privacy_done = false WHERE id = $1', [A.sessionId]);
  redis = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' });
  await redis.connect();
  const creds = s3Creds();
  s3client = new S3Client({
    region: 'us-east-1', endpoint: 'http://localhost:9000', forcePathStyle: true,
    credentials: { accessKeyId: creds.accessKey, secretAccessKey: creds.secretKey },
  });
  s3 = createQuarantineS3({ prefix: PREFIX, now: () => new Date(clockMs), client: s3client });
  await s3.store.ensureBucket();
  keys = new DataKeys(new LocalKeyWrapper('d'.repeat(64)));
}, 90_000);

afterAll(async () => {
  s3?.close();
  await redis?.quit().catch(() => {});
  await db?.drop();
});

describe('control API (plan 8.1, 4.2) on the real SessionHost', () => {
  it('authenticates, refuses origins and foreign hosts, bounds the body, then pairs, lists, releases and stops', async () => {
    const engine = new FakeEngine({ echoSends: false });
    const host = new SessionHost({
      pool: db.app, accountId: A.accountId, sessionId: A.sessionId, redis, keys,
      pipeline: sqlPipeline, engine, quarantines3: s3, cachePrefix: PREFIX,
      retryDelaysMs: EMPTY, sleep: async () => {}, now: () => clockMs, rand: () => 0.5,
    });
    let api: ControlApi | null = null;
    try {
      // The real host is wrapped as the injected interface (a compile-time proof that it satisfies it).
      const injected: ControlHost = realHost(host);
      api = createControlApi({ host: injected, token: TOKEN, port: 0 });
      expect(api.server.address()).toBeNull();   // nothing is bound before listen()
      const port = await api.listen();

      // --- auth, origin, host, body limit, 404 ---
      expect((await call(port, 'GET', '/health', { token: null })).status).toBe(401);
      expect((await call(port, 'GET', '/health', { token: 'wrong-token-of-some-length' })).status).toBe(401);
      expect((await call(port, 'GET', '/health', { origin: 'http://evil.example' })).status).toBe(403);
      expect((await call(port, 'GET', '/health', { host: 'evil.example' })).status).toBe(403);
      expect((await call(port, 'GET', '/v1/internal/nope')).status).toBe(404);
      const tooBig = await call(port, 'POST', '/v1/internal/privacy/release', { body: 'x'.repeat(BODY_LIMIT + 1) });
      expect(tooBig.status).toBe(413);

      const health = await call(port, 'GET', '/health');
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({ ok: true, state: 'idle', privacyDone: false, releasing: false });
      // The localhost Host form is accepted too (a service on the same machine).
      expect((await call(port, 'GET', '/health', { host: 'localhost' })).status).toBe(200);

      // --- start, then the pairing code: 8 digits, ids and lengths only in the reply ---
      await host.start();
      const pairing = await call(port, 'POST', '/v1/internal/pairing-code', { body: JSON.stringify({ phone: '971 50 555 6677' }) });
      expect(pairing.status).toBe(200);
      expect(JSON.parse(pairing.body)).toEqual({ ok: true, code: '12345678' });
      expect(engine.pairingRequests).toEqual(['971505556677']);

      // --- the privacy picker: two held history messages of one chat, held while privacy_done is false ---
      engine.receive({ waId: 'CA-1', chatJid: DM, text: 'held history text 1' }, 'history');
      engine.receive({ waId: 'CA-2', chatJid: GROUP, text: 'held history text 2' }, 'history');
      let held = 0;
      for (let i = 0; i < 100 && held < 2; i++) {
        await new Promise(r => setTimeout(r, 20));
        held = (await tx(c => c.query<{ n: number }>(
          'SELECT coalesce(sum(msg_count), 0)::int AS n FROM quarantine_batches WHERE session_id = $1', [A.sessionId]))).rows[0].n;
      }
      expect(held).toBe(2);

      const list = await call(port, 'GET', '/v1/internal/privacy/chats');
      expect(list.status).toBe(200);
      const chats = (JSON.parse(list.body) as { chats: { jid: string; name: string | null; kind: string }[] }).chats;
      expect(chats.map(c => c.jid).sort()).toEqual([DM, GROUP].sort());
      expect(list.body).not.toContain('held history text');

      // --- release: the agent's choices (one ai_off); the held messages are filed and the picker closes ---
      const release = await call(port, 'POST', '/v1/internal/privacy/release', {
        body: JSON.stringify({ private: [], aiOff: [DM], unknown: 'ignored' }),
      });
      expect(release.status).toBe(200);
      expect(JSON.parse(release.body)).toMatchObject({ ok: true, result: { failed: 0 } });
      expect(JSON.parse(release.body).result.batches).toBeGreaterThanOrEqual(1);
      const stored = await tx(c => c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM messages WHERE session_id = $1', [A.sessionId]));
      expect(stored.rows[0].n).toBe(2);
      const privacy = await tx(c => c.query<{ privacy: string }>(
        'SELECT privacy FROM chats WHERE session_id = $1 AND jid = $2', [A.sessionId, DM]));
      expect(privacy.rows[0].privacy).toBe('ai_off');
      await redis.del(`${PREFIX}:wa:private:${A.sessionId}`);   // the private list (ai_off counts as private)
      expect((await call(port, 'GET', '/health')).body).toContain('"privacyDone":true');

      // --- group media on demand: a message id only, never a path or a URL ---
      expect((await call(port, 'POST', '/v1/internal/media', { body: JSON.stringify({ messageId: 'not-a-uuid' }) })).status).toBe(400);
      expect((await call(port, 'POST', '/v1/internal/media', { body: '{oops' })).status).toBe(400);
      // A well-formed id of a message this session does not hold: not found, nothing downloaded.
      expect((await call(port, 'POST', '/v1/internal/media', { body: JSON.stringify({ messageId: MSG_ID }) })).status).toBe(404);

      // --- stop: the engine is stopped and the lease given back ---
      const stop = await call(port, 'POST', '/v1/internal/stop');
      expect(stop.status).toBe(200);
      expect(JSON.parse(stop.body).ok).toBe(true);
      expect(engine.stopCount).toBeGreaterThanOrEqual(1);
      expect(await redis.exists(`wa:lock:${A.sessionId}`)).toBe(0);
    } finally {
      await api?.close().catch(() => {});
      await host.stop().catch(() => {});
    }
  });
});

describe('control API contracts without a host', () => {
  it('refuses to start with a short token and never binds a public interface', async () => {
    const stub: ControlHost = {
      start: async () => true,
      stop: async () => {},
      requestPairingCode: async () => '12345678',
      listQuarantineChats: async () => [],
      releaseQuarantine: async () => ({ batches: 0, inserted: 0, skipped: 0, failed: 0 }),
      downloadGroupMedia: async () => null,
      health: async () => ({ state: 'idle', privacyDone: false, releasing: false }),
    };
    expect(() => createControlApi({ host: stub, token: 'short', port: 0 })).toThrow();
    expect(() => createControlApi({ host: stub, token: 'x'.repeat(MIN_TOKEN_LEN - 1), port: 0 })).toThrow();
    const api = createControlApi({ host: stub, token: 'y'.repeat(MIN_TOKEN_LEN), port: 0 });
    const short = 'y'.repeat(MIN_TOKEN_LEN);   // the token both clients below send
    try {
      const port = await api.listen();
      expect(api.server.address()).toMatchObject({ address: '127.0.0.1', port });
      const release = await call(port, 'POST', '/v1/internal/privacy/release', { token: short, body: JSON.stringify({ private: [GROUP] }) });
      expect(release.status).toBe(200);
      expect(JSON.parse(release.body)).toEqual({ ok: true, result: { batches: 0, inserted: 0, skipped: 0, failed: 0 } });
      // A host failure is a generic reply: no error text, paths or ids leak back.
      const failing: ControlHost = { ...stub, health: async () => { throw new Error('password=hunter2 from /secret/path'); } };
      const api2 = createControlApi({ host: failing, token: 'y'.repeat(MIN_TOKEN_LEN), port: 0 });
      try {
        const p2 = await api2.listen();
        const r = await call(p2, 'GET', '/health', { token: short });
        expect(r.status).toBe(500);
        expect(r.body).toBe(JSON.stringify({ ok: false, error: 'internal' }));
      } finally {
        await api2.close();
      }
    } finally {
      await api.close();
    }
    expect(api.port()).toBeNull();
  });
});
