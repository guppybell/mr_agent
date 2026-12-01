// Workers entry point: the BullMQ consumers (draft -> brain over HTTP, notify -> web push) AND the claim
// loop (plan 8.2 steps 6-9): startClaimer LISTENs on 'inbox' on the direct connection with a 1.5 s polling
// fallback, and every run() is one pollOnce that claims and processes due work per account and hands the
// committed side jobs to the BullMQ producers (draft, notify, media).
//
// Environment: APP_DATABASE_URL (app_user pool), DIRECT_DATABASE_URL (unpooled, used for the LISTEN
// connection; falls back to APP_DATABASE_URL when unset), REDIS_URL, BRAIN_URL, INTERNAL_TOKEN,
// VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT. Without all three VAPID values, web push is disabled
// and notify jobs fail fast.
// Graceful shutdown: SIGINT/SIGTERM stop the claimer (a run() in flight is awaited), then close the
// workers, the producers and the database pool; ids only in logs.
import pg from 'pg';
import type { Pool } from 'pg';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Queue } from 'bullmq';
import type { ConnectionOptions, Worker } from 'bullmq';
import webpush from 'web-push';
import { JOB_DEFAULTS, PORTS, QUEUES } from '@mr-agent/shared';
import { s3DocStore } from '@mr-agent/library';
import { localMaskVault, s3RawStore } from '../../../packages/importer/src/index';
import type { MaskVault } from '../../../packages/importer/src/index';
import { createProducers, createSideProducers, startConsumers, startSideJobWorkers } from './queues';
import type { ConsumerDeps, DraftQueue, NotifyQueue, Producers, QueueFactory, QueueLike, WorkerCtor } from './queues';
import type { PushDevice, PushSender } from './notify';
import { pollOnce } from './claim-loop';
import type { SideJob } from './process-item';
import { startClaimer } from './wakeup';
import type { Claimer } from './wakeup';

/** Extra config of the wave-2 consumers (export-import, library-parse; enqueued by the api / brain). */
export interface Wave2Env {
  /** S3-compatible endpoint for the exports and library buckets (S3_ENDPOINT). */
  S3_ENDPOINT?: string;
  S3_ACCESS_KEY?: string;
  S3_SECRET_KEY?: string;
  /** Export mask-map master key, 32 bytes hex (LOCAL_MASTER_KEY; a KMS vault replaces it later). */
  LOCAL_MASTER_KEY?: string;
  /** Doc-parser base URL; defaults to http://127.0.0.1:<PORTS.docParser> when unset. */
  DOC_PARSER_URL?: string;
}

export interface WorkerEnv extends Wave2Env {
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
  const appUrl = need('APP_DATABASE_URL');
  return {
    APP_DATABASE_URL: appUrl,
    // The LISTEN connection must not go through a transaction-mode pooler: prefer the direct URL, and
    // fall back to APP_DATABASE_URL when the deployment has no separate unpooled URL.
    DIRECT_DATABASE_URL: env.DIRECT_DATABASE_URL || appUrl,
    REDIS_URL: need('REDIS_URL'),
    BRAIN_URL: need('BRAIN_URL'),
    INTERNAL_TOKEN: need('INTERNAL_TOKEN'),
    ...(env.VAPID_PUBLIC_KEY ? { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY } : {}),
    ...(env.VAPID_PRIVATE_KEY ? { VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY } : {}),
    ...(env.VAPID_SUBJECT ? { VAPID_SUBJECT: env.VAPID_SUBJECT } : {}),
    ...(env.S3_ENDPOINT ? { S3_ENDPOINT: env.S3_ENDPOINT } : {}),
    ...(env.S3_ACCESS_KEY ? { S3_ACCESS_KEY: env.S3_ACCESS_KEY } : {}),
    ...(env.S3_SECRET_KEY ? { S3_SECRET_KEY: env.S3_SECRET_KEY } : {}),
    ...(env.LOCAL_MASTER_KEY ? { LOCAL_MASTER_KEY: env.LOCAL_MASTER_KEY } : {}),
    ...(env.DOC_PARSER_URL ? { DOC_PARSER_URL: env.DOC_PARSER_URL } : {}),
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
 * web-push as a default import. v4 is a native ES module with named exports and no default, so the default
 * import above does not exist there (Node refuses the module); it is only used as the type. The object is
 * loaded dynamically and its named functions stand in for the missing default.
 */
interface WebPush {
  setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
  sendNotification(pushSubscription: unknown, payload?: string | Buffer | null, options?: Record<string, unknown>): Promise<unknown>;
}

async function loadWebPush(): Promise<WebPush> {
  const mod = (await import('web-push')) as unknown as { default?: WebPush } & WebPush;
  return mod.default ?? mod;
}

/**
 * web-push sender. The payload is the notify job's { kind, refId } only; TTL 30 min and Urgency high
 * for a client reply waiting (r14). 404/410 means the endpoint is gone -> 'gone' (device deleted).
 */
export function webPushSender(cfg: PushConfig): PushSender {
  let ready: Promise<WebPush> | null = null;
  const api = (): Promise<WebPush> => (ready ??= loadWebPush().then((wp) => {
    wp.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
    return wp;
  }));
  return async (device: PushDevice, payload: { kind: string; refId: string }) => {
    if (!device.p256dh || !device.auth) return { error: 'missing_keys' };
    try {
      const wp = await api();
      await wp.sendNotification(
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

/** The claim loop's knobs; tests inject a direct URL, a poll interval, an enqueue and a per-item step. */
export interface ClaimConfig {
  /** Unpooled URL of the LISTEN connection; defaults to DIRECT_DATABASE_URL, then APP_DATABASE_URL. */
  directUrl?: string;
  pollMs?: number;
  /** Where the committed side jobs go; defaults to the BullMQ producers (draft, notify, media). */
  enqueue?: (jobs: SideJob[]) => Promise<void>;
  /** The per-item step of the claim loop; defaults to processItem inside pollOnce. */
  process?: Parameters<typeof pollOnce>[0]['process'];
}

/** Producer factories of startWorkers; tests pass fakes so BullMQ (and Redis) stay out of the unit tests. */
export interface WorkerProducers {
  factory?: QueueFactory;
  side?: QueueFactory;
  /**
   * Tests: the Worker constructor for the four wave-2 side-job consumers, so no Redis connection is
   * opened (startConsumers' own draft/notify workers already carry no wave-2 deps and may use it too).
   */
  workerFactory?: WorkerCtor;
}

/** S3 settings of the exports + library stores, from the environment (credentials never logged). */
function s3Config(env: Partial<Wave2Env>): { endpoint?: string; accessKeyId?: string; secretAccessKey?: string } {
  return {
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    ...(env.S3_ACCESS_KEY ? { accessKeyId: env.S3_ACCESS_KEY } : {}),
    ...(env.S3_SECRET_KEY ? { secretAccessKey: env.S3_SECRET_KEY } : {}),
  };
}

/** The doc-parser base URL: DOC_PARSER_URL, else the internal loopback default from PORTS. */
export function docParserUrl(env: Partial<Wave2Env>): string {
  return env.DOC_PARSER_URL || `http://127.0.0.1:${PORTS.docParser}`;
}

/**
 * The three producers the claim loop enqueues to (draft and notify, plus media download for the session
 * host), built once over one Redis URL. Each producer fails fast instead of buffering while Redis is down.
 * The typed producers only take validated job data, so they are wrapped here: the claim loop's side jobs
 * already carry the contract shape and their deterministic id. Exported for the entry point at the end.
 */
export function createQueueProducer(rig: WorkerProducers, redisUrl: string): Producers {
  const connection: ConnectionOptions = { url: redisUrl };
  const byQueue = new Map<string, QueueLike>();
  const { draft, notify } = createProducers({ ...rig, connection });
  byQueue.set(QUEUES.draft, asQueueLike(draft));
  byQueue.set(QUEUES.notify, asQueueLike(notify));
  return {
    get(name: string) {
      if (name === QUEUES.draft || name === QUEUES.notify) return byQueue.get(name);
      // The other side jobs (media download for the session host) get their producer on first use, so a
      // process that never produces media holds no connection for it; closed with the rest at shutdown.
      const q = byQueue.get(name) ?? mediaProducer(rig, connection);
      byQueue.set(name, q);
      return q;
    },
    async close() {
      for (const q of new Set(byQueue.values())) await q.close().catch(() => {});
    },
  };
}

/** DraftQueue/NotifyQueue as one QueueLike: their add() takes the validated job, never an id. */
function asQueueLike(producer: DraftQueue | NotifyQueue): QueueLike {
  return {
    add: (_name, data) => producer.add(data as never),
    close: () => producer.close(),
  };
}

/** The media-download producer (QUEUES.mediaDownload); jobId media-<messageId>, as processItem sets it. */
function mediaProducer(rig: WorkerProducers, connection: ConnectionOptions): QueueLike {
  return createSideProducers({ ...(rig.side ? { factory: rig.side } : {}), connection }).media;
}

/**
 * Sends one batch of committed side jobs to its producer. Ids are deterministic (draft-<messageId>,
 * notify-<kind>-<refId>, media-<messageId>) so a re-derived job never creates a second one; the job
 * defaults (5 attempts, exponential backoff) are the contract's JOB_DEFAULTS.
 */
function producerEnqueue(producers: Producers): (jobs: SideJob[]) => Promise<void> {
  return async jobs => {
    for (const job of jobs) {
      const q = producers.get(job.queue);
      if (!q) continue;                                   // a queue we do not produce: nothing to lose
      await q.add(job.queue, job.data, { ...JOB_DEFAULTS, jobId: job.jobId });
    }
  };
}

/**
 * The four side-job consumers of the job queues (export-import, library-parse, meta-webhook,
 * promise-due), built exactly like the draft/notify consumers (one BullMQ Worker each, same options,
 * same close()) with their deps read from the environment: the S3 stores (S3_ENDPOINT, S3_ACCESS_KEY,
 * S3_SECRET_KEY), the export mask vault (LOCAL_MASTER_KEY, built on first use) and the doc parser URL
 * (DOC_PARSER_URL, else http://127.0.0.1:<PORTS.docParser>). A due promise's notify side job goes to
 * `notify` (deterministic id, so a retry re-adds nothing). Tests pass a fake Worker constructor, so
 * no Redis connection is opened.
 */
export function startJobConsumers(
  env: Partial<WorkerEnv>,
  deps: Omit<ConsumerDeps, 'exportImport' | 'libraryParse' | 'metaWebhook' | 'promiseDue' | 'notify'>,
  notify?: QueueLike,
): Worker[] {
  const s3 = s3Config(env);
  let vault: MaskVault | undefined;
  const importVault = (): MaskVault => (vault ??= localMaskVault(env.LOCAL_MASTER_KEY ?? ''));
  return startSideJobWorkers({
    ...deps,
    exportImport: { raw: s3RawStore(s3), get vault() { return importVault(); }, agentNames: [] },
    libraryParse: { store: s3DocStore(s3), parserUrl: docParserUrl(env) },
    metaWebhook: {},
    promiseDue: {},
    ...(notify ? { notify } : {}),
  });
}

/**
 * Starts the claim loop (startClaimer -> pollOnce) and the BullMQ consumers, and returns a close() that
 * shuts everything down in order: the claimer first (its run() in flight is awaited, so no side job is
 * enqueued after the producers closed), then the workers (finished jobs are not interrupted), then the
 * producers and the pool. The extra `jobConsumers` (the four side-job consumers of startJobConsumers)
 * are closed with the draft/notify workers.
 */
export async function startWorkers(
  env: WorkerEnv, claim: ClaimConfig = {}, rig: WorkerProducers = {}, jobConsumers: Worker[] = [],
): Promise<RunningWorkers> {
  const pool: Pool = new pg.Pool({
    connectionString: env.APP_DATABASE_URL,
    // One extra connection than the workers need, so they never wait on the pool.
    max: 8,
  });
  const producers = createQueueProducer(rig, env.REDIS_URL);
  const cfg = pushConfig(env);
  const send: PushSender = cfg
    ? webPushSender(cfg)
    : async () => ({ error: 'push_disabled' });   // no VAPID: notify jobs fail fast instead of pretending
  const workers: Worker[] = [...startConsumers({
    pool,
    brainUrl: env.BRAIN_URL,
    internalToken: env.INTERNAL_TOKEN,
    send,
    connection: { url: env.REDIS_URL },
    ...(rig.workerFactory ? { workerFactory: rig.workerFactory } : {}),
  }), ...jobConsumers];
  const enqueue = claim.enqueue ?? producerEnqueue(producers);
  const directUrl = claim.directUrl ?? env.DIRECT_DATABASE_URL ?? env.APP_DATABASE_URL;
  const claimer: Claimer = startClaimer({
    directUrl,
    ...(claim.pollMs !== undefined ? { pollMs: claim.pollMs } : {}),
    // Its own application_name: the LISTEN connection must not collide with the bare 'wakeup_claimer'
    // name in the cluster-wide pg_stat_activity view (a test asserting its own listener is gone after
    // stop() would otherwise see this service's listener and fail when both run against one Postgres).
    applicationName: 'workers_claim_loop',
    run: () => pollOnce({ pool, enqueue, ...(claim.process ? { process: claim.process } : {}) }),
  });
  let closing = false;
  return {
    async close() {
      if (closing) return;
      closing = true;
      await claimer.stop();
      await Promise.all(workers.map(w => w.close()));
      await producers.close();
      await pool.end();
    },
  };
}

/* istanbul ignore next -- process wiring, exercised by hand, not by the unit tests */
async function startProcess(): Promise<void> {
  const env = readEnv();
  const pool: Pool = new pg.Pool({ connectionString: env.APP_DATABASE_URL });
  const cfg = pushConfig(env);
  const send: PushSender = cfg ? webPushSender(cfg) : async () => ({ error: 'push_disabled' });
  // The four job queues (export-import, library-parse, meta-webhook, promise-due) next to the claim loop
  // and the draft/notify consumers; startWorkers' close() closes them all.
  const jobConsumers: Worker[] = startJobConsumers(env, {
    pool, brainUrl: env.BRAIN_URL, internalToken: env.INTERNAL_TOKEN, send, connection: { url: env.REDIS_URL },
  });
  const running = await startWorkers(env, {}, {}, jobConsumers);
  process.stdout.write('workers: consumers and claim loop started\n');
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
  startProcess().catch((err: Error) => {
    process.stderr.write(`workers: failed to start: ${err.message}\n`);
    process.exit(1);
  });
}
