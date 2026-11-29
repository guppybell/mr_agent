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
export {};
