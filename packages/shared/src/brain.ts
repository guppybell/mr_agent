// CONTRACT (master-owned). Workers -> brain (internal HTTP, POST {BRAIN_URL}/internal/drafts, header
// x-internal-token: INTERNAL_TOKEN). The brain reads chat context, facts and style from the database itself.
export interface DraftRequest { accountId: string; chatId: string; triggerMessageId: string }

export type GateReason =
  | 'money' | 'commitment' | 'complaint' | 'wants_agent' | 'unbacked_figure' | 'low_confidence'
  | 'language' | 'chat_not_autopilot' | 'autopilot_paused' | 'kill_switch'
  | 'group_rules'           // details in groupReasons (core groupAutopilotDecision)
  | 'refusal';

export interface GateResult {
  passed: boolean;                      // true = may be sent automatically (autopilot chats only)
  reasons: GateReason[];
  groupReasons?: string[];
  holdingReply?: string;                // set when the client is waiting on something only the agent may decide
  promise?: { what: string; dueAt: string };
}

export interface DraftResult {
  draftId: string;                      // row in drafts
  needed: boolean;                      // Haiku "draft needed?" step said no -> no draft text
  text: string | null;
  factsUsed: string[];                  // listing_facts ids
  model: string;
  latencyMs: number;
  tags: { intent?: string; language?: 'en' | 'ar' | 'mixed'; stage?: string };
  gate: GateResult;
}

export const DISCLOSURE_LINE = '(Sent by my AI assistant)';  // same text as core AI_LINE
