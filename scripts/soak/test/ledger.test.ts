// Spec for scripts/soak/src/ledger.ts (S7 lead-written).
import { describe, it, expect } from 'vitest';
import { analyzeSoak, percentile, linearSlope, DEFAULT_TARGETS, type SentRecord, type StoredRecord } from '../src/ledger';

const sent = (chatKey: string, n: number, t0 = 0): SentRecord[] =>
  Array.from({ length: n }, (_, i) => ({ chatKey, waId: `${chatKey}#${i + 1}`, order: i + 1, sentAtMs: t0 + i * 1000 }));
const storeAll = (s: SentRecord[], lag = 100): StoredRecord[] =>
  s.map(x => ({ chatKey: x.chatKey, waId: x.waId, seq: x.order, storedAtMs: x.sentAtMs + lag }));

describe('helpers', () => {
  it('percentile is nearest-rank', () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([5], 50)).toBe(5);
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 50)).toBe(50);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 100)).toBe(100);
    expect(percentile(v, 0)).toBe(1);
    expect(percentile([3, 1, 2], 50)).toBe(2);   // unsorted input
  });
  it('linearSlope is least squares', () => {
    expect(linearSlope([])).toBe(0);
    expect(linearSlope([{ x: 1, y: 1 }])).toBe(0);
    expect(linearSlope([{ x: 1, y: 1 }, { x: 1, y: 5 }])).toBe(0);
    expect(linearSlope([{ x: 0, y: 1 }, { x: 1, y: 3 }, { x: 2, y: 5 }])).toBeCloseTo(2);
  });
  it('default targets are the plan-13 gate', () => {
    expect(DEFAULT_TARGETS).toEqual({ maxMissed: 0, maxDuplicates: 0, maxOutOfOrder: 0, p95LatencyMs: 5000, maxUnplannedOutageMs: 120000 });
  });
});

describe('analyzeSoak', () => {
  it('a clean run passes', () => {
    const s = [...sent('a', 10), ...sent('b', 5)];
    const r = analyzeSoak({ sent: s, stored: storeAll(s) });
    expect(r).toMatchObject({ sent: 15, stored: 15, missed: 0, duplicated: 0, outOfOrder: 0, unexpected: 0, pass: true, failures: [] });
    expect(r.latencyMs).toEqual({ p50: 100, p95: 100, max: 100 });
    expect(r.reconnects).toEqual({ planned: 0, unplanned: 0, longestUnplannedMs: 0 });
    expect(r.memory).toEqual([]);
  });
  it('counts missed messages', () => {
    const s = sent('a', 5);
    const r = analyzeSoak({ sent: s, stored: storeAll(s).filter(x => x.waId !== 'a#2' && x.waId !== 'a#4') });
    expect(r.missed).toBe(2);
    expect(r.missedIds).toEqual(['a#2', 'a#4']);
    expect(r.pass).toBe(false);
    expect(r.failures).toContain('missed 2 > 0');
  });
  it('counts extra rows as duplicates', () => {
    const s = sent('a', 3);
    const st = storeAll(s);
    const r = analyzeSoak({ sent: s, stored: [...st, { ...st[0], seq: 10 }, { ...st[0], seq: 11 }, { ...st[2], seq: 12 }] });
    expect(r.duplicated).toBe(3);
    expect(r.duplicatedIds).toEqual(['a#1', 'a#3']);
    expect(r.stored).toBe(6);
    expect(r.failures).toContain('duplicated 3 > 0');
  });
  it('the same waId in two chats is two messages, not a duplicate', () => {
    const s: SentRecord[] = [{ chatKey: 'a', waId: 'X', order: 1, sentAtMs: 0 }, { chatKey: 'b', waId: 'X', order: 1, sentAtMs: 0 }];
    expect(analyzeSoak({ sent: s, stored: storeAll(s) })).toMatchObject({ missed: 0, duplicated: 0, pass: true });
  });
  it('counts order descents per chat by seq; history rows (seq null) are ignored for order', () => {
    const s = sent('a', 5);
    const st = storeAll(s);
    // stored seq order: #1, #3, #2, #4, #5  -> one descent
    st[1].seq = 3; st[2].seq = 2;
    const r = analyzeSoak({ sent: s, stored: [...st, ...storeAll(sent('b', 3)).map(x => ({ ...x, seq: null }))], });
    expect(r.outOfOrder).toBe(1);
    expect(r.outOfOrderChats).toEqual(['a']);
    expect(r.unexpected).toBe(3);   // chat b was never in the sent list
    expect(r.failures).toContain('outOfOrder 1 > 0');
  });
  it('order uses the first stored row of a duplicated message', () => {
    const s = sent('a', 3);
    const st = storeAll(s);
    const r = analyzeSoak({ sent: s, stored: [...st, { ...st[0], seq: 99, storedAtMs: 99999 }], targets: { maxDuplicates: 5 } });
    expect(r.outOfOrder).toBe(0);
    expect(r.duplicated).toBe(1);
    expect(r.pass).toBe(true);
    expect(r.latencyMs.max).toBe(100);   // latency from the first stored row
  });
  it('latency p95 gate; negative lag clamps to 0', () => {
    const s = sent('a', 20);
    const st = storeAll(s).map((x, i) => ({ ...x, storedAtMs: x.storedAtMs + (i >= 18 ? 10_000 : 0) }));
    const r = analyzeSoak({ sent: s, stored: st });
    expect(r.latencyMs.p95).toBe(10_100);
    expect(r.failures).toContain('p95LatencyMs 10100 > 5000');
    const neg = analyzeSoak({ sent: s, stored: storeAll(s, -50) });
    expect(neg.latencyMs.max).toBe(0);
  });
  it('separates planned reconnects (rc14 ~50 min cycle) from unplanned outages', () => {
    const s = sent('a', 2);
    const r = analyzeSoak({ sent: s, stored: storeAll(s), reconnects: [
      { sessionKey: 'q', atMs: 1, planned: true, downMs: 900_000 },
      { sessionKey: 'q', atMs: 2, planned: false, downMs: 30_000 },
      { sessionKey: 'q', atMs: 3, planned: false, downMs: 150_000 },
    ] });
    expect(r.reconnects).toEqual({ planned: 1, unplanned: 2, longestUnplannedMs: 150_000 });
    expect(r.failures).toContain('longestUnplannedMs 150000 > 120000');
  });
  it('reports memory per session with growth per hour', () => {
    const s = sent('a', 1);
    const H = 3_600_000;
    const r = analyzeSoak({ sent: s, stored: storeAll(s), memory: [
      { sessionKey: 'z', atMs: 0, rssBytes: 100 }, { sessionKey: 'z', atMs: H, rssBytes: 300 }, { sessionKey: 'z', atMs: 2 * H, rssBytes: 500 },
      { sessionKey: 'b', atMs: 0, rssBytes: 50 },
    ] });
    expect(r.memory).toEqual([
      { sessionKey: 'b', samples: 1, maxRssBytes: 50, growthBytesPerHour: 0 },
      { sessionKey: 'z', samples: 3, maxRssBytes: 500, growthBytesPerHour: 200 },
    ]);
    expect(r.pass).toBe(true);   // memory is reported, not gated
  });
  it('caps id lists at 50 and sorts them', () => {
    const s = sent('a', 80);
    const r = analyzeSoak({ sent: s, stored: [] });
    expect(r.missed).toBe(80);
    expect(r.missedIds).toHaveLength(50);
    expect([...r.missedIds].sort()).toEqual(r.missedIds);
    expect(r.latencyMs).toEqual({ p50: 0, p95: 0, max: 0 });
  });
  it('targets can be relaxed', () => {
    const s = sent('a', 3);
    const r = analyzeSoak({ sent: s, stored: storeAll(s).slice(0, 2), targets: { maxMissed: 1 } });
    expect(r.pass).toBe(true);
  });
});
