// Real client adapters, exercised offline with a fake fetch (no network, no spend).
import { describe, it, expect } from 'vitest';
import { buildParams, createModelClient, toReply } from '../src/anthropic-client';
import { modelConfigFromEnv } from '../src/models';
import type { ModelCall } from '../src/types';

const call: ModelCall = {
  purpose: 'draft',
  system: [{ text: 'rules', cache: '1h' }, { text: 'style', cache: '1h' }],
  messages: [{ role: 'user', text: 'hi', cache: '5m' }, { role: 'user', text: 'new message' }],
  maxTokens: 800,
};

function fakeFetch(reply: object, seen: { url?: string; body?: any }[]) {
  return (async (url: any, init: any) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const okMsg = (text: string, model = 'claude-sonnet-5-5', stop = 'end_turn') => ({
  id: 'msg_1', type: 'message', role: 'assistant', model, stop_reason: stop, stop_sequence: null,
  content: [{ type: 'text', text }],
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 },
});

describe('model config', () => {
  it('defaults to the R8 models on the Anthropic API', () => {
    const c = modelConfigFromEnv({});
    expect(c).toEqual({ provider: 'anthropic', draft: 'claude-sonnet-5-5', hard: 'claude-opus-5-5', quick: 'claude-haiku-5-5' });
  });
  it('prefixes model ids on Bedrock and honours overrides', () => {
    const c = modelConfigFromEnv({ BRAIN_PROVIDER: 'bedrock', BRAIN_MODEL_QUICK: 'claude-haiku-5-5' });
    expect(c.draft).toBe('anthropic.claude-sonnet-5-5');
    expect(c.quick).toBe('anthropic.claude-haiku-5-5');
  });
});

describe('buildParams', () => {
  it('builds a cached, effort-low draft body with the server-side fallback', () => {
    const b: any = buildParams(modelConfigFromEnv({}), call);
    expect(b.model).toBe('claude-sonnet-5-5');
    expect(b.output_config).toEqual({ effort: 'low' });
    expect(b.thinking).toBeUndefined();
    expect(b.system[1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(b.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
    expect(b.messages[1].content[0].cache_control).toBeUndefined();
    expect(b.fallbacks).toBe('default');
    expect(b.betas).toEqual(['server-side-fallback-2026-07-01']);
  });
  it('uses json_schema output and no fallback for classification; none on Bedrock', () => {
    const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
    const b: any = buildParams(modelConfigFromEnv({}), { ...call, purpose: 'classify', schema });
    expect(b.model).toBe('claude-haiku-5-5');
    expect(b.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema } });
    expect(b.fallbacks).toBeUndefined();
    const bb: any = buildParams(modelConfigFromEnv({ BRAIN_PROVIDER: 'bedrock' }), call);
    expect(bb.fallbacks).toBeUndefined();
    expect(bb.model).toBe('anthropic.claude-sonnet-5-5');
  });
});

describe('toReply', () => {
  it('maps a refusal to text null', () => {
    const r = toReply(okMsg('', 'claude-sonnet-5-5', 'refusal') as any, false);
    expect(r).toMatchObject({ text: null, json: null, stopReason: 'refusal' });
  });
  it('parses JSON for schema calls and reports cache usage', () => {
    const r = toReply(okMsg('{"a":"x"}') as any, true);
    expect(r.json).toEqual({ a: 'x' });
    expect(r.usage).toEqual({ input: 10, output: 5, cacheRead: 7, cacheWrite: 3 });
  });
  it('bad JSON gives json null, not a throw', () => {
    expect(toReply(okMsg('not json') as any, true).json).toBeNull();
  });
});

describe('createModelClient (offline)', () => {
  it('sends the body through the SDK to the beta endpoint for drafts', async () => {
    const seen: any[] = [];
    const client = createModelClient(modelConfigFromEnv({}), { apiKey: 'test-key', fetch: fakeFetch(okMsg('Hello'), seen), maxRetries: 0 });
    const r = await client.call(call);
    expect(r.text).toBe('Hello');
    expect(seen[0].url).toContain('/v1/messages');
    expect(seen[0].body.fallbacks).toBe('default');
    expect(seen[0].body.betas).toBeUndefined();   // betas travel as a header, not in the body
  });
  it('uses the plain endpoint for classification', async () => {
    const seen: any[] = [];
    const client = createModelClient(modelConfigFromEnv({}), { apiKey: 'test-key', fetch: fakeFetch(okMsg('{"a":"b"}', 'claude-haiku-5-5'), seen), maxRetries: 0 });
    const r = await client.call({ ...call, purpose: 'classify', schema: { type: 'object' } });
    expect(r.json).toEqual({ a: 'b' });
    expect(seen[0].body.model).toBe('claude-haiku-5-5');
  });
});
