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
}

/**
 * The two BullMQ consumers: draft (brain over HTTP) and notify (push). Job defaults (5 attempts,
 * exponential backoff from 2 s) come from JOB_DEFAULTS.
 */
export function startConsumers(deps: ConsumerDeps): Worker[] {
  const opts: WorkerOptions = {
    connection: deps.connection,
    concurrency: deps.concurrency ?? 4,
    ...deps.workerOptions,
  };
  // Job defaults (attempts, exponential backoff) go to the worker, so jobs created later still get them.
  const defaults = { attempts: JOB_DEFAULTS.attempts, backoff: { ...JOB_DEFAULTS.backoff } };
  const draft = new Worker(QUEUES.draft, job => processDraftJob(job, {
    brainUrl: deps.brainUrl, internalToken: deps.internalToken, ...(deps.fetch ? { fetch: deps.fetch } : {}),
  }), { ...opts, ...defaults });
  const notify = new Worker(QUEUES.notify, job => processNotifyJob(job, { pool: deps.pool, send: deps.send }),
    { ...opts, ...defaults });
  // Nothing from a job is logged: BullMQ's own events carry job ids and error messages only.
  return [draft, notify];
}
