// Soak runner (plan 13 item 1): argument parsing, the soak_runs record under RLS, and one very short fake-mode
// run end to end (real CLI, real Postgres) that must exit 0 with nothing missed, duplicated or reordered.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { withTenant } from '@mr-agent/db';
import { parseArgs, recordRun } from '../run';
import { analyzeSoak, type SentRecord, type StoredRecord } from '../src/ledger';
import { generateTraffic } from '../src/traffic';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/** tsx's CLI entry, found through the .bin shim's sibling .pnpm folder (works with pnpm's layout). */
const tsxCli = (): string => {
  const shim = readFileSync(join(repoRoot, 'node_modules/.bin/tsx'), 'utf8');
  const m = /\.pnpm\/(tsx@[^/\\]+)\/node_modules\/tsx\/dist\/cli\.mjs/.exec(shim);
  if (!m) throw new Error('tsx CLI not found in node_modules/.bin/tsx');
  return join(repoRoot, 'node_modules/.pnpm', m[1], 'node_modules/tsx/dist/cli.mjs');
};

describe('parseArgs', () => {
  it('reads --key value pairs, booleans and numbers', () => {
    expect(parseArgs(['--profiles', 'quiet,busy', '--sim-minutes', '5', '--keep']))
      .toEqual({ profiles: 'quiet,busy', 'sim-minutes': '5', keep: true });
  });
  it('a flag followed by another flag is true; bare words are ignored; last value wins', () => {
    expect(parseArgs(['junk', '--real', '--speed', '600', '--speed', '-5'])).toEqual({ real: true, speed: '-5' });
    expect(parseArgs([])).toEqual({});
  });
});

describe('soak runner against the local stack', () => {
  let db: TestDb;
  let A: { accountId: string; sessionId: string };
  let B: { accountId: string; sessionId: string };
  beforeAll(async () => {
    db = await createTestDb();
    A = await seedAccount(db, 'soak-run-A');
    B = await seedAccount(db, 'soak-run-B');
  }, 60_000);
  afterAll(async () => { await db?.drop(); });

  it('recordRun writes the report to soak_runs for its tenant only', async () => {
    // A small real ledger: 3 sent keys, 1 stored twice, 1 missing, 1 out of order -> a failing report.
    const sent: SentRecord[] = [
      { chatKey: 'c1', waId: 'm1', order: 1, sentAtMs: 1000 },
      { chatKey: 'c1', waId: 'm2', order: 2, sentAtMs: 2000 },
      { chatKey: 'c1', waId: 'm3', order: 3, sentAtMs: 3000 },
      { chatKey: 'c2', waId: 'm4', order: 1, sentAtMs: 4000 },
    ];
    const stored: StoredRecord[] = [
      { chatKey: 'c1', waId: 'm1', seq: 2, storedAtMs: 1500 },
      { chatKey: 'c1', waId: 'm2', seq: 1, storedAtMs: 1600 },
      { chatKey: 'c1', waId: 'm1', seq: 2, storedAtMs: 1700 },
    ];
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const report = analyzeSoak({ sent, stored, reconnects: [{ sessionKey: 'p', atMs: 1, planned: false, downMs: 5000 }],
      memory: [{ sessionKey: 'p', atMs: 0, rssBytes: 1000 }, { sessionKey: 'p', atMs: 3_600_000, rssBytes: 2000 }] });
    expect(report).toMatchObject({ missed: 2, duplicated: 1, outOfOrder: 1, pass: false });

    const id = await recordRun(db.app, A.accountId, A.sessionId, 'fake', 'busy', startedAt, report);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const row = (await withTenant(db.app, A.accountId, c => c.query(
      'SELECT account_id, session_id, kind, profile, sent, stored, missed, duplicated, out_of_order, reconnects_unplanned, max_rss_bytes, pass, report, finished_at FROM soak_runs WHERE id = $1',
      [id]))).rows[0];
    expect(row).toMatchObject({ account_id: A.accountId, session_id: A.sessionId, kind: 'fake', profile: 'busy',
      sent: 4, stored: 3, missed: 2, duplicated: 1, out_of_order: 1, reconnects_unplanned: 1, pass: false });
    expect(Number(row.max_rss_bytes)).toBe(2000);
    expect(row.finished_at).toBeInstanceOf(Date);
    expect(row.report.latencyMs).toBeDefined();
    // RLS: the other tenant sees nothing, and cannot file a run under the first tenant's account.
    expect((await withTenant(db.app, B.accountId, c => c.query('SELECT count(*)::int n FROM soak_runs'))).rows[0].n).toBe(0);
    await expect(withTenant(db.app, B.accountId, c => c.query(
      "INSERT INTO soak_runs (account_id, kind, profile) VALUES ($1, 'fake', 'busy')", [A.accountId])))
      .rejects.toThrow(/row-level security/);
  }, 30_000);

  it('a very short fake-mode run exits 0 with missed=0, duplicated=0, outOfOrder=0', async () => {
    const run = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
      // Never shell out through a file: keep both pipes in memory. A modest heap makes the child start reliably on a
      // loaded machine (many parallel workers) and is plenty for this short run.
      const child = spawn(process.execPath, ['--max-old-space-size=512', tsxCli(), join(repoRoot, 'scripts/soak/run.ts'), ...args],
        { cwd: repoRoot, env: { ...process.env, NO_COLOR: '1' } });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += String(d); });
      child.stderr.on('data', d => { err += String(d); });
      const timer = setTimeout(() => child.kill(), 120_000);
      child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
    });
    const { code, out, err } = await run(['--profiles', 'quiet', '--sim-minutes', '6', '--speed', '600', '--seed', '3']);
    expect(err).toBe('');
    const lines = out.trim().split(/\r?\n/).map(l => JSON.parse(l) as Record<string, unknown>);
    expect(code).toBe(0);
    const session = lines.find(l => l.profile === 'quiet');
    expect(session).toMatchObject({ missed: 0, duplicated: 0, outOfOrder: 0, pass: true });
    expect(session!.sent).toBe(generateTraffic({ profile: 'quiet', seed: 3, durationMs: 6 * 60_000, sessionKey: 'quiet' }).length);
    expect(session!.stored).toBe(session!.sent);
    expect(lines[lines.length - 1]).toMatchObject({ summary: 'PASS', sessions: 1, database: 'dropped' });
  }, 150_000);
});
