// Entry point of the brain HTTP service (docs/sessions/S3-brain.md item 4): `tsx src/main.ts`.
//
// Wires the environment to the pipeline:
// - INTERNAL_TOKEN (ENV.INTERNAL_TOKEN, packages/shared/src/config.ts): required; empty = refuse to start;
// - the app connection (APP_DATABASE_URL; DATABASE_URL only as a fallback) for the RLS pool the pipeline uses;
// - createModelClient over modelConfigFromEnv (Anthropic or Bedrock; never called in tests);
// - enqueueSend from @mr-agent/db (owned by S2). It may not be built yet: the import is dynamic, and a missing
//   or incomplete module fails clearly at startup with no draft requests served - and no send is ever made.
// - the promise-due queue (REDIS_URL, plan 8.2 step 7) via createPromiseQueue from ./promise-queue: required
//   outside fake mode; closed with the service. In fake mode it is a no-op (no Redis, no network).
// - a fake mode for local smoke tests (BRAIN_FAKE=1): a model client that refuses every call, no network;
//   a local fake model (BRAIN_FAKE_MODEL=1, used by scripts/dev-all.mjs next to BRAIN_FAKE=1) answers like
//   the real models without network or spend, so the local stack produces drafts (see fakeModel below).
//
// Logs carry ids and codes only (CONTRACTS 1.7): never message text, phone numbers, tokens or error messages.

import type { DraftRequest, DraftResult } from '@mr-agent/shared';
import { PORTS } from '@mr-agent/shared';
import type { EnqueueSend, ModelClient } from '@mr-agent/brain';
import { createBrainServer, consoleLogger, redactToken, type BrainLogger, type BrainServer } from './server';
import { createPromiseQueue, type PromiseQueue } from './promise-queue';

export interface MainDeps {
  env: Record<string, string | undefined>;
  logger?: BrainLogger;
  /** Test seam: replaces the real model client (Anthropic/Bedrock). */
  model?: ModelClient;
  /** Test seam: what `import('@mr-agent/db')` would return. */
  dbModule?: Record<string, unknown>;
  /** Test seam: replaces the dynamic `import('@mr-agent/db')` (used when `dbModule` is not given). */
  importer?: () => Promise<unknown>;
  /** Test seam: replaces the Redis-backed promise-due queue (used when `BRAIN_FAKE=1` is not set). */
  promiseQueue?: PromiseQueue;
  /** Test seam: fixed port for the HTTP service; 0 = any free port. Default: BRAIN_PORT env or PORTS.brain. */
  port?: number;
}

/** Fixed error codes so startup failures can be logged without any error text. */
export type StartupErrorCode =
  | 'missing_token' | 'missing_database_url' | 'missing_redis_url' | 'db_module_missing' | 'enqueue_send_missing';

export class StartupError extends Error {
  readonly code: StartupErrorCode;
  constructor(code: StartupErrorCode) {
    // Deliberately no detail beyond the code: this message may reach a log.
    super(`brain: startup failed (${code})`);
    this.name = 'StartupError';
    this.code = code;
  }
}

/** Validates what came out of @mr-agent/db without importing its (not yet built) types. */
export function resolveEnqueueSend(db: Record<string, unknown>): EnqueueSend {
  if (typeof db.enqueueSend !== 'function' || typeof db.withTenant !== 'function') {
    throw new StartupError('enqueue_send_missing');
  }
  return db.enqueueSend as EnqueueSend;
}

/** Dynamic import of @mr-agent/db: a missing package (not built yet) fails clearly, never halfway. */
export async function loadDbModule(importer: () => Promise<unknown> = () => import('@mr-agent/db')): Promise<Record<string, unknown>> {
  try {
    return (await importer()) as Record<string, unknown>;
  } catch {
    throw new StartupError('db_module_missing');
  }
}

export interface BrainApp {
  service: BrainServer;
  port: number;
  /** Stops the server and drains the connection pool. */
  close(): Promise<void>;
}

interface PipelineParts {
  model: ModelClient;
  enqueueSend: EnqueueSend | null;
  enqueuePromiseDue: (job: { accountId: string; promiseId: string }, delayMs: number) => Promise<unknown>;
  brain: typeof import('@mr-agent/brain');
}

/** The pipeline's deps: the brain's own seams plus the fresh state of the connection pool. */
async function draftReplyWith(pool: import('pg').Pool, req: DraftRequest, parts: PipelineParts): Promise<DraftResult> {
  // Without S2's enqueueSend there is nothing to send with: the draft is computed and held, never sent.
  const enqueueSend: EnqueueSend = parts.enqueueSend ?? (async () => ({ messageId: '', created: false }));
  return parts.brain.draftReply(
    {
      pool,
      model: parts.model,
      enqueueSend,
      enqueuePromiseDue: parts.enqueuePromiseDue,
      now: () => new Date(),
      rand: Math.random,
      facts: parts.brain.listingFactsSource,
      groupInfo: parts.brain.groupsTableSource,
    },
    req,
  );
}

/**
 * Local scripts/dev-all.mjs only (BRAIN_FAKE_MODEL=1): the fake model client from @mr-agent/brain, scripted
 * exactly as a healthy provider would answer - no network, no spend. Every call is still logged with ids and
 * purposes only. Without it the fake mode refuses every call, so the local stack would never show a draft.
 */
function fakeModel(brain: typeof import('@mr-agent/brain')): ModelClient {
  return brain.fakeModel({
    needed: brain.neededReply(),
    draft: brain.modelReply('Sure, let me confirm and come back to you shortly.'),
    draft_hard: brain.modelReply('Sure, let me confirm and come back to you shortly.'),
    classify: brain.categoryReply('routine'),
  });
}

/**
 * Builds and starts the whole service. Throws StartupError with a code when the environment or the
 * dependencies are not ready: nothing listens, nothing sends.
 */
export async function startBrain(deps: MainDeps): Promise<BrainApp> {
  const env = deps.env;
  const log = deps.logger ?? consoleLogger();

  // 1. Auth: an empty token is a misconfiguration (the server also refuses on its own).
  const token = env.INTERNAL_TOKEN ?? '';
  if (!token.trim()) throw new StartupError('missing_token');
  const fake = env.BRAIN_FAKE === '1';
  if (fake) log.info('brain.fake_mode');

  // 2. Database: app_user for everything the pipeline does (RLS applies). CONTRACTS rule 6: never fall back
  //    to DATABASE_URL, which is the owner role: RLS would be bypassed.
  const url = env.APP_DATABASE_URL;
  if (!url) throw new StartupError('missing_database_url');

  // 3. The promise-due queue (plan 8.2 step 7): brain -> workers over Redis. Outside fake mode REDIS_URL is
  //    required; an unreachable Redis fails startup here (createPromiseQueue throws), never halfway.
  const redisUrl = env.REDIS_URL;
  if (!fake && !redisUrl) throw new StartupError('missing_redis_url');
  const promiseQueue: PromiseQueue | null = fake
    ? null
    : deps.promiseQueue ?? await createPromiseQueue(redisUrl!);

  // 4. enqueueSend from S2, loaded dynamically: the pipeline package may not be built yet.
  const dbModule = deps.dbModule ?? (fake ? {} : await loadDbModule(deps.importer));
  const enqueueSend = fake ? null : resolveEnqueueSend(dbModule);

  // 5. The brain pipeline and the model client (real settings from the environment; never called in tests).
  const brain = await import('@mr-agent/brain');
  const model: ModelClient = deps.model ?? (fake
    ? (env.BRAIN_FAKE_MODEL === '1'
        ? fakeModel(brain)
        : { async call() { log.error('brain.fake_model_called'); throw new Error('fake model'); } })
    : brain.createModelClient(brain.modelConfigFromEnv(env)));

  const pg = (await import('pg')).default;
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  // A pool error has no request to answer; log the class only and keep serving.
  pool.on('error', () => log.error('brain.pool_error'));

  // The workers' promise-due queue: real in every non-fake start; in fake mode record only, never drop silently.
  const enqueuePromiseDue = async (job: { accountId: string; promiseId: string }, delayMs: number) => {
    if (!promiseQueue) {
      log.info('brain.promise_due_not_scheduled', { accountId: job.accountId, promiseId: job.promiseId, delayMs });
      return { scheduled: false };
    }
    await promiseQueue.enqueuePromiseDue({ accountId: job.accountId, promiseId: job.promiseId }, delayMs);
    return { scheduled: true };
  };

  const draft = (req: DraftRequest) => draftReplyWith(pool, req, { model, enqueueSend, enqueuePromiseDue, brain });

  const service = createBrainServer({
    token,
    draft,
    host: '127.0.0.1',
    port: deps.port ?? (env.BRAIN_PORT ? Number(env.BRAIN_PORT) : PORTS.brain),
    logger: log,
  });
  const { port } = await service.listen();
  log.info('brain.ready', { port, token: redactToken(token), fake });
  return {
    service,
    port,
    async close() {
      await service.close();
      await pool.end();
      // Close the Redis connection last: a failing queue close must not keep the pool open.
      if (promiseQueue) await promiseQueue.close().catch(() => undefined);
    },
  };
}

/** Process entry: starts the service and stops it on SIGINT/SIGTERM. */
export async function main(): Promise<void> {
  const log = consoleLogger();
  let app: BrainApp;
  try {
    app = await startBrain({ env: process.env, logger: log });
  } catch (err) {
    const code = err instanceof StartupError ? err.code : 'unexpected';
    // Code only: an error message could hold a connection string with a password.
    log.error('brain.start_failed', { code });
    process.exitCode = 1;
    return;
  }
  const stop = async () => {
    log.info('brain.stopping');
    await app.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// Run only as a script (`tsx src/main.ts`), never when imported by tests.
if (process.argv[1] && /(^|[\\/])main\.[cm]?[jt]s$/.test(process.argv[1])) {
  void main();
}
