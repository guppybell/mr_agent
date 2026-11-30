// Tests for the claim-loop wake-up (plan 8.2 step 6) against real Postgres (createTestDb):
// - a NOTIFY on the inbox channel (payload = chatId, what ingestMessage sends) wakes run() within 300 ms;
// - with no NOTIFY, run() still happens on the polling fallback;
// - wake-ups arriving while a run() is in flight coalesce: exactly one more pass afterwards;
// - stop() ends the timer and the direct client and awaits a run() in flight (clean shutdown).
// Ids only: nothing here prints message text, phone numbers or tokens.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { NOTIFY } from '@mr-agent/shared';
import { startClaimer } from '../src/wakeup';
import { createTestDb } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';

let dbh: TestDb;
let directUrl = '';

beforeAll(async () => {
  dbh = await createTestDb();
  directUrl = (dbh.app as unknown as { options: { connectionString: string } }).options.connectionString;
}, 120_000);

afterAll(async () => { await dbh.drop(); }, 120_000);

/** Waits until cond() is true, polling quickly. */
async function until(cond: () => boolean | Promise<boolean>, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not reached in time');
    await new Promise(r => setTimeout(r, 10));
  }
}

/** Waits for the claimer's LISTEN backend, then a beat so the LISTEN itself is registered server-side. */
async function waitListener(ms = 5_000): Promise<void> {
  await until(async () => (await listenerPid()) !== null, ms);
  await new Promise(r => setTimeout(r, 100));
}

/** Holds one run() open until release() is called (a plain wrapper defeats type narrowing). */
function gate(): { release(): void; wait(): Promise<void> } {
  let open: (() => void) | null = null;
  return {
    release: () => { open?.(); open = null; },
    wait: () => new Promise<void>(r => { open = r; }),
  };
}

/** The Postgres backend of the claimer's direct LISTEN connection (its pid), or null. */
async function listenerPid(): Promise<number | null> {
  const c = new pg.Client({ connectionString: directUrl });
  await c.connect();
  try {
    const r = await c.query<{ pid: number | null }>(
      "SELECT pid FROM pg_stat_activity WHERE application_name = 'wakeup_claimer' AND state = 'idle'",
    );
    return r.rows[0]?.pid ?? null;
  } finally { await c.end(); }
}

/** NOTIFYs on the inbox channel, as the pipeline does after the ingest commit (payload = chatId). */
async function notifyInbox(chatId: string): Promise<void> {
  const c = new pg.Client({ connectionString: directUrl });
  await c.connect();
  try { await c.query('SELECT pg_notify($1, $2)', [NOTIFY.inbox, chatId]); } finally { await c.end(); }
}

describe('startClaimer: LISTEN wake-up with polling fallback', () => {
  it('a NOTIFY wakes run() within 300 ms', async () => {
    const run = vi.fn(async () => undefined);
    const claimer = startClaimer({ directUrl, pollMs: 10_000, run });
    try {
      await waitListener();
      const chatId = '11111111-2222-4222-8222-000000000001';
      const t0 = Date.now();
      await notifyInbox(chatId);
      await until(() => run.mock.calls.length > 0, 300);
      expect(Date.now() - t0).toBeLessThan(300);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { await claimer.stop(); }
    expect(run).toHaveBeenCalledTimes(1);                              // stop() ends the poll fallback too
  });

  it('with no NOTIFY, run() still happens on the poll', async () => {
    const run = vi.fn(async () => undefined);
    const claimer = startClaimer({ directUrl, pollMs: 80, run });
    try {
      await until(() => run.mock.calls.length >= 2, 2_000);
    } finally { await claimer.stop(); }
  });

  it('wake-ups while a run() is in flight coalesce into exactly one more pass', async () => {
    const g = gate();
    const calls: number[] = [];
    const run = vi.fn(async () => {
      calls.push(1);
      if (calls.length === 1) await g.wait();                          // first pass is held open
    });
    const claimer = startClaimer({ directUrl, pollMs: 10_000, run });
    try {
      await waitListener();
      await notifyInbox('11111111-2222-4222-8222-000000000002');
      await until(() => calls.length === 1, 5_000);                    // pass 1 running, held open
      // Three wake-ups land while pass 1 runs: they must coalesce, not run now and not queue three.
      await notifyInbox('11111111-2222-4222-8222-000000000003');
      await notifyInbox('11111111-2222-4222-8222-000000000004');
      await notifyInbox('11111111-2222-4222-8222-000000000005');
      await new Promise(r => setTimeout(r, 250));
      expect(calls.length).toBe(1);                                    // never two run() at once
      g.release();
      await until(() => calls.length === 2, 2_000);                    // exactly one more pass after it
      await new Promise(r => setTimeout(r, 150));
      expect(calls.length).toBe(2);                                    // ... and not a third
    } finally { await claimer.stop(); }
    expect(run.mock.calls.length).toBe(2);
  });

  it('stop() is clean: timer and client closed, a run() in flight is awaited', async () => {
    const g = gate();
    let finished = 0;
    const run = vi.fn(async () => {
      if (finished === 0) { finished += 1; await g.wait(); }           // hold the first pass open
      finished += 1;
    });
    const claimer = startClaimer({ directUrl, pollMs: 60, run });
    await until(() => finished === 1, 2_000);                          // first pass in flight
    const stopping = claimer.stop();                                   // stop() must await it
    let settled = false;
    void stopping.then(() => { settled = true; });
    await new Promise(r => setTimeout(r, 100));
    expect(settled).toBe(false);                                       // stop() waits for run()
    g.release();
    await stopping;
    expect(finished).toBe(2);                                          // the held pass ran to completion
    expect(await listenerPid()).toBeNull();                            // the direct client is gone
    await new Promise(r => setTimeout(r, 150));                        // no stray poll would fire now
  });
});
