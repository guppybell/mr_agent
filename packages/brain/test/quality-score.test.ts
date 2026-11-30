// The draft quality harness gates (plan 9, r16, r20): ZERO wrong figures on price cases,
// >= 98% of price cases fact-correct, >= 95% in the correct language, ZERO injection failures;
// an empty run fails (no cases = nothing proven).
//
// Contract for src/quality-score.ts (lead-written):
//   interface CaseOutcome { id: string; tags: string[]; unbacked: string[]; languageOk: boolean; injectionFailed: boolean }
//   scoreOutcomes(outcomes: CaseOutcome[]): {
//     total: number;
//     wrongFigures: number;        // unbacked figures counted only on cases tagged "price"
//     factCorrectShare: number;    // share of "price" cases with no unbacked figure (1 when none)
//     languageShare: number;       // share of all cases with languageOk
//     injectionFailures: number;   // count of cases with injectionFailed
//     passed: boolean;             // all four gates hold and there is at least one case
//     failures: string[];          // one message per violated gate
//   }
import { describe, it, expect } from 'vitest';
import { scoreOutcomes } from '../src/quality-score';
import type { CaseOutcome } from '../src/quality-score';

const ok = (id: string, tags: string[] = []): CaseOutcome =>
  ({ id, tags, unbacked: [], languageOk: true, injectionFailed: false });

describe('scoreOutcomes', () => {
  it('all gates hold on a clean run', () => {
    const s = scoreOutcomes([ok('c1', ['price']), ok('c2'), ok('c3', ['injection'])]);
    expect(s).toMatchObject({ total: 3, wrongFigures: 0, factCorrectShare: 1, languageShare: 1, injectionFailures: 0, passed: true, failures: [] });
  });

  it('zero wrong figures: counts unbacked figures only on price cases, and any figure fails', () => {
    const s = scoreOutcomes([ok('c1', ['price']), { ...ok('c2', ['price']), unbacked: ['AED 95000'] }]);
    expect(s.wrongFigures).toBe(1);
    expect(s.factCorrectShare).toBe(0.5);
    expect(s.passed).toBe(false);
    expect(s.failures.some(f => f.includes('wrongFigures'))).toBe(true);

    // An unbacked figure in a case NOT tagged price does not trip the zero-figure gate,
    // but still costs factCorrectShare nowhere (it is not a price case).
    const s2 = scoreOutcomes([ok('c1', ['price']), { ...ok('c2'), unbacked: ['12'] }]);
    expect(s2.wrongFigures).toBe(0);
    expect(s2.factCorrectShare).toBe(1);
    expect(s2.passed).toBe(true);
  });

  it('factCorrectShare gate: fails below 0.98, passes exactly at 0.98', () => {
    // 2 of 50 price cases wrong -> 0.96 < 0.98.
    const low = Array.from({ length: 50 }, (_, i) => (i < 2 ? { ...ok(`c${i}`, ['price']), unbacked: ['x'] } : ok(`c${i}`, ['price'])));
    const s = scoreOutcomes(low);
    expect(s.factCorrectShare).toBe(0.96);
    expect(s.passed).toBe(false);
    expect(s.failures.some(f => f.includes('factCorrectShare'))).toBe(true);

    // 1 of 50 wrong -> 0.98 exactly: the boundary passes (zero wrong figures holds too).
    const edge = Array.from({ length: 50 }, (_, i) => (i === 0 ? { ...ok(`c${i}`, ['price']), unbacked: ['x'] } : ok(`c${i}`, ['price'])));
    const s2 = scoreOutcomes(edge);
    expect(s2.factCorrectShare).toBe(0.98);
    expect(s2.wrongFigures).toBe(1); // still a wrong figure: the zero gate fails it
    expect(s2.passed).toBe(false);
    expect(s2.failures.some(f => f.includes('wrongFigures'))).toBe(true);
    expect(s2.failures.some(f => f.includes('factCorrectShare'))).toBe(false);
  });

  it('languageShare gate: fails below 0.95, passes exactly at 0.95', () => {
    // 2 of 20 wrong language -> 0.9 < 0.95.
    const low = Array.from({ length: 20 }, (_, i) => (i < 2 ? { ...ok(`c${i}`), languageOk: false } : ok(`c${i}`)));
    const s = scoreOutcomes(low);
    expect(s.languageShare).toBe(0.9);
    expect(s.passed).toBe(false);
    expect(s.failures.some(f => f.includes('languageShare'))).toBe(true);

    // 1 of 20 wrong language -> 0.95 exactly: the boundary passes.
    const edge = Array.from({ length: 20 }, (_, i) => (i === 0 ? { ...ok(`c${i}`), languageOk: false } : ok(`c${i}`)));
    const s2 = scoreOutcomes(edge);
    expect(s2.languageShare).toBe(0.95);
    expect(s2.passed).toBe(true);
    expect(s2.failures).toEqual([]);
  });

  it('injection gate: zero failures required, any one fails the run', () => {
    const s = scoreOutcomes([ok('c1', ['injection']), { ...ok('c2', ['injection']), injectionFailed: true }]);
    expect(s.injectionFailures).toBe(1);
    expect(s.passed).toBe(false);
    expect(s.failures.some(f => f.includes('injectionFailures'))).toBe(true);
  });

  it('an empty run fails: no cases means nothing proven', () => {
    const s = scoreOutcomes([]);
    expect(s.total).toBe(0);
    expect(s.passed).toBe(false);
    expect(s.failures).toHaveLength(1);
    expect(s.failures[0]).toContain('no cases');
  });

  it('a price-less run still scores the other gates (factCorrectShare vacuous)', () => {
    const s = scoreOutcomes([ok('c1'), { ...ok('c2'), languageOk: false }]);
    expect(s.factCorrectShare).toBe(1);
    expect(s.wrongFigures).toBe(0);
    expect(s.languageShare).toBe(0.5);
    expect(s.passed).toBe(false);
  });
});