// Tests for the facts seam read through @mr-agent/library's hybrid search (src/store.ts:
// searchFactSource / factsSourceFor / loadDraftContext opts.embedder / librarySearch).
//   - the client's latest message is the query: it is embedded ('query') and handed, with the safe
//     tsquery, to the library's fused vector + full-text query on the brain's own tenant client;
//   - the listing the chat is about comes back first even though a newer, irrelevant listing exists
//     (the old newest-first read returns the newer one first);
//   - the filters keep the facts' as_of/valid_until sense: expired rows (valid_until before today in
//     Dubai) never come back, so an expired fact is never used (checkFacts still filters as a second
//     line of defence, unchanged);
//   - as_of/valid_until are parsed back to Date objects for the facts-or-silence check;
//   - with no embedder, or the library not installed, the seam keeps the old newest-first read.
// Real Postgres (docker compose), queried as app_user inside withTenant. The library is loaded on
// demand (librarySearch), so it is a stand-in here (vi.mock): the brain's copy has no node_modules
// link to packages/library, while the library's own suite (packages/library/test/store.test.ts)
// ranks real indexed rows. The stand-in answers with the same shapes and honours the same filters.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import type { Embedder, LibrarySearch } from '../src/store';
import { checkFacts } from '../src/facts-check';

let db: TestDb;
let pool: Pool;
let A: { accountId: string; sessionId: string };
const now = new Date();

/** YYYY-MM-DD plus n days, in UTC (calendar days are never shifted by a time zone). */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const TODAY = addDays(new Date().toISOString().slice(0, 10), 0);
const MARINA_AS_OF = addDays(TODAY, -30);
const EXPIRED_UNTIL = addDays(TODAY, -1);
const MARINA_TEXT = 'Marina Gate 2 2BR, 1,250 sq ft, asking AED 1,250,000';
const PALM_TEXT = 'Palm Jumeirah tower 3BR, asking AED 4,800,000';
const EXPIRED_TEXT = 'Marina Gate 2 rent 95,000 per year, 4 cheques';

// ---------------------------------------------------------------------------------------------
// The fake embedder (the library's shape: 1024 finite numbers per text, 'query' / 'passage').
// This copy has no node_modules link to packages/library, so the stand-in below supplies the
// library's helpers; the values only have to be valid vectors for the query call.

/** Small deterministic vector: sha256-seeded, so the same text always gives the same embedding. */
function fakeVector(text: string): number[] {
  const digest = createHash('sha256').update(text).digest();
  const v = new Array<number>(1024).fill(0);
  for (let i = 0; i < digest.length; i++) v[i % 1024] += (digest[i] - 128) / 128;
  return v;
}

function fakeEmbedder(): Embedder {
  return {
    model: 'fake-1024',
    dimensions: 1024,
    async embed(texts: string[], _kind: 'query' | 'passage') {
      return texts.map(t => fakeVector(t));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The stand-in for @mr-agent/library (same contract as packages/library/src/store.ts): the fused
// vector + full-text query runs on a client already inside withTenant, honours the WHERE filters the
// brain passes, and ranks by how many query words a row contains (the full-text list's signal).

interface HybridCall { limit: number; filters: { sql: string; params: unknown[] }; vector: string; tsQuery: string }

// vi.mock is hoisted above the imports, so the factory creates everything it needs itself; it joins
// the module-level `calls` list through the mocked module (standIn.calls) in the tests.
vi.mock('@mr-agent/library', () => {
  const embedder = fakeEmbedder();
  const calls: HybridCall[] = [];
  return {
    __esModule: true,
    fakeEmbedder: () => embedder,
    fakeVector,
    calls,
    todayDubai: () => TODAY,
    toVectorLiteral: (v: readonly number[]) => `[${v.join(',')}]`,
    // A row per word, OR'ed (the library's tsQuery shape is a safe string of quoted words).
    tsQuery: (q: string) => q.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean).map(w => `'${w}'`).join(' | '),
    async hybrid(db: PoolClient, limit: number, filters: { sql: string; params: unknown[] }, vector: string, tsQuery: string) {
      calls.push({ limit, filters, vector, tsQuery });
      const words = tsQuery.split(' | ').map(w => w.replace(/'/g, '')).filter(Boolean);
      const r = await db.query(
        `SELECT f.id::text AS id, f.text, f.as_of::text AS as_of, f.valid_until::text AS valid_until
           FROM listing_facts f ${filters.sql}
          ORDER BY (SELECT count(*) FROM unnest($1::text[]) w WHERE f.text ILIKE '%' || w || '%') DESC,
                   f.as_of DESC, f.id
          LIMIT $${filters.params.length + 2}`,
        [words, ...filters.params, limit]);
      return r.rows.map((row, i) => ({
        id: row.id, kind: 'chunk', docId: null, listing: null, field: null, valueText: null, valueNum: null, unit: null,
        text: row.text, asOf: row.as_of, validUntil: row.valid_until,
        score: 1 / (60 + i + 1), vectorRank: null, textRank: i + 1,
      }));
    },
  };
});

/** The fake embedder through the stand-in (the same one the mocked library hands out). */
const embedder: Embedder = fakeEmbedder();

/** The fake embedder, recording what it was asked to embed. */
function recordingEmbedder(): Embedder & { inputs: { texts: string[]; kind: string }[] } {
  const inputs: { texts: string[]; kind: string }[] = [];
  return {
    model: embedder.model,
    dimensions: embedder.dimensions,
    async embed(texts: string[], kind: 'query' | 'passage') {
      inputs.push({ texts, kind });
      return embedder.embed(texts, kind);
    },
    inputs,
  };
}

let marinaId = '';
let palmId = '';
let expiredId = '';
let chatId = '';
let triggerId = '';

/** Runs `fn` against the sources, imported after the library stand-in is in place. */
async function store() {
  return import('../src/store');
}

/** The hybrid calls the stand-in has recorded (the mocked module's own list). */
async function hybridCalls(): Promise<HybridCall[]> {
  // Typed through the store's structural contract: this copy has no node_modules link to the library.
  const standIn = await import('@mr-agent/library' as string) as unknown as LibrarySearch & { calls: HybridCall[] };
  return standIn.calls;
}

beforeAll(async () => {
  db = await createTestDb();
  pool = db.app;
  A = await seedAccount(db, 'A');

  // A fixture listing_facts table with S4's real columns (migration 400) and forced RLS, like
  // test/store.test.ts does (IF NOT EXISTS, so it also works when the real migration has run).
  await db.owner.query(`CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE IF NOT EXISTS listing_facts (
      id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      doc_id         uuid,
      kind           text NOT NULL CHECK (kind IN ('chunk', 'fact')),
      chunk_index    int,
      listing        text,
      field          text,
      value_text     text,
      value_num      numeric,
      unit           text,
      text           text NOT NULL,
      privacy_level  text NOT NULL DEFAULT 'normal' CHECK (privacy_level IN ('normal', 'internal')),
      as_of          date NOT NULL DEFAULT current_date,
      valid_until    date,
      embedding      vector(1024),
      tsv            tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(listing, '') || ' ' || text)) STORED,
      created_at     timestamptz NOT NULL DEFAULT now());
    ALTER TABLE listing_facts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE listing_facts FORCE ROW LEVEL SECURITY;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'listing_facts' AND policyname = 'tenant') THEN
        CREATE POLICY tenant ON listing_facts USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
      END IF;
    END $$;
    GRANT SELECT, INSERT, UPDATE, DELETE ON listing_facts TO app_user;`);

  // The chat is about Marina Gate 2 (older as_of); the Palm listing is newer (as_of today) but
  // irrelevant; the rent fact about Marina Gate 2 expired yesterday.
  const rows = await withTenant(pool, A.accountId, c => c.query(
    `INSERT INTO listing_facts (account_id, kind, text, as_of, valid_until) VALUES
       ($1, 'chunk', $2, $5::date, NULL),
       ($1, 'chunk', $3, $6::date, NULL),
       ($1, 'chunk', $4, $7::date, $8::date)
     RETURNING id::text AS id, text`,
    [A.accountId, MARINA_TEXT, PALM_TEXT, EXPIRED_TEXT, MARINA_AS_OF, TODAY, addDays(TODAY, -120), EXPIRED_UNTIL]));
  marinaId = rows.rows.find(r => r.text === MARINA_TEXT).id;
  palmId = rows.rows.find(r => r.text === PALM_TEXT).id;
  expiredId = rows.rows.find(r => r.text === EXPIRED_TEXT).id;

  // One chat with one client message: loadDraftContext needs the session, the chat and the message.
  await withTenant(pool, A.accountId, async c => {
    const chat = await c.query(
      `INSERT INTO chats (account_id, session_id, jid, kind, reply_mode)
       VALUES ($1, $2, '971501111111@s.whatsapp.net', 'dm', 'autopilot') RETURNING id::text AS id`,
      [A.accountId, A.sessionId]);
    chatId = chat.rows[0].id;
    const msg = await c.query(
      `INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, from_me, sent_by_us, source, type, text, wa_ts)
       VALUES ($1, $2, $3, 'wa-facts-search-1', false, false, 'live', 'text', $4, now()) RETURNING id::text AS id`,
      [A.accountId, A.sessionId, chatId, 'Is the Marina Gate 2 unit still available?']);
    triggerId = msg.rows[0].id;
  });
}, 120_000);

afterAll(async () => { await db?.drop(); });

describe('facts through the library hybrid search', () => {
  it('the relevant listing wins over a newer irrelevant one', async () => {
    const { listingFactsSource, searchFactSource } = await store();
    const query = 'Is the Marina Gate 2 unit still available?';
    // The old read is newest-first: the Palm listing comes back first.
    const old = await withTenant(pool, A.accountId, c => listingFactsSource(c, query, 20));
    expect(old[0].id).toBe(palmId);

    const calls = await hybridCalls();
    calls.length = 0;
    const embedderSpy = recordingEmbedder();
    const hits = await withTenant(pool, A.accountId, c => searchFactSource(embedderSpy)(c, query, 20));
    expect(hits[0].id).toBe(marinaId);
    expect(hits.map(h => h.id)).toEqual([marinaId, palmId]);
    // The client's text was the query, embedded as a query, and searched by the library.
    expect(embedderSpy.inputs).toEqual([{ texts: [query], kind: 'query' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].limit).toBe(20);
    expect(calls[0].tsQuery).toContain("'marina'");
    expect(calls[0].vector.startsWith('[')).toBe(true);

    // Limit and blank query follow the library's rules.
    const one = await withTenant(pool, A.accountId, c => searchFactSource(embedder)(c, query, 1));
    expect(one.map(h => h.id)).toEqual([marinaId]);
    const blank = await withTenant(pool, A.accountId, c => searchFactSource(embedder)(c, '   ', 20));
    expect(blank.map(h => h.id)).toEqual([palmId, marinaId, expiredId]); // no search: the newest-first read, unchanged
  });

  it('expired facts are never used', async () => {
    const { searchFactSource } = await store();
    const query = 'Marina Gate 2 rent per year?';
    const hits = await withTenant(pool, A.accountId, c => searchFactSource(embedder)(c, query, 50));
    expect(hits.map(h => h.id)).not.toContain(expiredId);
    // The filter, not the ranking, hides it: the row is in the table.
    const all = await withTenant(pool, A.accountId, c => c.query('SELECT count(*)::int AS n FROM listing_facts WHERE id = $1', [expiredId]));
    expect(all.rows[0].n).toBe(1);
    // Facts-or-silence (unchanged) refuses an expired fact's figures anyway: second line of defence.
    const r = checkFacts('Rent is 95,000', [{ id: expiredId, text: EXPIRED_TEXT, asOf: null, validUntil: new Date(`${EXPIRED_UNTIL}T00:00:00Z`), privacy: 'public' }], [], now);
    expect(r.ok).toBe(false);
    expect(r.factsUsed).toEqual([]);
  });

  it('loadDraftContext reads facts by the client message; no embedder keeps the old read', async () => {
    const { factsSourceFor, loadDraftContext } = await store();
    const ctx = await withTenant(pool, A.accountId, c => loadDraftContext(c, chatId, triggerId, now, { embedder }));
    expect(ctx).not.toBeNull();
    expect(ctx!.trigger.text).toContain('Marina Gate 2');
    expect(ctx!.facts.map(f => f.id)).toEqual([marinaId, palmId]);
    // Dates are parsed back to Date objects for the facts-or-silence check.
    expect(ctx!.facts[0].asOf).toBeInstanceOf(Date);
    expect(ctx!.facts[0].validUntil).toBeNull();
    expect(ctx!.facts.some(f => f.id === expiredId)).toBe(false);

    // Library search not configured: the newest-first read, unchanged.
    const legacy = await withTenant(pool, A.accountId, c => loadDraftContext(c, chatId, triggerId, now, { facts: factsSourceFor(null) }));
    expect(legacy!.facts[0].id).toBe(palmId);
    const plain = await withTenant(pool, A.accountId, c => loadDraftContext(c, chatId, triggerId, now));
    expect(plain!.facts.map(f => f.id)).toEqual(legacy!.facts.map(f => f.id));
  });

  it('the fallback is the newest-first query with the same columns', async () => {
    const { listingFactsSource } = await store();
    const rows = await withTenant(pool, A.accountId, c => listingFactsSource(c, 'anything', 2));
    expect(rows.map(r => r.id)).toEqual([palmId, marinaId]);
    expect(rows[0].id).toBe(palmId);
  });
});


