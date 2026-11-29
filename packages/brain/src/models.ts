// Model ids and per-purpose settings (plan 9, R8). Model ids live in config, not code paths:
// override with BRAIN_MODEL_DRAFT / BRAIN_MODEL_HARD / BRAIN_MODEL_QUICK.
import type { ModelPurpose } from './types';

export type Provider = 'anthropic' | 'bedrock';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelConfig {
  provider: Provider;
  draft: string;   // Sonnet 5.5
  hard: string;    // Opus 5.5 (hard Arabic)
  quick: string;   // Haiku 5.5 (needed?, classification)
}

export const DEFAULT_MODELS = { draft: 'claude-sonnet-5-5', hard: 'claude-opus-5-5', quick: 'claude-haiku-5-5' } as const;

/** Reads BRAIN_PROVIDER and the optional model overrides. Bedrock ids get the `anthropic.` prefix. */
export function modelConfigFromEnv(env: Record<string, string | undefined> = process.env): ModelConfig {
  const provider: Provider = env.BRAIN_PROVIDER === 'bedrock' ? 'bedrock' : 'anthropic';
  const pick = (v: string | undefined, d: string) => {
    const id = v && v.trim() ? v.trim() : d;
    return provider === 'bedrock' && !id.startsWith('anthropic.') ? `anthropic.${id}` : id;
  };
  return {
    provider,
    draft: pick(env.BRAIN_MODEL_DRAFT, DEFAULT_MODELS.draft),
    hard: pick(env.BRAIN_MODEL_HARD, DEFAULT_MODELS.hard),
    quick: pick(env.BRAIN_MODEL_QUICK, DEFAULT_MODELS.quick),
  };
}

/** Model and effort per purpose. Drafts start at effort low (plan 9); classification low. */
export function settingsFor(cfg: ModelConfig, purpose: ModelPurpose): { model: string; effort: Effort } {
  switch (purpose) {
    case 'draft': return { model: cfg.draft, effort: 'low' };
    case 'draft_hard': return { model: cfg.hard, effort: 'medium' };
    case 'needed':
    case 'classify': return { model: cfg.quick, effort: 'low' };
  }
}

/** Speed target (plan 9): 12-second timeout per model call. */
export const MODEL_TIMEOUT_MS = 12_000;
