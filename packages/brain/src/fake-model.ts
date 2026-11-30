// Scriptable fake ModelClient for tests and the HTTP service's fake mode (plan 9, section 13).
// No network, no spend. Callers script a reply per purpose (a value or a function of the call); unscripted
// purposes answer with a plain-text placeholder. `error` throws (a model/network failure) and posts the call
// into `calls`, so tests can assert what was and was not sent to the model.
import type { Category, ModelCall, ModelClient, ModelPurpose, ModelReply, NeededResult } from './types';

const EMPTY_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function modelReply(text: string | null, extra: Partial<ModelReply> = {}): ModelReply {
  // A JSON text is also exposed as `json`, like the real client does for schema calls.
  let json: unknown = null;
  if (text !== null) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return {
    text,
    json,
    stopReason: 'end_turn',
    model: 'fake-model',
    usage: { ...EMPTY_USAGE },
    ...extra,
  };
}

/** A refusal reply: no text, no JSON, stopReason 'refusal'. */
export function refusalReply(model = 'fake-model'): ModelReply {
  return { text: null, json: null, stopReason: 'refusal', model, usage: { ...EMPTY_USAGE } };
}

export function neededReply(fields: Partial<NeededResult> = {}): ModelReply {
  const full: NeededResult = {
    needed: true,
    category: 'routine',
    language: 'en',
    intent: 'availability',
    stage: 'new',
    complex: false,
    addressedToAgent: true,
    asksIfBot: false,
    ...fields,
  };
  return modelReply(JSON.stringify(full));
}

export function categoryReply(category: Category | null): ModelReply {
  // null = unparseable classification (the model answered outside the schema).
  return modelReply(JSON.stringify(category === null ? { wrong: true } : { category }));
}

export type FakeResponse = ModelReply | Promise<ModelReply>;
export type FakeScript = FakeResponse | ((call: ModelCall) => FakeResponse);

export interface FakeModelOptions {
  /** Drives ModelReply.model, default 'fake-model'. */
  model?: string;
  /** Called after `calls` is updated; handy to hold a reply until a test lets it go. */
  onCall?: (call: ModelCall) => void | Promise<void>;
}

export interface FakeModel extends ModelClient {
  /** Every call the brain made, in order. */
  calls: ModelCall[];
  /** Calls of one purpose. */
  callsFor(purpose: ModelPurpose): ModelCall[];
  /** Replace the script of one purpose (or add one). */
  script(purpose: ModelPurpose, response: FakeScript | Error): void;
}

const DEFAULT_TEXT: Record<ModelPurpose, string> = {
  needed: JSON.stringify({ needed: true, category: 'routine', language: 'en', intent: 'availability', stage: 'new', complex: false, addressedToAgent: true, asksIfBot: false }),
  draft: 'Sure, let me check and get back to you shortly.',
  draft_hard: 'Sure, let me check and get back to you shortly.',
  classify: JSON.stringify({ category: 'routine' }),
};

/**
 * A scriptable ModelClient. Purposes not scripted answer with a harmless default (needed = true, routine;
 * a "let me check" draft; classification routine).
 */
export function fakeModel(scripts: Partial<Record<ModelPurpose, FakeScript | Error>> = {}, opts: FakeModelOptions = {}): FakeModel {
  const table = new Map<ModelPurpose, FakeScript | Error>(Object.entries(scripts) as [ModelPurpose, FakeScript | Error][]);
  const calls: ModelCall[] = [];
  const model = opts.model ?? 'fake-model';

  const client: FakeModel = {
    calls,
    callsFor(purpose) { return calls.filter(c => c.purpose === purpose); },
    script(purpose, response) { table.set(purpose, response); },
    async call(c: ModelCall): Promise<ModelReply> {
      calls.push(c);
      if (opts.onCall) await opts.onCall(c);
      const entry = table.get(c.purpose);
      if (entry instanceof Error) throw entry;
      let reply: ModelReply;
      if (entry === undefined) {
        reply = modelReply(DEFAULT_TEXT[c.purpose]);
      } else if (typeof entry === 'function') {
        reply = await entry(c);
      } else {
        reply = await entry;
      }
      // Stamp the fake model id unless the script names one.
      return reply.model === 'fake-model' ? { ...reply, model } : reply;
    },
  };
  return client;
}
