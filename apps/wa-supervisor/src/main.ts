// The supervisor process (plan 8.1: "session registry, leases, starting and stopping hosts, health API
// (internal); small; also runs the daily reconciliation").
//
// Env: APP_DATABASE_URL (app_user, RLS), REDIS_URL, INTERNAL_TOKEN, SUPERVISOR_RECONCILE_MS (default 15 s).
// It reconciles every tick: start hosts for the sessions that should run (one lease each), stop the rest,
// then serve the internal health API on 127.0.0.1:PORTS.supervisor. SIGTERM/SIGINT hand sessions over one
// at a time (release each lease, the next supervisor takes it): stopAll, then exit.
//
// Logs carry ids, states and counts only, never message text, phone numbers, invite codes, tokens or keys.
import { createClient } from 'redis';
import pg from 'pg';
import { PORTS } from '@mr-agent/shared';
import { SessionRegistry } from './registry';
import type { LeaseRedis } from './registry';
import { RelinkQueue } from './relink-queue';
import { createHealthApi, healthApiDeps } from './health-api';

const log = (msg: string, fields?: Record<string, unknown>) =>
  console.log(JSON.stringify({ service: 'wa-supervisor', at: new Date().toISOString(), msg, ...fields }));

async function main(): Promise<void> {
  const databaseUrl = process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('APP_DATABASE_URL is required (app_user, RLS applies)');
  const token = process.env.INTERNAL_TOKEN ?? '';
  if (!token) throw new Error('INTERNAL_TOKEN is required for the internal health API');
  const reconcileMs = Number(process.env.SUPERVISOR_RECONCILE_MS ?? 15_000);

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const redis = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' });
  redis.on('error', err => log('redis error', { error: err.message }));
  await redis.connect();

  // The redis client's promises API is the LeaseRedis surface the registry needs.
  const registry = new SessionRegistry({ pool, redis: redis as unknown as LeaseRedis, log });
  const relink = new RelinkQueue({ pool, redis });
  const api = createHealthApi({
    deps: healthApiDeps(
      registry,
      {
        listOrEmpty: () => relink.listOrEmpty(),
        clear: (sessionId, accountId) => relink.clear(sessionId, accountId),
      },
    ),
    token,
    port: PORTS.supervisor,
  });
  const port = await api.listen();
  log('health API listening', { host: '127.0.0.1', port });

  // Hoisted so stop() (bound to a signal) can clear it whatever the order.
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log('shutting down', { signal });
    if (timer) clearInterval(timer);
    await api.close().catch(() => {});
    // Deploy hand-over: release the leases one at a time (4.3).
    for (const s of registry.sessions()) await registry.stopSession(s.sessionId, 'shutdown');
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));

  const reconcile = async () => {
    try {
      const sessions = await registry.start();
      log('reconciled', { sessions: sessions.length });
    } catch (err) {
      log('reconcile failed', { error: (err as Error).message });
    }
  };
  await reconcile();
  timer = setInterval(() => void reconcile(), reconcileMs);
}

main().catch(err => {
  log('supervisor failed to start', { error: (err as Error).message });
  process.exit(1);
});
