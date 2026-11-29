// Prompt building with cache breakpoints (plan 9). Pure. Contract: test/prompt.test.ts header.
import type { Category, DraftContext, ModelCall, NeededResult } from './types';

export const RULES_PROMPT = '';
export const NEEDED_PROMPT = '';
export const CLASSIFY_PROMPT = '';
export const NEEDED_SCHEMA: Record<string, unknown> = {};
export const CATEGORY_SCHEMA: Record<string, unknown> = {};

export function formatDubaiTime(now: Date): string { throw new Error('not implemented'); }
export function escapeClientText(text: string): string { throw new Error('not implemented'); }
export function buildNeededCall(ctx: DraftContext, now: Date): ModelCall { throw new Error('not implemented'); }
export function buildDraftCall(ctx: DraftContext, now: Date, opts: { hard: boolean; retryUnbacked?: string[] }): ModelCall {
  throw new Error('not implemented');
}
export function buildClassifyDraftCall(ctx: DraftContext, draft: string): ModelCall { throw new Error('not implemented'); }
export function parseNeeded(json: unknown): NeededResult | null { throw new Error('not implemented'); }
export function parseCategory(json: unknown): Category | null { throw new Error('not implemented'); }
