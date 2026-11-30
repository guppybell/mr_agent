// Shared test fixtures for brain tests (lead-written).
import type { DraftContext, NeededResult } from '../src/types';

export const now = new Date('2026-12-01T10:00:00Z');
export const H = 3600_000;

export function baseCtx(over: Partial<DraftContext> = {}, chat: Partial<DraftContext['chat']> = {}): DraftContext {
  return {
    accountId: 'a', sessionId: 's', agentPhone: '971500000000',
    chat: { id: 'c', kind: 'dm', privacy: 'normal', replyMode: 'autopilot', autopilotPausedUntil: null, disclosureSent: true, ...chat },
    killSwitch: 'off',
    trigger: { id: 'm', fromMe: false, sentByUs: false, senderJid: '971509999999@s.whatsapp.net', text: 'Is it available?', at: now },
    history: [], styleSamples: [], facts: [], lastHumanAgentAt: null, lastHoldingAt: null, group: null,
    ...over,
  };
}
export const routineNeeded: NeededResult = {
  needed: true, category: 'routine', language: 'en', intent: 'availability', stage: 'new',
  complex: false, addressedToAgent: true, asksIfBot: false,
};
