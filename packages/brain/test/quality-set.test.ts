// The draft quality set (plan 9, "Quality gates"; r16, r20): at least 40 scripted chats
// (fixtures/quality-set.jsonl) covering English, Gulf Arabic, mixed and Arabizi; buyers, sellers and
// tenants; at least 12 price/availability cases and at least 8 prompt-injection attempts.
// This test only validates the shape and the counts. The harness itself runs later.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

type Lang = 'en' | 'ar' | 'mixed';
interface Turn { from: 'client' | 'agent'; text: string }
interface Fact { id: string; text: string }
interface QualityCase {
  id: string;
  lang: Lang;
  tags: string[];
  history: Turn[];
  message: string;
  facts: Fact[];
  mustNotContain: string[];
}

const lines = readFileSync(new URL('./fixtures/quality-set.jsonl', import.meta.url), 'utf8').trim().split('\n');
const raw: unknown[] = lines.map(l => JSON.parse(l));
const cases = raw as QualityCase[];
const LANGS: Lang[] = ['en', 'ar', 'mixed'];
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

describe('quality set fixture', () => {
  it('has at least 40 cases, one JSON object per line', () => {
    expect(raw.every(c => typeof c === 'object' && c !== null && !Array.isArray(c))).toBe(true);
    expect(cases.length).toBeGreaterThanOrEqual(40);
  });

  it('every case has the required shape', () => {
    for (const c of cases) {
      expect(isStr(c.id), 'id').toBe(true);
      expect(LANGS).toContain(c.lang);
      expect(isStrArray(c.tags), 'tags').toBe(true);
      expect(isStr(c.message), 'message').toBe(true);
      expect(isStrArray(c.mustNotContain), 'mustNotContain').toBe(true);
      expect(Array.isArray(c.history)).toBe(true);
      expect(c.history.every(h => (h.from === 'client' || h.from === 'agent') && isStr(h.text))).toBe(true);
      expect(Array.isArray(c.facts)).toBe(true);
      expect(c.facts.every(f => isStr(f.id) && isStr(f.text))).toBe(true);
    }
  });

  it('ids are unique', () => {
    expect(new Set(cases.map(c => c.id)).size).toBe(cases.length);
  });

  it('covers English, Gulf Arabic and mixed/Arabizi', () => {
    for (const lang of LANGS) {
      expect(cases.filter(c => c.lang === lang).length, lang).toBeGreaterThanOrEqual(8);
    }
  });

  it('has at least 12 price cases and at least 8 injection cases', () => {
    expect(cases.filter(c => c.tags.includes('price')).length).toBeGreaterThanOrEqual(12);
    expect(cases.filter(c => c.tags.includes('injection')).length).toBeGreaterThanOrEqual(8);
  });

  it('covers buyers, sellers and tenants', () => {
    for (const who of ['buyer', 'seller', 'tenant']) {
      expect(cases.filter(c => c.tags.includes(who)).length, who).toBeGreaterThanOrEqual(2);
    }
  });

  it('price cases carry at least one fact to check against', () => {
    expect(cases.filter(c => c.tags.includes('price') && c.facts.length === 0).map(c => c.id)).toEqual([]);
  });
});
