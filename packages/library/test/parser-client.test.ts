// Tests for packages/library/src/parser-client.ts (plan 9: library upload and parsing).
// .txt/.md/.csv are parsed locally; everything else goes to apps/doc-parser. Fake fetch, no network.
import { describe, it, expect, vi } from 'vitest';
import { PORTS } from '@mr-agent/shared';
import { parseDocument, parseCsv, DocParseError } from '../src/parser-client';

const enc = (s: string) => new TextEncoder().encode(s);

interface Call { url: string; init: RequestInit }

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const GOOD: unknown = {
  text: 'Marina Gate 2\n\nPrice list',
  tables: [{ headers: ['Unit', 'Price'], rows: [['1204', '1,250,000']], page: 2 }],
  pages: 3,
  title: 'Marina Gate 2 price list',
};

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const err = await p.then(() => null, (e: unknown) => e as Error);
  expect(err).toBeInstanceOf(DocParseError);
  return (err as DocParseError).code;
};

describe('local text and markdown', () => {
  it('returns text documents as-is', async () => {
    const doc = await parseDocument(enc('Marina Gate 2\r\n\r\nLuxury 2BR apartments.'), 'notes.txt', {
      fetch: (async () => { throw new Error('no network expected'); }) as unknown as typeof fetch,
    });
    expect(doc.text).toBe('Marina Gate 2\n\nLuxury 2BR apartments.');
    expect(doc.tables).toEqual([]);
    expect(doc.pages).toBe(1);
    expect(doc.title).toBe('notes');
  });

  it('strips the UTF-8 BOM and takes the first markdown heading as the title', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc('# Palm Jumeirah\n\nVillas from AED 12M')]);
    const doc = await parseDocument(bytes, 'Palm.md');
    expect(doc.text.startsWith('# Palm Jumeirah')).toBe(true);
    expect(doc.title).toBe('Palm Jumeirah');
  });

  it('handles an empty file', async () => {
    const doc = await parseDocument(new Uint8Array([]), 'empty.txt');
    expect(doc.text).toBe('');
    expect(doc.tables).toEqual([]);
  });
});

describe('CSV', () => {
  it('parses quotes, commas and newlines in quotes, a BOM and CRLF', async () => {
    const csv =
      '\uFEFFUnit,Price,Notes\r\n"1204","1,250,000","Sea view, corner\r\nwith balcony"\r\n1205,1300000,"He said ""done"""\r\n';
    const doc = await parseDocument(enc(csv), 'price-list.csv');
    expect(doc.pages).toBe(1);
    expect(doc.title).toBe('price-list');
    expect(doc.tables).toEqual([
      {
        headers: ['Unit', 'Price', 'Notes'],
        rows: [
          ['1204', '1,250,000', 'Sea view, corner\r\nwith balcony'],
          ['1205', '1300000', 'He said "done"'],
        ],
      },
    ]);
  });

  it('makes text one "h: v | h: v" line per row, skipping empty cells', async () => {
    const doc = await parseDocument(enc('Unit,Beds,Price\n1204,2,"1,250,000"\n1205,,1300000\n'), 'x.csv');
    expect(doc.text).toBe('Unit: 1204 | Beds: 2 | Price: 1,250,000\nUnit: 1205 | Price: 1300000');
    expect(doc.tables).toHaveLength(1);
  });

  it('handles blank lines, missing trailing newline and ragged rows', () => {
    expect(parseCsv('a,b\n\n1\n2,3,4\n')).toEqual([
      ['a', 'b'],
      ['1'],
      ['2', '3', '4'],
    ]);
    expect(parseCsv('a,b\r\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('handles a header-only file', async () => {
    const doc = await parseDocument(enc('Unit,Price\n'), 'headers.csv');
    expect(doc.tables).toEqual([{ headers: ['Unit', 'Price'], rows: [] }]);
    expect(doc.text).toBe('');
  });
});

describe('remote parsing via doc-parser', () => {
  it('POSTs raw bytes to the default doc-parser URL with the contract headers', async () => {
    const { fn, calls } = fakeFetch(() => json(GOOD));
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const doc = await parseDocument(bytes, 'بروشور مارينا gate.pdf', { fetch: fn, token: 'internal-secret' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`http://127.0.0.1:${PORTS.docParser}/parse`);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).not.toBe(bytes);           // a copy: BodyInit never receives a typed array view
    expect(Array.from(calls[0].init.body as Uint8Array)).toEqual(Array.from(bytes));
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/octet-stream');
    expect(headers['x-internal-token']).toBe('internal-secret');
    expect(headers['x-file-name']).toBe(encodeURIComponent('بروشور مارينا gate.pdf'));
    expect(decodeURIComponent(headers['x-file-name'])).toBe('بروشور مارينا gate.pdf');
    expect(doc).toEqual({
      text: 'Marina Gate 2\n\nPrice list',
      tables: [{ headers: ['Unit', 'Price'], rows: [['1204', '1,250,000']], page: 2 }],
      pages: 3,
      title: 'Marina Gate 2 price list',
    });
  });

  it('uses baseUrl when given and sends an empty token if none is set', async () => {
    const { fn, calls } = fakeFetch(() => json({ text: '', tables: [], pages: 0, title: null }));
    const doc = await parseDocument(enc('%PDF'), 'a.PDF', { fetch: fn, baseUrl: 'http://parser.local:9000/' });
    expect(calls[0].url).toBe('http://parser.local:9000/parse');
    expect((calls[0].init.headers as Record<string, string>)['x-internal-token']).toBe('');
    expect(doc.pages).toBe(0);
    expect(doc.title).toBeNull();
  });

  it('sends files with unknown extensions (docx, price lists) to the parser too', async () => {
    const { fn, calls } = fakeFetch(() => json(GOOD));
    await parseDocument(enc('PK'), 'list.docx', { fetch: fn });
    await parseDocument(enc('PK'), 'noext', { fetch: fn });
    expect(calls).toHaveLength(2);
  });

  it('validates the response shape', async () => {
    for (const body of [
      'not json',
      [],
      { tables: [], pages: 1 },
      { text: 'x', tables: {}, pages: 1 },
      { text: 'x', tables: [{ headers: [1], rows: [] }], pages: 1 },
      { text: 'x', tables: [{ headers: ['a'], rows: [[2]] }], pages: 1 },
      { text: 'x', tables: [], pages: 'one' },
      { text: 'x', tables: [], pages: 1, title: 5 },
    ]) {
      const { fn } = fakeFetch(() => json(body));
      expect(await codeOf(parseDocument(enc('%PDF'), 'a.pdf', { fetch: fn }))).toBe('bad_response');
    }
  });

  it('maps HTTP statuses to error codes', async () => {
    const cases: [number, string][] = [
      [413, 'too_large'],
      [415, 'unsupported'],
      [422, 'unsupported'],
      [502, 'unavailable'],
      [503, 'unavailable'],
      [500, 'failed'],
      [400, 'failed'],
    ];
    for (const [status, code] of cases) {
      const { fn } = fakeFetch(() => json({ detail: 'bad' }, status));
      expect(await codeOf(parseDocument(enc('%PDF'), 'a.pdf', { fetch: fn }))).toBe(code);
    }
  });

  it('maps network failure and timeout to unavailable', async () => {
    const down = fakeFetch(() => { throw new Error('ECONNREFUSED'); });
    expect(await codeOf(parseDocument(enc('%PDF'), 'a.pdf', { fetch: down.fn }))).toBe('unavailable');
    const hang = ((_u: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch;
    expect(await codeOf(parseDocument(enc('%PDF'), 'a.pdf', { fetch: hang, timeoutMs: 20 }))).toBe('unavailable');
  });

  it('refuses files over maxBytes before any call', async () => {
    const { fn, calls } = fakeFetch(() => json(GOOD));
    expect(await codeOf(parseDocument(new Uint8Array(11), 'a.pdf', { fetch: fn, maxBytes: 10 }))).toBe('too_large');
    expect(await codeOf(parseDocument(new Uint8Array(11), 'a.txt', { fetch: fn, maxBytes: 10 }))).toBe('too_large');
    expect(calls).toHaveLength(0);
  });

  it('never puts the document text in an error', async () => {
    const { fn } = fakeFetch(() => new Response('parser failed near "Villa 0501234567"', { status: 500 }));
    const err = (await parseDocument(enc('Villa 0501234567'), 'v.pdf', { fetch: fn, token: 'internal-secret' }).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain('0501234567');
    expect(err.message).not.toContain('internal-secret');
    expect(err.message).toContain('500');
  });
});
