// Contract: packages/library/src/chunk.ts
//
// import type { ParsedDoc, Chunk } from './types';
// export function tableRowText(headers: string[], row: string[]): string;
//   "h1: v1 | h2: v2 | ..." over the columns; cells and headers trimmed; empty cells skipped;
//   a missing or empty header becomes "col<N>" (1-based). All cells empty -> "".
// export function chunkDocument(doc: ParsedDoc, opts?: { maxChars?: number; overlap?: number }): Chunk[];
//   defaults maxChars 1000, overlap 100. Chunks are indexed 0, 1, 2... in order.
//   1. Text: split doc.text into paragraphs on blank lines (lines that are empty after trim); trim each;
//      drop empty ones. Markdown table lines (starting with "|") are dropped from the text, because tables
//      are chunked from doc.tables (step 2).
//      Pack consecutive paragraphs into one chunk joined with "\n\n" while the result stays <= maxChars.
//      A paragraph longer than maxChars is split at sentence ends (". ", "! ", "? ", "؟ ", or a newline)
//      into sentences, which are then packed greedily (joined with one space) into pieces <= maxChars;
//      a paragraph's pieces are chunks of their own (not packed with neighbouring paragraphs). A single sentence longer than maxChars is cut at the last space before
//      maxChars (or hard at maxChars when there is no space).
//      Overlap: every text chunk after the first starts with the last `overlap` characters of the previous
//      text chunk, moved forward to the next word start (so no word is cut), then a space. Chunks
//      including that prefix may exceed maxChars by at most overlap + 1.
//   2. Tables: every non-empty tableRowText line of every table; lines of one table are packed into chunks
//      joined with "\n", each chunk <= maxChars (a single longer line is its own chunk). No overlap for tables.
//      Table chunks come after all text chunks.
//   3. No chunk is empty or only whitespace. Empty doc -> [].
import { describe, it, expect } from 'vitest';
import { chunkDocument, tableRowText } from '../src/chunk';
import type { ParsedDoc } from '../src/types';

const doc = (text: string, tables: ParsedDoc['tables'] = []): ParsedDoc => ({ text, tables, pages: 1 });

describe('tableRowText', () => {
  it('pairs headers and cells', () => {
    expect(tableRowText(['Unit', ' Beds ', 'Price (AED)'], ['1204', '2', ' 1,250,000 '])).toBe('Unit: 1204 | Beds: 2 | Price (AED): 1,250,000');
    expect(tableRowText(['Unit', '', 'Price'], ['1204', 'Sea view', ''])).toBe('Unit: 1204 | col2: Sea view');
    expect(tableRowText(['Unit'], ['1204', 'extra'])).toBe('Unit: 1204 | col2: extra');
    expect(tableRowText(['A', 'B'], ['', ' '])).toBe('');
  });
});

describe('chunkDocument', () => {
  it('returns nothing for an empty document', () => {
    expect(chunkDocument(doc(''))).toEqual([]);
    expect(chunkDocument(doc('  \n\n  '))).toEqual([]);
  });

  it('packs short paragraphs into one chunk', () => {
    expect(chunkDocument(doc('Marina Gate 2\n\nLuxury 2BR apartments.\n\n\nHandover Q4 2026.'))).toEqual([
      { index: 0, text: 'Marina Gate 2\n\nLuxury 2BR apartments.\n\nHandover Q4 2026.' },
    ]);
  });

  it('starts a new chunk when the next paragraph would not fit, with a word-aligned overlap', () => {
    const p1 = 'alpha beta gamma delta epsilon';   // 30 chars
    const p2 = 'zeta eta theta iota kappa';        // 25 chars
    const out = chunkDocument(doc(`${p1}\n\n${p2}`), { maxChars: 40, overlap: 10 });
    expect(out).toHaveLength(2);
    expect(out[0].text).toBe(p1);
    // last 10 chars of p1 = "a epsilon" preceded by "t"... -> moved to the next word start: "epsilon"
    expect(out[1].text).toBe(`epsilon ${p2}`);
  });

  it('splits a long paragraph at sentence ends, including the Arabic question mark', () => {
    const s = 'One two three four. Five six seven eight! Is it nine? هل هو متاح؟ Yes it is.';
    const out = chunkDocument(doc(s), { maxChars: 25, overlap: 0 });
    expect(out.map(c => c.text)).toEqual(['One two three four.', 'Five six seven eight!', 'Is it nine? هل هو متاح؟', 'Yes it is.']);
    expect(out.every(c => c.text.length <= 25)).toBe(true);
  });

  it('cuts an overlong sentence at a space, or hard when there is none', () => {
    const out = chunkDocument(doc('aaaa bbbb cccc dddd eeee'), { maxChars: 10, overlap: 0 });
    expect(out.map(c => c.text)).toEqual(['aaaa bbbb', 'cccc dddd', 'eeee']);
    expect(chunkDocument(doc('x'.repeat(25)), { maxChars: 10, overlap: 0 }).map(c => c.text)).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
  });

  it('chunks tables row by row after the text, and drops markdown table lines from the text', () => {
    const d = doc('Price list November 2026\n\n| Unit | Price |\n|---|---|\n| 1204 | 1,250,000 |', [
      { headers: ['Unit', 'Price'], rows: [['1204', '1,250,000'], ['1205', '1,300,000'], ['', '']] },
    ]);
    expect(chunkDocument(d)).toEqual([
      { index: 0, text: 'Price list November 2026' },
      { index: 1, text: 'Unit: 1204 | Price: 1,250,000\nUnit: 1205 | Price: 1,300,000' },
    ]);
    const small = chunkDocument(d, { maxChars: 35 });
    expect(small.map(c => c.text)).toEqual(['Price list November 2026', 'Unit: 1204 | Price: 1,250,000', 'Unit: 1205 | Price: 1,300,000']);
  });

  it('never produces empty chunks and keeps every word of a long document', () => {
    const words: string[] = [];
    for (let i = 0; i < 3000; i++) words.push(`w${i}` + (i % 17 === 16 ? '.' : ''));
    const text = words.join(' ').replace(/\. /g, '.\n\n');
    const out = chunkDocument(doc(text), { maxChars: 500, overlap: 50 });
    expect(out.length).toBeGreaterThan(20);
    expect(out.every(c => c.text.trim().length > 0 && c.text.length <= 551)).toBe(true);
    const seen = new Set(out.flatMap(c => c.text.split(/\s+/)).map(w => w.replace(/\.$/, '')));
    for (let i = 0; i < 3000; i++) expect(seen.has(`w${i}`)).toBe(true);
  });
});
