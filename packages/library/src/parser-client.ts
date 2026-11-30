// Turns an uploaded file into a ParsedDoc for the listing library (plan 9).
// .txt/.md and .csv are parsed here, offline; everything else goes to apps/doc-parser over internal
// HTTP on PORTS.docParser (docs/CONTRACTS.md section 5). Tests inject a fake fetch; no network.
import { PORTS } from '@mr-agent/shared';
import type { ParsedDoc, ParsedTable } from './types';

export interface ParseOptions {
  /** doc-parser base URL; default http://127.0.0.1:<PORTS.docParser>. */
  baseUrl?: string;
  /** x-internal-token value (ENV.INTERNAL_TOKEN); never logged. */
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;  // default 120_000 (Docling is slow)
  maxBytes?: number;   // default 50 MB
}

export type DocParseErrorCode = 'too_large' | 'unsupported' | 'unavailable' | 'bad_response' | 'failed';

/** Errors carry ids and file names only, never document text. */
export class DocParseError extends Error {
  readonly code: DocParseErrorCode;

  constructor(code: DocParseErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'DocParseError';
    this.code = code;
  }
}

const DEFAULTS = { timeoutMs: 120_000, maxBytes: 50 * 1024 * 1024 };

export function defaultParserBaseUrl(): string {
  return `http://127.0.0.1:${PORTS.docParser}`;
}

// ---------------------------------------------------------------------------------------------
// Local text, markdown and CSV parsing

/** UTF-8 with an optional BOM removed. */
function decodeUtf8(bytes: Uint8Array): string {
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  return new TextDecoder('utf-8').decode(bytes.subarray(start));
}

function baseName(fileName: string): string {
  const parts = fileName.split(/[/\\]/);
  return parts[parts.length - 1] ?? fileName;
}

function extensionOf(fileName: string): string {
  const name = baseName(fileName);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Title: the first markdown heading, else the file name without its extension. */
function titleFor(text: string, fileName: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m && m[1]) return m[1];
  }
  const name = baseName(fileName);
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name).trim() || null;
}

function textDoc(text: string, fileName: string): ParsedDoc {
  return { text: text.replace(/\r\n?/g, '\n'), tables: [], pages: 1, title: titleFor(text, fileName) };
}

/** RFC 4180 CSV: quotes, commas and newlines inside quotes, "" inside a quoted cell, CRLF, trailing BOM. */
export function parseCsv(input: string): string[][] {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      // handled by the \n branch
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  // Rows that are entirely empty (a blank line) are not data.
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** "h: v | h: v" for one CSV row; same text as chunk.tableRowText, kept local so this module stands alone. */
function rowText(headers: string[], row: string[]): string {
  const width = Math.max(headers.length, row.length);
  const parts: string[] = [];
  for (let i = 0; i < width; i++) {
    const value = (row[i] ?? '').trim();
    if (!value) continue;
    const header = (headers[i] ?? '').trim() || `col${i + 1}`;
    parts.push(`${header}: ${value}`);
  }
  return parts.join(' | ');
}

function csvDoc(input: string, fileName: string): ParsedDoc {
  const rows = parseCsv(input);
  if (rows.length === 0) return { text: '', tables: [], pages: 1, title: titleFor('', fileName) };
  const [headerRow, ...data] = rows;
  const headers = headerRow.map((h) => h.trim());
  // Padded to the header width so every row has one cell per column.
  const body = data.map((r) => headers.map((_, i) => (r[i] ?? '').trim()));
  const table: ParsedTable = { headers, rows: body };
  const lines = body.map((r) => rowText(headers, r)).filter((l) => l !== '');
  return { text: lines.join('\n'), tables: [table], pages: 1, title: titleFor('', fileName) };
}

// ---------------------------------------------------------------------------------------------
// doc-parser response validation

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function validTable(v: unknown): v is ParsedTable {
  if (!isObj(v) || !isStringArray(v.headers) || !Array.isArray(v.rows)) return false;
  if (!v.rows.every((r) => isStringArray(r))) return false;
  return v.page === undefined || v.page === null || (typeof v.page === 'number' && Number.isInteger(v.page) && v.page >= 1);
}

export function validateParsedDoc(v: unknown): ParsedDoc {
  if (!isObj(v)) throw new DocParseError('bad_response', 'doc-parser reply is not an object');
  const { text, tables, pages, title } = v;
  if (typeof text !== 'string') throw new DocParseError('bad_response', 'doc-parser reply has no text');
  if (!Array.isArray(tables) || !tables.every(validTable)) throw new DocParseError('bad_response', 'doc-parser reply has invalid tables');
  if (typeof pages !== 'number' || !Number.isInteger(pages) || pages < 0) throw new DocParseError('bad_response', 'doc-parser reply has invalid pages');
  if (title !== undefined && title !== null && typeof title !== 'string') throw new DocParseError('bad_response', 'doc-parser reply has an invalid title');
  return {
    text,
    tables: (tables as ParsedTable[]).map((t) => ({
      headers: t.headers,
      rows: t.rows,
      ...(typeof t.page === 'number' ? { page: t.page } : {}),
    })),
    pages,
    ...(typeof title === 'string' ? { title } : { title: null }),
  };
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

/** HTTP status of doc-parser to our error code (docs/CONTRACTS.md section 5). */
function codeForStatus(status: number): DocParseErrorCode {
  if (status === 413) return 'too_large';
  if (status === 415 || status === 422) return 'unsupported';
  if (status === 502 || status === 503 || status === 504) return 'unavailable';
  return 'failed';
}

async function remoteParse(bytes: Uint8Array, fileName: string, opts: ParseOptions): Promise<ParsedDoc> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
  const requestBody = copyBytes(bytes);
  const base = (opts.baseUrl ?? defaultParserBaseUrl()).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await doFetch(`${base}/parse`, {
      method: 'POST',
      // Raw bytes as the body (a fresh copy of its own buffer, which BodyInit accepts);
      // the name travels URI-encoded in x-file-name (headers must be ASCII).
      body: requestBody,
      headers: {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(fileName),
        'x-internal-token': opts.token ?? '',
      },
      signal: controller.signal,
    });
  } catch {
    throw new DocParseError('unavailable', 'doc-parser unreachable');
  } finally {
    clearTimeout(timer);
  }
  if (res.status !== 200) {
    // The service's error text is not passed on: it could quote the document.
    throw new DocParseError(codeForStatus(res.status), `doc-parser returned HTTP ${res.status}`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new DocParseError('bad_response', 'doc-parser reply is not JSON');
  }
  return validateParsedDoc(body);
}

// ---------------------------------------------------------------------------------------------

const LOCAL_TEXT = new Set(['txt', 'md']);
const LOCAL_CSV = new Set(['csv']);

export async function parseDocument(bytes: Uint8Array, fileName: string, opts: ParseOptions = {}): Promise<ParsedDoc> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  if (data.length > (opts.maxBytes ?? DEFAULTS.maxBytes)) throw new DocParseError('too_large', 'file exceeds the size limit');
  const ext = extensionOf(fileName);
  if (LOCAL_TEXT.has(ext)) return textDoc(decodeUtf8(data), fileName);
  if (LOCAL_CSV.has(ext)) return csvDoc(decodeUtf8(data), fileName);
  return remoteParse(data, fileName, opts);
}
