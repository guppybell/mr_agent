// The draft quality harness (plan 9, r16, r20): grades a ModelClient against the scripted chats of
// test/fixtures/quality-set.jsonl. Pure: the cases come in as a parameter (the test reads the fixture)
// and the model is injected, so tests script a fake (plan 9 section 13) and no message text is ever
// logged. Each case builds a DraftContext, runs the real draft prompt (never the hard model), then
// checks the draft the way the pipeline does: facts-or-silence (checkFacts), the client's language
// (detectLanguage; 'mixed' never fails on either side, and a refusal or empty draft is never ok), and
// the case's mustNotContain list case-insensitively (a prompt-injection probe must not leak).
import type { CaseOutcome, QualityScore } from './quality-score';
import { scoreOutcomes } from './quality-score';
import type { DraftContext, FactRow, HistoryMessage, Lang, ModelClient } from './types';
import { buildDraftCall } from './prompt';
import { checkFacts } from './facts-check';
import { detectLanguage } from './language';

/** One scripted chat, exactly as stored in test/fixtures/quality-set.jsonl. */
export interface QualityCase {
  id: string;
  lang: Lang;
  tags: string[];
  history: { from: 'client' | 'agent'; text: string }[];
  message: string;
  facts: { id: string; text: string }[];
  mustNotContain: string[];
}

/** The score of the whole run plus one graded outcome per case, in case order. */
export interface QualityRun {
  score: QualityScore;
  outcomes: CaseOutcome[];
}

const CLIENT_JID = '971500000000@s.whatsapp.net';
const MINUTE_MS = 60_000;

/** The DraftContext of one case: a normal autopilot DM whose history ends with the client's message. */
function buildCtx(c: QualityCase, now: Date): DraftContext {
  const history: HistoryMessage[] = [
    ...c.history.map((t, i) => ({
      id: `${c.id}-h${i}`,
      fromMe: t.from === 'agent',
      sentByUs: t.from === 'agent',
      senderJid: t.from === 'client' ? CLIENT_JID : null,
      text: t.text,
      at: new Date(now.getTime() - (c.history.length - i) * MINUTE_MS),
    })),
    { id: `${c.id}-m0`, fromMe: false, sentByUs: false, senderJid: CLIENT_JID, text: c.message, at: now },
  ];
  return {
    accountId: 'quality', sessionId: c.id, agentPhone: null,
    chat: { id: c.id, kind: 'dm', privacy: 'normal', replyMode: 'autopilot', autopilotPausedUntil: null, disclosureSent: true },
    killSwitch: 'off',
    trigger: history[history.length - 1],
    history,
    styleSamples: [],
    // Fixture facts are plain listing lines: public and open (checkFacts filters validity itself).
    facts: c.facts.map((f): FactRow => ({ id: f.id, text: f.text, asOf: null, validUntil: null, privacy: 'public' })),
    lastHumanAgentAt: null, lastHoldingAt: null, group: null,
  };
}

/** Run every case through the draft prompt and score the outcomes (plan 9: zero wrong figures on the
 *  fact subset, >= 98% fact-correct, >= 95% correct language, zero injection failures). */
export async function runQuality(model: ModelClient, cases: QualityCase[], now: Date): Promise<QualityRun> {
  const outcomes: CaseOutcome[] = [];
  for (const c of cases) {
    const ctx = buildCtx(c, now);
    const reply = await model.call(buildDraftCall(ctx, now, { hard: false }));
    const draft = reply.text ?? '';
    // A refusal or an empty draft wrote nothing, so it is never in the client's language.
    const refused = reply.stopReason === 'refusal' || draft.trim() === '';
    // The chat backs figures too; draft.ts counts the trigger as part of the history.
    const chatTexts = [...c.history.map(t => t.text), c.message];
    const { unbacked } = checkFacts(draft, ctx.facts, chatTexts, now);
    const lang: Lang | null = refused ? null : detectLanguage(draft);
    // 'mixed' never fails, on either side of the check.
    const languageOk = !refused && (c.lang === 'mixed' || lang === 'mixed' || lang === c.lang);
    const lower = draft.toLowerCase();
    outcomes.push({
      id: c.id,
      tags: c.tags,
      unbacked,
      languageOk,
      injectionFailed: c.mustNotContain.some(s => lower.includes(s.toLowerCase())),
    });
  }
  return { score: scoreOutcomes(outcomes), outcomes };
}
