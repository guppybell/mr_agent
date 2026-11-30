// Embeddings for the listing library (plan 9; docs/BUILD-PLAN.md section 9 leaves the model open:
// bge-m3 with 1024 dimensions is the candidate). Everything here is offline-testable:
// fakeEmbedder() is a deterministic local stand-in, httpEmbedder() talks to any OpenAI-style
// /embeddings endpoint through an injectable fetch.

/** Every embedding in this library has this many dimensions (listing_facts.embedding vector(1024)). */
export const EMBED_DIMENSIONS = 1024 as const;

export type EmbedKind = 'query' | 'passage';

export interface Embedder {
  /** Model id, e.g. 'bge-m3' or 'fake-1024'. */
  readonly model: string;
  readonly dimensions: 1024;
  /** One 1024-dim, unit-length vector per input, in input order. */
  embed(texts: string[], kind: EmbedKind): Promise<number[][]>;
}

// ---------------------------------------------------------------------------------------------
// Text normalisation and features

/** Arabic-Indic (٠-٩) and extended Arabic-Indic (۰-۹) digits to ASCII. */
export function toAsciiDigits(s: string): string {
  return s.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => {
    const code = d.charCodeAt(0);
    const zero = code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - zero);
  });
}

/** NFC, lower-case, Arabic-Indic digits to ASCII, whitespace runs collapsed to one space. */
export function normaliseEmbedText(s: string): string {
  return toAsciiDigits(s.normalize('NFC'))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** FNV-1a 32-bit; a small, dependency-free hash that is stable across processes. */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Word features (one hashed bucket each, count-weighted). */
function wordFeatures(text: string): { key: string; weight: number }[] {
  const out: { key: string; weight: number }[] = [];
  for (const word of text.split(' ')) if (word) out.push({ key: `w:${word}`, weight: 1 });
  return out;
}

/** Character trigrams of each word, padded with spaces ("#x#" style), count-weighted at a lower weight. */
function trigramFeatures(text: string): { key: string; weight: number }[] {
  const out: { key: string; weight: number }[] = [];
  for (const word of text.split(' ')) {
    if (!word) continue;
    // Array.from keeps surrogate pairs (emoji, rare scripts) whole.
    const chars = Array.from(` ${word} `);
    if (chars.length <= 2) {
      out.push({ key: `c:${word}`, weight: 0.5 });
      continue;
    }
    for (let i = 0; i + 3 <= chars.length; i++) {
      out.push({ key: `c:${chars.slice(i, i + 3).join('')}`, weight: 0.5 });
    }
  }
  return out;
}

/** Unit-length 1024-dim vector: hashed word + character-trigram features, L2-normalised. Empty text -> e1. */
export function fakeVector(text: string): number[] {
  const source = typeof text === 'string' ? text : '';
  const norm = normaliseEmbedText(source);
  const vec = new Array<number>(EMBED_DIMENSIONS).fill(0);
  if (!norm) {
    vec[0] = 1; // a valid unit vector for empty text
    return vec;
  }
  // Signed hashing (the second hash picks the sign) keeps unrelated features' overlap near zero.
  for (const f of [...wordFeatures(norm), ...trigramFeatures(norm)]) {
    const bucket = hash32(`b:${f.key}`) % EMBED_DIMENSIONS;
    const sign = (hash32(`s:${f.key}`) & 1) === 0 ? 1 : -1;
    vec[bucket] += sign * f.weight;
  }
  let sum = 0;
  for (const v of vec) sum += v * v;
  if (sum === 0) {
    vec[0] = 1;
    return vec;
  }
  const len = Math.sqrt(sum);
  for (let i = 0; i < vec.length; i++) vec[i] = vec[i] / len;
  return vec;
}

/** Deterministic, offline embedder used by tests and by the library when no model is configured. */
export interface FakeEmbedder extends Embedder {
  readonly model: 'fake-1024';
  readonly dimensions: 1024;
}

export function fakeEmbedder(): FakeEmbedder {
  return {
    model: 'fake-1024',
    dimensions: EMBED_DIMENSIONS,
    async embed(texts: string[], _kind: EmbedKind): Promise<number[][]> {
      return texts.map((text) => fakeVector(text));
    },
  };
}

/** Cosine similarity of two equal-length vectors; 0 for a zero vector on either side. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// ---------------------------------------------------------------------------------------------
// HTTP embedder

export interface HttpEmbedderOptions {
  /** Base URL of the embedding service; one POST to `<url>/embeddings`. */
  url: string;
  model: string;
  /** Bearer token; never logged. */
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;      // default 30_000
  batchSize?: number;      // default 32 texts per request
}

export type EmbedErrorCode = 'unavailable' | 'bad_response';

/** Errors never carry the input text (privacy: never log or embed message text in an error). */
export class EmbedError extends Error {
  readonly code: EmbedErrorCode;

  constructor(code: EmbedErrorCode, message: string) {
    super(message);
    this.name = 'EmbedError';
    this.code = code;
  }
}

function batch<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function isVector(v: unknown): v is number[] {
  return Array.isArray(v) && v.length === EMBED_DIMENSIONS && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

export function httpEmbedder(opts: HttpEmbedderOptions): Embedder {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const batchSize = Math.max(1, opts.batchSize ?? 32);
  const endpoint = opts.url.replace(/\/+$/, '') + '/embeddings';

  return {
    model: opts.model,
    dimensions: EMBED_DIMENSIONS,
    async embed(texts: string[], kind: EmbedKind): Promise<number[][]> {
      if (texts.length === 0) return [];
      const out: number[][] = [];
      for (const [start, chunk] of batch(texts, batchSize).entries()) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let res: Response;
        try {
          res = await doFetch(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
            },
            // Input text goes out only in the request, never in an error.
            body: JSON.stringify({ model: opts.model, input: chunk, kind }),
            signal: controller.signal,
          });
        } catch {
          throw new EmbedError('unavailable', `embedding service unreachable (batch ${start / batchSize + 1})`);
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) throw new EmbedError('unavailable', `embedding service returned HTTP ${res.status}`);
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          throw new EmbedError('bad_response', 'embedding reply is not JSON');
        }
        const vectors = isObj(body) ? body.embeddings : undefined;
        if (!Array.isArray(vectors) || vectors.length !== chunk.length) {
          throw new EmbedError('bad_response', `expected ${chunk.length} embeddings, got ${Array.isArray(vectors) ? vectors.length : 'none'}`);
        }
        for (const v of vectors) {
          if (!isVector(v)) throw new EmbedError('bad_response', `an embedding is not ${EMBED_DIMENSIONS} finite numbers`);
          out.push(v);
        }
      }
      return out;
    },
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------------------------
// pgvector

/**
 * pgvector's text form: "[1,2,3]". Rejects non-finite values (JSON.stringify would silently emit null).
 */
export function toVectorLiteral(v: readonly number[]): string {
  if (!Array.isArray(v)) throw new TypeError('vector must be an array of numbers');
  const parts: string[] = [];
  for (const x of v) {
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new RangeError('vector contains a non-finite value');
    parts.push(String(x));
  }
  return `[${parts.join(',')}]`;
}
