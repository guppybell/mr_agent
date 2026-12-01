// Listing library persistence (plan 9 "facts or silence"; migration 400 tables library_docs and
// listing_facts). Every query runs inside withTenant(pool, accountId, fn) from @mr-agent/db, as
// app_user, so row-level security excludes every other account's rows.
//
// Rules encoded here:
// - a document's facts and chunks are replaced on every index run (re-index is idempotent);
// - every row carries as_of / valid_until, so an expired figure is never retrieved by default;
// - embeddings are computed before the transaction opens (slow HTTP work never holds a row lock);
// - errors stored on a document never contain document text;
// - dates come back as 'YYYY-MM-DD' strings (pg reports DATE columns as local-midnight Date objects,
//   so they are converted with the UTC parts and never shifted by the server's time zone);
// - search merges a pgvector cosine list and a 'simple'-config full-text list by reciprocal rank
//   fusion (k = 60); the full-text query (tsQuery below) quotes every word, so any user input is safe.
import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@mr-agent/db';
import { chunkDocument } from './chunk.ts';
import { extractFacts } from './facts.ts';
import { toVectorLiteral, type Embedder } from './embed.ts';
import type { FactField, ParsedDoc, SearchHit } from './types.ts';

/** Reciprocal rank fusion constant (the standard k = 60). */
export const RRF_K = 60;
/** listing_facts.listing was truncated to 300 characters by the extractor; keep values sane too. */
const MAX_VALUE_TEXT = 200;
const MAX_ERROR = 300;
/** A UUID string, used to short-circuit lookups for ids that cannot exist. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------------------------
// Dates

/** Today in Dubai (UTC+4, no daylight saving) as 'YYYY-MM-DD'. */
export function todayDubai(now: Date = new Date()): string {
  const d = new Date(now.getTime() + 4 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function checkDate(value: string, what: string): string {
  const m = DATE.exec(value);
  if (!m) throw new TypeError(`${what} must be 'YYYY-MM-DD'`);
  return value;
}

/** Any value pg returned for a date column -> 'YYYY-MM-DD'. */
function dateStr(v: unknown): string {
  if (v instanceof Date) {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${v.getUTCFullYear()}-${p(v.getUTCMonth() + 1)}-${p(v.getUTCDate())}`;
  }
  return String(v ?? '').slice(0, 10);
}

function dateOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : dateStr(v);
}

function cut(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n);
}

// ---------------------------------------------------------------------------------------------
// Documents

export type PrivacyLevel = 'normal' | 'internal';
export type DocStatus = 'uploaded' | 'parsed' | 'indexed' | 'failed';

export interface DocInput {
  title: string;
  fileName?: string | null;
  mime?: string | null;
  fileSha256?: string | null;
  s3Key?: string | null;
  asOf?: string | null;          // YYYY-MM-DD, default current_date
  validUntil?: string | null;    // YYYY-MM-DD, null = no document expiry
  privacyLevel?: PrivacyLevel;   // default 'normal'
}

export interface CreateDocResult {
  docId: string;
  duplicate: boolean;            // true: the same file hash already exists in this account
}

export interface IndexOptions {
  asOf?: string | null;
  validUntil?: string | null;
}

export interface IndexResult {
  chunks: number;
  facts: number;
}

export interface DocRow {
  id: string;
  title: string;
  status: DocStatus;
  privacyLevel: PrivacyLevel;
  asOf: string;
  validUntil: string | null;
  pages: number | null;
  indexedAt: string | null;   // ISO timestamp, null until indexed
}

/**
 * Inserts one library document. The same file hash in the same account returns the existing doc
 * (no second row), mirroring the unique index library_docs_hash.
 */
export async function createDoc(pool: Pool, accountId: string, input: DocInput): Promise<CreateDocResult> {
  if (!input || typeof input.title !== 'string' || input.title.trim() === '') {
    throw new TypeError('createDoc: title is required');
  }
  const asOf = input.asOf ? checkDate(input.asOf, 'asOf') : null;
  const validUntil = input.validUntil ? checkDate(input.validUntil, 'validUntil') : null;
  const privacy = input.privacyLevel ?? 'normal';

  return withTenant(pool, accountId, async (db) => {
    if (input.fileSha256) {
      const found = await db.query<{ id: string }>(
        'SELECT id FROM library_docs WHERE file_sha256 = $1 LIMIT 1', [input.fileSha256]);
      if (found.rows.length > 0) return { docId: found.rows[0].id, duplicate: true };
    }
    const r = await db.query<{ id: string }>(
      `INSERT INTO library_docs (account_id, title, file_name, mime, file_sha256, s3_key, privacy_level, as_of, valid_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::date, current_date), $9::date)
       ON CONFLICT (account_id, file_sha256) WHERE file_sha256 IS NOT NULL DO NOTHING
       RETURNING id`,
      [accountId, input.title.trim(), input.fileName ?? null, input.mime ?? null,
        input.fileSha256 ?? null, input.s3Key ?? null, privacy, asOf, validUntil]);
    if (r.rows.length > 0) return { docId: r.rows[0].id, duplicate: false };
    // Lost a race with a concurrent insert of the same hash: return that row.
    const again = await db.query<{ id: string }>(
      'SELECT id FROM library_docs WHERE file_sha256 = $1 LIMIT 1', [input.fileSha256]);
    if (again.rows.length === 0) throw new Error('createDoc: insert vanished');
    return { docId: again.rows[0].id, duplicate: true };
  });
}

/** The document row as the rest of the system sees it; null if it does not exist in this account. */
export async function getDoc(pool: Pool, accountId: string, docId: string): Promise<DocRow | null> {
  if (!UUID.test(docId)) return null;
  return withTenant(pool, accountId, async (db) => {
    const r = await db.query<{ id: string; title: string; status: DocStatus; privacy_level: PrivacyLevel; as_of: unknown; valid_until: unknown; pages: number | null; indexed_at: unknown }>(
      'SELECT id, title, status, privacy_level, as_of::text AS as_of, valid_until::text AS valid_until, pages, indexed_at FROM library_docs WHERE id = $1::uuid', [docId]);
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    return {
      id: row.id, title: row.title, status: row.status, privacyLevel: row.privacy_level,
      asOf: dateStr(row.as_of), validUntil: dateOrNull(row.valid_until),
      pages: row.pages, indexedAt: row.indexed_at === null ? null : new Date(row.indexed_at as string).toISOString(),
    };
  });
}

/** Short failure text: one line, no document text, ids only. */
function shortError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return cut(raw.replace(/\s+/g, ' ').trim(), MAX_ERROR) || 'indexing failed';
}

async function setFailed(db: PoolClient, accountId: string, docId: string, message: string): Promise<void> {
  await db.query(
    "UPDATE library_docs SET status = 'failed', error = $1 WHERE id = $2 AND account_id = $3",
    [cut(message, MAX_ERROR), docId, accountId]);
}

/**
 * Marks a document as failed with a short error. Callers pass a message that carries no document
 * text; anything longer than 300 characters is cut.
 */
export async function markDocFailed(pool: Pool, accountId: string, docId: string, reason: unknown): Promise<void> {
  if (!UUID.test(docId)) return;
  const message = shortError(reason);
  await withTenant(pool, accountId, (db) => setFailed(db, accountId, docId, message));
}

/**
 * Chunks and extracts facts from one parsed document, then replaces all of the document's chunks and
 * facts in one transaction. Embeddings for both are computed before that transaction opens.
 *
 * On any failure the document is marked 'failed' with a short message and the old rows are kept
 * (re-indexing failure never leaves a half-written library). Unknown doc ids throw 'document not found'.
 */
export async function indexDocument(
  pool: Pool, accountId: string, docId: string, parsed: ParsedDoc, embedder: Embedder, opts: IndexOptions = {},
): Promise<IndexResult> {
  if (!UUID.test(docId)) throw new Error('indexDocument: document not found');
  const doc = await getDoc(pool, accountId, docId);
  if (!doc) throw new Error('indexDocument: document not found');

  const asOf = opts.asOf ? checkDate(opts.asOf, 'asOf') : doc.asOf;
  const validUntil = opts.validUntil !== undefined ? (opts.validUntil ? checkDate(opts.validUntil, 'validUntil') : null) : doc.validUntil;

  try {
    const chunks = chunkDocument(parsed);
    const facts = extractFacts(parsed, { asOf, validUntil, title: parsed.title ?? doc.title });

    // Embeddings first, outside the transaction: chunk passages and fact source lines.
    const texts = [...chunks.map((c) => c.text), ...facts.map((f) => f.source)];
    const vectors = texts.length > 0 ? await embedder.embed(texts, 'passage') : [];
    if (vectors.length !== texts.length) throw new Error(`embedder returned ${vectors.length} vectors for ${texts.length} texts`);
    const chunkVectors = vectors.slice(0, chunks.length);
    const factVectors = vectors.slice(chunks.length);

    await withTenant(pool, accountId, async (db) => {
      await db.query('DELETE FROM listing_facts WHERE doc_id = $1', [docId]);

      if (chunks.length > 0) {
        await db.query(
          `INSERT INTO listing_facts (account_id, doc_id, kind, chunk_index, text, privacy_level, as_of, valid_until, embedding)
           SELECT $1, $2, 'chunk', t.i, t.body, $3, $4::date, $5::date, t.vec::vector
           FROM unnest($6::int[], $7::text[], $8::text[]) AS t(i, body, vec)`,
          [accountId, docId, doc.privacyLevel, asOf, validUntil,
            chunks.map((c) => c.index), chunks.map((c) => c.text), chunkVectors.map(toVectorLiteral)]);
      }
      if (facts.length > 0) {
        await db.query(
          `INSERT INTO listing_facts (account_id, doc_id, kind, listing, field, value_text, value_num, unit, text, privacy_level, as_of, valid_until, embedding)
           SELECT $1, $2, 'fact', f.listing, f.field, f.value_text, f.value_num, f.unit, f.text, $3, f.as_of::date, f.valid_until::date, f.vec::vector
           FROM unnest($4::text[], $5::text[], $6::text[], $7::float8[], $8::text[], $9::text[], $10::date[], $11::date[], $12::text[])
                AS f(listing, field, value_text, value_num, unit, text, as_of, valid_until, vec)`,
          [accountId, docId, doc.privacyLevel,
            facts.map((f) => f.listing),
            facts.map((f) => f.field),
            facts.map((f) => cut(f.valueText, MAX_VALUE_TEXT)),
            facts.map((f) => f.valueNum),
            facts.map((f) => f.unit),
            facts.map((f) => f.source),
            facts.map((f) => f.asOf),
            facts.map((f) => f.validUntil),
            factVectors.map(toVectorLiteral)]);
      }

      await db.query(
        `UPDATE library_docs SET status = 'indexed', pages = $1::int, error = NULL, indexed_at = now(),
           as_of = COALESCE($3::date, as_of),
           valid_until = CASE WHEN $4::text IS NULL THEN valid_until ELSE $4::date END
         WHERE id = $2::uuid`,
        [parsed.pages ?? null, docId, asOf, validUntil]);
    });
    return { chunks: chunks.length, facts: facts.length };
  } catch (err) {
    await markDocFailed(pool, accountId, docId, shortError(err));
    throw err;
  }
}

/** Deletes a document and every chunk/fact that came from it. */
export async function deleteDoc(pool: Pool, accountId: string, docId: string): Promise<void> {
  if (!UUID.test(docId)) return;
  await withTenant(pool, accountId, async (db) => {
    await db.query('DELETE FROM listing_facts WHERE doc_id = $1', [docId]);
    await db.query('DELETE FROM library_docs WHERE id = $1', [docId]);
  });
}

// ---------------------------------------------------------------------------------------------
// Search

export interface SearchOptions {
  limit?: number;              // default 8
  today?: string;              // YYYY-MM-DD, default today in Dubai
  includeExpired?: boolean;    // default false: valid_until < today is excluded
  includeInternal?: boolean;   // default false: privacy_level 'internal' is excluded
  kinds?: ('chunk' | 'fact')[];
  listing?: string;            // exact listing key
  fields?: FactField[];
}

interface HitRow {
  id: string;
  kind: 'chunk' | 'fact';
  doc_id: string | null;
  listing: string | null;
  field: FactField | null;
  value_text: string | null;
  value_num: string | null | number;
  unit: string | null;
  text: string;
  as_of: unknown;
  valid_until: unknown;
}

/** WHERE fragment shared by both ranked lists; the params are consumed in order. */
function filters(opts: { today: string; includeExpired: boolean; includeInternal: boolean; kinds?: string[]; listing?: string; fields?: string[] }): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!opts.includeExpired) {
    params.push(opts.today);
    where.push(`(f.valid_until IS NULL OR f.valid_until >= $${params.length}::date)`);
  }
  if (!opts.includeInternal) where.push("f.privacy_level <> 'internal'");
  if (opts.kinds && opts.kinds.length > 0) { params.push(opts.kinds); where.push(`f.kind = ANY($${params.length}::text[])`); }
  if (opts.listing) { params.push(opts.listing); where.push(`f.listing = $${params.length}::text`); }
  if (opts.fields && opts.fields.length > 0) { params.push(opts.fields); where.push(`f.field = ANY($${params.length}::text[])`); }
  return { sql: where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`, params };
}

/**
 * tsquery text for a free-text query. Each run of words becomes one OR'ed operand: a run of two or
 * more words is a phrase (websearch_to_tsquery's behaviour, which the 'simple' config needs because
 * plainto_tsquery would AND the words inside the phrase), single words are plain operands. Words are
 * reduced to letters/digits/underscore runs, so punctuation, quotes and any script (Arabic included)
 * are safe input; only letters and digits are emitted, never an operator. '' when there is no word.
 */
export function tsQuery(query: string): string {
  const words = (s: string) => s.split(/[^\p{L}\p{N}_]+/u).filter((w) => w !== '');
  return query
    .trim()
    .split(/\s+/)
    .filter((run) => run !== '')
    .map((run) => {
      const ws = words(run);
      if (ws.length === 0) return '';
      const quoted = ws.map((w) => `'${w}'`);
      return ws.length > 1 ? `(${quoted.join(' <-> ')})` : quoted[0];
    })
    .filter((part) => part !== '')
    .join(' | ');
}

function toHit(row: HitRow): SearchHit {
  return {
    id: row.id,
    kind: row.kind,
    docId: row.doc_id,
    listing: row.listing,
    field: row.field,
    valueText: row.value_text,
    valueNum: row.value_num === null || row.value_num === undefined ? null : Number(row.value_num),
    unit: row.unit,
    text: row.text,
    asOf: dateStr(row.as_of),
    validUntil: dateOrNull(row.valid_until),
    score: 0,
    vectorRank: null,
    textRank: null,
  };
}

const HIT_COLUMNS = 'f.id, f.kind, f.doc_id, f.listing, f.field, f.value_text, f.value_num, f.unit, f.text, f.as_of::text AS as_of, f.valid_until::text AS valid_until';

/**
 * Runs the two ranked lists inside one tenant transaction and fuses them.
 * The vector list takes the query vector as $1, the text list takes the query text as $1; the
 * filter params from filters() are shifted to start at $2 for both.
 * Exported so a caller already inside withTenant (the brain's FactSource) can search on its own
 * client: same SQL, same filters, same fusion.
 */
export async function hybrid(db: PoolClient, limit: number, f: { sql: string; params: unknown[] }, vec: string | null, tsq: string): Promise<SearchHit[]> {
  const filterSql = f.sql.replace(/\$(\d+)/g, (_m, n: string) => `$${Number(n) + 1}`);
  const vectorSql = `WITH q AS (SELECT $1::vector AS v)
    SELECT ${HIT_COLUMNS}
    FROM listing_facts f, q
    ${filterSql ? filterSql + ' AND' : 'WHERE'} f.embedding IS NOT NULL
    ORDER BY f.embedding <=> q.v
    LIMIT ${limit}`;
  const vectorParams = [vec, ...f.params];
  const textSql = `WITH q AS (SELECT to_tsquery('simple', $1) AS v)
    SELECT ${HIT_COLUMNS}
    FROM listing_facts f, q
    ${filterSql ? filterSql + ' AND' : 'WHERE'} $1 <> '' AND f.tsv @@ q.v
    ORDER BY ts_rank_cd(f.tsv, q.v) DESC, f.as_of DESC, f.created_at DESC
    LIMIT ${limit}`;
  const textParams = [tsq, ...f.params];

  const vecRows = vec === null ? [] : (await db.query<HitRow>(vectorSql, vectorParams)).rows;
  // A query of only separators has no operand (and to_tsquery('') errors), so that list is skipped.
  const textRows = tsq === '' ? [] : (await db.query<HitRow>(textSql, textParams)).rows;

  const merged = new Map<string, { row: HitRow; score: number; vr: number | null; tr: number | null }>();
  const take = (row: HitRow, rank: number, list: 'v' | 't') => {
    const cur = merged.get(row.id) ?? { row, score: 0, vr: null, tr: null };
    cur.score += 1 / (RRF_K + rank);
    if (list === 'v') cur.vr = rank;
    else cur.tr = rank;
    merged.set(row.id, cur);
  };
  vecRows.forEach((row, i) => take(row, i + 1, 'v'));
  textRows.forEach((row, i) => take(row, i + 1, 't'));

  return [...merged.values()]
    .map(({ row, score, vr, tr }) => ({ ...toHit(row), score, vectorRank: vr, textRank: tr }))
    .sort((a, b) => b.score - a.score || b.asOf.localeCompare(a.asOf) || (b.textRank ?? Infinity) - (a.textRank ?? Infinity))
    .slice(0, limit);
}

/**
 * Hybrid search over listing_facts: a pgvector cosine list and a full-text list, merged with
 * reciprocal rank fusion (k = 60). A blank query returns nothing.
 */
export async function searchFacts(
  pool: Pool, accountId: string, query: string, embedder: Embedder, opts: SearchOptions = {},
): Promise<SearchHit[]> {
  const limit = Math.max(1, Math.floor(opts.limit ?? 8));
  const today = opts.today ? checkDate(opts.today, 'today') : todayDubai();
  const f = filters({
    today,
    includeExpired: opts.includeExpired ?? false,
    includeInternal: opts.includeInternal ?? false,
    kinds: opts.kinds,
    listing: opts.listing,
    fields: opts.fields,
  });
  const q = typeof query === 'string' ? query.trim() : '';
  if (q === '') return [];

  const [vector] = await embedder.embed([q], 'query');
  if (!vector) return [];
  return withTenant(pool, accountId, (db) => hybrid(db, limit, f, toVectorLiteral(vector), tsQuery(q)));
}

// ---------------------------------------------------------------------------------------------
// Facts listing

export interface FactQuery {
  listing?: string;
  fields?: FactField[];
  today?: string;
  includeExpired?: boolean;
}

/** Fact rows only, newest as_of first (null as_of last), then newest insertion. */
export async function getFacts(pool: Pool, accountId: string, opts: FactQuery = {}): Promise<SearchHit[]> {
  const today = opts.today ? checkDate(opts.today, 'today') : todayDubai();
  const f = filters({ today, includeExpired: opts.includeExpired ?? false, includeInternal: true, kinds: ['fact'], listing: opts.listing, fields: opts.fields });
  return withTenant(pool, accountId, async (db) => {
    const r = await db.query<HitRow>(
      `SELECT ${HIT_COLUMNS} FROM listing_facts f ${f.sql}
       ORDER BY f.as_of DESC NULLS LAST, f.created_at DESC, f.id`,
      f.params);
    return r.rows.map(toHit);
  });
}
