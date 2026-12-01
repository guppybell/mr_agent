// Real implementations of the seams in deps.ts ("injected so tests run offline with fakes").
// Every class takes its outside client as an optional injected argument (default: the real one), so
// test/wiring.test.ts drives exactly this code with fakes: no Redis, no S3, no network.
//
// Rules implemented here:
//  - BullMQ producer on ioredis with enableOfflineQueue: false: while Redis is down add() fails fast
//    (the route answers 503) instead of buffering the job (r11, session 2); a job is added only after the
//    database commit (caller's job) and its id is exactly the caller's deterministic id (queues.ts);
//  - JOB_DEFAULTS (attempts 5, exponential backoff, removeOnComplete) comes straight from @mr-agent/shared;
//  - S3 with forcePathStyle (MinIO locally, r12) through @aws-sdk/client-s3;
//  - internal HTTP carries x-internal-token, times out after 10 s and throws on every non-2xx answer.
// Never log message text, phone numbers or tokens (CONTRACTS rule 1.7): errors carry a cause and a status only.
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { JOB_DEFAULTS } from '@mr-agent/shared';
import type { BlobStore, InternalClient, JobQueue } from './deps';

/** Internal calls must never hang a user request (plan 8.4 latency budget). */
export const INTERNAL_TIMEOUT_MS = 10_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Bucket names end up in a URL path (forcePathStyle): only the names BUCKETS uses. */
const BUCKET = /^[a-z][a-z0-9-]{0,62}$/;

/** E.164 without '+': 8-15 digits (plan 4.2 step 2). The number is never logged. */
export function normalizePhone(phone: string): string {
  const digits = String(phone ?? '').trim().replace(/[\s\-()]/g, '').replace(/^\+/, '');
  if (!/^[1-9]\d{7,14}$/.test(digits)) throw new Error('internal: invalid phone number');
  return digits;
}

// ---------------------------------------------------------------------------------------------------------
// JobQueue (BullMQ producer)
// ---------------------------------------------------------------------------------------------------------

/** The BullMQ producer options for one Redis URL: never buffer commands while Redis is down. */
export function producerOptions(redisUrl: string) {
  return { connection: { url: redisUrl, enableOfflineQueue: false } } as const;
}

/**
 * The BullMQ producer behind JobQueue. One Queue per queue name, created on first use.
 * jobName is the queue name, so a consumer can use the same name for every job of a queue.
 */
export type QueueLike = {
  add(name: string, data: object, opts: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
};

export class BullQueue implements JobQueue {
  private queues = new Map<string, QueueLike>();

  /**
   * connection: what BullMQ connects to (default: ioredis with enableOfflineQueue: false).
   * queueFor: how to build a Queue (default: BullMQ Queue). Tests inject fakes here.
   */
  constructor(
    private connection: string | { url: string; enableOfflineQueue: false } = { url: 'redis://localhost:6379', enableOfflineQueue: false },
    private queueFor: (name: string, opts: { connection: unknown }) => QueueLike = (name, opts) => new Queue(name, opts as never),
  ) {}

  /** ioredis for anything else that needs a producer: never buffers commands while Redis is down. */
  static ioredis(url: string): Redis {
    return new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
  }

  /** The connection option handed to BullMQ: the injected one, or an ioredis-ready URL. */
  connectionOptions(): unknown {
    return this.connection;
  }

  add(queue: string, data: object, jobId: string): Promise<void> {
    if (typeof queue !== 'string' || !queue) return Promise.reject(new Error('queue name is required'));
    if (typeof jobId !== 'string' || !jobId) return Promise.reject(new Error('job id is required'));
    let q = this.queues.get(queue);
    if (!q) {
      q = this.queueFor(queue, { connection: this.connection });
      this.queues.set(queue, q);
    }
    // The id as given makes a retry idempotent (never a second job). Call only AFTER the database commit.
    return q.add(queue, data, { ...JOB_DEFAULTS, jobId }).then(() => undefined);
  }

  /** The queue objects created so far (tests inspect them; main.ts closes them through close()). */
  get size(): number {
    return this.queues.size;
  }

  /** Closes every queue (and its Redis connections). Never throws. */
  async close(): Promise<void> {
    const all = [...this.queues.values()];
    this.queues.clear();
    await Promise.all(all.map(q => q.close().catch(() => undefined)));
  }
}

// ---------------------------------------------------------------------------------------------------------
// BlobStore (S3 / MinIO)
// ---------------------------------------------------------------------------------------------------------

/** Minimal S3 surface S3Blobs needs, so a test fake is a plain object. */
export interface S3Like {
  send(command: unknown, options?: Record<string, unknown>): Promise<unknown>;
  destroy?(): void;
}

export interface S3Options {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  region?: string;
}

/** The S3-compatible BlobStore (MinIO locally, AWS S3 in production). */
export class S3Blobs implements BlobStore {
  private client: S3Like;

  constructor(opts: S3Options, client?: S3Like) {
    this.client = client ?? (new S3Client({
      endpoint: opts.endpoint,
      region: opts.region ?? 'auto',
      forcePathStyle: true,       // http://host:port/<bucket>/<key>, as MinIO serves it (r12)
      credentials: { accessKeyId: opts.accessKey, secretAccessKey: opts.secretKey },
    }) as unknown as S3Like);
  }

  async put(bucket: string, key: string, body: Buffer, contentType: string): Promise<void> {
    if (typeof bucket !== 'string' || !BUCKET.test(bucket)) throw new Error('blob store: invalid bucket');
    if (typeof key !== 'string' || !key || key.length > 1024 || key.startsWith('/') || key.includes('..')) {
      throw new Error('blob store: invalid key');
    }
    if (!Buffer.isBuffer(body)) throw new Error('blob store: body must be a Buffer');
    await this.client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType || 'application/octet-stream',
      // MinIO rejects the SDK's default trailing CRC32 checksum; WHEN_REQUIRED only adds one when asked.
      ChecksumAlgorithm: undefined,
    }), { requestChecksumCalculation: 'WHEN_REQUIRED' });
  }

  destroy(): void {
    this.client.destroy?.();
  }
}

// ---------------------------------------------------------------------------------------------------------
// InternalClient (our own services over HTTP)
// ---------------------------------------------------------------------------------------------------------

export interface InternalOptions {
  sessionHostUrl: string;   // SESSION_HOST_URL: the session host's internal control API
  supervisorUrl: string;    // SUPERVISOR_URL: starts linking a number
  token: string;            // INTERNAL_TOKEN, sent as x-internal-token
  timeoutMs?: number;
}

type FetchLike = (url: string, init: {
  method: string; headers: Record<string, string>; body: string; signal?: AbortSignal;
}) => Promise<{ status: number; arrayBuffer?(): Promise<ArrayBuffer> }>;

/** Internal HTTP to the session host and the supervisor. Non-2xx and timeouts throw; bodies never leak. */
export class HttpInternal implements InternalClient {
  constructor(private opts: InternalOptions, private fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike) {}

  private base(url: string): string {
    return String(url ?? '').replace(/\/+$/, '');
  }

  private async post(url: string, body: object): Promise<void> {
    const timeoutMs = this.opts.timeoutMs ?? INTERNAL_TIMEOUT_MS;
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-token': this.opts.token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // Node's fetch: 'TimeoutError' when the 10 s signal fires. Neither the URL nor the body is echoed.
      const name = (err as { name?: string }).name === 'TimeoutError' ? 'timeout' : 'network error';
      throw new Error(`internal request failed: ${name}`);
    }
    if (!(res.status >= 200 && res.status <= 299)) throw new Error(`internal request failed: status ${res.status}`);
    // Drain the body so the socket is released; the answer itself is not needed.
    await res.arrayBuffer?.().catch(() => undefined);
  }

  deleteForEveryone(sessionId: string, chatJid: string, waMessageId: string): Promise<void> {
    if (!UUID.test(sessionId) || typeof chatJid !== 'string' || !chatJid || typeof waMessageId !== 'string' || !waMessageId) {
      return Promise.reject(new Error('internal: invalid delete-for-everyone input'));
    }
    return this.post(`${this.base(this.opts.sessionHostUrl)}/internal/delete-for-everyone`, { sessionId, chatJid, waMessageId });
  }

  /** Like post(), but returns the host's JSON answer (the dev inject route echoes ids only). */
  async devInject(sessionId: string, body: { chatJid: string; text: string; waId?: string; fromMe?: boolean }): Promise<unknown> {
    if (!UUID.test(sessionId) || typeof body.chatJid !== 'string' || !body.chatJid || typeof body.text !== 'string') {
      throw new Error('internal: invalid dev-inject input');
    }
    const url = `${this.base(this.opts.sessionHostUrl)}/dev/inject`;
    const timeoutMs = this.opts.timeoutMs ?? INTERNAL_TIMEOUT_MS;
    let res: Response;
    try {
      res = await (this.fetchImpl as unknown as typeof fetch)(url, {
        method: 'POST',
        // The control API checks `Authorization: Bearer <INTERNAL_TOKEN>` (x-internal-token is the API's own
        // convention for the other services; the session host wants the bearer form).
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.token}` },
        body: JSON.stringify({ ...body, sessionId }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // Neither the URL nor the body is echoed (no chat jid, no message text).
      const name = (err as { name?: string }).name === 'TimeoutError' ? 'timeout' : 'network error';
      throw new Error(`internal request failed: ${name}`);
    }
    const text = await res.text().catch(() => '');
    if (!(res.status >= 200 && res.status <= 299)) throw new Error(`internal request failed: status ${res.status}`);
    try { return text ? JSON.parse(text) : null; } catch { return null; }
  }

  startLink(sessionId: string, phone: string, method: 'code' | 'qr'): Promise<void> {
    if (!UUID.test(sessionId) || (method !== 'code' && method !== 'qr')) {
      return Promise.reject(new Error('internal: invalid link input'));
    }
    let p: string;
    try { p = normalizePhone(phone); } catch { return Promise.reject(new Error('internal: invalid phone number')); }
    return this.post(`${this.base(this.opts.supervisorUrl)}/internal/sessions/${encodeURIComponent(sessionId)}/link`, { phone: p, method });
  }
}
