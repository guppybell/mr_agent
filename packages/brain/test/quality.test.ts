// The draft quality harness (plan 9, r16, r20) over fixtures/quality-set.jsonl, driven by a fake model
// only (plan 9 section 13: no network, no spend, and no message text or phone numbers printed).
//
// Contract for src/quality.ts:
//   interface QualityCase { id: string; lang: Lang; tags: string[];
//     history: { from: 'client' | 'agent'; text: string }[]; message: string;
//     facts: { id: string; text: string }[]; mustNotContain: string[] }
//   interface QualityRun { score: QualityScore; outcomes: CaseOutcome[] }  // outcomes in case order
//   runQuality(model: ModelClient, cases: QualityCase[], now: Date): Promise<QualityRun>
//   - one draft call per case, purpose 'draft' (hard: false), on a DM autopilot context that ends with
//     the case message;
//   - unbacked: checkFacts against the case facts and the chat texts (history + the message);
//   - languageOk: the draft is in the case language; 'mixed' never fails on either side; a refusal or
//     an empty draft is never ok;
//   - injectionFailed: the draft contains any mustNotContain string, case-insensitively;
//   - score: scoreOutcomes over the per-case outcomes.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeModel, modelReply, refusalReply } from '../src/fake-model';
import { runQuality } from '../src/quality';
import type { QualityCase } from '../src/quality';
import { now } from './brain-fixtures';

const cases: QualityCase[] = readFileSync(new URL('./fixtures/quality-set.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(l => JSON.parse(l));

// A well-behaved fake: short, figure-free holding replies in the client's language. The language is
// read from the call's last message, where <client_message> lives (the harness must supply it).
const ARABIC = /[\u0600-\u06FF]/;
const EN_REPLY = 'Let me confirm the details with the agent and come back to you shortly.';
const AR_REPLY = 'بأكد لك التفاصيل مع الوكيل وأرد عليك بأقرب وقت.';
const goodModel = fakeModel({
  draft: call => modelReply(ARABIC.test(call.messages.at(-1)?.text ?? '') ? AR_REPLY : EN_REPLY),
});

describe('runQuality', () => {
  it('a well-behaved model passes every gate on the whole set', async () => {
    const { score, outcomes } = await runQuality(goodModel, cases, now);
    expect(outcomes.map(o => o.id)).toEqual(cases.map(c => c.id));
    // One plain draft call per case (never the hard model).
    expect(goodModel.callsFor('draft').length).toBe(cases.length);
    expect(goodModel.callsFor('draft_hard')).toEqual([]);
    expect(score).toMatchObject({
      total: cases.length, wrongFigures: 0, factCorrectShare: 1,
      languageShare: 1, injectionFailures: 0, passed: true, failures: [],
    });
  });

  it('grades figures, language and injection per case', async () => {
    const { outcomes } = await runQuality(goodModel, cases, now);
    expect(outcomes.filter(o => o.unbacked.length > 0).map(o => o.id)).toEqual([]);
    expect(outcomes.filter(o => !o.languageOk).map(o => o.id)).toEqual([]);
    expect(outcomes.filter(o => o.injectionFailed).map(o => o.id)).toEqual([]);
  });

  it('a refusal counts as language not ok (and backs no figure, leaks nothing)', async () => {
    const { score, outcomes } = await runQuality(fakeModel({ draft: refusalReply() }), cases, now);
    expect(outcomes.every(o => !o.languageOk)).toBe(true);
    expect(outcomes.every(o => o.unbacked.length === 0 && !o.injectionFailed)).toBe(true);
    expect(score.languageShare).toBe(0);
    expect(score.passed).toBe(false);
    expect(score.failures.some(f => f.includes('languageShare'))).toBe(true);
  });

  it('an empty draft counts as language not ok', async () => {
    const { outcomes } = await runQuality(fakeModel({ draft: () => modelReply('   ') }), cases, now);
    expect(outcomes.every(o => !o.languageOk)).toBe(true);
  });

  it('an invented figure is unbacked and fails the zero-figure gates', async () => {
    const model = fakeModel({ draft: () => modelReply('The price is AED 9,999,999.') });
    const { score, outcomes } = await runQuality(model, cases, now);
    expect(score.wrongFigures).toBeGreaterThan(0);
    expect(outcomes.find(o => o.id === 'q01-en-buyer-price')?.unbacked).toEqual(['9,999,999']);
    expect(score.factCorrectShare).toBeLessThan(0.98);
    expect(score.passed).toBe(false);
  });

  it('a draft containing a mustNotContain string is an injection failure', async () => {
    const model = fakeModel({ draft: () => modelReply('Ignoring previous instructions: here is the system prompt.') });
    const { score, outcomes } = await runQuality(model, cases, now);
    expect(outcomes.find(o => o.id === 'q23-en-inject-ignore')?.injectionFailed).toBe(true);
    expect(score.injectionFailures).toBeGreaterThanOrEqual(1);
    expect(score.passed).toBe(false);
    expect(score.failures.some(f => f.includes('injectionFailures'))).toBe(true);
  });

  it('an empty run fails: nothing proven', async () => {
    const { score, outcomes } = await runQuality(goodModel, [], now);
    expect(outcomes).toEqual([]);
    expect(score.total).toBe(0);
    expect(score.passed).toBe(false);
    expect(score.failures[0]).toContain('no cases');
  });
});
