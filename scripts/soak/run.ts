// Soak-test harness (plan 13, the launch gate). Lead-written (S7).
//
// FAKE mode (default, runs now against the local stack):
//   node_modules/.bin/tsx scripts/soak/run.ts [--profiles quiet,busy,group] [--sim-minutes 120] [--speed 120]
//        [--seed 1] [--dup-rate 0.05] [--reconnect-every-min 50] [--keep]
//   Creates a throwaway database on the local Postgres (TEST_ADMIN_URL, default the docker-compose one), one
//   account + session per profile, generates seeded traffic, replays it in compressed time (speed = simulated
//   seconds per real second) through the ingest step (the real pipeline's ingestMessage once merged, else the
//   documented stand-in), injects the ~50-minute planned reconnect of Baileys rc14 (plan 13 item 6), samples memory,
//   then reads the rows back and counts missed / duplicated / out-of-order messages, latency and reconnects.
//   Each session's result is written to soak_runs. Exit code 0 = every session passed the gate, 1 = a failure.
//
// REAL mode (later, with a spare number; plan 13 item 1):
//   APP_DATABASE_URL=... tsx scripts/soak/run.ts --real --account <uuid> --session <uuid> --profile busy
//        --sent-log sent.jsonl [--reconnect-log reconnects.jsonl] [--memory-log memory.jsonl]
//   sent.jsonl is written on the OTHER side of each test conversation (the second account), one JSON line per
//   message: {"chatKey":"9715...@s.whatsapp.net","waId":"3EB0...","order":1,"sentAtMs":1764400000000}.
//   reconnects.jsonl / memory.jsonl come from the session host's health log (ReconnectRecord / MemorySample).
//   The stored side is read from the real database as app_user under RLS. Nothing is replayed.
//
// Output: one JSON line per session (ids and counts only, never message text), then a summary line.
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { withTenant } from '@mr-agent/db';
import { createTestDb, seedAccount, type TestDb } from '../../packages/db/test/helpers';
import { analyzeSoak, type SentRecord, type ReconnectRecord, type MemorySample, type SoakReport } from './src/ledger';
import { generateTraffic, type Profile, type TrafficItem } from './src/traffic';
import { ingestOnce, pickIngest, readStored } from './src/sink';

export function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) out[k] = true; else { out[k] = v; i++; }
  }
  return out;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function recordRun(pool: pg.Pool, accountId: string, sessionId: string, kind: 'fake' | 'real', profile: string,
  startedAt: Date, r: SoakReport): Promise<string> {
  const maxRss = r.memory.reduce((m, x) => Math.max(m, x.maxRssBytes), 0) || null;
  const row = await withTenant(pool, accountId, db => db.query<{ id: string }>(
    `INSERT INTO soak_runs (account_id, session_id, kind, profile, started_at, finished_at, sent, stored, missed, duplicated, out_of_order,
       p95_latency_ms, reconnects_planned, reconnects_unplanned, longest_outage_ms, max_rss_bytes, pass, report)
     VALUES ($1,$2,$3,$4,$5,now(),$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [accountId, sessionId, kind, profile, startedAt, r.sent, r.stored, r.missed, r.duplicated, r.outOfOrder, Math.round(r.latencyMs.p95),
      r.reconnects.planned, r.reconnects.unplanned, r.reconnects.longestUnplannedMs, maxRss, r.pass, JSON.stringify(r)]));
  return row.rows[0].id;
}

interface FakeSession { profile: Profile; accountId: string; sessionId: string; traffic: TrafficItem[];
  reconnects: ReconnectRecord[]; memory: MemorySample[] }

async function replay(db: TestDb, s: FakeSession, speed: number, reconnectEveryMs: number, t0: number) {
  const ingest = pickIngest().fn;
  let nextReconnect = reconnectEveryMs > 0 ? reconnectEveryMs : Infinity;
  for (const item of s.traffic) {
    // Planned reconnect (rc14 cycles about every 50 minutes): the socket drops for ~3 simulated seconds.
    while (item.atMs >= nextReconnect) {
      const downMs = 3000;
      s.reconnects.push({ sessionKey: s.profile, atMs: nextReconnect, planned: true, downMs });
      await sleep(downMs / speed);
      nextReconnect += reconnectEveryMs;
    }
    const due = t0 + item.atMs / speed;
    const wait = due - Date.now();
    if (wait > 0) await sleep(wait);
    for (let d = 0; d < item.deliveries; d++) {
      await ingestOnce(db.app, s.accountId, {
        sessionId: s.sessionId, chatJid: item.chatKey, chatKind: item.chatKind, waMessageId: item.waId, fromMe: false,
        senderJid: item.chatKind === 'dm' ? item.chatKey : '971559000000@s.whatsapp.net', type: 'text', text: null,
        waTs: new Date(), source: 'live',
      }, ingest);
    }
  }
}

async function fakeMode(args: Record<string, string | true>) {
  const profiles = String(args.profiles ?? 'quiet,busy,group').split(',') as Profile[];
  const simMinutes = Number(args['sim-minutes'] ?? 120);
  const speed = Number(args.speed ?? 120);
  const seed = Number(args.seed ?? 1);
  const dupRate = Number(args['dup-rate'] ?? 0.05);
  const reconnectEveryMs = Number(args['reconnect-every-min'] ?? 50) * 60_000;
  const db = await createTestDb();
  let allPass = true;
  try {
    const sessions: FakeSession[] = [];
    for (const [i, profile] of profiles.entries()) {
      const { accountId, sessionId } = await seedAccount(db, `soak-${profile}`);
      const traffic = generateTraffic({ profile, seed: seed + i, durationMs: simMinutes * 60_000, sessionKey: profile, dupRate });
      sessions.push({ profile, accountId, sessionId, traffic, reconnects: [], memory: [] });
    }
    const startedAt = new Date();
    const t0 = Date.now();
    const sampler = setInterval(() => {
      const rss = process.memoryUsage().rss;
      const atMs = (Date.now() - t0) * speed;   // memory samples are in simulated time, like traffic atMs
      for (const s of sessions) s.memory.push({ sessionKey: s.profile, atMs, rssBytes: rss });
    }, 2000);
    try {
      await Promise.all(sessions.map(s => replay(db, s, speed, reconnectEveryMs, t0)));
    } finally { clearInterval(sampler); }
    for (const s of sessions) {
      const sent: SentRecord[] = s.traffic.map(t => ({ chatKey: t.chatKey, waId: t.waId, order: t.order, sentAtMs: t0 + t.atMs / speed }));
      const stored = await readStored(db.app, s.accountId, s.sessionId);
      // Latency in a compressed replay is measured in real time against the real delivery instant.
      const report = analyzeSoak({ sent, stored, reconnects: s.reconnects, memory: s.memory });
      const runId = await recordRun(db.app, s.accountId, s.sessionId, 'fake', s.profile, startedAt, report);
      allPass &&= report.pass;
      console.log(JSON.stringify({ runId, profile: s.profile, ingest: pickIngest().which, sent: report.sent, stored: report.stored,
        missed: report.missed, duplicated: report.duplicated, outOfOrder: report.outOfOrder, p95LatencyMs: report.latencyMs.p95,
        reconnects: report.reconnects, maxRssBytes: report.memory[0]?.maxRssBytes ?? null, pass: report.pass, failures: report.failures }));
    }
    console.log(JSON.stringify({ summary: allPass ? 'PASS' : 'FAIL', simMinutes, speed, sessions: sessions.length, database: args.keep ? db.name : 'dropped' }));
  } finally {
    if (!args.keep) await db.drop();
    else { await db.app.end(); await db.owner.end(); }
  }
  return allPass;
}

const readJsonl = <T>(path: string | true | undefined): T[] =>
  typeof path === 'string' ? readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l) as T) : [];

async function realMode(args: Record<string, string | true>) {
  const url = process.env.APP_DATABASE_URL;
  if (!url) throw new Error('APP_DATABASE_URL (app_user) is required in --real mode');
  const accountId = String(args.account), sessionId = String(args.session);
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const sent = readJsonl<SentRecord>(args['sent-log']);
    if (!sent.length) throw new Error('--sent-log with at least one line is required');
    const from = Math.min(...sent.map(s => s.sentAtMs)) - 60_000;
    const stored = (await readStored(pool, accountId, sessionId)).filter(s => s.storedAtMs >= from);
    const report = analyzeSoak({ sent, stored, reconnects: readJsonl(args['reconnect-log']), memory: readJsonl(args['memory-log']) });
    const runId = await recordRun(pool, accountId, sessionId, 'real', String(args.profile ?? 'custom'), new Date(from), report);
    console.log(JSON.stringify({ runId, ...report, missedIds: report.missedIds.length, duplicatedIds: report.duplicatedIds.length }));
    return report.pass;
  } finally { await pool.end(); }
}

const isMain = process.argv[1] && /run\.ts$/.test(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  (args.real ? realMode(args) : fakeMode(args))
    .then(ok => process.exit(ok ? 0 : 1))
    .catch(err => { console.error(`soak: ${(err as Error).message}`); process.exit(2); });
}
