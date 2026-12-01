// Library-parse side job (plan 9, queue 'library-parse': api -> workers -> doc-parser).
//
// One job = one uploaded library document {accountId, docId}. Steps:
//   1. the library_docs row is read inside withTenant (RLS), so another account's document is invisible;
//   2. the file is fetched from the S3 doc store under its key (`library/<accountId>/<docId>`, the
//      docKeyFor fallback when the row has no s3_key);
//   3. the bytes go to the doc parser (packages/library parser-client.ts; the base URL is DOC_PARSER_URL),
//      which returns a ParsedDoc;
//   4. chunkDocument + extractFacts + embedder (the fake embedder for now) run and the result is stored
//      through indexDocument, which replaces the document's chunks and facts in one transaction.
//
// Rules:
// - the parser client and the embedder are injected, so tests use a fake parser and a fake embedder;
// - errors carry ids, file names and error codes only — never document text, never the token;
// - a failed parse or index marks the document 'failed' (a short message, no document text) and the
//   error is rethrown so the queue retries it; an unknown document is a no-op, never a retry loop;
// - calls are sequential: embeddings never hold a row lock (indexDocument computes them first).
import type { Pool } from 'pg';
import { withTenant } from '@mr-agent/db';
import {
  defaultParserBaseUrl, docKeyFor, fakeEmbedder, indexDocument, markDocFailed, parseDocument, todayDubai,
} from '@mr-agent/library';
import type { DocStore, Embedder, ParsedDoc, ParseOptions, PrivacyLevel } from '@mr-agent/library';
import type { LibraryJob } from '@mr-agent/shared';

/** The doc-parser call, with the client's defaults already bound (parseDocument in production). */
export type DocParser = (bytes: Uint8Array, fileName: string) => Promise<ParsedDoc>;

export interface LibraryParseDeps {
  /** app_user pool: every query runs through withTenant (RLS). */
  pool: Pool;
  /** The S3 doc store holding the uploaded files. */
  store: DocStore;
  /** Injected parser; defaults to remoteParser(deps) below. */
  parse?: DocParser;
  /** Injected embedder; defaults to the fake embedder (model still undecided). */
  embedder?: Embedder;
  /** Doc-parser base URL; default DOC_PARSER_URL, then http://127.0.0.1:PORTS.docParser. */
  parserUrl?: string;
  /** x-internal-token for the doc parser (ENV.INTERNAL_TOKEN); never logged. */
  internalToken?: string;
  /** Today in Dubai, YYYY-MM-DD (the upload date fallback for facts). */
  today?: string;
  /** Clock, for the 'today' fallback. */
  now?: () => Date;
}

/** What one job produced: ids, counts and the document status only. */
export interface LibraryParseResult {
  docId: string;
  /** 'skipped' when the document is not in this account (nothing to do). */
  status: 'indexed' | 'skipped';
  title: string | null;
  chunks: number;
  facts: number;
}

/** The library_docs row as this consumer needs it (nullable columns kept null). */
export interface LoadedDocRow {
  id: string;
  title: string;
  fileName: string | null;
  s3Key: string | null;
  asOf: string;
  validUntil: string | null;
  privacyLevel: PrivacyLevel;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Anything that carries a code we can show without leaking document text (DocParseError, EmbedError). */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'failed';
}

/**
 * The doc parser bound to its options: base URL from DOC_PARSER_URL (deps.parserUrl wins), or the
 * client's default loopback URL; the token travels in x-internal-token.
 */
export function remoteParser(deps: Pick<LibraryParseDeps, 'parserUrl' | 'internalToken'>, opts: ParseOptions = {}): DocParser {
  const url = deps.parserUrl ?? process.env.DOC_PARSER_URL ?? defaultParserBaseUrl();
  const parseOpts: ParseOptions = {
    baseUrl: url,
    ...(deps.internalToken ? { token: deps.internalToken } : {}),
    ...opts,
  };
  return (bytes, fileName) => parseDocument(bytes, fileName, parseOpts);
}

/**
 * Reads the document row inside withTenant. Returns null for an id that cannot exist or is not in
 * this account: RLS hides the other account's rows, so there is nothing to parse and nothing to retry.
 */
export async function loadLibraryDoc(pool: Pool, job: LibraryJob): Promise<LoadedDocRow | null> {
  if (typeof job.docId !== 'string' || !UUID.test(job.docId)) return null;
  return withTenant(pool, job.accountId, async (db) => {
    const r = await db.query<{
      id: string; title: string; file_name: string | null; s3_key: string | null;
      as_of: string; valid_until: string | null; privacy_level: PrivacyLevel;
    }>(
      `SELECT id, title, file_name, s3_key, as_of::text AS as_of, valid_until::text AS valid_until, privacy_level
         FROM library_docs WHERE id = $1::uuid`,
      [job.docId]);
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    return {
      id: row.id,
      title: row.title,
      fileName: row.file_name,
      s3Key: row.s3_key,
      // as_of::text keeps a DATE from being shifted by the server's time zone.
      asOf: String(row.as_of ?? '').slice(0, 10),
      validUntil: row.valid_until === null || row.valid_until === undefined ? null : String(row.valid_until).slice(0, 10),
      privacyLevel: row.privacy_level,
    };
  });
}

/** Marks the document failed with a short reason (code + file name only, never document text). */
async function fail(pool: Pool, accountId: string, docId: string, reason: string): Promise<void> {
  // A failure to record the failure must not hide the original error.
  await markDocFailed(pool, accountId, docId, reason).catch(() => {});
}

/**
 * Handles one library-parse job: load the row, fetch the file, parse, chunk + embed + extract facts,
 * store. `deps.parse` is the fake parser in tests; `deps.embedder` defaults to fakeEmbedder().
 */
export async function handleLibraryParse(job: LibraryJob, deps: LibraryParseDeps): Promise<LibraryParseResult> {
  if (!job || typeof job.accountId !== 'string' || typeof job.docId !== 'string') {
    throw new TypeError('handleLibraryParse: accountId and docId are required');
  }
  const doc = await loadLibraryDoc(deps.pool, job);
  if (doc === null) return { docId: job.docId, status: 'skipped', title: null, chunks: 0, facts: 0 };

  // The file name is only used for the type check in the parser; ids alone build the storage key.
  const key = doc.s3Key ?? docKeyFor(job.accountId, doc.id);
  const fileName = doc.fileName && doc.fileName.trim() !== '' ? doc.fileName : `${doc.id}.pdf`;
  const safeName = fileName.split(/[/\\]/).pop() ?? fileName;

  let parsed: ParsedDoc;
  try {
    const bytes = await deps.store.get(key);
    if (bytes === null) throw Object.assign(new Error('file_not_found'), { code: 'file_not_found' });
    const parse = deps.parse ?? remoteParser(deps);
    parsed = await parse(bytes, safeName);
  } catch (err) {
    // Codes and the file name only: a parser error could otherwise quote the document.
    await fail(deps.pool, job.accountId, doc.id, `parse failed (${errorCode(err)}) ${safeName}`);
    throw err;
  }

  // Chunking, fact extraction and embeddings run inside indexDocument; embeddings are computed
  // before its transaction opens. indexDocument marks the document failed on its own errors.
  const embedder = deps.embedder ?? fakeEmbedder();
  const result = await indexDocument(deps.pool, job.accountId, doc.id, parsed, embedder, {
    asOf: doc.asOf || (deps.today ?? todayDubai(deps.now ? deps.now() : new Date())),
    validUntil: doc.validUntil,
  });
  return { docId: doc.id, status: 'indexed', title: doc.title, chunks: result.chunks, facts: result.facts };
}
