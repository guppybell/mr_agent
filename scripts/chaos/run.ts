// Chaos-drill runner (plan 13 item 2, S7-ops). Lead-written contract.
//
//   tsx scripts/chaos/run.ts <drill|all>
//
// Brings up the mr-agent-chaos compose project (its own Postgres on 56432, Redis on 56379 — never the shared
// stack), creates a fresh migrated throwaway database on it, runs the named drills (src/drills.ts) against the real
// sink (scripts/soak/src/sink.ts: the pipeline's ingest once merged, else the documented stand-in) and the real
// compose helper (src/compose.ts), prints one JSON line per drill, then takes the project down. Exit 0 only if every
// drill passed; 1 = a drill failed; 2 = the harness itself failed (compose, database). Output carries ids and counts
// only, never message text or phone numbers.
//
// TEST_ADMIN_URL points packages/db/test/helpers.ts at the chaos Postgres, so that module is imported dynamically
// after the environment is set (a static import would read the default port first).
import { fileURLToPath } from 'node:url';
import { sep } from 'node:path';
import { createCompose, guardDocker, spawnRunner, type CommandRunner, type Compose } from './src/compose';
import { FakeFeed } from './src/feed';
import { DRILL_NAMES, runDrills, type DrillDeps, type DrillName, type DrillResult } from './src/drills';

/** The chaos Postgres publishes 56432 (docker-compose.chaos.yml). */
export const CHAOS_ADMIN_URL = 'postgres://mr_agent:mr_agent_dev@localhost:56432/mr_agent';

const isDrill = (s: string): s is DrillName => (DRILL_NAMES as readonly string[]).includes(s);

/** `<drill|all>` -> the drills to run, in plan order. Returns an error message instead for anything else. */
export function parseDrills(argv: readonly string[]): DrillName[] | { error: string } {
  if (argv.length !== 1) return { error: 'usage: tsx scripts/chaos/run.ts <drill|all>' };
  const [name] = argv;
  if (name === 'all') return [...DRILL_NAMES];
  if (!isDrill(name)) return { error: `unknown drill "${name}"; use one of: ${[...DRILL_NAMES, 'all'].join(', ')}` };
  return [name];
}

/** Exit code: 0 only if there is at least one result and every drill passed. */
export function exitCode(results: readonly Pick<DrillResult, 'pass'>[]): 0 | 1 {
  return results.length > 0 && results.every(r => r.pass) ? 0 : 1;
}

/** One JSON line per drill (name, verdict, counts and failures — never text). */
export function resultLine(r: DrillResult): string {
  return JSON.stringify({
    drill: r.name, pass: r.pass,
    sent: r.report.sent, stored: r.report.stored, missed: r.report.missed, duplicated: r.report.duplicated,
    outOfOrder: r.report.outOfOrder, reconnects: r.report.reconnects, failures: r.failures,
  });
}

/** Docker runner from the repo root (compose.ts expects the relative -f to resolve there). */
const dockerRunner = (): CommandRunner => {
  const base = spawnRunner();
  return argv => base(guardDocker(argv));
};

/** Local migrations folder (packages/db/migrations), as a path the docker CLI accepts. */
const migrationsDir = (): string => fileURLToPath(new URL('../../packages/db/migrations', import.meta.url));

/** `docker compose cp` the migration folder into the chaos postgres, so migrate() can read it inside the box. */
async function copyMigrations(compose: Compose): Promise<void> {
  const code = await compose.run('cp', migrationsDir(), 'postgres:/app/migrations');
  if (code !== 0) throw new Error(`copying migrations exited ${code}`);
}

async function waitForPostgres(compose: Compose, attempts = 20): Promise<void> {
  for (let i = 1; i <= attempts; i++) {
    if ((await compose.run('exec', 'postgres', 'pg_isready', '-U', 'mr_agent', '-d', 'mr_agent')) === 0) return;
    await new Promise<void>(r => setTimeout(r, 1000));
  }
  throw new Error('chaos postgres never became ready');
}

export async function main(argv: readonly string[]): Promise<number> {
  const names = parseDrills(argv);
  if (!Array.isArray(names)) { console.error(`chaos: ${names.error}`); return 2; }
  const compose = createCompose(dockerRunner());
  let db: Awaited<ReturnType<typeof import('../../packages/db/test/helpers').createTestDb>> | undefined;
  let code = 2;
  try {
    if ((await compose.up()) !== 0) throw new Error('compose up failed');
    await waitForPostgres(compose);
    await copyMigrations(compose);
    process.env.TEST_ADMIN_URL = CHAOS_ADMIN_URL;
    process.env.MIGRATIONS_DIR ??= '/app/migrations';   // dynamic on purpose: helpers.ts reads TEST_ADMIN_URL on import
    const helpers = await import('../../packages/db/test/helpers');
    const { ingestOnce, readStored } = await import('../soak/src/sink');
    db = await helpers.createTestDb();
    const { accountId, sessionId } = await helpers.seedAccount(db, 'chaos');
    const deps: DrillDeps = {
      compose, feed: new FakeFeed(), accountId, sessionId, sessionKey: 's1',
      ingest: (acc, input) => ingestOnce(db!.app, acc, input),
      readStored: (acc, sess) => readStored(db!.app, acc, sess),
    };
    const results = await runDrills(deps, names);
    for (const r of results) console.log(resultLine(r));
    code = exitCode(results);
  } catch (err) {
    console.error(`chaos: ${(err as Error).message}`);   // no secrets, no text: the message is ours
  } finally {
    try { if (db) await db.drop(); } catch { /* the project goes down anyway */ }
    if ((await compose.down()) !== 0) console.error('chaos: compose down failed');
  }
  return code;
}

/** True when the given argv[1] is this file (never on import: the runner touches Docker and Postgres). */
export function isMain(entry: string | undefined): boolean {
  if (typeof entry !== 'string') return false;
  if (entry.includes(`${sep}test${sep}`)) return false;
  return /(^|[\\/])scripts[\\/]chaos[\\/]run\.[jt]s$/.test(entry);
}

if (isMain(process.argv[1])) {
  main(process.argv.slice(2)).then(c => { process.exitCode = c; }).catch(() => { process.exitCode = 2; });
}
