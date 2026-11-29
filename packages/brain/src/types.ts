// S3 brain contracts (lead-written). Every module in packages/brain codes against these types.
// Shared wire types (DraftRequest, DraftResult, GateResult, GateReason) live in @mr-agent/shared/brain.

// ---------------------------------------------------------------- model client
/** What a call is for; picks the model and the settings (models.ts). */
export type ModelPurpose = 'needed' | 'draft' | 'draft_hard' | 'classify';

export interface SystemBlock {
  text: string;
  /** Cache breakpoint after this block. '1h' = fixed rules + style guide; '5m' = recent chat. */
  cache?: '5m' | '1h';
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  cache?: '5m';
}

export interface ModelCall {
  purpose: ModelPurpose;
  system: SystemBlock[];
  messages: ChatTurn[];
  /** JSON schema for structured output (output_config.format). Absent = plain text. */
  schema?: Record<string, unknown>;
  maxTokens: number;
}

export interface ModelReply {
  /** Plain text (draft calls) or the raw JSON string (schema calls). Null on refusal. */
  text: string | null;
  /** Parsed JSON for schema calls, null otherwise or on refusal. */
  json: unknown | null;
  stopReason: 'end_turn' | 'max_tokens' | 'refusal' | 'other';
  model: string;              // the model that answered (may be a fallback)
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/** One interface over the Anthropic API and Bedrock (anthropic-client.ts), and fakes in tests. */
export interface ModelClient {
  call(c: ModelCall): Promise<ModelReply>;
}

// ---------------------------------------------------------------- facts
export interface FactRow {
  id: string;
  text: string;               // the fact as stored (listing_facts chunk)
  asOf: Date | null;
  validUntil: Date | null;
  privacy: 'public' | 'private';
}

// ---------------------------------------------------------------- classification
/** Gate categories (plan 9). Only 'routine' may auto-send. */
export type Category =
  | 'routine' | 'money' | 'commitment' | 'complaint' | 'sensitive' | 'wants_agent' | 'unclear';

export type Lang = 'en' | 'ar' | 'mixed';

/** Result of the Haiku "draft needed?" step (also gives the tags). */
export interface NeededResult {
  needed: boolean;
  category: Category;          // of the client's message
  language: Lang;              // of the client's message
  intent: string;              // short tag, e.g. 'availability', 'price', 'viewing', 'greeting'
  stage: string;               // lead stage tag, e.g. 'new', 'qualifying', 'viewing', 'negotiating'
  complex: boolean;            // hard message: Arabic + complex -> Opus
  addressedToAgent: boolean;   // groups: the message mentions or asks the agent directly
  asksIfBot: boolean;          // the client asks whether they are talking to a bot / AI
}

// ---------------------------------------------------------------- context the brain loads
export interface HistoryMessage {
  id: string;
  fromMe: boolean;             // the agent's side (phone or Mr. Agent)
  sentByUs: boolean;           // sent by Mr. Agent (approve or autopilot)
  senderJid: string | null;
  text: string | null;
  at: Date;
}

export interface DraftContext {
  accountId: string;
  sessionId: string;
  agentPhone: string | null;   // wa_sessions.phone, digits only; groups: '@<phone>' counts as a mention
  chat: {
    id: string;
    kind: 'dm' | 'group';
    privacy: 'normal' | 'private' | 'ai_off';
    replyMode: 'approve' | 'autopilot';
    autopilotPausedUntil: Date | null;
    disclosureSent: boolean;
  };
  killSwitch: 'off' | 'approve_only' | 'view_only';
  trigger: HistoryMessage;     // the client's message we draft for
  history: HistoryMessage[];   // oldest first, up to 30, ending with the trigger
  styleSamples: { language: Lang; text: string }[];
  facts: FactRow[];            // retrieved for this message (any validity; the checker filters)
  /** Last message the agent typed themselves (fromMe && !sentByUs), any time. */
  lastHumanAgentAt: Date | null;
  /** Last holding reply in this chat (any time). */
  lastHoldingAt: Date | null;
  group: null | {
    memberCount: number;
    largeGroupConfirmed: boolean;
    senderRepliesLastHour: number;   // autopilot replies to the trigger's sender in this group, last hour
    groupRepliesToday: number;       // autopilot replies in this group today (Dubai day)
    lastGroupReplyAt: Date | null;
  };
}

// ---------------------------------------------------------------- facts-or-silence + checks
export interface FactsCheckResult {
  ok: boolean;
  /** Figures in the draft found nowhere in valid facts or the chat, as written in the draft. */
  unbacked: string[];
  /** Ids of valid facts whose figures the draft uses. */
  factsUsed: string[];
  /** Ids of facts used that are private (groups must not use them). */
  privateFactsUsed: string[];
}

/** Code-level rules on the client message and the draft (keywords, both languages). */
export interface RuleFlags {
  categories: Category[];      // categories the keyword rules found in the client message ([] = none)
  draftCategories: Category[]; // categories found in the draft (money/commitment promises)
  asksIfBot: boolean;
}

// ---------------------------------------------------------------- gate input
export interface GateInput {
  now: Date;
  ctx: DraftContext;
  needed: NeededResult;
  rules: RuleFlags;
  /** Second Haiku pass on the draft (autopilot only); null when not run. */
  draftCategory: Category | null;
  facts: FactsCheckResult;
  draftLanguage: Lang | null;   // detected from the draft text (language.ts)
  refused: boolean;             // the draft call was refused
  /** Human-wins pause window after the agent writes themselves (default 2 h). */
  humanPauseMs: number;
}
