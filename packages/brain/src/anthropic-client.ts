// Real model clients (lead-written): one ModelClient over the Anthropic API and Amazon Bedrock (Mantle).
// Same Messages body on both. Tests never reach the network: they pass a fake `fetch`.
// - adaptive thinking is on by default on Sonnet/Opus/Haiku 5.5; depth is set with output_config.effort;
// - structured outputs via output_config.format (json_schema); no prefill, no forced tools;
// - refusals: stop_reason 'refusal' is returned as such (never retried in a loop). On the Anthropic API,
//   Sonnet/Opus drafts opt into the server-side fallback (`fallbacks: "default"`); Bedrock has none.
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import type { ModelCall, ModelClient, ModelReply } from './types';
import { type ModelConfig, MODEL_TIMEOUT_MS, settingsFor } from './models';

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

type TextBlock = { type: 'text'; text: string; cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' } };

const block = (text: string, cache?: '5m' | '1h'): TextBlock =>
  cache ? { type: 'text', text, cache_control: { type: 'ephemeral', ttl: cache } } : { type: 'text', text };

/** The request body for a call (pure; exported for tests). */
export function buildParams(cfg: ModelConfig, c: ModelCall): Record<string, unknown> {
  const { model, effort } = settingsFor(cfg, c.purpose);
  const body: Record<string, unknown> = {
    model,
    max_tokens: c.maxTokens,
    system: c.system.map(s => block(s.text, s.cache)),
    messages: c.messages.map(m => ({ role: m.role, content: [block(m.text, m.cache)] })),
    output_config: c.schema
      ? { effort, format: { type: 'json_schema', schema: c.schema } }
      : { effort },
  };
  const isDraft = c.purpose === 'draft' || c.purpose === 'draft_hard';
  if (cfg.provider === 'anthropic' && isDraft) {
    body.betas = [FALLBACK_BETA];
    body.fallbacks = 'default';
  }
  return body;
}

interface RawMessage {
  model: string;
  stop_reason: string | null;
  content: Array<{ type: string; text?: string }>;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
}

/** Turns an API message into a ModelReply (pure; exported for tests). */
export function toReply(msg: RawMessage, wantJson: boolean): ModelReply {
  const usage = {
    input: msg.usage.input_tokens,
    output: msg.usage.output_tokens,
    cacheRead: msg.usage.cache_read_input_tokens ?? 0,
    cacheWrite: msg.usage.cache_creation_input_tokens ?? 0,
  };
  const stop = msg.stop_reason;
  if (stop === 'refusal') return { text: null, json: null, stopReason: 'refusal', model: msg.model, usage };
  const text = msg.content.filter(b => b.type === 'text').map(b => b.text ?? '').join('').trim();
  let json: unknown = null;
  if (wantJson) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  const stopReason = stop === 'end_turn' ? 'end_turn' : stop === 'max_tokens' ? 'max_tokens' : 'other';
  return { text: text || null, json, stopReason, model: msg.model, usage };
}

export interface ClientOptions {
  fetch?: typeof fetch;        // tests inject a fake
  apiKey?: string;
  awsRegion?: string;
  maxRetries?: number;
}

export function createModelClient(cfg: ModelConfig, opts: ClientOptions = {}): ModelClient {
  const common = { timeout: MODEL_TIMEOUT_MS, maxRetries: opts.maxRetries ?? 1, ...(opts.fetch ? { fetch: opts.fetch } : {}) };
  if (cfg.provider === 'bedrock') {
    const client = new AnthropicBedrockMantle({ awsRegion: opts.awsRegion ?? process.env.AWS_REGION ?? 'me-central-1', ...common });
    return {
      async call(c) {
        const body = buildParams(cfg, c);
        const msg = await client.messages.create(body as never) as unknown as RawMessage;
        return toReply(msg, !!c.schema);
      },
    };
  }
  const client = new Anthropic({ ...(opts.apiKey ? { apiKey: opts.apiKey } : {}), ...common });
  return {
    async call(c) {
      const body = buildParams(cfg, c);
      const msg = (body.betas
        ? await client.beta.messages.create(body as never)
        : await client.messages.create(body as never)) as unknown as RawMessage;
      return toReply(msg, !!c.schema);
    },
  };
}
