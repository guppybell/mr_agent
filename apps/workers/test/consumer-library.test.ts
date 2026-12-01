// Tests for the library-parse side-job consumer (plan 9, queue 'library-parse') against real Postgres
// (createTestDb) with a fake doc parser and a fake embedder — no network, no S3 server:
// - the library_docs row is read inside withTenant and the file is fetched from the doc store under
//   `library/<accountId>/<docId>` (the s3_key fallback when the row has none);
// - the parser receives the exact bytes and the file's base name;
// - chunking + facts + embeddings are stored: the doc becomes 'indexed', chunks and facts exist;
// - a parser failure marks the document 'failed' (short reason, the file name, no document text),
//   keeps the old rows and rethrows so the queue retries;
// - a missing file object is 'file_not_found' and also leaves the row failed;
// - a document of another account (RLS) or an unknown id is skipped, never parsed, never failed.
// Ids, codes and counts only: nothing here prints document text, phones or tokens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withTenant } from '../../../packages/db/src/tenant';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { createDoc, uploadDocument, fakeEmbedder, memoryDocStore } from '@mr-agent/library';
import type { DocStore, ParsedDoc, ParsedTable } from '@mr-agent/library';
import { handleLibraryParse, loadLibraryDoc } from '../src/consumers/library-parse';
import type { DocParser, LibraryParseDeps } from '../src/consumers/library-parse';

let dbh: TestDb;
let acc: { accountId: string; sessionId: string };
let other: { accountId: string; sessionId: string };

/** The row this consumer uses as its { asOf, validUntil } (both DATE columns never expire here). */
const AS_OF = '2026-11-01';

beforeAll(async () => {
  dbh = await createTestDb();
  acc = await seedAccount(dbh, 'Agent one');
  other = await seedAccount(dbh, 'Agent two');
}, 120_000);

afterAll(async () => { await dbh.drop(); }, 120_000);

/** The bytes of one uploaded brochure; the content is synthetic (a random token keeps uploads distinct). */
const brochure = (): Uint8Array => new TextEncoder().encode(
  `Marina Tower floor plans ${randomUUID()}\n\n2 bedroom apartment: AED 1,850,000`,
);

/** A ParsedDoc as the real parser would return it (text + one price table). */
const parsed = (): ParsedDoc => ({
  text: 'Marina Tower price list\n\n2 bedroom apartment: AED 1,850,000\nhandover 2027',
  tables: [{ headers: ['Unit', 'Size'], rows: [['2BR', '1,200 sqft']] } satisfies ParsedTable],
  pages: 1,
  title: 'Marina Tower',
});

/** Uploads one document through the public store API and returns the ids it needs. The bytes carry a
 *  random token, so every upload is a new document (file_sha256 is unique per account). */
async function upload(opts: { accountId?: string; asOf?: string } = {}): Promise<{ docId: string; bytes: Uint8Array; store: DocStore }> {
  const store = memoryDocStore();
  const bytes = new TextEncoder().encode(`Marina Tower price list ${randomUUID()}\n\n2 bedroom apartment: AED 1,850,000\n`);
  const up = await uploadDocument(dbh.app, store, opts.accountId ?? acc.accountId, {
    bytes,
    title: 'Marina Tower price list',
    fileName: 'brochure.pdf',
    mime: 'application/pdf',
    asOf: opts.asOf ?? AS_OF,
  });
  return { docId: up.docId, bytes, store };
}

/** A fake parser that records its calls and answers with the fixed ParsedDoc. */
function fakeParser(): DocParser & { calls: { bytes: Uint8Array; fileName: string }[] } {
  const calls: { bytes: Uint8Array; fileName: string }[] = [];
  const parse = async (bytes: Uint8Array, fileName: string): Promise<ParsedDoc> => {
    calls.push({ bytes, fileName });
    return parsed();
  };
  return Object.assign(parse, { calls });
}

/** Deps for one run: the store of the upload plus the fake parser and fake embedder. */
function deps(store: DocStore, parse: DocParser, over: Partial<LibraryParseDeps> = {}): LibraryParseDeps {
  return { pool: dbh.app, store, parse, embedder: fakeEmbedder(), ...over };
}

/** The document row as stored (read as the account, RLS applies). */
async function docState(accountId: string, docId: string): Promise<{ status: string; error: string | null; pages: number | null; indexedAt: string | null }> {
  return withTenant(dbh.app, accountId, async (db) => {
    const r = await db.query<{ status: string; error: string | null; pages: number | null; indexed_at: unknown }>(
      'SELECT status, error, pages, indexed_at FROM library_docs WHERE id = $1::uuid', [docId]);
    const row = r.rows[0];
    return { status: row.status, error: row.error, pages: row.pages, indexedAt: row.indexed_at === null ? null : String(row.indexed_at) };
  });
}

/** Chunk and fact counts of one document. */
async function counts(accountId: string, docId: string): Promise<{ chunks: number; facts: number; factTexts: string[]; embedded: number }> {
  return withTenant(dbh.app, accountId, async (db) => {
    const c = await db.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM listing_facts WHERE doc_id = $1::uuid AND kind = 'chunk'", [docId]);
    const f = await db.query<{ text: string; has_vec: boolean }>(
      'SELECT text, embedding IS NOT NULL AS has_vec FROM listing_facts WHERE doc_id = $1::uuid AND kind = $2', [docId, 'fact']);
    return {
      chunks: Number(c.rows[0].n),
      facts: f.rows.length,
      factTexts: f.rows.map((r) => r.text),
      embedded: f.rows.filter((r) => r.has_vec).length,
    };
  });
}

describe('handleLibraryParse', () => {
  it('loads the row in the tenant, parses the stored file and indexes chunks, facts and embeddings', async () => {
    const { docId, bytes, store } = await upload();
    const parse = fakeParser();
    const result = await handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, parse));

    expect(result).toMatchObject({ docId, status: 'indexed', title: 'Marina Tower price list' });
    expect(result.chunks).toBeGreaterThan(0);
    expect(result.facts).toBeGreaterThan(0);

    // The parser saw the stored bytes, under the file's base name only.
    expect(parse.calls).toHaveLength(1);
    expect(parse.calls[0].fileName).toBe('brochure.pdf');
    expect(Array.from(parse.calls[0].bytes)).toEqual(Array.from(bytes));

    const doc = await docState(acc.accountId, docId);
    expect(doc.status).toBe('indexed');
    expect(doc.error).toBeNull();
    expect(doc.pages).toBe(1);
    expect(doc.indexedAt).not.toBeNull();

    const c = await counts(acc.accountId, docId);
    expect(c.chunks).toBe(result.chunks);
    expect(c.facts).toBe(result.facts);
    expect(c.facts).toBeGreaterThan(0);
    expect(c.embedded).toBe(c.facts);                              // every fact carries its vector
    expect(c.factTexts.some((t) => t.includes('1,850,000'))).toBe(true);
  });

  it('falls back to docKeyFor when the row has no s3_key, and honours as_of', async () => {
    const store = memoryDocStore();
    // createDoc only: no file under s3_key, so the consumer must use library/<account>/<docId>.
    const { docId } = await createDoc(dbh.app, acc.accountId, { title: 'Fallback doc', asOf: AS_OF });
    await withTenant(dbh.app, acc.accountId, (db) => db.query(
      "UPDATE library_docs SET file_name = 'notes.pdf', s3_key = NULL WHERE id = $1::uuid", [docId]));
    const bytes = brochure();
    await store.put(`library/${acc.accountId}/${docId}`, bytes);

    const parse = fakeParser();
    const result = await handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, parse));
    expect(result.status).toBe('indexed');
    expect(parse.calls[0].fileName).toBe('notes.pdf');
    expect(Array.from(parse.calls[0].bytes)).toEqual(Array.from(bytes));

    const facts = await withTenant(dbh.app, acc.accountId, async (db) => {
      const r = await db.query<{ as_of: string; n: string }>(
        "SELECT as_of::text AS as_of, count(*)::text AS n FROM listing_facts WHERE doc_id = $1::uuid GROUP BY as_of", [docId]);
      return r.rows;
    });
    expect(facts).toHaveLength(1);
    expect(facts[0].as_of).toBe(AS_OF);
  });

  it('is idempotent: a re-run replaces the old chunks and facts instead of duplicating them', async () => {
    const { docId, store } = await upload();
    const first = await handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, fakeParser()));
    const before = await counts(acc.accountId, docId);
    const second = await handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, fakeParser()));
    const after = await counts(acc.accountId, docId);
    expect(second.chunks).toBe(first.chunks);
    expect(after.chunks).toBe(before.chunks);
    expect(after.facts).toBe(before.facts);
  });

  it('a parser failure marks the document failed with a short reason and rethrows', async () => {
    const { docId, store } = await upload();
    // A successful run first, so we can check the old rows survive a later failure.
    const first = await handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, fakeParser()));
    expect(first.status).toBe('indexed');

    const boom = Object.assign(new Error('doc-parser returned HTTP 415'), { code: 'unsupported' });
    const failing: DocParser = async () => { throw boom; };
    await expect(handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, failing))).rejects.toBe(boom);

    const doc = await docState(acc.accountId, docId);
    expect(doc.status).toBe('failed');
    expect(doc.error).toContain('unsupported');
    expect(doc.error).toContain('brochure.pdf');
    expect(doc.error).not.toContain('1,850,000');                 // never document text
    expect(doc.error!.length).toBeLessThanOrEqual(300);

    const c = await counts(acc.accountId, docId);                 // the previous index is kept whole
    expect(c.chunks).toBe(first.chunks);
    expect(c.facts).toBe(first.facts);
  });

  it('a missing file object is file_not_found, the row failed, and the parser is never called', async () => {
    const store = memoryDocStore();
    const { docId } = await createDoc(dbh.app, acc.accountId, { title: 'No file', fileName: 'gone.pdf' });
    const parse = fakeParser();
    await expect(handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, parse)))
      .rejects.toMatchObject({ message: 'file_not_found' });
    expect(parse.calls).toHaveLength(0);
    const doc = await docState(acc.accountId, docId);
    expect(doc.status).toBe('failed');
    expect(doc.error).toContain('file_not_found');
  });

  it('never touches another account document (RLS): skipped, not parsed, not failed', async () => {
    const { docId, store } = await upload({ accountId: other.accountId });
    const parse = fakeParser();
    const result = await handleLibraryParse({ accountId: acc.accountId, docId }, deps(store, parse));
    expect(result).toMatchObject({ docId, status: 'skipped', chunks: 0, facts: 0 });
    expect(parse.calls).toHaveLength(0);
    expect((await docState(other.accountId, docId)).status).toBe('uploaded');
    expect(await loadLibraryDoc(dbh.app, { accountId: acc.accountId, docId })).toBeNull();
  });

  it('unknown or malformed document ids are skipped without a query storm', async () => {
    const store = memoryDocStore();
    const parse = fakeParser();
    const missing = await handleLibraryParse(
      { accountId: acc.accountId, docId: '11111111-2222-4222-8222-00000000dead' }, deps(store, parse));
    expect(missing.status).toBe('skipped');
    const malformed = await handleLibraryParse({ accountId: acc.accountId, docId: 'not-a-uuid' }, deps(store, parse));
    expect(malformed.status).toBe('skipped');
    expect(parse.calls).toHaveLength(0);
  });

  it('loads the row inside the tenant with asOf, validUntil and privacy', async () => {
    const { docId } = await createDoc(dbh.app, acc.accountId, {
      title: 'Internal sheet', fileName: 'sheet.csv', asOf: AS_OF, validUntil: '2026-12-31', privacyLevel: 'internal',
    });
    const row = await loadLibraryDoc(dbh.app, { accountId: acc.accountId, docId });
    expect(row).toMatchObject({
      id: docId, title: 'Internal sheet', fileName: 'sheet.csv', s3Key: null,
      asOf: AS_OF, validUntil: '2026-12-31', privacyLevel: 'internal',
    });
  });
});
