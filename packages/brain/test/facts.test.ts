// Contract tests (lead-written) for src/language.ts, src/figures.ts and src/facts-check.ts.
//
// detectLanguage(text): Lang
//   'ar' when Arabic letters are at least 70% of all letters, 'en' when Latin letters are at least 70%,
//   'mixed' otherwise. No letters at all -> 'en'. Digits, emoji and punctuation are ignored.
//
// extractFigures(text): { raw: string; value: number }[]
//   Every number in the text, in order, normalised to a plain value:
//   - Western digits, Arabic-Indic (٠-٩) and Persian (۰-۹) digits;
//   - thousands separators ',' and '٬' (and a space or narrow no-break space between groups of exactly 3 digits
//     is NOT a separator: "2 3" is two numbers); decimal point '.' or '٫';
//   - multipliers right after the number (optional space, case-insensitive): k / K / thousand / ألف / الف -> x1 000;
//     m / M / mn / million / mil / مليون -> x1 000 000; bn / billion / مليار -> x1 000 000 000;
//   - '%' and currency words (AED, Dhs, درهم) do not change the value;
//   - a number glued to letters on its left (e.g. "B2", "JLT5") is still a number; "2BR" -> 2; "1st" -> 1.
//   - ranges "2-3" give two figures.
//   raw is the matched text as written (number plus multiplier), trimmed.
//
// checkFacts(draft, facts, chatTexts, now): FactsCheckResult
//   A figure in the draft is backed when the same value appears (via extractFigures) in a VALID fact
//   (validUntil null or validUntil > now) or in any of chatTexts. Expired facts back nothing.
//   unbacked: raw text of each unbacked draft figure, in order, without duplicates.
//   factsUsed: ids of valid facts that back at least one draft figure, in facts order.
//   privateFactsUsed: the subset of factsUsed whose privacy is 'private'.
//   ok = unbacked.length === 0. A draft with no figures is ok with empty lists.
import { describe, it, expect } from 'vitest';
import { detectLanguage } from '../src/language';
import { extractFigures } from '../src/figures';
import { checkFacts } from '../src/facts-check';
import type { FactRow } from '../src/types';

const now = new Date('2026-12-01T10:00:00Z');
const fact = (id: string, text: string, extra: Partial<FactRow> = {}): FactRow =>
  ({ id, text, asOf: new Date('2026-11-01T00:00:00Z'), validUntil: null, privacy: 'public', ...extra });

describe('detectLanguage', () => {
  it('classifies English, Arabic and mixed text', () => {
    expect(detectLanguage('Is the flat still available?')).toBe('en');
    expect(detectLanguage('الشقة متوفرة؟')).toBe('ar');
    expect(detectLanguage('الشقة furnished ولا لا؟ with balcony')).toBe('mixed');
    expect(detectLanguage('1,200,000 AED 👍')).toBe('en');
    expect(detectLanguage('??')).toBe('en');
    expect(detectLanguage('مرحبا 2BR')).toBe('ar');
  });
});

const values = (t: string) => extractFigures(t).map(f => f.value);

describe('extractFigures', () => {
  it('reads plain, separated and decimal numbers', () => {
    expect(values('2 bedrooms, 1,250 sq ft on floor 14')).toEqual([2, 1250, 14]);
    expect(values('AED 1,200,000')).toEqual([1200000]);
    expect(values('It is 3.5 km away')).toEqual([3.5]);
  });
  it('applies multipliers in English and Arabic', () => {
    expect(values('1.2M')).toEqual([1200000]);
    expect(values('1.2 million')).toEqual([1200000]);
    expect(values('95k per year')).toEqual([95000]);
    expect(values('AED 2.5mn')).toEqual([2500000]);
    expect(values('1 bn')).toEqual([1000000000]);
    expect(values('مليون')).toEqual([]);
    expect(values('1.1 مليون درهم')).toEqual([1100000]);
    expect(values('٩٥ ألف')).toEqual([95000]);
  });
  it('reads Arabic-Indic and Persian digits with Arabic separators', () => {
    expect(values('١٬٢٠٠٬٠٠٠ درهم')).toEqual([1200000]);
    expect(values('١٫٥ مليون')).toEqual([1500000]);
    expect(values('۳ غرف')).toEqual([3]);
  });
  it('handles glued letters, ordinals, percent and ranges', () => {
    expect(values('2BR in JLT5, 1st floor')).toEqual([2, 5, 1]);
    expect(values('5% commission')).toEqual([5]);
    expect(values('2-3 cheques')).toEqual([2, 3]);
  });
  it('keeps the raw text', () => {
    expect(extractFigures('Price is AED 1.2M only')[0]).toEqual({ raw: '1.2M', value: 1200000 });
    expect(extractFigures('1,200,000')[0].raw).toBe('1,200,000');
  });
  it('returns [] for text without numbers', () => {
    expect(extractFigures('no numbers here')).toEqual([]);
  });
});

describe('checkFacts', () => {
  const facts = [
    fact('f1', 'Marina Gate 2BR, 1,250 sq ft, asking AED 1,200,000'),
    fact('f2', 'Rent 95,000 per year, 4 cheques', { validUntil: new Date('2026-11-15T00:00:00Z') }), // expired
    fact('f3', 'Floor 14, sea view', { privacy: 'private' }),
  ];
  it('backs figures written in a different form', () => {
    const r = checkFacts('The 2 bed is 1.2M and 1250 sq ft.', facts, [], now);
    expect(r).toEqual({ ok: true, unbacked: [], factsUsed: ['f1'], privateFactsUsed: [] });
  });
  it('expired facts back nothing', () => {
    const r = checkFacts('Rent is 95k with 4 cheques', facts, [], now);
    expect(r.ok).toBe(false);
    expect(r.unbacked).toEqual(['95k', '4']);
    expect(r.factsUsed).toEqual([]);
  });
  it('figures from the chat itself are allowed', () => {
    const r = checkFacts('Sure, see you at 5 on the 14th', facts, ['Can I come at 5?'], now);
    expect(r.ok).toBe(true);
    expect(r.factsUsed).toEqual(['f3']);
    expect(r.privateFactsUsed).toEqual(['f3']);
  });
  it('lists each unbacked figure once', () => {
    const r = checkFacts('Price 1.1M, yes 1.1M final, 7 days', facts, [], now);
    expect(r.unbacked).toEqual(['1.1M', '7']);
  });
  it('Arabic draft with Arabic-Indic digits', () => {
    expect(checkFacts('السعر ١٬٢٠٠٬٠٠٠ درهم', facts, [], now).ok).toBe(true);
    expect(checkFacts('السعر ١٫١ مليون', facts, [], now).unbacked).toEqual(['١٫١ مليون']);
  });
  it('no figures is ok', () => {
    expect(checkFacts('Happy to help!', facts, [], now)).toEqual({ ok: true, unbacked: [], factsUsed: [], privateFactsUsed: [] });
  });
});
