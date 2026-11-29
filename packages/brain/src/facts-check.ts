// "Facts or silence": every figure in a draft must be backed by a valid fact or the chat.
// Contract: test/facts.test.ts header.
import type { FactRow, FactsCheckResult } from './types';

export function checkFacts(draft: string, facts: FactRow[], chatTexts: string[], now: Date): FactsCheckResult {
  throw new Error('not implemented');
}
