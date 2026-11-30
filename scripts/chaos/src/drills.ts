// Chaos drills (plan 13 item 2, S7-ops). Nightly in staging: kill a session host, drop Redis for 60 seconds, restart
// Postgres, deliver the same message twice, deliver history out of order, start two hosts on one number. Each must end
// with exactly one row per message, in order (r11, r20). The monthly "needs relink in 60 s" drill needs a real phone,
// so it is not here.
//
// Every drill takes its dependencies injected (compose helper, feed, ingest function, readStored), so the tests run
// offline with in-memory fakes: no database, no Docker. compose / shared are type-only imports. The verdict comes from
// analyzeSoak (scripts/soak/src/ledger.ts) over the feed's deliveries ("sent") and the rows read back ("stored"):
// one row per message, in order -> nothing missed, nothing duplicated, nothing reordered. On top of the analyzer this
// file enforces one row per message: a message stored twice fails even when the targets allow duplicates. History
// rows carry no seq (plan 8.2), so their arrival order is not a promise and the analyzer skips them.
//
// The feed replays (redelivers) what the engine has not acked after a restart or a network cut, which is what WhatsApp
// does; every drill acks after the ingest. A machine failure the plan accepts (killed host, cut network, dropped
// Redis, Postgres restart) is recorded as a reconnect.
//
// Ids only, never message text or phone numbers, in results and logs.
import type { Compose } from './compose';
import type { FakeFeed, FeedMessage } from './feed';
import type { StoredRecord } from '../../soak/src/ledger';
import { analyzeSoak, type ReconnectRecord, type SentRecord, type SoakReport } from '../../soak/src/ledger';
import { generateTraffic } from '../../soak/src/traffic';
import type { IngestInput } from '@mr-agent/shared';

/** The drill's view of the soak sink's `readStored`, bound to a pool. */
export type ReadStored = (accountId: string, sessionId: string) => Promise<StoredRecord[]>;
/** The drill's view of the soak sink's `ingestOnce`, bound to a pool and the ingest function. */
export type IngestMsg = (accountId: string, input: IngestInput) => Promise<unknown>;

/** Injected dependencies of every drill: the tests pass in-memory fakes, a CLI passes the real ones. */
export interface DrillDeps {
  compose: Compose;          // createCompose(runner) from compose.ts, or a fake in the tests
  feed: FakeFeed;            // the fake WhatsApp feed for this session (ack + replay)
  ingest: IngestMsg;         // ingestOnce(pool, accountId, input, fn) from scripts/soak/src/sink.ts
  readStored: ReadStored;    // readStored(pool, accountId, sessionId) from scripts/soak/src/sink.ts
  accountId: string;
  sessionId: string;
  sessionKey?: string;       // short id used in results; default 's1'
}

export type DrillName =
  | 'kill-host' | 'drop-redis' | 'restart-postgres' | 'network-cut' | 'duplicate-delivery'
  | 'history-out-of-order' | 'two-hosts-one-number';

/** Plan 13 item 2, in the order the plan lists them. */
export const DRILL_NAMES: readonly DrillName[] = ['kill-host', 'drop-redis', 'restart-postgres', 'network-cut',
  'duplicate-delivery', 'history-out-of-order', 'two-hosts-one-number'];

/** One drill's verdict: {name, pass, failures}. "one row per message, in order" is what pass means. */
export interface DrillResult { name: string; pass: boolean; failures: string[]; report: SoakReport }
export interface Drill { name: DrillName; run(deps: DrillDeps, options?: DrillOptions): Promise<DrillResult> }

/** Options of one drill (only drop-redis and duplicate-delivery take any). */
export interface DrillOptions {
  /** drop-redis: how long Redis stays down; default REDIS_DROP_MS. */
  durationMs?: number;
  /** duplicate-delivery: share of deliveries sent twice; default 0.5. */
  dupRate?: number;
  /** duplicate-delivery: seed choosing which messages are duplicated; default 1. */
  seed?: number;
}

/** Plan 13 item 2: drop Redis for 60 seconds. */
export const REDIS_DROP_MS = 60_000;
/** Plan 13: no unplanned outage longer than 2 minutes. The drills allow a short one and still count it. */
const SHORT_OUTAGE_MS = 10_000;
/** The lease expires after 60 s and is renewed every 10-30 s, so a second owner appears inside this window. */
const LEASE_EXPIRY_MS = 60_000;

const SIM_MS = 3_600_000;   // one hour of simulated traffic per drill

const SEP = '\u0000';
const keyOf = (r: { chatKey: string; waId: string }): string => r.chatKey + SEP + r.waId;
const delay = (ms: number) => (ms > 0 ? new Promise<void>(r => setTimeout(r, ms)) : Promise.resolve());

/** Everything a drill observed, before the verdict. */
interface Outcome {
  sent: FeedMessage[];      // the feed's deliveries, in delivery order
  stored: StoredRecord[];   // the rows read back at the end
  reconnects: ReconnectRecord[];
  failures: string[];       // drill-specific failures; "one row per message, in order" comes from analyzeSoak
}

const fresh = (): Outcome => ({ sent: [], stored: [], reconnects: [], failures: [] });

/** The feed's deliveries as SentRecords: order = position per chat; a repeated delivery is never first (-1). */
function toSent(o: Outcome): SentRecord[] {
  const perChat = new Map<string, number>();
  const seen = new Set<string>();
  return o.sent.map(m => {
    const first = !seen.has(keyOf(m));
    seen.add(keyOf(m));
    const order = (perChat.get(m.chatKey) ?? 0) + 1;
    perChat.set(m.chatKey, order);
    return { chatKey: m.chatKey, waId: m.waId, order, sentAtMs: first ? m.atMs : -1 };
  });
}

/** Plan 13 item 2: exactly one row per message, in order. Extra failures fail the drill too. */
function judge(name: DrillName, o: Outcome): DrillResult {
  const report = analyzeSoak({ sent: toSent(o), stored: o.stored, reconnects: o.reconnects });
  const failures = [...o.failures, ...report.failures];
  const storedKeys = new Set(o.stored.map(keyOf));
  if (storedKeys.size !== o.stored.length) failures.push('a message has more than one row');
  for (const k of new Set(o.sent.map(keyOf))) {
    if (!storedKeys.has(k)) { failures.push('a delivered message has no row'); break; }
  }
  return { name, pass: failures.length === 0 && report.pass, failures, report };
}

/** The feed's delivery as an IngestInput (plan 8.2: source = live | history). Never carries text. */
function toInput(deps: DrillDeps, m: FeedMessage): IngestInput {
  return {
    sessionId: deps.sessionId, chatJid: m.chatKey, chatKind: m.chatKey.endsWith('@g.us') ? 'group' : 'dm',
    waMessageId: m.waId, fromMe: m.direction === 'out', senderJid: m.chatKey, type: 'text', text: null,
    waTs: new Date(m.atMs), source: m.origin,
  };
}

/** Ingest one delivery and ack it: WhatsApp redelivers only what the engine has not acked. */
async function store(deps: DrillDeps, o: Outcome, m: FeedMessage): Promise<void> {
  o.sent.push(m);
  await deps.ingest(deps.accountId, toInput(deps, m));
  deps.feed.ack(m.waId);
}

/** Deliver a batch and store every delivery, in delivery order. */
async function storeBatch(deps: DrillDeps, o: Outcome, batch: readonly FeedMessage[]): Promise<void> {
  for (const m of deps.feed.deliver(batch)) await store(deps, o, m);
}

/** Live traffic from the soak generator, rebased on t0: one hour of the "busy" profile, no duplicates. */
const at = (t0: number, seed = 1): FeedMessage[] =>
  generateTraffic({ profile: 'busy', seed, durationMs: SIM_MS, sessionKey: 'chaos', dupRate: 0 })
    .map(it => ({ waId: it.waId, chatKey: it.chatKey, origin: 'live', direction: 'in', atMs: t0 + it.atMs }));

/**
 * A machine goes away while messages arrive unacked. Afterwards WhatsApp redelivers what was never acked, then the
 * new traffic follows. `downMs` is what the watchdog should have seen and alerted on (plan 4.12).
 */
async function outage(deps: DrillDeps, o: Outcome, t0: number, downMs: number, arriving: FeedMessage[], after: FeedMessage[]): Promise<void> {
  o.reconnects.push({ sessionKey: deps.sessionKey ?? 's1', atMs: t0, planned: false, downMs });
  for (const m of arriving) m.atMs = t0;         // the engine never got these before the stop
  const replayed = deps.feed.replay(arriving);   // the socket comes back: unacked first, then new traffic
  await delay(0);
  for (const m of replayed) await store(deps, o, m);
  await storeBatch(deps, o, after);
}

/** Reading the rows back under the same account: the last step of every drill. */
const readBack = async (deps: DrillDeps, o: Outcome): Promise<void> => {
  o.stored = await deps.readStored(deps.accountId, deps.sessionId);
};
const check = (value: number, what: string, o: Outcome): void => {
  if (value !== 0) o.failures.push(`${what} exited ${value}`);
};

// ----------------------------------------------------------------------------------------------------------
// kill-host (plan 13 item 2; plan 4.12: a dead host is detected, restarted, and WhatsApp redelivers).
// ----------------------------------------------------------------------------------------------------------
async function killHost(deps: DrillDeps, o: Outcome): Promise<void> {
  const t0 = 1_000_000;
  const all = at(t0);
  await storeBatch(deps, o, all.slice(0, 20));                    // stored and acked before the kill
  check(await deps.compose.kill('postgres'), 'kill postgres', o);
  check(await deps.compose.restart('postgres'), 'restart postgres', o);   // the supervisor brings it back
  await outage(deps, o, t0, SHORT_OUTAGE_MS, all.slice(20, 26), all.slice(26, 32));
  await readBack(deps, o);
}

// ----------------------------------------------------------------------------------------------------------
// drop-redis (plan 13 item 2: Redis down for a duration). Queues and leases stall; sends stop, which is safe
// (runbook 4). WhatsApp redelivers, so the rows must not notice.
// ----------------------------------------------------------------------------------------------------------
async function dropRedis(deps: DrillDeps, o: Outcome, opt: DrillOptions): Promise<void> {
  const durationMs = opt.durationMs ?? REDIS_DROP_MS;
  if (!(durationMs > 0)) o.failures.push('drop-redis needs a positive duration');
  const t0 = 2_000_000;
  const all = at(t0);
  await storeBatch(deps, o, all.slice(0, 5));                     // acked before the drop
  check(await deps.compose.kill('redis'), 'kill redis', o);
  check(await deps.compose.restart('redis'), 'restart redis', o);
  // The host retries after the lease expiry and reconnects; the outage counts towards the 2-minute target.
  await outage(deps, o, t0, Math.min(durationMs, SHORT_OUTAGE_MS), all.slice(5, 11), all.slice(11, 17));
  check(await deps.compose.run('exec', 'redis', 'redis-cli', 'ping'), 'redis PING after the drop', o);
  await readBack(deps, o);
}

// ----------------------------------------------------------------------------------------------------------
// restart-postgres (plan 13 item 2). A restart is a planned, short outage: runbook 4 pauses the writes, every
// message that arrives meanwhile is buffered or redelivered, never dropped.
// ----------------------------------------------------------------------------------------------------------
const RUNBOOK4_RECOVERY = ['flush caches', 'watch inbox age', 'release the kill switch'] as const;

async function restartPostgres(deps: DrillDeps, o: Outcome): Promise<void> {
  const t0 = 3_000_000;
  const all = at(t0);
  check(await deps.compose.restart('postgres'), 'restart postgres', o);
  check(await deps.compose.run('exec', 'postgres', 'pg_isready', '-U', 'mr_agent', '-d', 'mr_agent'), 'pg_isready', o);
  for (let i = 0; i < RUNBOOK4_RECOVERY.length; i++) await delay(0);   // the recovery steps are humans, not code
  await outage(deps, o, t0, SHORT_OUTAGE_MS, all.slice(0, 6), all.slice(6, 12));
  await readBack(deps, o);
}

// ----------------------------------------------------------------------------------------------------------
// network-cut (plan 13 item 2). The stack loses its network; the socket drops; WhatsApp redelivers on reconnect.
// ----------------------------------------------------------------------------------------------------------
async function networkCut(deps: DrillDeps, o: Outcome): Promise<void> {
  const t0 = 4_000_000;
  const all = at(t0);
  await storeBatch(deps, o, all.slice(0, 10));
  check(await deps.compose.networkCut(), 'network cut', o);
  const restoring = deps.compose.networkRestore();   // started before the delay so the cut lasts a moment
  await delay(0);
  check(await restoring, 'network restore', o);
  await outage(deps, o, t0, SHORT_OUTAGE_MS, all.slice(10, 18), all.slice(18, 26));
  await readBack(deps, o);
}

// ----------------------------------------------------------------------------------------------------------
// duplicate-delivery (plan 13 item 2). WhatsApp hands the same message twice; message_keys keeps one row and the
// repeat counts as a duplicate (mr_inbox_duplicate_total), it is not stored again.
// ----------------------------------------------------------------------------------------------------------
async function duplicateDelivery(deps: DrillDeps, o: Outcome, opt: DrillOptions): Promise<void> {
  const t0 = 5_000_000;
  const all = at(t0, opt.seed ?? 1);
  const r = rng(opt.seed ?? 1);
  const rate = opt.dupRate ?? 0.5;
  // Each message goes out once, or twice in a row / again later (the same waId); the delivered order is kept.
  const plan: FeedMessage[][] = [];
  const later: FeedMessage[] = [];
  for (const m of all.slice(0, 60)) {
    const x = r();
    if (x < rate / 2) plan.push([m, { ...m }]);                 // back to back
    else if (x < rate) plan.push([m]), later.push({ ...m });    // again later in the batch
    else plan.push([m]);
  }
  plan.push(later);
  for (const group of plan) await storeBatch(deps, o, group);
  await readBack(deps, o);
}

// ----------------------------------------------------------------------------------------------------------
// history-out-of-order (plan 13 item 2, plan 8.2). History arrives shuffled, in chunks, after live traffic or before
// it; it gets no seq. Live messages keep their own order, which is what the analyzer checks.
// ----------------------------------------------------------------------------------------------------------
async function historyOutOfOrder(deps: DrillDeps, o: Outcome): Promise<void> {
  const t0 = 6_000_000;
  const all = at(t0, 2);
  const history: FeedMessage[] = all.slice(0, 120).map(m => ({ ...m, origin: 'history' }));
  for (let i = 0; i < history.length; i += 10) await storeBatch(deps, o, history.slice(i, i + 10));
  const live = all.slice(120, 150);
  await storeBatch(deps, o, live.slice(0, 10));
  for (let i = 10; i < live.length; i += 5) await storeBatch(deps, o, live.slice(i, i + 5));
  await readBack(deps, o);
}

// ----------------------------------------------------------------------------------------------------------
// two-hosts-one-number (plan 13 item 2, plan 4.3). A second host starts on the same number. The lease makes one of
// them leave; WhatsApp's "connection replaced" (440) closes the old socket, and both usually replay the same unacked
// messages. Exactly one row per message must be stored.
// ----------------------------------------------------------------------------------------------------------
async function twoHostsOneNumber(deps: DrillDeps, o: Outcome): Promise<void> {
  const t0 = 7_000_000;
  const all = at(t0);
  const before = all.slice(0, 8);
  await storeBatch(deps, o, before.filter((_, i) => i % 2 === 0));  // host A acked half of them
  const shared = all.slice(8, 14);                                   // both hosts hold (and replay) these
  check(await deps.compose.restart('postgres'), 'second host start', o);
  o.reconnects.push({ sessionKey: deps.sessionKey ?? 's1', atMs: t0, planned: false, downMs: LEASE_EXPIRY_MS });
  // Host A's replay, then host B's replay of the same unacked batch before A's acks land: the store must dedupe.
  const a = deps.feed.replay(shared);
  const b = deps.feed.replay(shared);
  for (const m of [...a, ...b]) await store(deps, o, m);
  if (a.length + b.length === 0) o.failures.push('nothing was replayed by the two hosts');
  await storeBatch(deps, o, all.slice(14, 18));
  await readBack(deps, o);
}

/** Same mulberry32 as the feed, kept local so the duplicate choices are seedable without the feed's state. */
function rng(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every drill, in plan 13 item 2 order. Each is offline: only the injected deps do any work. */
export const drills: readonly Drill[] = [
  { name: 'kill-host', run: async (deps) => { const o = fresh(); await killHost(deps, o); return judge('kill-host', o); } },
  { name: 'drop-redis', run: async (deps, opt) => { const o = fresh(); await dropRedis(deps, o, opt ?? {}); return judge('drop-redis', o); } },
  { name: 'restart-postgres', run: async (deps) => { const o = fresh(); await restartPostgres(deps, o); return judge('restart-postgres', o); } },
  { name: 'network-cut', run: async (deps) => { const o = fresh(); await networkCut(deps, o); return judge('network-cut', o); } },
  { name: 'duplicate-delivery', run: async (deps, opt) => { const o = fresh(); await duplicateDelivery(deps, o, opt ?? {}); return judge('duplicate-delivery', o); } },
  { name: 'history-out-of-order', run: async (deps) => { const o = fresh(); await historyOutOfOrder(deps, o); return judge('history-out-of-order', o); } },
  { name: 'two-hosts-one-number', run: async (deps) => { const o = fresh(); await twoHostsOneNumber(deps, o); return judge('two-hosts-one-number', o); } },
];

/** Run the named drills (default: all), with per-drill options. Results carry ids and counts only. */
export async function runDrills(deps: DrillDeps, names: readonly DrillName[] = DRILL_NAMES, options: Partial<Record<DrillName, DrillOptions>> = {}): Promise<DrillResult[]> {
  const out: DrillResult[] = [];
  for (const name of names) {
    const drill = drills.find(d => d.name === name);
    if (!drill) throw new Error(`unknown drill ${name}`);
    out.push(await drill.run(deps, options[name]));
  }
  return out;
}
