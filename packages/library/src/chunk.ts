// Chunking of parsed documents for embedding + retrieval (plan S4, library step).
// Rules come from the contract header of test/chunk.test.ts.
import type { ParsedDoc, Chunk } from './types';

export interface ChunkOptions {
  maxChars?: number;
  overlap?: number;
}

/** "h1: v1 | h2: v2 | ..." for one table row; empty cells skipped, missing headers become col<N>. */
export function tableRowText(headers: string[], row: string[]): string {
  const parts: string[] = [];
  const n = Math.max(headers.length, row.length);
  for (let i = 0; i < n; i++) {
    const cell = (row[i] ?? '').trim();
    if (cell === '') continue;
    const head = (headers[i] ?? '').trim() || `col${i + 1}`;
    parts.push(`${head}: ${cell}`);
  }
  return parts.join(' | ');
}

/** Paragraphs separated by blank lines; markdown table lines are dropped (tables come from doc.tables). */
function paragraphsOf(text: string): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (buf.length === 0) return;
    const p = buf.join('\n').trim();
    buf = [];
    if (p !== '') out.push(p);
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') {
      flush();
      continue;
    }
    if (line.trimStart().startsWith('|')) continue; // table line: chunked from doc.tables
    buf.push(line);
  }
  flush();
  return out;
}

/** Split at sentence ends; the delimiter stays with the sentence. */
function sentencesOf(p: string): string[] {
  return p
    .split(/(?<=[.!?؛؟])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/** One sentence longer than maxChars: cut at the last space before maxChars, else hard at maxChars. */
function cutSentence(s: string, maxChars: number): string[] {
  const out: string[] = [];
  let rest = s.trim();
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(' ', maxChars);
    if (cut <= 0) cut = maxChars;
    const piece = rest.slice(0, cut).trim();
    if (piece !== '') out.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest !== '') out.push(rest);
  return out;
}

/** Greedy pack of sentences joined with one space, each piece <= maxChars. */
function packSentences(sentences: string[], maxChars: number): string[] {
  const pieces: string[] = [];
  let cur = '';
  for (const raw of sentences) {
    for (const s of cutSentence(raw, maxChars)) {
      if (cur === '') cur = s;
      else if (cur.length + 1 + s.length <= maxChars) cur = `${cur} ${s}`;
      else {
        pieces.push(cur);
        cur = s;
      }
    }
  }
  if (cur !== '') pieces.push(cur);
  return pieces;
}

/** Overlap prefix: last `overlap` characters moved forward to the next word start, plus a space. */
function overlapPrefix(prev: string, overlap: number): string {
  if (overlap <= 0) return '';
  const start = Math.max(0, prev.length - overlap);
  let i = start;
  // if the cut landed inside a word, move to after its end
  if (i > 0 && !/\s/.test(prev[i - 1]) && !/\s/.test(prev[i])) {
    while (i < prev.length && !/\s/.test(prev[i])) i++;
  }
  while (i < prev.length && /\s/.test(prev[i])) i++;
  const piece = prev.slice(i).trim();
  return piece === '' ? '' : `${piece} `;
}

export function chunkDocument(doc: ParsedDoc, opts: ChunkOptions = {}): Chunk[] {
  const maxChars = opts.maxChars ?? 1000;
  const overlap = opts.overlap ?? 100;
  const texts: string[] = [];

  // 1. Text: pack paragraphs; a long paragraph's pieces are chunks of their own.
  let pending: string[] = [];
  let pendingLen = 0;
  const flushPending = () => {
    if (pending.length > 0) texts.push(pending.join('\n\n'));
    pending = [];
    pendingLen = 0;
  };
  for (const p of paragraphsOf(doc.text)) {
    if (p.length > maxChars) {
      flushPending();
      for (const piece of packSentences(sentencesOf(p), maxChars)) texts.push(piece);
      continue;
    }
    const add = pending.length === 0 ? p.length : p.length + 2;
    if (pendingLen + add <= maxChars) {
      pending.push(p);
      pendingLen += add;
    } else {
      flushPending();
      pending.push(p);
      pendingLen = p.length;
    }
  }
  flushPending();

  // Overlap for text chunks: every chunk after the first starts with the previous chunk's tail.
  const withOverlap: string[] = [];
  for (const t of texts) {
    if (withOverlap.length > 0) {
      const prefix = overlapPrefix(withOverlap[withOverlap.length - 1], overlap);
      withOverlap.push((prefix + t).trim());
    } else {
      withOverlap.push(t);
    }
  }

  // 2. Tables: each row line, packed per table with "\n", no overlap.
  const tableChunks: string[] = [];
  for (const table of doc.tables) {
    let cur = '';
    for (const row of table.rows) {
      const line = tableRowText(table.headers, row);
      if (line === '') continue;
      if (cur === '') cur = line;
      else if (cur.length + 1 + line.length <= maxChars) cur = `${cur}\n${line}`;
      else {
        tableChunks.push(cur);
        cur = line;
      }
    }
    if (cur !== '') tableChunks.push(cur);
  }

  return [...withOverlap, ...tableChunks]
    .filter((t) => t.trim() !== '')
    .map((text, index) => ({ index, text }));
}
