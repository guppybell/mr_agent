// CONTRACT (S7 lead): pure soak-test accounting (plan 13: the launch gate). No I/O.
// Spec: scripts/soak/test/ledger.test.ts.
//
// export interface SentRecord   { chatKey: string; waId: string; order: number; sentAtMs: number }      // what the other side sent; order = 1..n per chat
// export interface StoredRecord { chatKey: string; waId: string; seq: number | null; storedAtMs: number } // one row per stored message row
// export interface ReconnectRecord { sessionKey: string; atMs: number; planned: boolean; downMs: number }
// export interface MemorySample { sessionKey: string; atMs: number; rssBytes: number }
// export interface SoakTargets { maxMissed: number; maxDuplicates: number; maxOutOfOrder: number; p95LatencyMs: number; maxUnplannedOutageMs: number }
// export const DEFAULT_TARGETS: SoakTargets   // 0, 0, 0, 5000, 120000 (plan 13)
// export interface SoakReport {
//   sent: number; stored: number; missed: number; duplicated: number; outOfOrder: number; unexpected: number;
//   latencyMs: { p50: number; p95: number; max: number };
//   reconnects: { planned: number; unplanned: number; longestUnplannedMs: number };
//   memory: { sessionKey: string; samples: number; maxRssBytes: number; growthBytesPerHour: number }[];   // sorted by sessionKey
//   missedIds: string[]; duplicatedIds: string[]; outOfOrderChats: string[];   // each capped at 50, sorted
//   pass: boolean; failures: string[];
// }
// export function percentile(values: number[], p: number): number      // nearest-rank, p in 0..100; [] -> 0
// export function linearSlope(points: { x: number; y: number }[]): number   // least-squares slope; < 2 points or zero x-variance -> 0
// export function analyzeSoak(input: { sent: SentRecord[]; stored: StoredRecord[]; reconnects?: ReconnectRecord[];
//   memory?: MemorySample[]; targets?: Partial<SoakTargets> }): SoakReport
export interface SentRecord { chatKey: string; waId: string; order: number; sentAtMs: number }
export interface StoredRecord { chatKey: string; waId: string; seq: number | null; storedAtMs: number }
export interface ReconnectRecord { sessionKey: string; atMs: number; planned: boolean; downMs: number }
export interface MemorySample { sessionKey: string; atMs: number; rssBytes: number }
export interface SoakTargets { maxMissed: number; maxDuplicates: number; maxOutOfOrder: number; p95LatencyMs: number; maxUnplannedOutageMs: number }

// Plan 13 launch gate: nothing lost, nothing duplicated, nothing reordered, fast and stable.
export const DEFAULT_TARGETS: SoakTargets = { maxMissed: 0, maxDuplicates: 0, maxOutOfOrder: 0, p95LatencyMs: 5000, maxUnplannedOutageMs: 120000 };

export interface SoakReport {
  sent: number; stored: number; missed: number; duplicated: number; outOfOrder: number; unexpected: number;
  latencyMs: { p50: number; p95: number; max: number };
  reconnects: { planned: number; unplanned: number; longestUnplannedMs: number };
  memory: { sessionKey: string; samples: number; maxRssBytes: number; growthBytesPerHour: number }[];
  missedIds: string[]; duplicatedIds: string[]; outOfOrderChats: string[];
  pass: boolean; failures: string[];
}

const ID_CAP = 50;
const KEY_SEP = '\u0000';

/** Nearest-rank percentile: sort ascending, rank = max(1, ceil(p/100*n)), value at rank-1. [] -> 0. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

/** Least-squares slope of y over x; fewer than 2 points or zero x-variance -> 0. */
export function linearSlope(points: { x: number; y: number }[]): number {
  if (points.length < 2) return 0;
  const n = points.length;
  const mx = points.reduce((s, q) => s + q.x, 0) / n;
  const my = points.reduce((s, q) => s + q.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const q of points) {
    num += (q.x - mx) * (q.y - my);
    den += (q.x - mx) * (q.x - mx);
  }
  return den === 0 ? 0 : num / den;
}

const byStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const capSorted = (ids: string[]): string[] => [...ids].sort(byStr).slice(0, ID_CAP);

export function analyzeSoak(input: {
  sent: SentRecord[]; stored: StoredRecord[]; reconnects?: ReconnectRecord[];
  memory?: MemorySample[]; targets?: Partial<SoakTargets>;
}): SoakReport {
  const targets: SoakTargets = { ...DEFAULT_TARGETS, ...input.targets };
  const keyOf = (r: { chatKey: string; waId: string }): string => r.chatKey + KEY_SEP + r.waId;

  // Sent side: first record per key (input order), keyed for lookups.
  const sentByKey = new Map<string, SentRecord>();
  for (const s of input.sent) {
    const k = keyOf(s);
    if (!sentByKey.has(k)) sentByKey.set(k, s);
  }

  // Stored side: count rows per key and keep the FIRST row (smallest storedAtMs, ties: input order).
  const rowsByKey = new Map<string, StoredRecord[]>();
  for (const r of input.stored) {
    const k = keyOf(r);
    const list = rowsByKey.get(k);
    if (list) list.push(r);
    else rowsByKey.set(k, [r]);
  }
  const firstByKey = new Map<string, StoredRecord>();
  for (const [k, rows] of rowsByKey) {
    let first = rows[0];
    for (const r of rows) if (r.storedAtMs < first.storedAtMs) first = r;
    firstByKey.set(k, first);
  }

  // Missed / duplicated.
  const missedIds: string[] = [];
  const duplicatedIds: string[] = [];
  let duplicated = 0;
  for (const [k, s] of sentByKey) {
    const rows = rowsByKey.get(k);
    if (!rows) missedIds.push(s.waId);
    else if (rows.length > 1) {
      duplicated += rows.length - 1;
      duplicatedIds.push(s.waId);
    }
  }

  // Unexpected: distinct stored keys never sent.
  const unexpectedKeys = [...rowsByKey.keys()].filter(k => !sentByKey.has(k));

  // Latency from each key's first stored row, clamped to >= 0.
  const latencies: number[] = [];
  for (const [k, s] of sentByKey) {
    const first = firstByKey.get(k);
    if (first) latencies.push(Math.max(0, first.storedAtMs - s.sentAtMs));
  }

  // Out-of-order: per chat, first rows with seq !== null that belong to a sent key, by seq ascending;
  // count positions where the sent order is lower than the previous one.
  const perChat = new Map<string, { seq: number; order: number }[]>();
  for (const [k, first] of firstByKey) {
    const s = sentByKey.get(k);
    if (!s || first.seq === null) continue;
    const list = perChat.get(s.chatKey);
    const entry = { seq: first.seq, order: s.order };
    if (list) list.push(entry);
    else perChat.set(s.chatKey, [entry]);
  }
  let outOfOrder = 0;
  const outOfOrderChats: string[] = [];
  for (const [chat, list] of perChat) {
    list.sort((a, b) => a.seq - b.seq);
    let descents = 0;
    for (let i = 1; i < list.length; i++) if (list[i].order < list[i - 1].order) descents++;
    outOfOrder += descents;
    if (descents > 0) outOfOrderChats.push(chat);
  }

  // Reconnects: planned vs unplanned, longest unplanned outage.
  let planned = 0;
  let unplanned = 0;
  let longestUnplannedMs = 0;
  for (const r of input.reconnects ?? []) {
    if (r.planned) planned++;
    else {
      unplanned++;
      if (r.downMs > longestUnplannedMs) longestUnplannedMs = r.downMs;
    }
  }

  // Memory: per session, growth per hour from a least-squares slope of rss over time.
  const samplesBySession = new Map<string, MemorySample[]>();
  for (const m of input.memory ?? []) {
    const list = samplesBySession.get(m.sessionKey);
    if (list) list.push(m);
    else samplesBySession.set(m.sessionKey, [m]);
  }
  const memory = [...samplesBySession.keys()].sort(byStr).map(sessionKey => {
    const samples = samplesBySession.get(sessionKey)!;
    const maxRssBytes = samples.reduce((mx, m) => Math.max(mx, m.rssBytes), 0);
    const slope = linearSlope(samples.map(m => ({ x: m.atMs, y: m.rssBytes })));
    return { sessionKey, samples: samples.length, maxRssBytes, growthBytesPerHour: slope * 3_600_000 };
  });

  const latencyMs = {
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    max: latencies.length === 0 ? 0 : Math.max(...latencies),
  };

  const failures: string[] = [];
  const missed = missedIds.length;
  if (missed > targets.maxMissed) failures.push(`missed ${missed} > ${targets.maxMissed}`);
  if (duplicated > targets.maxDuplicates) failures.push(`duplicated ${duplicated} > ${targets.maxDuplicates}`);
  if (outOfOrder > targets.maxOutOfOrder) failures.push(`outOfOrder ${outOfOrder} > ${targets.maxOutOfOrder}`);
  if (latencyMs.p95 > targets.p95LatencyMs) failures.push(`p95LatencyMs ${latencyMs.p95} > ${targets.p95LatencyMs}`);
  if (longestUnplannedMs > targets.maxUnplannedOutageMs) failures.push(`longestUnplannedMs ${longestUnplannedMs} > ${targets.maxUnplannedOutageMs}`);

  return {
    sent: input.sent.length,
    stored: input.stored.length,
    missed,
    duplicated,
    outOfOrder,
    unexpected: unexpectedKeys.length,
    latencyMs,
    reconnects: { planned, unplanned, longestUnplannedMs },
    memory,
    missedIds: capSorted(missedIds),
    duplicatedIds: capSorted(duplicatedIds),
    outOfOrderChats: capSorted(outOfOrderChats),
    pass: failures.length === 0,
    failures,
  };
}
