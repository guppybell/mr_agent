// Entrypoint of ONE session host process (plan 8.1: one session per process).
//
// Env: APP_DATABASE_URL (app_user, RLS; DATABASE_URL only as fallback), REDIS_URL, S3_ENDPOINT, S3_* keys,
// KMS_MODE / LOCAL_MASTER_KEY / KMS_*, INTERNAL_TOKEN, plus SESSION_ID, ACCOUNT_ID and CONTROL_PORT
// (defaults to PORTS.sessionHostBase). The supervisor starts one process per session and talks to it on
// 127.0.0.1 only (plan 4.14: the egress proxy comes from session_egress and fails closed).
//
// Wiring only: the rules live in SessionHost and the pieces it owns. main() runs only when this file is
// executed directly, so tests can import parseEnv/resolveEgress/buildHost/controlHost without a socket.
// Logs carry ids, states and counts only, never message text, phone numbers, tokens or keys.
import { createClient } from 'redis';
import pg from 'pg';
import type { Pool } from 'pg';
import { pathToFileURL } from 'node:url';
import type { BaileysEngineOptions } from '@mr-agent/wa-engine';
import type { RedisClient } from './private-list';
import { PORTS } from '@mr-agent/shared';
import type { ChannelAdapter } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import {
  BaileysEngine, DataKeys, FakeEngine, GroupMetadataCache, RedisCacheStore, keyWrapperFromEnv, usePgAuthState,
} from '@mr-agent/wa-engine';
import type { PgAuthState } from '@mr-agent/wa-engine';
import { SessionHost, SessionQueries } from './session-host';
import type { SessionHostOptions } from './session-host';
import { createControlApi } from './control-api';
import type { ControlApi, ControlHost } from './control-api';
import { createQuarantineS3 } from './quarantine-s3';
import type { QuarantineS3 } from './quarantine-s3';
import { loadDbPipeline, tenantRunner } from './pipeline-port';
import type { PipelineFns } from './pipeline-port';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// pnpm's pre-release redis client types differ across workspace copies; the seams are checked at runtime.
const byType = <T>(v: unknown): T => v as T;
const DEFAULT_REDIS = 'redis://localhost:6379';

export interface HostEnv {
  databaseUrl: string;
  redisUrl: string;
  /** INTERNAL_TOKEN of the control API; refuses to start when blank (control-api checks the length). */
  token: string;
  accountId: string;
  sessionId: string;
  controlPort: number;
  /** Passed through untouched: keyWrapperFromEnv owns the KMS_MODE / LOCAL_MASTER_KEY / KMS_KEY_ID checks. */
  kms: NodeJS.ProcessEnv;
  /** 'fake' (dev, WA_ENGINE=fake) runs the host on FakeEngine with no phone; anything else is real Baileys. */
  engine: 'fake' | 'baileys';
}

/** Reads and validates the host's env; errors name the variable only, never a value. */
export function parseEnv(env: NodeJS.ProcessEnv = process.env): HostEnv {
  const databaseUrl = env.APP_DATABASE_URL ?? env.DATABASE_URL;
  if (!databaseUrl) throw new Error('APP_DATABASE_URL is required (app_user, RLS applies)');
  const accountId = env.ACCOUNT_ID ?? '';
  const sessionId = env.SESSION_ID ?? '';
  if (!UUID.test(accountId)) throw new Error('ACCOUNT_ID must be a uuid');
  if (!UUID.test(sessionId)) throw new Error('SESSION_ID must be a uuid');
  if (!env.INTERNAL_TOKEN) throw new Error('INTERNAL_TOKEN is required for the control API');
  const controlPort = Number(env.CONTROL_PORT ?? PORTS.sessionHostBase);
  if (!Number.isInteger(controlPort) || controlPort < 0 || controlPort > 65535) throw new Error('CONTROL_PORT must be a port number');
  // Only the exact value 'fake' selects the fake engine: a typo must never silently fake a real session.
  const engine: HostEnv['engine'] = (env.WA_ENGINE ?? '').trim().toLowerCase() === 'fake' ? 'fake' : 'baileys';
  return { databaseUrl, redisUrl: env.REDIS_URL ?? DEFAULT_REDIS, token: env.INTERNAL_TOKEN, accountId, sessionId, controlPort, kms: env, engine };
}

export interface EgressRow { proxy_type: string; host: string; port: number; secret_ref: string | null }

export interface EgressDecision {
  /** The proxy URL for the engine; null only when the session has no proxy record (dev). */
  proxyUrl: string | null;
  /** A record exists but cannot be used: never allow a direct connection in that case (fail closed). */
  blocked: boolean;
  /** The id of the secret holding the credentials (never the credentials), for the log line. */
  secretRef: string | null;
}

/** 'user:pass' -> credentials; null when there is nothing usable. */
function parseProxyAuth(raw: string | undefined): { user: string; pass: string } | null {
  if (!raw) return null;
  const i = raw.indexOf(':');
  if (i <= 0 || i === raw.length - 1) return null;
  return { user: raw.slice(0, i), pass: raw.slice(i + 1) };
}

/**
 * Plan 4.14: one stable egress address per number. No row = null (dev only; the engine connects directly).
 * A row whose proxy credentials are not in the environment blocks the session: connecting from the
 * machine's own IP is exactly the ban risk the pinned proxy exists to remove.
 */
export function resolveEgress(row: EgressRow | null, env: NodeJS.ProcessEnv = process.env): EgressDecision {
  if (!row) return { proxyUrl: null, blocked: false, secretRef: null };
  const secretRef = row.secret_ref ?? null;
  const auth = secretRef ? parseProxyAuth(env[secretRef]) : null;
  if (secretRef && !auth) return { proxyUrl: null, blocked: true, secretRef };
  const scheme = row.proxy_type.toLowerCase();
  const cred = auth ? `${encodeURIComponent(auth.user)}:${encodeURIComponent(auth.pass)}@` : '';
  return { proxyUrl: `${scheme}://${cred}${row.host}:${row.port}`, blocked: false, secretRef };
}

/** This session's session_egress row (RLS via withTenant), or null when the session has no proxy. */
export async function loadEgress(o: { pool: Pool; accountId: string; sessionId: string }, env?: NodeJS.ProcessEnv): Promise<EgressDecision> {
  const row = await withTenant(o.pool, o.accountId, async db => {
    const r = await db.query<EgressRow>('SELECT proxy_type, host, port, secret_ref FROM session_egress WHERE session_id = $1', [o.sessionId]);
    return r.rows[0] ?? null;
  });
  return resolveEgress(row, env);
}

// Baileys' own types, taken from the engine's option types so this package types them exactly as the engine does.
type GetMessage = BaileysEngineOptions['getMessage'];
type GetMessageKey = Parameters<GetMessage>[0];
type RawMessage = Awaited<ReturnType<GetMessage>>;
/** What the engine needs of Inbound here (the single owner of the stored raw shape, AAD included). */
interface RawSource { getMessage(key: GetMessageKey): Promise<unknown> }

/**
 * Baileys' getMessage over the stored raw copies (wa_raw_messages, migration 100): a missing copy is
 * undefined (WhatsApp then resends), and a read that fails is the same. No content ever reaches a log.
 */
export function rawMessageReader(source: RawSource): GetMessage {
  const read: GetMessage = async (key: GetMessageKey): Promise<RawMessage> => {
    if (!key.id) return undefined;
    try { return (await source.getMessage(key)) as RawMessage; } catch { return undefined; }
  };
  return read;
}

/**
 * The real engine (plan 4.3). Its getMessage reads the stored raw copies; Inbound (inside SessionHost)
 * owns them, so the reader follows the host's inbound once start() has built it.
 */
function buildBaileys(env: HostEnv, o: { redis: RedisClient; egress: EgressDecision; auth: PgAuthState; getInbound: () => RawSource | null }): BaileysEngine {
  const { redis, egress, auth } = o;
  return new BaileysEngine({
    auth,
    getMessage: key => rawMessageReader(o.getInbound() ?? { getMessage: async () => undefined })(key),
    groupCache: new GroupMetadataCache(redis, env.sessionId),
    // The cache store hands back undefined for a miss, which is exactly what Baileys reads as "not cached".
    retryCache: byType<BaileysEngineOptions['retryCache']>(new RedisCacheStore(redis, `wa:msgs:${env.sessionId}`, 86_400)),
    devicesCache: byType<BaileysEngineOptions['devicesCache']>(new RedisCacheStore(redis, `wa:dev:${env.sessionId}`, 86_400)),
    firstLink: !auth.existing,   // only the first link asks the phone for full history (plan 4.5)
    proxyUrl: egress.proxyUrl,
  });
}

export interface BuildHostInput {
  env: HostEnv;
  pool: Pool;
  redis: RedisClient;
  pipeline: PipelineFns;
  engine: ChannelAdapter;
  quarantines3: QuarantineS3;
  keys: DataKeys;
  /** Deletes the login's keys on a 401 logout (plan 4.11); required so no host ever leaves keys stored. */
  wipe: () => Promise<void>;
}

/** SessionHost with the host-process defaults (real clock; the process owns its timers). */
export function buildHost(i: BuildHostInput): SessionHost {
  const o: SessionHostOptions = {
    pool: i.pool, accountId: i.env.accountId, sessionId: i.env.sessionId, redis: i.redis, keys: i.keys,
    pipeline: i.pipeline, engine: i.engine, quarantines3: i.quarantines3, wipe: i.wipe, now: () => Date.now(),
  };
  return new SessionHost(o);
}

/** The control API's view of the host: adapters only, every rule stays in SessionHost / Inbound. */
export function controlHost(h: SessionHost): ControlHost {
  return {
    start: () => h.start(),
    stop: () => h.stop(),
    requestPairingCode: phone => h.o.engine.requestPairingCode(phone),
    listQuarantineChats: () => h.quarantine.list(tenantRunner(h.o.pool, h.o.accountId), h.o),
    releaseQuarantine: (priv, aiOff) => h.releaseQuarantine(priv, aiOff),
    downloadGroupMedia: id => h.inbound.downloadMedia(id),
    health: async () => ({ state: h.state, privacyDone: await SessionQueries.privacyDone(h.o), releasing: h.releasing }),
  };
}

/** Where start() hands its clients: `wired` holds the host's SessionHostOptions once it is built. */
export interface Started { wired: SessionHostOptions | null; engine?: FakeEngine }

/** start()'s inputs; everything left out is opened from env, as in the process (main()). */
export interface StartDeps {
  /**
   * The pg pool start() uses (main() opens and closes the process's own). A test hands in its tenant
   * client here; the host never ends a caller's pool.
   */
  pool?: Pool;
  /** The store (bucket already ensured); default: S3 from this process's env. */
  quarantines3?: QuarantineS3;
  /** The pipeline functions (S2); default: the @mr-agent/db ones. */
  pipeline?: PipelineFns;
  /** Offline tests only: start() stops after building the host, before any timer or socket. */
  buildOnly?: true;
}

/** What fake mode's start() leaves behind: the FakeEngine (dev routes) and the test-friendly startHost. */
export interface FakeStarted { wired: SessionHostOptions | null; engine: FakeEngine }

/**
 * start() for a test: the same wiring, but with the caller's pool and store, and it stops once the
 * host exists. Only main() runs the full process.
 */
export function startHost(env: HostEnv, deps: Omit<StartDeps, 'buildOnly'>): Promise<Started & FakeStarted> {
  const out = { wired: null } as Started & FakeStarted;
  return start(env, { ...deps, buildOnly: true }, out).then(() => out);
}

/** Builds the host's options with the login wipe wired in (plan 4.11); the one place that does. */
function hostOptions(env: HostEnv, o: {
  pool: Pool; redis: RedisClient; pipeline: PipelineFns; engine: ChannelAdapter; quarantines3: QuarantineS3;
  keys: DataKeys; auth: PgAuthState;
}): SessionHostOptions {
  // Plan 4.11 / 4.4: a 401 logout deletes the login's keys, then the cached DEKs go with them.
  const wipe = async (): Promise<void> => {
    await o.auth.wipe('logged_out');
    o.keys.forget(env.sessionId);
  };
  return {
    pool: o.pool, accountId: env.accountId, sessionId: env.sessionId, redis: o.redis, keys: o.keys,
    pipeline: o.pipeline, engine: o.engine, quarantines3: o.quarantines3, wipe, now: () => Date.now(),
  };
}

async function start(env: HostEnv, deps: StartDeps, out: Started): Promise<void> {
  const log = (msg: string, fields: Record<string, unknown> = {}): void =>
    console.log(JSON.stringify({ service: 'wa-session-host', sessionId: env.sessionId, at: new Date().toISOString(), msg, ...fields }));

  const pool = deps.pool ?? new pg.Pool({ connectionString: env.databaseUrl, max: 8 });
  const client = createClient({ url: env.redisUrl });
  client.on('error', (err: Error) => log('redis error', { error: err.name }));
  await client.connect();
  const redis = byType<RedisClient>(client);
  const s3 = deps.quarantines3 ?? createQuarantineS3();
  await s3.store.ensureBucket();

  const keys = new DataKeys(keyWrapperFromEnv(env.kms));
  const pipeline = deps.pipeline ?? await loadDbPipeline();
  const egress = await loadEgress({ pool, accountId: env.accountId, sessionId: env.sessionId });
  // Fail closed: a session with a proxy record never falls back to the machine's own address.
  if (egress.blocked) throw new Error(`session egress credentials missing (secret ${egress.secretRef}); refusing to connect directly`);
  const auth = await usePgAuthState({ pool, accountId: env.accountId, sessionId: env.sessionId, keys });
  // WA_ENGINE=fake (dev): no phone, no socket. The engine comes out already open, so the host sees the
  // session as connected; the dev routes in the control API drive it (POST /dev/inject, GET /dev/sent).
  let fake: FakeEngine | null = null;
  const engine: ChannelAdapter = env.engine === 'fake' ? (fake = new FakeEngine()) : buildBaileys(env, { redis, egress, auth, getInbound: () => inbound });

  // The engine takes getMessage at construction; Inbound (inside SessionHost) owns the stored raw copy,
  // so the reader is handed over once the host exists.
  let inbound: SessionHost['inbound'] | null = null;

  // The host's own timers only run after start(); the caller's timers here may sleep in tests.
  const o = hostOptions(env, { pool, redis, pipeline, engine, quarantines3: s3, keys, auth });
  out.wired = o;
  if (fake) out.engine = fake;
  const host = new SessionHost(o);
  inbound = host.inbound;
  if (deps.buildOnly) return;
  const api: ControlApi = createControlApi({
    host: controlHost(host), token: env.token, port: env.controlPort,
    // Only fake mode gets the dev routes; every other mode answers 404 for /dev/*.
    ...(fake ? { dev: fake } : {}),
  });
  const port = await api.listen();
  log('control API listening', { port, proxy: egress.proxyUrl !== null });
  const timers: ReturnType<typeof setInterval>[] = [];

  // Outer loops only schedule: a tick or a drain never overlaps itself.
  let ticking = false;
  const tickTimer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void host.tick().catch(() => {}).finally(() => { ticking = false; });
  }, 30_000);
  timers.push(tickTimer);
  let sending = false;
  const sendTimer = setInterval(() => {
    if (sending) return;
    sending = true;
    void host.drainOutbox().catch(() => {}).finally(() => { sending = false; });
  }, 2_000);
  timers.push(sendTimer);

  let stopping = false;
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log('shutting down', { signal });
    for (const t of timers) clearInterval(t);
    await api.close().catch(() => {});
    await host.stop().catch(() => {});
    await client.quit().catch(() => {});
    // This process opened the pool (start()); a pool handed in by a caller stays theirs.
    if (pool !== deps.pool) await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));

  const started = await host.start();
  log('session host started', { state: host.state, lease: started });
}

export async function main(): Promise<void> {
  const env = parseEnv();
  // The process opens its own pool; start() closes it on shutdown (StartDeps.pool stays the caller's).
  await start(env, {}, { wired: null });
}

// Only when executed directly (tsx src/main.ts); importing this file opens no socket and no client.
const RUN = process.argv[1] ? pathToFileURL(process.argv[1]).href === import.meta.url : false;
if (RUN) {
  main().catch((err: unknown) => {
    console.error(JSON.stringify({ service: 'wa-session-host', msg: 'session host failed to start', error: (err as Error).message }));
    process.exit(1);
  });
}
