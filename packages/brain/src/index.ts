// Public surface of @mr-agent/brain (owner: S3 Brain + Autopilot).
// Contracts: src/types.ts (lead-written), @mr-agent/shared/brain, docs/sessions/S3-brain.md.

// Contracts (re-exported so services import them from one place).
export type {
  ModelPurpose, SystemBlock, ChatTurn, ModelCall, ModelReply, ModelClient,
  FactRow, Category, Lang, NeededResult, HistoryMessage, DraftContext,
  FactsCheckResult, RuleFlags, GateInput,
} from './types';

// The draft pipeline.
export { draftReply } from './draft';
export type { DraftDeps, EnqueueSend } from './draft';

// Scriptable fake model client (tests, fake mode of the HTTP service).
export { fakeModel, modelReply, refusalReply, neededReply, categoryReply } from './fake-model';
export type { FakeModel, FakeModelOptions, FakeScript, FakeResponse } from './fake-model';

// Database access.
export {
  loadDraftContext, loadDraftByMessage, insertDraft, markOlderDraftsOutOfDate, setDraftSend,
  insertPromise, bumpCounters, setDisclosureSent, pauseAutopilot, addStyleSamples,
  listingFactsSource, groupsTableSource,
} from './store';
export type { FactSource, GroupInfoSource, LoadOptions, NewDraft } from './store';

// Prompt building and parsers.
export {
  RULES_PROMPT, NEEDED_PROMPT, CLASSIFY_PROMPT, NEEDED_SCHEMA, CATEGORY_SCHEMA,
  formatDubaiTime, escapeClientText, buildNeededCall, buildDraftCall, buildClassifyDraftCall,
  parseNeeded, parseCategory,
} from './prompt';

// Models and the real client (Anthropic API or Bedrock).
export { DEFAULT_MODELS, MODEL_TIMEOUT_MS, modelConfigFromEnv, settingsFor } from './models';
export type { Provider, Effort, ModelConfig } from './models';
export { createModelClient } from './anthropic-client';
export type { ClientOptions } from './anthropic-client';

// Rules, checks and the gate.
export { checkFacts } from './facts-check';
export { extractFigures } from './figures';
export type { Figure } from './figures';
export { detectLanguage } from './language';
export { ruleFlags } from './rules';
export { decideGate, withDisclosure, isAddressed, HOLDING_REPLY } from './gate';
