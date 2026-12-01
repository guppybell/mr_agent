// Claim-loop wake-up (plan 8.2 step 6): one direct, unpooled pg Client on DIRECT_DATABASE_URL runs
// `LISTEN inbox` (channel name from packages/shared/src/config.ts) and calls run() the moment a
// notification arrives; a pollMs timer is the fallback (1.5 s default) for lost notifications and a
// dropped listener. A pooler in transaction mode cannot LISTEN, hence the direct client; NOTIFY through
// it is fine (review v5). Never two run() at once: a wake-up while one is running schedules exactly one
// more. The listener reconnects with backoff while polling keeps working. Ids only in logs (CONTRACTS rule 7).
import pg from 'pg';
import { NOTIFY } from '@mr-agent/shared';

export interface ClaimerOptions {
  directUrl: string;
  pollMs?: number;
  /**
   * pg application_name of the LISTEN connection; defaults to 'wakeup_claimer'. Different surfaces must
   * not share one name: pg_stat_activity is a cluster-wide view, so a test that checks "my claimer's
   * backend is gone after stop()" would otherwise see the workers service's (or another test's) listener.
   */
  applicationName?: string;
  run: () => Promise<unknown>;
}

export interface Claimer {
  stop(): Promise<void>;
}

const MAX_BACKOFF_MS = 10_000;

export function startClaimer(o: ClaimerOptions): Claimer {
  const pollMs = o.pollMs ?? 1500;
  const applicationName = o.applicationName ?? 'wakeup_claimer';
  let stopped = false;
  let client: pg.Client | null = null;
  let backoff = 250;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let connecting: Promise<void> | null = null;
  let running: Promise<unknown> | null = null;   // the run() in flight, if any
  let rerun = false;                             // a wake-up arrived during run(): exactly one more

  /** Coalesced run(): at most one in flight; wake-ups while it runs queue a single extra pass. */
  function fire(): void {
    if (stopped || running) { rerun = true; return; }
    running = Promise.resolve()
      .then(o.run)
      .catch(() => undefined)                      // a failed pass must not kill the loop
      .then(() => {
        running = null;
        if (rerun && !stopped) { rerun = false; fire(); }
        else rerun = false;
      });
  }

  function schedule(): void {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; void connect(); }, backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }

  function connect(): Promise<void> {
    if (stopped || connecting) return connecting ?? Promise.resolve();
    connecting = (async () => {
      const c = new pg.Client({ connectionString: o.directUrl, application_name: applicationName });
      // A dropped listener surfaces in 'error'/'end'; either way the retry below re-establishes it.
      c.on('error', () => { if (client === c) { client = null; schedule(); } });
      c.on('end', () => { if (client === c) { client = null; schedule(); } });
      c.on('notification', (msg: pg.Notification) => {
        if (msg.channel === NOTIFY.inbox) fire();  // payload is ignored: data is read from the table
      });
      try {
        await c.connect();
        await c.query(`LISTEN "${NOTIFY.inbox}"`);   // same channel the pipeline NOTIFYs after the commit
        if (stopped) { await c.end().catch(() => undefined); return; }
        client = c;
        backoff = 250;                             // connected again: reset the backoff
      } catch {
        await c.end().catch(() => undefined);
        schedule();                                // could not listen: retry with backoff, never spin
      }
    })().finally(() => { connecting = null; });
    return connecting;
  }

  pollTimer = setInterval(() => fire(), pollMs);   // fallback: keeps working while the listener is down
  void connect();

  return {
    async stop() {
      stopped = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      const c = client;
      client = null;
      if (c) { await c.query('UNLISTEN *').catch(() => undefined); await c.end().catch(() => undefined); }
      await connecting?.catch(() => undefined);
      if (running) await running;                  // a run() in flight is never interrupted
    },
  };
}
