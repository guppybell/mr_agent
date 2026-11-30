// Contract: apps/wa-session-host/test/connection-policy.test.ts (header comment). Plan 4.11 disconnect
// codes, 4.12 health signals, 4.13 restrictions. Tables: wa_sessions, ui_events (001_core.sql).
// Offline: FakeEngine from @mr-agent/wa-engine, the SQL stand-in for S2's pipeline functions
// (test/support/sql-pipeline.ts), local Postgres 55432, Redis 6379, S3 :9000 (clients closed in afterAll).
//
// export type ConnectionAction =
//   | { kind: 'reconnect'; delayMs: number; immediate: boolean }        // caller starts again after delayMs
//   | { kind: 'stop'; reason: 'logged_out' | 'needs_relink' | 'banned' | 'needs_human'; detail: string | null };
// export interface SessionSnapshot { state: string; restriction: string; leaseHeld: boolean }
// export interface ConnectionPolicyOptions {
//   pool: Pool; accountId: string; sessionId: string;
//   engine: Pick<ChannelAdapter, 'stop' | 'logout'>; pipeline: Pick<PipelineFns, 'appendUiEvent'>;
//   wipe: () => Promise<void>;                       // deletes the login's keys on 401 only
//   now?: () => number; rand?: () => number;
//   loadSession?: () => Promise<SessionSnapshot>;    // read fresh before a disconnect decision
// }
// export interface ConnectionPolicyReport { state; needsRelink; restrictions: string[]; reconnectCount;
//   failures; lastErrorCode: number | null; wiped: number; lastAction: ConnectionAction | null }
// export class ConnectionPolicy {
//   constructor(o: ConnectionPolicyOptions)
//   handle(e: EngineEvent): Promise<ConnectionAction | null>   // null for events it does not act on
//   report(): ConnectionPolicyReport
// }
// Rules:
//  - 'open' records the open time (FailureCounter) and writes wa_sessions.state 'connected'; a close
//    records the close (a session up < 60 s counts a failure) and decides with decideDisconnect.
//  - 515 -> reconnect { delayMs: 0, immediate: true }; other reconnects -> { delayMs, immediate: delayMs === 0 }.
//  - 440 -> 'replaced' (30 s, warn alert) only while the lease is held; lease lost -> backoff reconnect.
//  - 401 -> engine.stop(), wa_sessions.state 'needs_relink', wipe() once, urgent alert; never exits.
//  - 403 -> stop(), 'restricted' + restriction_state 'restricted', urgent alert; no wipe.
//  - 500 never wipes; 411 after two retries -> stop 'needs_human'.
//  - restriction events set restriction_state (highest active; 'none' clears) and emit 'session.state'.
//  - every UI event carries ids only and goes through PipelineFns.appendUiEvent inside withTenant.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from 'redis';
import { S3Client, HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { FakeEngine } from '@mr-agent/wa-engine';
import type { EngineEvent, UiEvent } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../../packages/db/test/helpers';
import { sqlPipeline } from './support/sql-pipeline';
import { ConnectionPolicy } from '../src/connection-policy';
import type { ConnectionPolicyReport } from '../src/connection-policy';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const PREFIX = `test-j-mx36f85d-connpolicy-${Date.now()}`;
const S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:9000';
const S3_BUCKET = `connpolicy-${Date.now()}`;

const s3Creds = (): { accessKeyId: string; secretAccessKey: string } => {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), 'infra', 's3', 's3.json'), 'utf8')) as {
    identities: { credentials: { accessKey: string; secretKey: string }[] }[];
  };
  const c = cfg.identities[0].credentials[0];
  return { accessKeyId: c.accessKey, secretAccessKey: c.secretKey };
};

let db: TestDb;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
let redis: ReturnType<typeof createClient>;
let s3: S3Client;
let engine: FakeEngine;
let clock = Date.UTC(2026, 10, 29, 8, 0, 0);

beforeAll(async () => {
  db = await createTestDb();
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
  redis = createClient({ url: REDIS_URL });
  await redis.connect();
  // A unique Redis key so parallel test runs never share prefixes; removed in afterAll.
  await redis.set(`${PREFIX}:ping`, '1');
  s3 = new S3Client({ region: 'me-central-1', endpoint: S3_ENDPOINT, forcePathStyle: true, credentials: s3Creds() });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: S3_BUCKET }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: S3_BUCKET }));
  }
}, 60_000);

afterAll(async () => {
  await redis?.quit().catch(() => {});
  s3?.destroy();
  await db?.drop();
});

beforeEach(async () => {
  engine = new FakeEngine();
  await engine.start();
  clock = Date.UTC(2026, 10, 29, 8, 0, 0);
  for (const s of [A, B]) {
    await withTenant(db.app, s.accountId, c => c.query(
      "UPDATE wa_sessions SET state = 'connected', restriction_state = 'none', next_ui_seq = 1 WHERE id = $1",
      [s.sessionId]));
    await withTenant(db.app, s.accountId, c => c.query('DELETE FROM ui_events WHERE session_id = $1', [s.sessionId]));
  }
});

interface Built {
  policy: ConnectionPolicy;
  wipes: number;
  leaseHeld: boolean;
  report(): ConnectionPolicyReport;
}

/** A policy wired to FakeEngine, the SQL pipeline and an injected clock; no timers, no real waits. */
const make = (s = A, opts: { leaseHeld?: boolean } = {}): Built => {
  const state = { wipes: 0, leaseHeld: opts.leaseHeld ?? true };
  const policy = new ConnectionPolicy({
    pool: db.app,
    accountId: s.accountId,
    sessionId: s.sessionId,
    engine,
    pipeline: sqlPipeline,
    wipe: async () => { state.wipes += 1; },
    now: () => clock,
    rand: () => 0.5,
    loadSession: async () => ({ state: 'connected', restriction: 'none', leaseHeld: state.leaseHeld }),
  });
  return {
    policy,
    get wipes() { return state.wipes; },
    get leaseHeld() { return state.leaseHeld; },
    set leaseHeld(v: boolean) { state.leaseHeld = v; },
    report: () => policy.report(),
  } as Built;
};

const ev = (e: EngineEvent): EngineEvent => e;
const sessionRow = (s = A) => withTenant(db.app, s.accountId, async c => {
  const r = await c.query<{ state: string; restriction_state: string }>(
    'SELECT state, restriction_state FROM wa_sessions WHERE id = $1', [s.sessionId]);
  return r.rows[0];
});
const uiEvents = (s = A) => withTenant(db.app, s.accountId, async c => {
  const r = await c.query<{ type: string; payload_ref: UiEvent }>(
    'SELECT type, payload_ref FROM ui_events WHERE session_id = $1 ORDER BY seq', [s.sessionId]);
  return r.rows;
});

/** No UI event anywhere may carry message text or a phone number (ids only). */
const assertIdsOnly = (rows: { payload_ref: UiEvent }[]) => {
  for (const r of rows) {
    const keys = Object.keys(r.payload_ref as object);
    expect(keys.some(k => /text|phone|body|message$/i.test(k))).toBe(false);
    expect(JSON.stringify(r.payload_ref)).not.toMatch(/@s\.whatsapp\.net|@g\.us|\d{10,}/);
  }
};

describe('disconnect codes (plan 4.11)', () => {
  it('515 reconnects at once and resets nothing', async () => {
    const p = make();
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    expect((await sessionRow()).state).toBe('connected');
    const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code: 515 }));
    expect(a).toEqual({ kind: 'reconnect', delayMs: 0, immediate: true });
    expect(p.report().failures).toBe(1);
    expect((await sessionRow()).state).toBe('connecting');
  });

  it('428, 408, 500 and unknown codes reconnect with backoff; 500 never wipes', async () => {
    for (const code of [428, 408, 500, undefined, 999]) {
      const p = make();
      await p.policy.handle(ev({ type: 'connection', state: 'open' }));
      const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code }));
      expect(a?.kind).toBe('reconnect');
      expect(a && a.kind === 'reconnect' ? a.delayMs : -1).toBeGreaterThanOrEqual(0);
      if (code === 428) expect(a).toEqual({ kind: 'reconnect', delayMs: 500, immediate: false });
      expect(p.wipes).toBe(0);
    }
  });

  it('503 waits longer than 428 does', async () => {
    const p = make();
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code: 503 }));
    // attempt 0 + 2 -> cap 4 s, rand 0.5 -> 2 s, versus 0.5 s for 428
    expect(a).toEqual({ kind: 'reconnect', delayMs: 2000, immediate: false });
  });

  it('resets the failure counter only after a stable open', async () => {
    const p = make();
    const opened = clock;
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    clock = opened + 10_000;
    await p.policy.handle(ev({ type: 'connection', state: 'close', code: 428 }));
    expect(p.report().failures).toBe(1);
    // Flapping: open for 10 s and close again does not reset.
    const reopened = clock;
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    clock = reopened + 10_000;
    await p.policy.handle(ev({ type: 'connection', state: 'close', code: 428 }));
    expect(p.report().failures).toBe(2);
    // Stable: 90 s up, then a close resets the counter before counting.
    const stable = clock;
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    clock = stable + 90_000;
    await p.policy.handle(ev({ type: 'connection', state: 'close', code: 428 }));
    expect(p.report().failures).toBe(1);
    expect(p.report().reconnectCount).toBe(3);
  });

  it('a close with no preceding open is one failed attempt', async () => {
    const p = make();
    const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code: 428 }));
    expect(a?.kind).toBe('reconnect');
    expect(p.report().failures).toBe(1);
  });

  it('440 reconnects slowly and alerts while we hold the lease, backoff reconnect when we lost it', async () => {
    const p = make(A, { leaseHeld: true });
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code: 440 }));
    expect(a).toEqual({ kind: 'reconnect', delayMs: 30_000, immediate: false });
    const rows = await uiEvents();
    expect(rows.map(r => r.type)).toContain('alert');
    assertIdsOnly(rows);

    const q = make(A, { leaseHeld: false });
    await q.policy.handle(ev({ type: 'connection', state: 'open' }));
    const b = await q.policy.handle(ev({ type: 'connection', state: 'close', code: 440 }));
    expect(b?.kind).toBe('reconnect');
    expect(b && b.kind === 'reconnect' ? b.delayMs : -1).toBeLessThan(30_000);
  });
});

describe('401 logged out (plan 4.11)', () => {
  it('stops, sets needs_relink, wipes once, tells the agent, never exits', async () => {
    const p = make();
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    engine.close(401);
    const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code: 401 }));
    expect(a).toEqual({ kind: 'stop', reason: 'needs_relink', detail: 'logged_out' });
    expect(engine.stopCount).toBeGreaterThan(0);
    expect(p.wipes).toBe(1);
    const row = await sessionRow();
    expect(row.state).toBe('needs_relink');
    expect(row.restriction_state).toBe('none');
    const rows = await uiEvents();
    const alert = rows.find(r => r.type === 'alert');
    expect(alert?.payload_ref).toMatchObject({ type: 'alert', level: 'urgent', sessionId: A.sessionId });
    assertIdsOnly(rows);
    const r = p.report();
    expect(r.needsRelink).toBe(true);
    expect(r.wiped).toBe(1);
    // No reconnect is ever asked for.
    expect(r.lastAction?.kind).toBe('stop');
  });

  it('the wipe function is called on 401 even when it throws', async () => {
    let calls = 0;
    const policy = new ConnectionPolicy({
      pool: db.app, accountId: A.accountId, sessionId: A.sessionId, engine, pipeline: sqlPipeline,
      wipe: async () => { calls += 1; throw new Error('kms down'); },
      now: () => clock, rand: () => 0.5,
    });
    const a = await policy.handle(ev({ type: 'connection', state: 'close', code: 401 }));
    expect(calls).toBe(1);
    expect(a?.kind).toBe('stop');
    expect((await sessionRow()).state).toBe('needs_relink');
  });
});

describe('403, 411 and the 401-only wipe rule', () => {
  it('403 stops and marks the session restricted without wiping', async () => {
    const p = make();
    const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code: 403 }));
    expect(a).toEqual({ kind: 'stop', reason: 'banned', detail: 'forbidden' });
    expect(p.wipes).toBe(0);
    const row = await sessionRow();
    expect(row.state).toBe('restricted');
    expect(row.restriction_state).toBe('restricted');
    const rows = await uiEvents();
    expect(rows.find(r => r.type === 'alert')?.payload_ref).toMatchObject({ level: 'urgent' });
    assertIdsOnly(rows);
  });

  it('411 retries twice, then stops for a human; no wipe', async () => {
    const p = make();
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const a = await p.policy.handle(ev({ type: 'connection', state: 'close', code: 411 }));
      seen.push(a?.kind ?? 'null');
    }
    expect(seen).toEqual(['reconnect', 'reconnect', 'stop']);
    expect(p.report().lastAction).toEqual({ kind: 'stop', reason: 'needs_human', detail: 'multidevice_mismatch' });
    expect(p.wipes).toBe(0);
  });
});

describe('restrictions (plan 4.13)', () => {
  it('records the state, emits session.state with ids only, never restarts or wipes', async () => {
    const p = make();
    await p.policy.handle(ev({ type: 'connection', state: 'open' }));
    expect(await p.policy.handle(ev({ type: 'restriction', restriction: 'timelock' }))).toBeNull();
    expect((await sessionRow()).restriction_state).toBe('timelock');
    await p.policy.handle(ev({ type: 'restriction', restriction: 'first_warning' }));
    await p.policy.handle(ev({ type: 'restriction', restriction: 'second_warning' }));
    expect((await sessionRow()).restriction_state).toBe('second_warning');
    expect(p.report().restrictions).toEqual(['timelock', 'first_warning', 'second_warning']);
    expect(engine.stopCount).toBe(0);
    expect(p.wipes).toBe(0);
    const rows = await uiEvents();
    const states = rows.filter(r => r.type === 'session.state').map(r => r.payload_ref);
    expect(states[states.length - 1]).toEqual({
      type: 'session.state', sessionId: A.sessionId, state: 'open', restriction: 'second_warning',
    });
    assertIdsOnly(rows);

    // 'none' clears it again.
    await p.policy.handle(ev({ type: 'restriction', restriction: 'none' }));
    expect((await sessionRow()).restriction_state).toBe('none');
    expect(p.report().restrictions).toEqual([]);
  });

  it('a repeated signal of the same level does not add a second event', async () => {
    const p = make();
    await p.policy.handle(ev({ type: 'restriction', restriction: 'capped' }));
    await p.policy.handle(ev({ type: 'restriction', restriction: 'capped' }));
    const rows = await uiEvents();
    expect(rows.filter(r => r.type === 'session.state')).toHaveLength(1);
    expect(p.report().restrictions).toEqual(['capped']);
  });

  it('keeps tenants apart', async () => {
    const p = make(B);
    await p.policy.handle(ev({ type: 'restriction', restriction: 'first_warning' }));
    expect((await sessionRow(B)).restriction_state).toBe('first_warning');
    expect((await sessionRow(A)).restriction_state).toBe('none');
    expect((await uiEvents(A)).length).toBe(0);
    expect(p.report().restrictions).toEqual(['first_warning']);
  });

  it('ignores events it does not act on', async () => {
    const p = make();
    expect(await p.policy.handle(ev({ type: 'history_progress', percent: 10, done: false }))).toBeNull();
    expect((await sessionRow()).state).toBe('connected');
  });
});
