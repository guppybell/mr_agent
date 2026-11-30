// Spec for scripts/soak/src/traffic.ts (S7 lead-written).
import { describe, it, expect } from 'vitest';
import { rng, generateTraffic, PROFILES } from '../src/traffic';

describe('rng', () => {
  it('is deterministic and in [0, 1)', () => {
    const a = rng(42), b = rng(42), c = rng(43);
    const xs = Array.from({ length: 1000 }, () => a());
    expect(Array.from({ length: 1000 }, () => b())).toEqual(xs);
    expect(c()).not.toBe(xs[0]);
    expect(xs.every(x => x >= 0 && x < 1)).toBe(true);
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    expect(mean).toBeGreaterThan(0.45);
    expect(mean).toBeLessThan(0.55);
  });
});

describe('profiles', () => {
  it('match the contract', () => {
    expect(PROFILES).toEqual({
      quiet: { dmChats: 5, groupChats: 0, meanGapMs: 60_000, groupShare: 0 },
      busy: { dmChats: 40, groupChats: 2, meanGapMs: 3_000, groupShare: 0.1 },
      group: { dmChats: 5, groupChats: 10, meanGapMs: 5_000, groupShare: 0.7 },
    });
  });
});

describe('generateTraffic', () => {
  const HOUR = 3_600_000;
  it('is deterministic for a seed', () => {
    const a = generateTraffic({ profile: 'busy', seed: 7, durationMs: HOUR, sessionKey: 's1' });
    const b = generateTraffic({ profile: 'busy', seed: 7, durationMs: HOUR, sessionKey: 's1' });
    expect(b).toEqual(a);
    expect(generateTraffic({ profile: 'busy', seed: 8, durationMs: HOUR, sessionKey: 's1' })).not.toEqual(a);
  });
  it('volume follows the mean gap (busy: ~1200/hour, quiet: ~60/hour)', () => {
    const busy = generateTraffic({ profile: 'busy', seed: 1, durationMs: HOUR, sessionKey: 's' });
    expect(busy.length).toBeGreaterThan(1000);
    expect(busy.length).toBeLessThan(1400);
    const quiet = generateTraffic({ profile: 'quiet', seed: 1, durationMs: HOUR, sessionKey: 's' });
    expect(quiet.length).toBeGreaterThan(35);
    expect(quiet.length).toBeLessThan(90);
  });
  it('items are sorted, inside the window, with unique waIds numbered in time order', () => {
    const t = generateTraffic({ profile: 'group', seed: 3, durationMs: HOUR, sessionKey: 'g9' });
    for (let i = 1; i < t.length; i++) expect(t[i].atMs).toBeGreaterThanOrEqual(t[i - 1].atMs);
    expect(t.every(x => x.atMs >= 0 && x.atMs < HOUR)).toBe(true);
    expect(t.map(x => x.waId)).toEqual(t.map((_, i) => `g9-${i + 1}`));
  });
  it('order counts 1.. per chat; chat keys and kinds follow the formats', () => {
    const t = generateTraffic({ profile: 'group', seed: 5, durationMs: HOUR, sessionKey: 's' });
    const per = new Map<string, number>();
    for (const x of t) {
      const n = (per.get(x.chatKey) ?? 0) + 1;
      per.set(x.chatKey, n);
      expect(x.order).toBe(n);
      if (x.chatKind === 'dm') expect(x.chatKey).toMatch(/^97150\d{7}@s\.whatsapp\.net$/);
      else expect(x.chatKey).toMatch(/^1203630000\d{8}@g\.us$/);
    }
    const dms = new Set(t.filter(x => x.chatKind === 'dm').map(x => x.chatKey));
    const groups = new Set(t.filter(x => x.chatKind === 'group').map(x => x.chatKey));
    expect(dms.size).toBeLessThanOrEqual(5);
    expect(groups.size).toBeLessThanOrEqual(10);
    expect(groups.size).toBeGreaterThan(5);
    const share = t.filter(x => x.chatKind === 'group').length / t.length;
    expect(share).toBeGreaterThan(0.6);
    expect(share).toBeLessThan(0.8);
    expect(t.some(x => x.chatKey === '971500000000@s.whatsapp.net')).toBe(true);   // dm index 0
    expect(t.some(x => x.chatKey === '120363000000000000@g.us')).toBe(true);       // group index 0
  });
  it('quiet has no groups; dupRate controls double deliveries', () => {
    const q = generateTraffic({ profile: 'quiet', seed: 2, durationMs: 10 * HOUR, sessionKey: 's' });
    expect(q.every(x => x.chatKind === 'dm')).toBe(true);
    const d = generateTraffic({ profile: 'busy', seed: 2, durationMs: HOUR, sessionKey: 's' });
    const dupShare = d.filter(x => x.deliveries === 2).length / d.length;
    expect(dupShare).toBeGreaterThan(0.02);
    expect(dupShare).toBeLessThan(0.09);
    expect(d.every(x => x.deliveries === 1 || x.deliveries === 2)).toBe(true);
    expect(generateTraffic({ profile: 'busy', seed: 2, durationMs: HOUR, sessionKey: 's', dupRate: 0 }).every(x => x.deliveries === 1)).toBe(true);
  });
  it('zero duration gives nothing', () => {
    expect(generateTraffic({ profile: 'busy', seed: 1, durationMs: 0, sessionKey: 's' })).toEqual([]);
  });
});
