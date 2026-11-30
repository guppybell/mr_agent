// DB tests for packages/library/src/store.ts (plan 9: library_docs + listing_facts; "facts or silence").
// Real Postgres on localhost:55432 as app_user (RLS applies), throwaway database per file, fake embedder.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { fakeEmbedder, type Embedder } from '../src/embed';
import { withTenant } from '@mr-agent/db';
import {
  createDoc,
  getDoc,
  indexDocument,
  markDocFailed,
  deleteDoc,
  searchFacts,
  getFacts,
  todayDubai,
} from '../src/store';
import type { ParsedDoc } from '../src/types';

let db: TestDb;
let pool: Pool;
let A: { accountId: string; sessionId: string };
let B: { accountId: string; sessionId: string };
const embedder = fakeEmbedder();
const TODAY = todayDubai();

/** YYYY-MM-DD plus n days, in UTC (dates are calendar days, never shifted by a time zone). */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A free-text passage of about n sentences (no numbers, so it never becomes a fact). */
function passage(words: string[], sentences: number): string {
  const one = `${words.join(' ')}.`;
  return Array.from({ length: sentences }, () => one).join(' ');
}

// Test helper: real sentences with words the fake embedder gives distinct features. The opening
// passage is longer than one chunk, so a brochure yields text chunks as well as its price fact.
function parsed(over: Partial<ParsedDoc> = {}): ParsedDoc {
  return {
    text: [
      passage(['luxury', 'waterfront', 'residences', 'private', 'beach', 'panoramic', 'sea', 'views'], 10),
      '',
      'Price: AED 1,250,000',
      'Size: 1,180 sqft',
      'Bedrooms: 2',
      'Location: Dubai Marina',
    ].join('\n'),
    tables: [],
    pages: 1,
    title: 'Marina Gate 2',
    ...over,
  };
}

/** A document with a free-text passage that is not a fact (searchable as a chunk only). */
function brochure(): ParsedDoc {
  return parsed({
    text: [
      passage(['luxury', 'waterfront', 'residences', 'private', 'beach', 'panoramic', 'sea', 'views'], 10),
      '',
      'Price: AED 3,000,000',
    ].join('\n'),
    pages: 2,
    title: 'Emaar Beachfront brochure',
  });
}

beforeAll(async () => {
  db = await createTestDb();
  pool = db.app;
  A = await seedAccount(db, 'A');
  B = await seedAccount(db, 'B');
}, 120_000);

afterAll(async () => { await db?.drop(); });

describe('createDoc', () => {
  it('inserts a document and returns its id', async () => {
    const r = await createDoc(pool, A.accountId, { title: 'Price list', fileName: 'p.pdf', mime: 'application/pdf', asOf: '2026-11-01' });
    expect(r.duplicate).toBe(false);
    const doc = await getDoc(pool, A.accountId, r.docId);
    expect(doc).toMatchObject({ title: 'Price list', status: 'uploaded', privacyLevel: 'normal', asOf: '2026-11-01', validUntil: null });
  });

  it('returns the existing doc for the same file hash in the same account', async () => {
    const sha = 'a'.repeat(64);
    const first = await createDoc(pool, A.accountId, { title: 'One', fileSha256: sha });
    const second = await createDoc(pool, A.accountId, { title: 'Again', fileSha256: sha });
    expect(second.duplicate).toBe(true);
    expect(second.docId).toBe(first.docId);
    const n = await withTenant(pool, A.accountId, (c) => c.query('SELECT count(*)::int n FROM library_docs WHERE file_sha256 = $1', [sha]));
    expect(n.rows[0].n).toBe(1);
  });

  it('treats the same hash in another account as a new document', async () => {
    const sha = 'b'.repeat(64);
    const a = await createDoc(pool, A.accountId, { title: 'Mine', fileSha256: sha });
    const b = await createDoc(pool, B.accountId, { title: 'Theirs', fileSha256: sha });
    expect(b.duplicate).toBe(false);
    expect(b.docId).not.toBe(a.docId);
  });

  it('keeps the document expiry and privacy level', async () => {
    const r = await createDoc(pool, A.accountId, { title: 'Internal sheet', privacyLevel: 'internal', asOf: '2026-10-05', validUntil: '2026-12-31' });
    const doc = await getDoc(pool, A.accountId, r.docId);
    expect(doc).toMatchObject({ privacyLevel: 'internal', asOf: '2026-10-05', validUntil: '2026-12-31' });
  });

  it('rejects a bad date and a missing title', async () => {
    await expect(createDoc(pool, A.accountId, { title: 'x', asOf: '05/10/2026' })).rejects.toThrow(TypeError);
    await expect(createDoc(pool, A.accountId, { title: '  ' })).rejects.toThrow(TypeError);
  });
});

describe('indexDocument', () => {
  it('stores chunks and facts, and marks the doc indexed with pages and indexed_at', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Marina Gate 2', asOf: '2026-11-01' });
    const out = await indexDocument(pool, A.accountId, docId, parsed(), embedder);
    expect(out.chunks).toBeGreaterThan(0);
    expect(out.facts).toBeGreaterThan(0);
    const doc = await getDoc(pool, A.accountId, docId);
    expect(doc).toMatchObject({ status: 'indexed', pages: 1, asOf: '2026-11-01' });
    const rows = await withTenant(pool, A.accountId, (c) => c.query(
      'SELECT kind, chunk_index, field, as_of::text AS as_of, embedding IS NOT NULL AS has_vec FROM listing_facts WHERE doc_id = $1', [docId]));
    expect(rows.rows.length).toBe(out.chunks + out.facts);
    expect(rows.rows.filter((r) => r.kind === 'chunk').length).toBe(out.chunks);
    expect(rows.rows.every((r) => r.has_vec)).toBe(true);
    expect(rows.rows.every((r) => r.as_of === '2026-11-01')).toBe(true);
    expect(rows.rows.filter((r) => r.kind === 'fact').every((r) => r.field !== null)).toBe(true);
  });

  it('stores the price fact with its number, unit and an expiry 30 days after as_of', async () => {
    const listing = 'Tower Alpha';
    const { docId } = await createDoc(pool, A.accountId, { title: listing, asOf: '2026-11-01' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: listing }), embedder);
    const facts = await getFacts(pool, A.accountId, { listing, today: '2026-10-15' });
    const all = await getFacts(pool, A.accountId, { listing, today: '2026-11-02', includeExpired: true });
    const price = all.find((f) => f.field === 'price');
    expect(facts.some((f) => f.field === 'price')).toBe(true); // valid through 2026-12-01
    expect(all.length).toBeGreaterThanOrEqual(facts.length);
    expect(price).toBeDefined();
    expect(price!.valueNum).toBe(1_250_000);
    expect(price!.unit).toBe('AED');
    expect(price!.asOf).toBe('2026-11-01');
    expect(price!.validUntil).toBe(addDays('2026-11-01', 30));
    const br = all.find((f) => f.field === 'size');
    expect(br!.validUntil).toBeNull(); // descriptions do not expire
    expect(facts.some((f) => f.field === 'size')).toBe(true);
  });

  it('uses the document valid_until for its facts', async () => {
    const listing = 'Tower Beta';
    const { docId } = await createDoc(pool, A.accountId, { title: listing, asOf: '2026-11-01', validUntil: '2026-11-20' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: listing }), embedder);
    const facts = await getFacts(pool, A.accountId, { listing, includeExpired: true });
    const price = facts.find((f) => f.field === 'price');
    expect(price!.validUntil).toBe('2026-11-20');
  });

  it('is idempotent: re-indexing replaces the earlier rows', async () => {
    const listing = 'Tower Gamma';
    const { docId } = await createDoc(pool, A.accountId, { title: listing, asOf: '2026-11-01' });
    const first = await indexDocument(pool, A.accountId, docId, parsed({ title: listing }), embedder);
    const second = await indexDocument(pool, A.accountId, docId, parsed({ title: listing }), embedder);
    expect(second).toEqual(first);
    const n = await withTenant(pool, A.accountId, (c) => c.query('SELECT count(*)::int n FROM listing_facts WHERE doc_id = $1', [docId]));
    expect(n.rows[0].n).toBe(first.chunks + first.facts);
  });

  it('copies the document privacy level onto its rows', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Secret sheet', privacyLevel: 'internal', asOf: '2026-11-01' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: 'Secret sheet' }), embedder);
    const r = await withTenant(pool, A.accountId, (c) => c.query('SELECT DISTINCT privacy_level FROM listing_facts WHERE doc_id = $1', [docId]));
    expect(r.rows.map((x) => x.privacy_level)).toEqual(['internal']);
  });

  it('computes embeddings before the transaction opens', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Order check', asOf: '2026-11-01' });
    const seen: boolean[] = [];
    const spy: Embedder = {
      model: 'fake-1024',
      dimensions: 1024,
      async embed(texts, kind) {
        // while the embedder runs, there must be no open transaction holding a connection for us
        const busy = await withTenant(pool, A.accountId, (c) => c.query(
          "SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'"));
        seen.push(busy.rows[0].n as number > 0);
        return embedder.embed(texts, kind);
      },
    };
    await indexDocument(pool, A.accountId, docId, parsed(), spy);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((held) => !held)).toBe(true);
  });

  it('marks the doc failed with a short error on an embedder failure and keeps the old rows', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Broken run', asOf: '2026-11-01' });
    const good = await indexDocument(pool, A.accountId, docId, parsed({ title: 'Broken run' }), embedder);
    const failing: Embedder = {
      model: 'fake-1024',
      dimensions: 1024,
      async embed() { throw new Error('embedding service unreachable (batch 1)'); },
    };
    await expect(indexDocument(pool, A.accountId, docId, parsed(), failing)).rejects.toThrow(/unreachable/);
    const doc = await getDoc(pool, A.accountId, docId);
    expect(doc!.status).toBe('failed');
    const err = await withTenant(pool, A.accountId, (c) => c.query('SELECT error FROM library_docs WHERE id = $1', [docId]));
    expect(err.rows[0].error).toMatch(/unreachable/);
    expect(err.rows[0].error.length).toBeLessThanOrEqual(120);
    // never document text in the error
    expect(err.rows[0].error).not.toMatch(/Marina|1,250,000/);
    const n = await withTenant(pool, A.accountId, (c) => c.query('SELECT count(*)::int n FROM listing_facts WHERE doc_id = $1', [docId]));
    expect(n.rows[0].n).toBe(good.chunks + good.facts);
  });

  it('rejects an unknown document id', async () => {
    await expect(indexDocument(pool, A.accountId, '00000000-0000-0000-0000-000000000000', parsed(), embedder))
      .rejects.toThrow(/not found/);
  });
});

describe('markDocFailed and deleteDoc', () => {
  it('marks a document failed with a short message', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Bad upload' });
    await markDocFailed(pool, A.accountId, docId, new Error('parser unavailable'));
    const doc = await getDoc(pool, A.accountId, docId);
    expect(doc!.status).toBe('failed');
    const err = await withTenant(pool, A.accountId, (c) => c.query('SELECT error FROM library_docs WHERE id = $1', [docId]));
    expect(err.rows[0].error).toBe('parser unavailable');
  });

  it('deletes a document and all of its rows', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Delete me', asOf: '2026-11-01' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: 'Delete me' }), embedder);
    await deleteDoc(pool, A.accountId, docId);
    expect(await getDoc(pool, A.accountId, docId)).toBeNull();
    const n = await withTenant(pool, A.accountId, (c) => c.query('SELECT count(*)::int n FROM listing_facts WHERE doc_id = $1', [docId]));
    expect(n.rows[0].n).toBe(0);
  });
});

describe('searchFacts', () => {
  let brochureDoc: string;

  beforeAll(async () => {
    // A unique passage without numbers, so it never becomes a fact: only a chunk. Short sentences,
    // so together they stay well under one chunk (chunkDocument packs whole documents).
    const text = [
      'Shoreline promenade with sailboats.',
      'Harbour lights from the terrace.',
      'Palm gardens and cabanas.',
      'Marina boardwalk and sunset walks.',
      '',
      'Price: AED 3,000,000',
    ].join('\n');
    const { docId } = await createDoc(pool, A.accountId, { title: 'Emaar Beachfront brochure', fileName: 'beach.pdf', asOf: '2026-11-05' });
    await indexDocument(pool, A.accountId, docId, { ...brochure(), text }, embedder);
    brochureDoc = docId;
  }, 60_000);

  it('finds a fact by its phrase and reports its rank in both lists', async () => {
    const hits = await searchFacts(pool, A.accountId, 'AED 3,000,000 price', embedder, { today: '2026-11-06' });
    expect(hits.length).toBeGreaterThan(0);
    const top = hits[0];
    expect(top.field).toBe('price');
    expect(top.valueNum).toBe(3_000_000);
    expect(top.asOf).toBe('2026-11-05');
    expect(top.validUntil).toBe(addDays('2026-11-05', 30));
    expect(top.textRank).toBe(1);
    expect(top.vectorRank).not.toBeNull();
    expect(top.score).toBeGreaterThan(0);
    expect(hits.some((h) => h.kind === 'chunk' && h.docId === brochureDoc)).toBe(true);
  });

  it('ranks a phrase above unrelated rows sharing one word', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Quokka list', asOf: '2026-11-06' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: 'Quokka list', text: 'Quokka armada layout\nPrice: AED 700,000' }), embedder);
    const hits = await searchFacts(pool, A.accountId, 'quokka armada', embedder, { today: '2026-11-07', kinds: ['chunk'], includeExpired: true });
    expect(hits[0]?.docId).toBe(docId);
    expect(hits[0].text).toMatch(/quokka armada/i);
  });

  it('finds a passage by meaning alone (vector list only)', async () => {
    // No word of the query is in the passage, so only the cosine list can return it. Chunks carry no
    // listing key, so the brochure's fact shares the listing filter.
    const hits = await searchFacts(pool, A.accountId, 'private beach and sea views', embedder, { today: '2026-11-06', listing: 'Emaar Beachfront brochure' });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].docId).toBe(brochureDoc);
    expect(hits.some((h) => h.kind === 'fact' && h.field === 'price')).toBe(true);
    const chunks = await searchFacts(pool, A.accountId, 'shoreline harbour boardwalk', embedder, { today: '2026-11-06', kinds: ['chunk'] });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0].docId).toBe(brochureDoc);
    expect(chunks[0].text).toMatch(/shoreline/i);
    expect(chunks[0].vectorRank).toBe(1);
  });

  it('is safe for punctuation, quotes and Arabic input', async () => {
    for (const q of ["'; DROP TABLE listing_facts; --", '!!! ???', '"price" & |price', 'سعر شقة في دبي']) {
      const hits = await searchFacts(pool, A.accountId, q, embedder, { today: '2026-11-06' });
      expect(Array.isArray(hits)).toBe(true);
    }
    const still = await withTenant(pool, A.accountId, (c) => c.query('SELECT count(*)::int n FROM listing_facts'));
    expect(still.rows[0].n).toBeGreaterThan(0);
  });

  it('matches Arabic document text through the simple config', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'قائمة أسعار', asOf: '2026-11-07' });
    await indexDocument(pool, A.accountId, docId, parsed({
      title: 'قائمة أسعار',
      text: 'شقة في دبي مارينا بسعر درهم\nPrice: AED 2,000,000',
    }), embedder);
    const hits = await searchFacts(pool, A.accountId, 'دبي مارينا', embedder, { today: '2026-11-08' });
    expect(hits.some((h) => h.kind === 'chunk' && h.textRank !== null && h.docId === docId)).toBe(true);
  });

  it('merges the two lists with reciprocal rank fusion (k = 60)', async () => {
    const hits = await searchFacts(pool, A.accountId, 'AED 3,000,000 price', embedder, { today: '2026-11-06', limit: 50 });
    for (const h of hits) {
      const expected = (h.vectorRank === null ? 0 : 1 / (60 + h.vectorRank)) + (h.textRank === null ? 0 : 1 / (60 + h.textRank));
      expect(h.score).toBeCloseTo(expected, 12);
    }
    const scores = hits.map((h) => h.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('defaults to 8 hits', async () => {
    const hits = await searchFacts(pool, A.accountId, 'Dubai Marina sea', embedder, { today: '2026-11-06' });
    expect(hits.length).toBeLessThanOrEqual(8);
    const one = await searchFacts(pool, A.accountId, 'Dubai Marina sea', embedder, { today: '2026-11-06', limit: 1 });
    expect(one).toHaveLength(1);
  });

  it('excludes expired rows by default and keeps them with includeExpired', async () => {
    const keyword = 'Zanzibar';
    const { docId } = await createDoc(pool, A.accountId, { title: keyword, asOf: '2026-01-01', validUntil: '2026-02-01' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: keyword, text: 'Zanzibar price list\nPrice: AED 500,000' }), embedder);
    const fresh = await searchFacts(pool, A.accountId, 'Zanzibar', embedder, { today: '2026-02-01', listing: keyword });
    expect(fresh.length).toBeGreaterThan(0); // valid through its valid_until date
    const expired = await searchFacts(pool, A.accountId, 'Zanzibar', embedder, { today: '2026-03-01', listing: keyword });
    expect(expired).toHaveLength(0);
    const kept = await searchFacts(pool, A.accountId, 'Zanzibar', embedder, { today: '2026-03-01', includeExpired: true, listing: keyword });
    expect(kept.some((h) => h.docId === docId)).toBe(true);
  });

  it('excludes internal rows by default and keeps them with includeInternal', async () => {
    const keyword = 'Kestrel';
    const { docId } = await createDoc(pool, A.accountId, { title: keyword, privacyLevel: 'internal', asOf: '2026-11-01' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: keyword, text: 'Kestrel internal sheet\nPrice: AED 900,000' }), embedder);
    const hidden = await searchFacts(pool, A.accountId, 'Kestrel', embedder, { today: '2026-11-02', listing: keyword });
    expect(hidden).toHaveLength(0);
    const shown = await searchFacts(pool, A.accountId, 'Kestrel', embedder, { today: '2026-11-02', includeInternal: true, listing: keyword });
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every((h) => h.docId === docId)).toBe(true);
  });

  it('filters by kinds, listing and fields', async () => {
    const facts = await searchFacts(pool, A.accountId, 'Tower Alpha', embedder, { today: '2026-11-06', kinds: ['fact'], listing: 'Tower Alpha' });
    expect(facts.length).toBeGreaterThan(0);
    expect(facts.every((h) => h.kind === 'fact' && h.listing === 'Tower Alpha')).toBe(true);
    const prices = await searchFacts(pool, A.accountId, 'Tower Alpha', embedder, { today: '2026-11-06', fields: ['price'] });
    expect(prices.length).toBeGreaterThan(0);
    expect(prices.every((h) => h.field === 'price')).toBe(true);
  });
});

describe('getFacts', () => {
  it('returns fact rows only, newest as_of first, as YYYY-MM-DD strings', async () => {
    const rows = await getFacts(pool, A.accountId, { today: '2026-11-06' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.kind === 'fact' && r.field !== null)).toBe(true);
    expect(rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.asOf))).toBe(true);
    expect(rows.every((r) => r.validUntil === null || /^\d{4}-\d{2}-\d{2}$/.test(r.validUntil))).toBe(true);
    const dates = rows.map((r) => r.asOf);
    expect([...dates].sort((a, b) => b.localeCompare(a))).toEqual(dates);
  });

  it('filters by listing and fields, and hides expired rows unless asked', async () => {
    const { docId } = await createDoc(pool, A.accountId, { title: 'Wren view', asOf: '2026-01-01', validUntil: '2026-01-10' });
    await indexDocument(pool, A.accountId, docId, parsed({ title: 'Wren view' }), embedder);
    const yesterday = await getFacts(pool, A.accountId, { listing: 'Wren view', today: '2026-02-01' });
    expect(yesterday).toHaveLength(0);
    const all = await getFacts(pool, A.accountId, { listing: 'Wren view', today: '2026-02-01', includeExpired: true });
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((r) => r.listing === 'Wren view')).toBe(true);
    const only = await getFacts(pool, A.accountId, { fields: ['size'], today: '2026-11-02' });
    expect(only.length).toBeGreaterThan(0);
    expect(only.every((r) => r.field === 'size')).toBe(true);
  });

  it('returns dates as YYYY-MM-DD whatever the server time zone', async () => {
    const zulu = await withTenant(pool, A.accountId, async (c) => {
      await c.query("SET LOCAL timezone = 'Pacific/Kiritimati'"); // UTC+14
      return getFacts(pool, A.accountId, { listing: 'Tower Beta', includeExpired: true });
    });
    const dates = new Set(zulu.map((r) => r.asOf));
    expect([...dates].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
    expect(zulu.some((r) => r.asOf === '2026-11-01' && r.validUntil === '2026-11-20')).toBe(true);
  });
});

describe('tenant isolation', () => {
  it('account B never sees account A docs or facts', async () => {
    const aDoc = await createDoc(pool, A.accountId, { title: 'A only tower', asOf: '2026-11-01' });
    const out = await indexDocument(pool, A.accountId, aDoc.docId, parsed({ title: 'A only tower', text: 'A only tower details\nPrice: AED 9,100,000' }), embedder);
    expect(out.facts).toBeGreaterThan(0);

    // direct reads through the store
    expect(await getDoc(pool, B.accountId, aDoc.docId)).toBeNull();
    expect(await getFacts(pool, B.accountId, { listing: 'A only tower', includeExpired: true })).toHaveLength(0);
    const hits = await searchFacts(pool, B.accountId, 'AED 9,100,000', embedder, { today: '2026-11-02', includeExpired: true, includeInternal: true });
    expect(hits).toHaveLength(0);

    // raw counts inside the tenant transaction
    const bRows = await withTenant(pool, B.accountId, (c) => c.query('SELECT count(*)::int n FROM listing_facts WHERE doc_id = $1', [aDoc.docId]));
    expect(bRows.rows[0].n).toBe(0);

    // B cannot index, fail or delete A's document, and A keeps its data
    await expect(indexDocument(pool, B.accountId, aDoc.docId, parsed(), embedder)).rejects.toThrow(/not found/);
    await markDocFailed(pool, B.accountId, aDoc.docId, 'x');
    await deleteDoc(pool, B.accountId, aDoc.docId);
    expect(await getDoc(pool, A.accountId, aDoc.docId)).toMatchObject({ status: 'indexed' });
    const aFacts = await getFacts(pool, A.accountId, { listing: 'A only tower', includeExpired: true });
    expect(aFacts.length).toBeGreaterThan(0);
  });
});
