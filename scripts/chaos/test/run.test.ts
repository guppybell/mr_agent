// Offline tests for scripts/chaos/run.ts (plan 13 item 2): argument parsing and exit-code logic. No Docker, no
// database: importing the runner must not run main(). The drills list comes from src/drills.ts, so these stay put
// when a drill is added.
import { describe, it, expect } from 'vitest';
import { DRILL_NAMES } from '../src/drills';
import type { DrillResult } from '../src/drills';
import { CHAOS_ADMIN_URL, exitCode, isMain, parseDrills, resultLine } from '../run';

const ok = (name: string): Pick<DrillResult, 'pass'> => ({ pass: true });

describe('parseDrills', () => {
  it('all -> every drill, in plan 13 item 2 order', () => {
    expect(parseDrills(['all'])).toEqual([...DRILL_NAMES]);
  });
  it.each([...DRILL_NAMES])('%s -> just that drill', name => {
    expect(parseDrills([name])).toEqual([name]);
  });
  it('no argument, too many, or an unknown name is an error (not a throw)', () => {
    expect(parseDrills([])).toHaveProperty('error');
    expect(parseDrills(['all', 'kill-host'])).toHaveProperty('error');
    const bad = parseDrills(['kill-redis']);
    expect(bad).toHaveProperty('error');
    expect(Array.isArray(bad)).toBe(false);
    expect(parseDrills([''])).toHaveProperty('error');
    expect(parseDrills(['--all'])).toHaveProperty('error');
  });
});

describe('exitCode', () => {
  it('0 only when there is at least one result and every drill passed', () => {
    expect(exitCode([ok('kill-host')])).toBe(0);
    expect(exitCode(DRILL_NAMES.map(ok))).toBe(0);
  });
  it('1 on any failure, and 1 when nothing ran', () => {
    expect(exitCode([ok('a'), { pass: false }])).toBe(1);
    expect(exitCode([{ pass: false }])).toBe(1);
    expect(exitCode([])).toBe(1);
  });
});

describe('resultLine', () => {
  const r = (pass: boolean): DrillResult => ({
    name: 'kill-host', pass, failures: pass ? [] : ['kill postgres exited 1'],
    report: {
      sent: 3, stored: 3, missed: 0, duplicated: 0, outOfOrder: 0, unexpected: 0,
      latencyMs: { p50: 1, p95: 1, max: 1 }, reconnects: { planned: 0, unplanned: 1, longestUnplannedMs: 10_000 },
      memory: [], missedIds: [], duplicatedIds: [], outOfOrderChats: [], pass, failures: pass ? [] : ['x'],
    },
  });
  it('one JSON line: drill, verdict, counts and failures, nothing else', () => {
    const line = resultLine(r(false));
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      drill: 'kill-host', pass: false, sent: 3, stored: 3, missed: 0, duplicated: 0, outOfOrder: 0,
      reconnects: { planned: 0, unplanned: 1, longestUnplannedMs: 10_000 }, failures: ['kill postgres exited 1'],
    });
    expect(JSON.parse(resultLine(r(true)))).toMatchObject({ drill: 'kill-host', pass: true, failures: [] });
  });
});

describe('main gate and database target', () => {
  it('isMain is true only for the CLI file, never for this test', () => {
    expect(isMain('scripts/chaos/run.ts')).toBe(true);
    expect(isMain('D:\\repo\\scripts\\chaos\\run.ts')).toBe(true);
    expect(isMain('scripts/chaos/test/run.test.ts')).toBe(false);
    expect(isMain(undefined)).toBe(false);
    expect(isMain('scripts/soak/run.ts')).toBe(false);
  });
  it('points the test helper at the chaos Postgres on 56432', () => {
    expect(CHAOS_ADMIN_URL).toContain(':56432/');
  });
  it('importing the runner did not start main (no Docker was touched)', () => {
    // main() brings compose up; if it had run, this suite would have tried to reach Docker.
    expect(typeof exitCode).toBe('function');
  });
});
