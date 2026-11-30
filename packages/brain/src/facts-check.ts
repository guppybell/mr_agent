// "Facts or silence": every figure in a draft must be backed by a valid fact or the chat.
// Contract: test/facts.test.ts header.
import type { FactRow, FactsCheckResult } from './types';
import { extractFigures } from './figures';

/** Floating-point tolerance: equal when |a-b| < 1e-6 * max(1,|a|,|b|). */
function sameValue(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}

function isBacked(value: number, haystack: number[]): boolean {
  return haystack.some(v => sameValue(v, value));
}

export function checkFacts(draft: string, facts: FactRow[], chatTexts: string[], now: Date): FactsCheckResult {
  const draftFigures = extractFigures(draft);
  if (draftFigures.length === 0) {
    return { ok: true, unbacked: [], factsUsed: [], privateFactsUsed: [] };
  }

  const chatValues = chatTexts.flatMap(t => extractFigures(t).map(f => f.value));
  // Expired facts back nothing: validUntil null or after now.
  const valid = facts.filter(f => f.validUntil === null || f.validUntil.getTime() > now.getTime());
  const factValues = valid.map(f => extractFigures(f.text).map(fig => fig.value));

  const unbacked: string[] = [];
  const used = new Set<number>();
  for (const fig of draftFigures) {
    let backed = isBacked(fig.value, chatValues);
    factValues.forEach((vals, i) => {
      if (isBacked(fig.value, vals)) {
        backed = true;
        used.add(i);
      }
    });
    if (!backed && !unbacked.includes(fig.raw)) unbacked.push(fig.raw);
  }

  const factsUsed = valid.filter((_, i) => used.has(i)).map(f => f.id);
  const privateFactsUsed = valid.filter((f, i) => used.has(i) && f.privacy === 'private').map(f => f.id);
  return { ok: unbacked.length === 0, unbacked, factsUsed, privateFactsUsed };
}
