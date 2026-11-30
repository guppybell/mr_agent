// Contract: apps/wa-session-host/test/main.test.ts. Plan 8.1 (one host per session, started by the
// supervisor), 4.14 (egress proxy per session, fail closed), 4.4 (login store through the key wrapper).
// The entrypoint is parsed and wired here, never started: no Baileys socket is ever opened.
// Offline: local Postgres 55432, Redis 6379, S3 :9000 (unique prefix, bucket created if missing); injected
// clock, no timers of our own; every client is closed in afterAll. This test writes no files.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import { S3Client } from '@aws-sdk/client-s3';
import { DataKeys, FakeEngine, LocalKeyWrapper, keyWrapperFromEnv, seal, usePgAuthState } from '@mr-agent/wa-engine';
import { PORTS } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { createQuarantineS3 } from '../src/quarantine-s3';
import type { QuarantineS3 } from '../src/quarantine-s3';
import { parseEnv, resolveEgress, loadEgress, buildHost, controlHost, rawMessageReader, startHost } from '../src/main';

const PREFIX = `test-main-${Date.now()}`;
const TOKEN = `main-test-token-${PREFIX}`;
const MASTER = 'e'.repeat(64);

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

let db: TestDb;
let A: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let s3client: S3Client;
let s3: QuarantineS3;

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'Main');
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

describe('env parsing (plan 8.1)', () => {
  it('reads the shared ENV names plus SESSION_ID, ACCOUNT_ID and CONTROL_PORT', () => {
    const e = parseEnv(baseEnv());
    expect(e).toMatchObject({
      databaseUrl: 'postgres://app_user:app_user_dev@localhost:55432/x', token: TOKEN,
      accountId: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222',
      controlPort: PORTS.sessionHostBase,
    });
    // Local defaults from ENV and an explicit port and Redis URL.
    expect(parseEnv(baseEnv({ REDIS_URL: undefined, CONTROL_PORT: '0' })).redisUrl).toBe('redis://localhost:6379');
    expect(parseEnv(baseEnv({ CONTROL_PORT: '0' })).controlPort).toBe(0);
    // DATABASE_URL is only a fallback for the app connection.
    expect(parseEnv(baseEnv({ APP_DATABASE_URL: undefined, DATABASE_URL: 'postgres://db' })).databaseUrl).toBe('postgres://db');
  });

  it('refuses a missing database, a non-uuid id, a blank token and a bad port', () => {
    expect(() => parseEnv(baseEnv({ APP_DATABASE_URL: undefined }))).toThrow(/APP_DATABASE_URL/);
    expect(() => parseEnv(baseEnv({ SESSION_ID: 'nope' }))).toThrow(/SESSION_ID/);
    expect(() => parseEnv(baseEnv({ ACCOUNT_ID: undefined }))).toThrow(/ACCOUNT_ID/);
    expect(() => parseEnv(baseEnv({ INTERNAL_TOKEN: '' }))).toThrow(/INTERNAL_TOKEN/);
    expect(() => parseEnv(baseEnv({ CONTROL_PORT: '70000' }))).toThrow(/CONTROL_PORT/);
    expect(() => parseEnv(baseEnv({ CONTROL_PORT: 'abc' }))).toThrow(/CONTROL_PORT/);
  });

  it('builds the key wrapper from the same env and refuses local mode in production', () => {
    expect(keyWrapperFromEnv(baseEnv()).mode).toBe('local');
    expect(() => keyWrapperFromEnv(baseEnv({ NODE_ENV: 'production' }))).toThrow(/production/);
    expect(() => keyWrapperFromEnv(baseEnv({ LOCAL_MASTER_KEY: 'short' }))).toThrow(/LOCAL_MASTER_KEY/);
  });
});

describe('egress proxy from session_egress (plan 4.14, fail closed)', () => {
  it('no row means no proxy (dev only)', () => {
    expect(resolveEgress(null)).toEqual({ proxyUrl: null, blocked: false, secretRef: null });
  });

  it('a row without credentials blocks the session instead of a direct connection', () => {
    const row = { proxy_type: 'socks5', host: '10.0.0.5', port: 1080, secret_ref: 'PROXY_SECRET_REF_A' };
    const env: NodeJS.ProcessEnv = {};
    expect(resolveEgress(row, env)).toEqual({ proxyUrl: null, blocked: true, secretRef: 'PROXY_SECRET_REF_A' });
    expect(resolveEgress(row, { PROXY_SECRET_REF_A: 'no-colon' }).blocked).toBe(true);
    const ok = resolveEgress(row, { PROXY_SECRET_REF_A: 'u: p@ss' });
    expect(ok.blocked).toBe(false);
    expect(ok.proxyUrl).toBe('socks5://u:%20p%40ss@10.0.0.5:1080');
    // A row without a secret reference is used as is (an IP-pinned proxy with no auth).
    expect(resolveEgress({ ...row, secret_ref: null }).proxyUrl).toBe('socks5://10.0.0.5:1080');
  });

  it('reads this session\'s row through withTenant (RLS) and falls back to no proxy', async () => {
    expect(await loadEgress({ pool: db.app, accountId: A.accountId, sessionId: A.sessionId }, {})).toEqual(
      { proxyUrl: null, blocked: false, secretRef: null });
    const c = await db.owner.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.account_id', $1, true)", [A.accountId]);
      await c.query(
        `INSERT INTO session_egress (session_id, account_id, proxy_type, host, port) VALUES ($1, $2, 'http', 'proxy.internal', 8080)`,
        [A.sessionId, A.accountId]);
      await c.query('COMMIT');
    } finally { c.release(); }
    expect(await loadEgress({ pool: db.app, accountId: A.accountId, sessionId: A.sessionId }, {})).toEqual(
      { proxyUrl: 'http://proxy.internal:8080', blocked: false, secretRef: null });
    // Another tenant sees nothing of this row (forced RLS).
    const other = await seedAccount(db, 'Other');
    expect((await loadEgress({ pool: db.app, accountId: other.accountId, sessionId: other.sessionId }, {})).proxyUrl).toBeNull();
  });
});

describe('wiring (no socket, no real WhatsApp)', () => {
  it('builds a SessionHost and the control API view over FakeEngine', async () => {
    const env = { ...parseEnv(baseEnv()), accountId: A.accountId, sessionId: A.sessionId };
    const engine = new FakeEngine({ echoSends: false });
    const keys = new DataKeys(new LocalKeyWrapper(MASTER));
    const host = buildHost({ env, pool: db.app, redis, pipeline: sqlPipeline, engine, quarantines3: s3, keys, wipe: async () => {} });
    try {
      expect(host.state).toBe('idle');
      const view = controlHost(host);
      // health is read-only (a tenant read of privacy_done, true for the seeded session).
      expect(await view.health()).toEqual({ state: 'idle', privacyDone: true, releasing: false });
      // The pairing request is the engine's; FakeEngine answers without any network.
      const code = await view.requestPairingCode('971505556677');
      expect(code).toMatch(/^\d{8}$/);
      expect(engine.pairingRequests).toEqual(['971505556677']);
    } finally {
      await host.stop();   // no lease held, no timers started: returns at once
    }
  });

  it('getMessage reads stored raw copies through Inbound and never throws on a miss', async () => {
    const env = { ...parseEnv(baseEnv()), accountId: A.accountId, sessionId: A.sessionId };
    const keys = new DataKeys(new LocalKeyWrapper(MASTER));
    const engine = new FakeEngine({ echoSends: false });
    const host = buildHost({ env, pool: db.app, redis, pipeline: sqlPipeline, engine, quarantines3: s3, keys, wipe: async () => {} });
    try {
      const read = rawMessageReader(host.inbound);
      expect(await read({ remoteJid: 'x@s.whatsapp.net', id: 'NOT-STORED', fromMe: false })).toBeUndefined();
      expect(await read({ remoteJid: 'x@s.whatsapp.net', id: undefined, fromMe: false })).toBeUndefined();
      // A read that fails (here: no such tenant session at all) is the same as a miss, never a throw.
      const broken = rawMessageReader({ getMessage: async () => { throw new Error('db down'); } });
      expect(await broken({ id: 'ANY', fromMe: false })).toBeUndefined();
    } finally {
      await host.stop();
    }
  });

  it('start() wires the 401 wipe: login keys are deleted and the cached data key is forgotten (4.11)', async () => {
    const S = await seedAccount(db, 'Wipe');
    const env = { ...parseEnv(baseEnv()), accountId: S.accountId, sessionId: S.sessionId, controlPort: 0 };
    const ctx = { accountId: S.accountId, sessionId: S.sessionId };
    const keys = new DataKeys(new LocalKeyWrapper(MASTER));
    const auth = await usePgAuthState({ pool: db.app, ...ctx, keys });
    await auth.saveCreds();
    const dek = await withTenant(db.app, S.accountId, dbc => keys.current(dbc, ctx));
    await withTenant(db.app, S.accountId, dbc => dbc.query(
      `INSERT INTO wa_signal_keys (session_id, type, key_id, account_id, ciphertext, dek_version)
       VALUES ($1, 'pre-key', $2, $3, $4, $5)`,
      [S.sessionId, String(randomUUID()), S.accountId, seal(dek.dek, Buffer.from('x'), Buffer.from('signal')), dek.version]));
    const stored = async (): Promise<[number, number]> => withTenant(db.app, S.accountId, async dbc => {
      const c = await dbc.query<{ n: number }>('SELECT count(*)::int n FROM wa_auth_creds WHERE session_id = $1', [S.sessionId]);
      const k = await dbc.query<{ n: number }>('SELECT count(*)::int n FROM wa_signal_keys WHERE session_id = $1', [S.sessionId]);
      return [c.rows[0].n, k.rows[0].n];
    });
    expect(await stored()).toEqual([1, 1]);
    // The entrypoint's own start(): the host it builds must carry a wipe, or the keys stay stored (the bug).
    const started = await startHost(env, { pool: db.app, quarantines3: s3, pipeline: sqlPipeline });
    expect(started.wired?.wipe).toBeTypeOf('function');
    await started.wired?.wipe?.();
    expect(await stored()).toEqual([0, 0]);
    // The forgotten key: the same version is re-read from tenant_keys (RLS) instead of the cache.
    expect(await withTenant(db.app, S.accountId, dbc => keys.get(dbc, ctx, dek.version))).toEqual(dek.dek);
  });
});
