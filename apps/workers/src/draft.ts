// Draft side job (plan 8.2 step 7): after the inbox commit, the workers ask the brain for a draft over
// internal HTTP (packages/shared/src/brain.ts). The brain reads context itself, so the request carries ids only.
// Never logs anything: the body is a number and ids.
import type { DraftJob } from '@mr-agent/shared';
import type { DraftRequest } from '@mr-agent/shared';

/** The brain answered 429: the processor moves the job back to delayed with this delay, no attempt used. */
export class RateLimitedError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('rate_limited');
    this.name = 'RateLimitedError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Any other failure to get a draft (non-2xx, network error, 60 s timeout): the job is retried normally. */
export class DraftJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DraftJobError';
  }
}

export interface DraftDeps {
  brainUrl: string;
  internalToken: string;
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

/** Timeout for one brain call (plan 8.2 step 7 side job budget). */
export const DRAFT_TIMEOUT_MS = 60_000;
/** Delay before retrying when the brain sends no usable Retry-After. */
export const DEFAULT_RATE_LIMIT_MS = 30_000;

/**
 * Asks the brain for a draft: POST {brainUrl}/internal/drafts with the shared secret and
 * DraftRequest {accountId, chatId, triggerMessageId}. Resolves with the raw brain answer on 2xx.
 */
export async function handleDraftJob(job: DraftJob, deps: DraftDeps): Promise<{ status: number; body: unknown }> {
  const doFetch = deps.fetch ?? fetch;
  const body: DraftRequest = { accountId: job.accountId, chatId: job.chatId, triggerMessageId: job.messageId };
  let res: Response;
  try {
    res = await doFetch(`${deps.brainUrl.replace(/\/+$/, '')}/internal/drafts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': deps.internalToken },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
    });
  } catch (err) {
    // Network failure and the 60 s timeout both land here (AbortSignal.timeout).
    const name = err instanceof Error ? err.name : 'error';
    throw new DraftJobError(name === 'TimeoutError' ? 'brain_timeout' : 'brain_unreachable');
  }

  if (res.status === 429) {
    throw new RateLimitedError(retryAfterMs(parseRetryAfter(res.headers.get('retry-after'))));
  }
  if (!res.ok) throw new DraftJobError(`brain_status_${res.status}`);

  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

/** Seconds or milliseconds (RFC 9110 allows both) to ms; anything unknown falls back to the default. */
function parseRetryAfter(raw: string | null): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    // A bare number is seconds per RFC 9110; small values like 500 from a provider mean seconds too.
    return n * 1000;
  }
  const at = Date.parse(s);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

function retryAfterMs(ms: number | null): number {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return DEFAULT_RATE_LIMIT_MS;
  return Math.min(ms, 10 * 60_000);
}
