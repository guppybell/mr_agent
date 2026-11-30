// Tests for packages/library/src/embed.ts (plan 9; the model is open per docs/BUILD-PLAN.md section 9).
// Offline: the fake embedder is pure, and httpEmbedder is tested with a fake fetch.
import { describe, it, expect, vi } from 'vitest';
import {
  fakeEmbedder,
  fakeVector,
  httpEmbedder,
  toVectorLiteral,
  cosine,
  normaliseEmbedText,
  EmbedError,
  EMBED_DIMENSIONS,
} from '../src/embed';

const unit = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

describe('fakeEmbedder', () => {
  it('reports its model and 1024 dimensions', async () => {
    const e = fakeEmbedder();
    expect(e.model).toBe('fake-1024');
    expect(e.dimensions).toBe(1024);
    expect(EMBED_DIMENSIONS).toBe(1024);
  });

  it('returns one unit-length 1024-dim vector per text', async () => {
    const e = fakeEmbedder();
    const out = await e.embed(['Marina Gate 2', 'Luxury 2BR apartment with sea view', 'شقة في دبي مارينا'], 'passage');
    expect(out).toHaveLength(3);
    for (const v of out) {
      expect(v).toHaveLength(1024);
      expect(v.every((x) => Number.isFinite(x))).toBe(true);
      expect(unit(v)).toBeCloseTo(1, 10);
    }
  });

  it('is deterministic and ignores the kind', async () => {
    const e = fakeEmbedder();
    const [a] = await e.embed(['Dubai Marina'], 'query');
    const [b] = await e.embed(['Dubai Marina'], 'passage');
    expect(a).toEqual(b);
    expect(await e.embed([], 'query')).toEqual([]);
  });

  it('puts texts sharing words closer than unrelated ones', async () => {
    const e = fakeEmbedder();
    const [q, near, far] = await e.embed(
      ['apartments in dubai marina with sea view', 'Luxury apartments in Dubai Marina, full sea view', 'Annual rent for a villa in Jumeirah Village Circle'],
      'query',
    );
    const nearScore = cosine(q, near);
    const farScore = cosine(q, far);
    expect(nearScore).toBeGreaterThan(farScore + 0.2);
    expect(nearScore).toBeGreaterThan(0.4);
  });

  it('finds a shared Arabic word across different sentences', async () => {
    const e = fakeEmbedder();
    const [a, b, c] = await e.embed(['شقة في مارينا دبي', 'سعر شقة اخرى في دبي', 'rent for a villa in al barsha'], 'passage');
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c));
  });

  it('normalises NFC, lower case and Arabic-Indic digits', async () => {
    const e = fakeEmbedder();
    const [d1, d2, d3, other] = await e.embed(['MARINA GATE ٢٠٢٦', 'marina gate 2026', 'marina gate ۲۰۲۶', 'marina gate 2025'], 'query');
    expect(d1).toEqual(d2);
    expect(d1).toEqual(d3);
    expect(cosine(d2, d3)).toBeCloseTo(1, 10);
    expect(cosine(d1, other)).toBeLessThan(0.99);
    // Composed and decomposed forms hash the same.
    expect(fakeVector('caf\u00e9 marina')).toEqual(fakeVector('cafe\u0301 marina'));
    expect(normaliseEmbedText('  Marina   GATE ٢٠٢٦ ')).toBe('marina gate 2026');
  });

  it('gives empty text a valid unit vector', async () => {
    const e = fakeEmbedder();
    const [empty, blank] = await e.embed(['', '   '], 'query');
    expect(empty).toHaveLength(1024);
    expect(unit(empty)).toBeCloseTo(1, 10);
    expect(blank).toEqual(empty);
  });
});

describe('toVectorLiteral', () => {
  it('formats the pgvector text form', () => {
    expect(toVectorLiteral([1, -0.5, 0])).toBe('[1,-0.5,0]');
    expect(toVectorLiteral([])).toBe('[]');
    expect(toVectorLiteral([1e-7, 0.1 + 0.2])).toBe('[1e-7,0.30000000000000004]');
  });

  it('rejects non-finite values', () => {
    expect(() => toVectorLiteral([1, NaN])).toThrow(/non-finite/);
    expect(() => toVectorLiteral([Infinity])).toThrow();
    expect(() => toVectorLiteral([-Infinity])).toThrow();
  });
});

const ok = (embeddings: unknown): Response =>
  new Response(JSON.stringify({ embeddings }), { status: 200, headers: { 'content-type': 'application/json' } });
const v = (n = 0) => new Array(1024).fill(n === 0 ? 0.01 : n);

describe('httpEmbedder', () => {
  it('POSTs {model, input, kind} and returns the embeddings', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return ok([v(), v()]);
    });
    const e = httpEmbedder({ url: 'http://embed.local/', model: 'bge-m3', token: 'tok-secret', fetch: fetchFake as unknown as typeof fetch });
    expect(e.model).toBe('bge-m3');
    expect(e.dimensions).toBe(1024);
    const out = await e.embed(['one', 'two'], 'query');
    expect(out).toHaveLength(2);
    expect(out[0]).toHaveLength(1024);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://embed.local/embeddings');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ model: 'bge-m3', input: ['one', 'two'], kind: 'query' });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer tok-secret');
    expect(headers['content-type']).toBe('application/json');
  });

  it('splits texts into batches', async () => {
    const fetchFake = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return ok((body.input as string[]).map(() => v()));
    });
    const e = httpEmbedder({ url: 'http://embed.local', model: 'm', batchSize: 2, fetch: fetchFake as unknown as typeof fetch });
    const out = await e.embed(['a', 'b', 'c', 'd', 'e'], 'passage');
    expect(out).toHaveLength(5);
    expect(fetchFake).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String((fetchFake.mock.calls[2][1] as RequestInit).body)).input).toEqual(['e']);
    expect(await e.embed([], 'query')).toEqual([]);
    expect(fetchFake).toHaveBeenCalledTimes(3);
  });

  it('validates the count of embeddings', async () => {
    const fetchFake = vi.fn(async () => ok([v()]));
    const e = httpEmbedder({ url: 'http://x', model: 'm', fetch: fetchFake as unknown as typeof fetch });
    await expect(e.embed(['secret listing text', 'second'], 'query')).rejects.toMatchObject({ code: 'bad_response' });
    const noList = httpEmbedder({ url: 'http://x', model: 'm', fetch: (async () => ok(undefined)) as unknown as typeof fetch });
    await expect(noList.embed(['a'], 'query')).rejects.toBeInstanceOf(EmbedError);
  });

  it('validates 1024 dimensions and rejects non-JSON', async () => {
    const short = httpEmbedder({ url: 'http://x', model: 'm', fetch: (async () => ok([new Array(768).fill(0.1)])) as unknown as typeof fetch });
    await expect(short.embed(['a'], 'query')).rejects.toMatchObject({ code: 'bad_response', name: 'EmbedError' });
    const nan = httpEmbedder({ url: 'http://x', model: 'm', fetch: (async () => ok([v().map((x, i) => (i === 3 ? NaN : x))])) as unknown as typeof fetch });
    await expect(nan.embed(['a'], 'query')).rejects.toMatchObject({ code: 'bad_response' });
    const notJson = httpEmbedder({ url: 'http://x', model: 'm', fetch: (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch });
    await expect(notJson.embed(['a'], 'query')).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('maps HTTP and network failures to unavailable', async () => {
    const err500 = httpEmbedder({ url: 'http://x', model: 'm', fetch: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch });
    await expect(err500.embed(['a'], 'query')).rejects.toMatchObject({ code: 'unavailable' });
    const down = httpEmbedder({ url: 'http://x', model: 'm', fetch: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch });
    await expect(down.embed(['a'], 'query')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('times out as unavailable', async () => {
    const hang = (async (_u: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    const e = httpEmbedder({ url: 'http://x', model: 'm', fetch: hang, timeoutMs: 20 });
    await expect(e.embed(['a'], 'query')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('never includes the input text or the token in errors', async () => {
    const secretText = 'Villa handover in 2026, call 0501234567';
    const bad = httpEmbedder({
      url: 'http://x',
      model: 'm',
      token: 'tok-secret',
      fetch: (async () => new Response('failed on input', { status: 500 })) as unknown as typeof fetch,
    });
    const err = await bad.embed([secretText], 'query').then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(EmbedError);
    expect(err?.message).not.toContain(secretText);
    expect(err?.message).not.toContain('0501234567');
    expect(err?.message).not.toContain('tok-secret');
    expect(err?.message).not.toContain('failed on');   // the service's body is not echoed
    expect(err?.message).toContain('500');
  });
});
