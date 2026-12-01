// BullMQ side jobs (plan 8.2 step 7; packages/shared/src/queues.ts is the contract).
// - jobs go to Redis only AFTER the inbox commit, with deterministic ids (draft-<uuid>, notify-<kind>-<refId>);
// - the producer connection has enableOfflineQueue: false, so a Redis outage fails fast instead of hanging;
// - job data from Redis is untrusted: every id is validated as a uuid before it reaches the processor;
// - a 429 from the brain moves the draft job back to delayed (no attempt used), other failures retry normally.
import { Queue, Worker } from 'bullmq';
import type { ConnectionOptions, QueueOptions, WorkerOptions } from 'bullmq';
import type { DraftJob, NotifyJob } from '@mr-agent/shared';
import { JOB_DEFAULTS, QUEUES } from '@mr-agent/shared';
import type { PushSender } from './notify';
import { handleNotifyJob } from './notify';
import type { DraftDeps } from './draft';
import { RateLimitedError, handleDraftJob } from './draft';
// The four side-job consumers of BACKEND-REMAINING wave 2 (export-import, library-parse, meta-webhook,
// promise-due). They only export their handler + deps type; the Worker wiring lives here.
import type { ExportImportDeps, ExportImportResult } from './consumers/export-import';
import { handleExportImport } from './consumers/export-import';
import type { LibraryParseDeps, LibraryParseResult } from './consumers/library-parse';
import { handleLibraryParse } from './consumers/library-parse';
import type { MetaWebhookDeps, MetaWebhookJob } from './consumers/meta-webhook';
import { handleMetaWebhook } from './consumers/meta-webhook';
import type { PromiseDueDeps, PromiseDueResult } from './consumers/promise-due';
import { handlePromiseDue } from './consumers/promise-due';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export { UUID as UUID_RE };

export const NOTIFY_KINDS = ['draft', 'held', 'relink', 'restriction', 'promise', 'phone_reminder'] as const;

/** Strict job data check: a missing, malformed or unknown id is a permanent error, not a retry. */
export function parseDraftJob(data: unknown): DraftJob {
  const d = (data ?? {}) as Record<string, unknown>;
  if (!isUuid(d.accountId) || !isUuid(d.chatId) || !isUuid(d.messageId)) throw new Error('invalid_job_data: draft');
  return { accountId: d.accountId, chatId: d.chatId, messageId: d.messageId };
}

export function parseNotifyJob(data: unknown): NotifyJob {
  const d = (data ?? {}) as Record<string, unknown>;
  if (!isUuid(d.accountId) || !isUuid(d.refId)) throw new Error('invalid_job_data: notify');
  if (d.userId !== undefined && !isUuid(d.userId)) throw new Error('invalid_job_data: notify');
  if (!(NOTIFY_KINDS as readonly string[]).includes(d.kind as string)) throw new Error('invalid_job_data: notify');
  const job: NotifyJob = {
    accountId: d.accountId, kind: d.kind as NotifyJob['kind'], refId: d.refId,
  };
  if (d.userId !== undefined) job.userId = d.userId as string;
  return job;
}

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

/**
 * What the processors need from a BullMQ job. Only what we use, so tests can pass plain objects.
 * moveToDelayed(ms) hands the job back without consuming an attempt (the rate-limit rule).
 */
export interface ProcessJob<T> {
  id?: string | undefined;
  data: T;
  opts?: { attempts?: number | undefined } | undefined;
  attemptsMade: number;
  moveToDelayed(timestamp: number, token?: string): Promise<unknown>;
  token?: string | undefined;
}

/**
 * Delay for a 429 answer: Retry-After, but never the last attempt (if it is, the job just fails and stays
 * in the queue as a failed job for the ops screen, rather than sitting delayed forever).
 */
export function draftRateLimitDelay(attemptsMade: number, maxAttempts: number, retryAfterMs: number): number {
  const lastAttempt = attemptsMade + 1 >= maxAttempts;
  return lastAttempt ? 0 : Math.max(1, retryAfterMs);
}

export type BrainAnswer = Awaited<ReturnType<typeof handleDraftJob>>;

export async function processDraftJob(
  job: ProcessJob<unknown>, deps: DraftDeps & { onResult?: (answer: BrainAnswer) => void | Promise<void> },
): Promise<BrainAnswer> {
  const parsed = parseDraftJob(job.data);
  try {
    const answer = await handleDraftJob(parsed, deps);
    if (deps.onResult) await deps.onResult(answer);
    return answer;
  } catch (err) {
    if (err instanceof RateLimitedError) {
      const max = job.opts?.attempts ?? JOB_DEFAULTS.attempts;
      const delay = draftRateLimitDelay(job.attemptsMade, max, err.retryAfterMs);
      await job.moveToDelayed(Date.now() + delay, job.token);
    }
    throw err;
  }
}

export async function processNotifyJob(
  job: ProcessJob<unknown>, deps: Parameters<typeof handleNotifyJob>[1],
) {
  return handleNotifyJob(parseNotifyJob(job.data), deps);
}

/** Producer connection: every job is a single command, so never buffer while Redis is down. */
export const PRODUCER_CONNECTION = { enableOfflineQueue: false } as const satisfies ConnectionOptions;

export const PRODUCER_OPTIONS: QueueOptions = { connection: PRODUCER_CONNECTION };

/** Producer queue options for one Redis URL: never buffer while Redis is down (enableOfflineQueue: false). */
export function redisProducerOptions(redisUrl: string): QueueOptions {
  return { connection: { ...PRODUCER_CONNECTION, url: redisUrl } };
}

export interface QueueLike {
  add(name: string, data: unknown, opts: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * A fixed set of producers (one per queue), so a service can create its queues once and both add jobs
 * and close them at shutdown.
 */
export interface Producers {
  /** The producer of one queue name (see QUEUES), or undefined when this service does not produce it. */
  get(name: string): QueueLike | undefined;
  close(): Promise<void>;
}

export type QueueFactory = (name: string, opts: QueueOptions) => QueueLike;

export const defaultQueueFactory: QueueFactory = (name, opts) => new Queue(name, opts);

/** Deterministic job ids (a retry reuses the id, so it never creates a second job). */
export const jobIds = {
  draft: (messageId: string) => `draft-${messageId}`,
  notify: (kind: string, refId: string) => `notify-${kind}-${refId}`,
};

/**
 * Draft job for one stored message: jobId draft-<messageId> (contract QUEUES line). Same data as the
 * job, so the processor can validate it as uuids.
 */
export class DraftQueue {
  private readonly queue: QueueLike;
  constructor(factory: QueueFactory = defaultQueueFactory) {
    this.queue = factory(QUEUES.draft, PRODUCER_OPTIONS);
  }
  async add(job: DraftJob): Promise<unknown> {
    const data = parseDraftJob(job);
    return this.queue.add(QUEUES.draft, data, { ...JOB_DEFAULTS, jobId: jobIds.draft(job.messageId) });
  }
  close(): Promise<void> {
    return this.queue.close();
  }
}

/** Notify job: jobId notify-<kind>-<refId>. */
export class NotifyQueue {
  private readonly queue: QueueLike;
  constructor(factory: QueueFactory = defaultQueueFactory) {
    this.queue = factory(QUEUES.notify, PRODUCER_OPTIONS);
  }
  async add(job: NotifyJob): Promise<unknown> {
    const data = parseNotifyJob(job);
    return this.queue.add(QUEUES.notify, data, { ...JOB_DEFAULTS, jobId: jobIds.notify(job.kind, job.refId) });
  }
  close(): Promise<void> {
    return this.queue.close();
  }
}

export interface ProducerOptions {
  /** Redis URL; one connection per queue or a shared one. */
  connection?: ConnectionOptions;
  factory?: QueueFactory;
}

/** Both producers over one Redis URL (each Queue opens its own connection when given a plain object). */
export function createProducers(opts: ProducerOptions = {}): { draft: DraftQueue; notify: NotifyQueue } {
  const base = opts.factory;
  const factory: QueueFactory = base ?? (opts.connection
    ? (name, qo) => new Queue(name, { ...qo, connection: { ...opts.connection, enableOfflineQueue: false } })
    : defaultQueueFactory);
  return { draft: new DraftQueue(factory), notify: new NotifyQueue(factory) };
}

/**
 * Producers for the other side jobs the claim loop produces (plan 8.2 step 7): media download for the
 * session host. The claim loop adds jobs by name with their deterministic id (media-<messageId>), so no
 * strict parser is needed here; the consumer validates the data. Same fail-fast producer connection.
 */
export function createSideProducers(opts: ProducerOptions = {}): { media: QueueLike } {
  const factory = opts.factory ?? defaultQueueFactory;
  const options: QueueOptions = opts.connection ? { connection: opts.connection } : PRODUCER_OPTIONS;
  return { media: factory(QUEUES.mediaDownload, options) };
}

export interface ConsumerDeps {
  pool: Parameters<typeof handleNotifyJob>[1]['pool'];
  brainUrl: string;
  internalToken: string;
  send: PushSender;
  fetch?: typeof fetch;
  concurrency?: number;
  /** Tests: in-memory "connection"; default uses REDIS_URL passed in `connection`. */
  connection: ConnectionOptions;
  workerOptions?: Partial<WorkerOptions>;
  /**
   * Deps of the four wave-2 consumers, minus the pool they share with draft/notify. main.ts builds
   * them from the environment (S3 store, mask vault, doc parser URL); tests pass fakes. When unset,
   * only the draft and notify consumers start (the original two-consumer wiring).
   */
  exportImport?: Omit<ExportImportDeps, 'pool'>;
  libraryParse?: Omit<LibraryParseDeps, 'pool'>;
  metaWebhook?: Omit<MetaWebhookDeps, 'pool'>;
  promiseDue?: Omit<PromiseDueDeps, 'pool'>;
  /** The producers the promise-due consumer hands its notify side job to (after the commit). */
  notify?: QueueLike;
  /** Tests: the BullMQ Worker constructor, so no Redis connection is opened. Defaults to bullmq's Worker. */
  workerFactory?: WorkerCtor;
}

/**
 * The Worker constructor startConsumers uses: bullmq's Worker in production (makeBullWorker), a fake
 * factory in tests. Called as a plain function, so any function (arrow or constructor) can stand in.
 */
export type WorkerCtor<W = Worker> = (name: string,
  processor: (job: ProcessJob<unknown>) => Promise<unknown>, opts: WorkerOptions) => W;

/** The production Worker constructor (BullMQ's Worker, built through a callable factory). */
export function makeBullWorker(
  name: string, processor: (job: ProcessJob<unknown>) => Promise<unknown>, opts: WorkerOptions,
): Worker {
  return new Worker(name, processor, opts);
}

/**
 * The side-job parser of the promise-due queue: job data from Redis is untrusted, so both ids must
 * be uuids (same rule as parseDraftJob / parseNotifyJob above).
 */
export function parsePromiseJob(data: unknown): { accountId: string; promiseId: string } {
  const d = (data ?? {}) as Record<string, unknown>;
  if (!isUuid(d.accountId) || !isUuid(d.promiseId)) throw new Error('invalid_job_data: promise');
  return { accountId: d.accountId, promiseId: d.promiseId };
}

/** The side-job parser of the meta-webhook queue (contract QUEUES.metaWebhook, jobId meta-<eventId>). */
export function parseMetaWebhookJob(data: unknown): MetaWebhookJob {
  const d = (data ?? {}) as Record<string, unknown>;
  if (!isUuid(d.accountId) || !isUuid(d.eventId)) throw new Error('invalid_job_data: meta');
  return { accountId: d.accountId, eventId: d.eventId };
}

/**
 * Processors of the four wave-2 consumers. Each validates the job data (uuids only) before its handler
 * runs and returns ids/counts/status only - never message text, phone numbers or tokens.
 */
export type ExportImportAnswer = ExportImportResult;
export type LibraryParseAnswer = LibraryParseResult;
export type MetaWebhookAnswer = Awaited<ReturnType<typeof handleMetaWebhook>>;
export type PromiseDueAnswer = PromiseDueResult;

export async function processExportImportJob(
  job: ProcessJob<unknown>, deps: ExportImportDeps,
): Promise<ExportImportAnswer> {
  const d = (job.data ?? {}) as Record<string, unknown>;
  if (!isUuid(d.accountId) || !isUuid(d.exportId)) throw new Error('invalid_job_data: export');
  return handleExportImport({ accountId: d.accountId, exportId: d.exportId }, deps);
}

export async function processLibraryParseJob(
  job: ProcessJob<unknown>, deps: LibraryParseDeps,
): Promise<LibraryParseAnswer> {
  const d = (job.data ?? {}) as Record<string, unknown>;
  if (!isUuid(d.accountId) || !isUuid(d.docId)) throw new Error('invalid_job_data: library');
  return handleLibraryParse({ accountId: d.accountId, docId: d.docId }, deps);
}

export async function processMetaWebhookJob(
  job: ProcessJob<unknown>, deps: MetaWebhookDeps,
): Promise<MetaWebhookAnswer> {
  return handleMetaWebhook(parseMetaWebhookJob(job.data), deps);
}

/**
 * Promise-due: mark the reminder, then hand the returned notify side job to the producer (the mark
 * is committed by the handler's transaction before this point, plan 8.2 step 7). Without a producer
 * the job still succeeds: the mark is idempotent and the next delivery produces the notify again.
 */
export async function processPromiseDueJob(
  job: ProcessJob<unknown>, deps: PromiseDueDeps & { notify?: QueueLike },
): Promise<PromiseDueAnswer> {
  const result = await handlePromiseDue(parsePromiseJob(job.data), { pool: deps.pool, ...(deps.now ? { now: deps.now } : {}) });
  if (result.job && deps.notify) await deps.notify.add(result.job.queue, result.job.data, { ...JOB_DEFAULTS, jobId: result.job.jobId });
  return result;
}

/**
 * The four wave-2 BullMQ consumers (export-import, library-parse, meta-webhook, promise-due) on top of
 * the shared options: same connection, concurrency and job defaults as draft/notify, same close().
 * Same construction as startConsumers: no ctor -> bullmq's Worker, unless startConsumers' own fake
 * factory is what tests spy on (then that factory builds these too). Needs the wave-2 deps.
 */
export function startSideJobWorkers(deps: ConsumerDeps, ctor?: WorkerCtor): Worker[] {
  if (!deps.exportImport || !deps.libraryParse || !deps.metaWebhook || !deps.promiseDue) return [];
  const Ctor = ctor ?? deps.workerFactory ?? makeBullWorker;
  const opts: WorkerOptions = {
    connection: deps.connection,
    concurrency: deps.concurrency ?? 4,
    ...deps.workerOptions,
  };
  // Same job defaults as the draft/notify consumers: 5 attempts, exponential backoff from 2 s.
  const defaults = { attempts: JOB_DEFAULTS.attempts, backoff: { ...JOB_DEFAULTS.backoff } };
  const exportImport = deps.exportImport;
  const libraryParse = deps.libraryParse;
  const metaWebhook = deps.metaWebhook;
  const promiseDue = deps.promiseDue;
  // Each handler gets its own deps + the shared app_user pool; ids and counts only, nothing logged.
  return [
    Ctor(QUEUES.exportImport, job => processExportImportJob(job, { pool: deps.pool, ...exportImport }),
      { ...opts, ...defaults }),
    Ctor(QUEUES.libraryParse, job => processLibraryParseJob(job, {
      pool: deps.pool, internalToken: deps.internalToken, ...libraryParse,
    }), { ...opts, ...defaults }),
    Ctor(QUEUES.metaWebhook, job => processMetaWebhookJob(job, { pool: deps.pool, ...metaWebhook }),
      { ...opts, ...defaults }),
    Ctor(QUEUES.promiseDue, job => processPromiseDueJob(job, {
      pool: deps.pool, ...promiseDue, ...(deps.notify ? { notify: deps.notify } : {}),
    }), { ...opts, ...defaults }),
  ];
}

/**
 * The BullMQ consumers: draft (brain over HTTP) and notify (push), plus - once main.ts (or a test)
 * passes their deps - the wave-2 side jobs export-import, library-parse, meta-webhook and promise-due.
 * All share the same options and job defaults (5 attempts, exponential backoff from 2 s, from
 * JOB_DEFAULTS) and the same close contract.
 */
export function startConsumers(deps: ConsumerDeps): Worker[] {
  const opts: WorkerOptions = {
    connection: deps.connection,
    concurrency: deps.concurrency ?? 4,
    ...deps.workerOptions,
  };
  // Job defaults (attempts, exponential backoff) go to the worker, so jobs created later still get them.
  const defaults = { attempts: JOB_DEFAULTS.attempts, backoff: { ...JOB_DEFAULTS.backoff } };
  // Tests inject a fake constructor: same queue names and options, no Redis connection.
  const Ctor: WorkerCtor = deps.workerFactory ?? makeBullWorker;
  const draft = Ctor(QUEUES.draft, job => processDraftJob(job, {
    brainUrl: deps.brainUrl, internalToken: deps.internalToken, ...(deps.fetch ? { fetch: deps.fetch } : {}),
  }), { ...opts, ...defaults });
  const notify = Ctor(QUEUES.notify, job => processNotifyJob(job, { pool: deps.pool, send: deps.send }),
    { ...opts, ...defaults });
  // Nothing from a job is logged: BullMQ's own events carry job ids and error messages only.
  const workers: Worker[] = [draft, notify];
  // Wave-2 side jobs: main.ts fills the missing pieces (S3 store, vault, doc parser URL) from the
  // environment; without those deps only draft and notify start.
  return [...workers, ...startSideJobWorkers(deps, Ctor)];
}
