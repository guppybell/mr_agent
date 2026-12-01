// The running API process (plan 8.4; docs/sessions/S2-pipeline-api.md item 3).
// Creates the real outside world once (pools, Redis, BullMQ producer, S3, internal HTTP, auth service,
// draft store), builds the app with logging, attaches Socket.IO with the Redis Streams adapter on
// DIRECT_DATABASE_URL, listens on PORTS.api and shuts everything down in order on SIGINT/SIGTERM.
// Logs carry ids and error codes only: never message text, phone numbers or tokens (CONTRACTS rule 1.7).
import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { Server as HttpServer } from 'node:http';
import type { Pool } from 'pg';
import { loadConfig, type ApiEnv } from './config';
import { buildApp } from './app';
import { attachSocket } from './socket';
import { RedisKv } from './kv';
import { AuthService } from './auth/service';
import { jwtKey } from './auth/tokens';
import { SqlDraftStore } from './drafts';
import { BullQueue, HttpInternal, S3Blobs } from './adapters';
import type { ApiDeps } from './deps';
import { originProblems } from './app';
import { devInjectEnabled } from './routes/dev';

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_DAYS = 30;

/** What the Redis Streams adapter needs from a client: it duplicates it and runs commands on it. */
interface AdapterRedis {
  duplicate(): AdapterRedis;
  connect(): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  [command: string]: unknown;
}

/**
 * The Redis Streams adapter (@socket.io/redis-streams-adapter, an apps/api dependency): the client
 * publishes, the adapter duplicates it for its own XREAD subscription.
 */
export function streamsAdapter(redisClient: AdapterRedis) {
  return createAdapter(redisClient);
}

/** Opens node-redis for the socket adapter. Loaded here so the unit tests never need Redis. */
export async function openAdapterRedis(redisUrl: string): Promise<{ client: AdapterRedis; close(): Promise<void> }> {
  const { createClient } = await import('redis');
  const client = createClient({ url: redisUrl }) as unknown as AdapterRedis & { connect(): Promise<void>; destroy(): void };
  client.on('error', () => undefined);   // reconnects on its own; the listener keeps Node from crashing
  await client.connect();
  return { client, close: async () => { await client.quit().catch(() => client.destroy()); } };
}

/** Everything main() opens, so shutdown closes exactly what was opened. */
export interface Runtime {
  deps: ApiDeps;
  queue: BullQueue;
  blobs: S3Blobs;
  pool: Pool;
  close(): Promise<void>;
}

/** Opens the pools and clients and wires the dependencies. No listening here. */
export async function createRuntime(env: ApiEnv): Promise<Runtime> {
  const pool: Pool = new pg.Pool({ connectionString: env.APP_DATABASE_URL, max: 10 });
  // A pool error must not crash the process; the request that ran it already failed.
  pool.on('error', () => undefined);

  // ioredis for KV + rate limits and the BullMQ producer options: neither buffers while Redis is down.
  const kvRedis = BullQueue.ioredis(env.REDIS_URL);
  kvRedis.on('error', () => undefined);
  const queue = new BullQueue({ url: env.REDIS_URL, enableOfflineQueue: false });

  const blobs = new S3Blobs({
    endpoint: env.S3_ENDPOINT, accessKey: env.S3_ACCESS_KEY, secretKey: env.S3_SECRET_KEY, region: env.S3_REGION,
  });

  const key = jwtKey(env.JWT_SECRET);
  const kv = new RedisKv(kvRedis);
  const auth = new AuthService(pool, kv, {
    key, accessTtlSec: ACCESS_TTL_SEC, refreshTtlDays: REFRESH_TTL_DAYS,
    masterKey: env.MASTER_KEY, rpId: env.WEBAUTHN_RP_ID, rpName: env.WEBAUTHN_RP_NAME, origins: env.WEB_ORIGINS,
  });

  const internal = new HttpInternal({ sessionHostUrl: env.SESSION_HOST_URL, supervisorUrl: env.SUPERVISOR_URL, token: env.INTERNAL_TOKEN });
  const deps: ApiDeps = {
    pool,
    kv,
    auth,
    jwtKey: key,
    queues: queue,
    blobs,
    internal,
    drafts: new SqlDraftStore(),
    // Dev only: scripts/dev-all.mjs sets DEV_INJECT=1 so the smoke test can inject a message through the API.
    ...(devInjectEnabled() ? { devInject: internal } : {}),
  };

  let closed = false;
  return {
    deps, queue, blobs, pool,
    /** Closes queued jobs, S3 and Redis. Idempotent; never throws. */
    async close() {
      if (closed) return;
      closed = true;
      await queue.close();
      blobs.destroy();
      await kvRedis.quit().catch(() => kvRedis.disconnect());
    },
  };
}

/** Attaches Socket.IO with the Redis Streams adapter and listens for Postgres `ui` notifications. */
export async function createSocket(httpServer: HttpServer, runtime: Runtime, env: ApiEnv) {
  const adapterRedis = await openAdapterRedis(env.REDIS_URL);
  try {
    const socket = await attachSocket(httpServer, runtime.deps, {
      listenUrl: env.DIRECT_DATABASE_URL, adapter: streamsAdapter(adapterRedis.client), corsOrigins: env.WEB_ORIGINS,
    });
    return { socket, redis: adapterRedis.client, close: async () => { await socket.close(); await adapterRedis.close(); } };
  } catch (err) {
    await adapterRedis.close();
    throw err;
  }
}

/** Runs the API until SIGINT/SIGTERM. Returns close() so a test could drive it by hand. */
export async function main(): Promise<() => Promise<void>> {
  const env = loadConfig();
  // WEB_ORIGINS drives both CORS setups; bad entries stop the start like any other bad variable.
  const originErrors = originProblems(env.WEB_ORIGINS);
  if (originErrors.length) throw new Error(`invalid configuration: ${originErrors.join('; ')}`);
  const runtime = await createRuntime(env);
  const app = await buildApp(runtime.deps, { logger: true, webOrigins: env.WEB_ORIGINS });
  let socket: Awaited<ReturnType<typeof createSocket>> | null = null;
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    // Socket.IO first (no half-open sessions), then routes, then the outside world.
    await socket?.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    await runtime.close();
    await runtime.pool.end().catch(() => undefined);
  };
  try {
    await app.listen({ port: env.API_PORT, host: '0.0.0.0' });
    socket = await createSocket(app.server, runtime, env);
  } catch (err) {
    await close();
    throw err;
  }
  app.log.info({ port: env.API_PORT }, 'api listening');

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      app.log.info({ signal }, 'shutting down');
      close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
    });
  }
  return close;
}

const isEntry = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntry) {
  main().catch((err: Error) => {
    // Configuration errors name variables, never their values; nothing else is printed.
    process.stderr.write(`api: failed to start: ${err.message}\n`);
    process.exit(1);
  });
}
