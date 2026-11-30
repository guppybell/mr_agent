// Workers entry point: only the BullMQ consumers (draft -> brain over HTTP, notify -> web push).
// The claim loop (LISTEN 'inbox' + polling, per-account claiming, back-pressure) is NOT built here.
//
// Environment: APP_DATABASE_URL (app_user pool), DIRECT_DATABASE_URL (unpooled, reserved for the future
// LISTEN connection), REDIS_URL, BRAIN_URL, INTERNAL_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY,
// VAPID_SUBJECT. Without all three VAPID values, web push is disabled and notify jobs fail fast.
// Graceful shutdown: SIGINT/SIGTERM close the workers, the producers and the database pool; ids only in logs.
import pg from 'pg';
import type { Pool } from 'pg';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Queue } from 'bullmq';
import type { Worker } from 'bullmq';
import webpush from 'web-push';
import { QUEUES } from '@mr-agent/shared';
import { redisProducerOptions, startConsumers } from './queues';
import type { QueueLike } from './queues';
import type { PushDevice, PushSender } from './notify';

export interface WorkerEnv {
  APP_DATABASE_URL: string;
  DIRECT_DATABASE_URL?: string;
  REDIS_URL: string;
  BRAIN_URL: string;
  INTERNAL_TOKEN: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

export function readEnv(env: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const need = (name: keyof WorkerEnv): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  return {
    APP_DATABASE_URL: need('APP_DATABASE_URL'),
    ...(env.DIRECT_DATABASE_URL ? { DIRECT_DATABASE_URL: env.DIRECT_DATABASE_URL } : {}),
    REDIS_URL: need('REDIS_URL'),
    BRAIN_URL: need('BRAIN_URL'),
    INTERNAL_TOKEN: need('INTERNAL_TOKEN'),
    ...(env.VAPID_PUBLIC_KEY ? { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY } : {}),
    ...(env.VAPID_PRIVATE_KEY ? { VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY } : {}),
    ...(env.VAPID_SUBJECT ? { VAPID_SUBJECT: env.VAPID_SUBJECT } : {}),
  };
}

export interface PushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/** All three VAPID values or nothing: web push is disabled without VAPID. */
export function pushConfig(env: Pick<WorkerEnv, 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY' | 'VAPID_SUBJECT'>): PushConfig | null {
  const { VAPID_PUBLIC_KEY: p, VAPID_PRIVATE_KEY: s, VAPID_SUBJECT: sub } = env;
  if (!p || !s || !sub) return null;
  return { publicKey: p, privateKey: s, subject: sub };
}

/**
 * web-push sender. The payload is the notify job's { kind, refId } only; TTL 30 min and Urgency high
 * for a client reply waiting (r14). 404/410 means the endpoint is gone -> 'gone' (device deleted).
 */
export function webPushSender(cfg: PushConfig): PushSender {
  webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
  return async (device: PushDevice, payload: { kind: string; refId: string }) => {
    if (!device.p256dh || !device.auth) return { error: 'missing_keys' };
    try {
      await webpush.sendNotification(
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        JSON.stringify(payload),
        { TTL: 30 * 60, urgency: 'high' },
      );
      return 'sent';
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return 'gone';
      return { error: `status_${status ?? 'network'}` };
    }
  };
}

export interface RunningWorkers {
  close(): Promise<void>;
}

/**
 * Starts the consumers and returns a close() that shuts everything down in order: workers first
 * (finished jobs are not interrupted), then producers and the pool.
 */
export async function startWorkers(env: WorkerEnv): Promise<RunningWorkers> {
  const pool: Pool = new pg.Pool({
    connectionString: env.APP_DATABASE_URL,
    // One extra connection than the workers need, so they never wait on the pool.
    max: 8,
  });
  // The other side jobs (media, export-import, library-parse, promise-due) are not consumed here; these
  // two producers are kept open so the future claim loop can enqueue draft and notify jobs on one place.
  const producers: QueueLike[] = [new Queue(QUEUES.draft, redisProducerOptions(env.REDIS_URL)),
    new Queue(QUEUES.notify, redisProducerOptions(env.REDIS_URL))];
  const cfg = pushConfig(env);
  const send: PushSender = cfg
    ? webPushSender(cfg)
    : async () => ({ error: 'push_disabled' });   // no VAPID: notify jobs fail fast instead of pretending
  const workers: Worker[] = startConsumers({
    pool,
    brainUrl: env.BRAIN_URL,
    internalToken: env.INTERNAL_TOKEN,
    send,
    connection: { url: env.REDIS_URL },
  });
  let closing = false;
  return {
    async close() {
      if (closing) return;
      closing = true;
      await Promise.all(workers.map(w => w.close()));
      await closeProducers(producers);
      await pool.end();
    },
  };
}

async function closeProducers(queues: QueueLike[]): Promise<void> {
  for (const q of queues) await q.close().catch(() => {});
}

/* istanbul ignore next -- process wiring, exercised by hand, not by the unit tests */
async function main(): Promise<void> {
  const env = readEnv();
  const running = await startWorkers(env);
  process.stdout.write('workers: draft and notify consumers started\n');
  const stop = (signal: string) => {
    process.stdout.write(`workers: ${signal}, shutting down\n`);
    running.close()
      .then(() => { process.exitCode = 0; })
      .catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

const isEntry = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntry) {
  main().catch((err: Error) => {
    process.stderr.write(`workers: failed to start: ${err.message}\n`);
    process.exit(1);
  });
}
