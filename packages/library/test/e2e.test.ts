// End-to-end proof of the import (plan 10) and library (plan 9) paths, in one file:
//   (a) an export ZIP goes through createExport -> analyzeExport -> stageExport -> confirmImport and
//       every stored row, message and report holds masked text only - no raw phone number or email;
//   (b) a PDF's doc-parser result (delivered through parseDocument with a fake fetch) goes through
//       createDoc -> indexDocument, gives dated facts that searchFacts finds, and expired facts stay out.
// Real Postgres via createTestDb/seedAccount; raw store in memory; localMaskVault for the mask map.
// Contracts: docs/CONTRACTS.md sections 1, 4, 5; docs/sessions/S4-import-library.md.
// Never log message text, phone numbers or keys: assertions compare, they never print.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import {
  memoryRawStore, localMaskVault,
  createExport, analyzeExport, stageExport, listGaps, confirmImport,
} from '../../importer/src/index';
import { fakeEmbedder } from '../src/embed';
import {
  parseDocument, createDoc, getDoc, indexDocument, searchFacts, todayDubai,
} from '../src/index';
import type { ParsedDoc } from '../src/types';

const MASTER_KEY = 'ab'.repeat(32);

// Raw personal data planted in the export. None of it may appear in any stored row, message or
// report: the masker replaces each with a [PHONE_n] / [EMAIL_n] token.
const PHONE_A = '+971 50 123 4567';
const PHONE_B = '050 987 6543';
const EMAIL = 'ahmed.khan@example.com';
const RAW = [PHONE_A, PHONE_B, EMAIL, '971501234567', '971509876543'];

let db: TestDb;
let raw: ReturnType<typeof memoryRawStore>;
let A: { accountId: string; sessionId: string };
const embedder = fakeEmbedder();

const deps = () => ({ pool: db.app, raw, vault: localMaskVault(MASTER_KEY) });

/** YYYY-MM-DD plus n days in UTC (calendar days, never shifted by a time zone). */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------
// Minimal ZIP writer (stored entries, no compression). fflate is the importer's dependency and is
// not visible from packages/library, and the tests add no dependencies: this builds the same
// "Export chat" zip shape (transcript + media entries) with the platform's own CRC32 table.

const strToU8 = (s: string): Uint8Array => new TextEncoder().encode(s);

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipSync(entries: Record<string, Uint8Array>): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(entries)) {
    const nameBytes = strToU8(name);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header signature
    lv.setUint16(4, 20, true);         // version needed
    lv.setUint16(6, 0, true);          // flags
    lv.setUint16(8, 0, true);          // method: stored
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); // central directory signature
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);         // method: stored
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);    // offset of the local header
    central.set(nameBytes, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);   // end of central directory signature
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Insert one chat of session A (ids and titles only). */
async function seedChat(opts: {
  jid: string;
  title: string | null;
  kind?: 'dm' | 'group';
  messages?: { ts: string; fromMe: boolean; type?: string; text?: string; source?: string }[];
}): Promise<string> {
  return withTenant(db.app, A.accountId, async (c: PoolClient) => {
    const chat = await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind, title, privacy)
       VALUES ($1, $2, $3, $4, $5, 'normal') RETURNING id`,
      [A.accountId, A.sessionId, opts.jid, opts.kind ?? 'dm', opts.title],
    );
    const chatId = chat.rows[0].id;
    for (const m of opts.messages ?? []) {
      await c.query(
        `INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, seq, from_me, sent_by_us,
             source, type, text, status, wa_ts)
         VALUES ($1, $2, $3, $4, NULL, $5, false, $6, $7, $8, 'received', $9)`,
        [A.accountId, A.sessionId, chatId, `waid-${Math.random().toString(36).slice(2)}`,
          m.fromMe, m.source ?? 'live', m.type ?? 'text', m.text, new Date(m.ts)],
      );
    }
    return chatId;
  });
}

beforeAll(async () => {
  db = await createTestDb();
  raw = memoryRawStore();
  A = await seedAccount(db, 'E2E');
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe('(a) export zip: createExport -> analyzeExport -> stageExport -> confirmImport', () => {
  it('imports masked rows with no raw phone or email in export_rows, messages or reports', async () => {
    // Android-style transcript with a system line, both phones and an email. No media caption line,
    // so the live twin below matches exactly one row (one live row matches at most one export row).
    const transcript = [
      '05/03/2024, 14:07 - Messages and calls are end-to-end encrypted.',
      `05/03/2024, 14:08 - Ahmed Khan: Hello, is the Marina apartment still available? My number is ${PHONE_A}`,
      `05/03/2024, 14:09 - Sara (Agent): Yes! Price AED 1,250,000. Call ${PHONE_B}`,
      `05/03/2024, 14:10 - Ahmed Khan: Send it to ${EMAIL}`,
      '05/03/2024, 14:11 - Sara (Agent): Viewing tomorrow at 14:30?',
    ].join('\n');
    const zip = zipSync({
      '_chat.txt': strToU8(transcript),
      '00000012-PHOTO-2024-03-05-14-09-30.jpg': new Uint8Array(1234),
    });

    // 1. Upload: keyed by sha256, file name masked, raw bytes held only by the raw store.
    const created = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId,
      fileName: `WhatsApp Chat with ${PHONE_A}.zip`, bytes: zip,
    });
    expect(created.duplicate).toBe(false);

    // 2. Analyze: the decision report names masked senders only.
    const analyzed = await analyzeExport(deps(), {
      accountId: A.accountId, exportId: created.exportId, agentNames: ['Sara (Agent)'],
    });
    expect(analyzed.status).toBe('parsed');
    expect(analyzed.report.format).toBe('android');
    expect(analyzed.report.messages).toBe(5);
    expect(analyzed.group).toBe(false);
    expect(analyzed.guessedMe).toEqual({ meName: 'Sara (Agent)', confident: true });
    expect(analyzed.senders.map((s) => s.name).sort()).toEqual(['Ahmed Khan', 'Sara (Agent)']);
    const reportDump = JSON.stringify(analyzed);
    for (const r of RAW) expect(reportDump).not.toContain(r);
    // The ambiguous DMY/MDY order asks the agent with up to 3 MASKED sample lines (never raw data).
    expect(analyzed.ambiguous).toBe(true);
    expect(analyzed.sampleLines).toHaveLength(3);
    expect(analyzed.sampleLines.every((l) => /^2024-\d{2}-\d{2}T[\d:]+ - .+: /.test(l))).toBe(true);

    // 3. Stage: one live copy already exists (line 2), so exactly 2 gaps remain, the system line is
    //    skipped and the price survives masking.
    const chatId = await seedChat({
      jid: '971501234577@s.whatsapp.net',
      title: 'Ahmed Khan',
      messages: [{
        ts: '2024-03-05T10:08:10Z', fromMe: false, source: 'live',
        text: `Hello, is the Marina apartment still available? My number is ${PHONE_A}`,
      }],
    });
    const staged = await stageExport(deps(), {
      accountId: A.accountId, exportId: created.exportId, chatId, meName: 'Sara (Agent)',
    });
    expect(staged.staged).toBe(5);
    expect(staged.liveDup).toBe(1);
    expect(staged.skipped).toBe(1);
    expect(staged.gap).toBe(3);
    expect(staged.dup).toBe(0);

    const rows = await withTenant(db.app, A.accountId, (c) =>
      c.query<Record<string, unknown>>(
        'SELECT * FROM export_rows WHERE export_id = $1 ORDER BY idx', [created.exportId]));
    expect(rows.rows).toHaveLength(5);
    const rowsDump = rows.rows.map((r) => JSON.stringify(r)).join('\n');
    for (const r of RAW) expect(rowsDump).not.toContain(r);
    expect(rowsDump).toContain('[PHONE_1]');
    expect(rowsDump).toContain('[PHONE_2]');
    expect(rowsDump).toContain('[EMAIL_1]');
    expect(rowsDump).toContain('AED 1,250,000');
    // No sender name contains an unmasked number: senders are the two names as written.
    const senders = rows.rows.filter((r) => r.from_me === false).map((r) => String(r.sender_name));
    expect(senders.length).toBeGreaterThan(0);
    for (const s of senders) expect(s).toMatch(/^[A-Za-z ]+$/);

    // The stored report (the row analyzeExport persisted) carries counts and masked names only.
    const stored = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ report: unknown; file_name: string; me_name: string | null; date_order: string | null }>(
        'SELECT report, file_name, me_name, date_order FROM exports WHERE id = $1', [created.exportId]));
    const storedDump = JSON.stringify(stored.rows[0]);
    for (const r of RAW) expect(storedDump).not.toContain(r);
    // Plan 10: the report STORED in the database never carries message text.
    expect(storedDump).not.toContain('Marina apartment');
    expect(storedDump).not.toContain('AED 1,250,000');
    expect(stored.rows[0].file_name).toContain('[PHONE_1]');
    expect(stored.rows[0].me_name).toBe('Sara (Agent)');
    expect(stored.rows[0].date_order).toBe('DMY');

    // 4. Gaps are shown to the agent with masked text.
    const gaps = await listGaps(deps(), { accountId: A.accountId, exportId: created.exportId });
    expect(gaps.gaps).toHaveLength(3);
    const gapsDump = JSON.stringify(gaps.gaps);
    for (const r of RAW) expect(gapsDump).not.toContain(r);

    // 5. Confirm: the 3 gaps become export-source messages with MASKED text; the raw file is gone.
    const confirmed = await confirmImport(deps(), {
      accountId: A.accountId, exportId: created.exportId, acceptRowIds: 'all',
    });
    expect(confirmed).toEqual({ imported: 3, rejected: 0, rawDeleted: true });
    expect(await raw.get(`exports/${A.accountId}/${created.exportId}`)).toBeNull();

    const msgs = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ text: string | null; source: string; wa_message_id: string | null; seq: number | null }>(
        "SELECT text, source, wa_message_id, seq FROM messages WHERE chat_id = $1 AND source = 'export' ORDER BY wa_ts",
        [chatId]));
    expect(msgs.rows).toHaveLength(3);
    expect(msgs.rows.every((m) => m.wa_message_id === null && m.seq === null)).toBe(true);
    const msgsDump = msgs.rows.map((m) => m.text ?? '').join('\n');
    for (const r of RAW) expect(msgsDump).not.toContain(r);
    expect(msgsDump).toContain('[PHONE_2]');
    expect(msgsDump).toContain('[EMAIL_1]');

    // Every stored row, message and report of the import, merged: not one raw phone or email.
    // (The live twin seeded above legitimately holds the raw text the agent already typed; the
    // masked side only ever comes from the export.)
    const importedDump = [rowsDump, storedDump, gapsDump, msgsDump].join('\n');
    for (const r of RAW) expect(importedDump).not.toContain(r);

    // Nothing was queued for sending (no outbox row at all) and the export is finished.
    const outbox = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM outbox'));
    expect(outbox.rows[0].n).toBe(0);
    const done = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ status: string }>('SELECT status FROM exports WHERE id = $1', [created.exportId]));
    expect(done.rows[0].status).toBe('imported');
  }, 120_000);
});

describe('(b) PDF: parseDocument -> createDoc -> indexDocument -> searchFacts', () => {
  // A fixture shaped exactly like the apps/doc-parser response (text, tables, pages, title).
  const PARSED: ParsedDoc = {
    text: [
      'Marina Gate II price list',
      '',
      'Price: AED 1,250,000',
      'Size: 1,180 sqft',
      'Bedrooms: 2',
      'Location: Dubai Marina',
      'Price valid until 01/12/2026',
    ].join('\n'),
    tables: [{ headers: ['Unit', 'Price'], rows: [['1204', '1,250,000']], page: 2 }],
    pages: 3,
    title: 'Marina Gate 2 price list',
  };

  const fakeFetch = (body: unknown) =>
    (async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

  it('parses a PDF via the doc-parser (fake fetch), indexes it and finds dated facts; expired facts stay out', async () => {
    // 1. Upload date is long past, so the detector's 30-day price expiry is already over.
    const asOf = addDays(todayDubai(), -90);
    const parsed = await parseDocument(new Uint8Array([0x25, 0x50, 0x44, 0x46]), 'marina-gate-2.pdf', {
      fetch: fakeFetch(PARSED),
      token: 'internal-secret',
    });
    // The fixture survives the client's validation unchanged (shape = doc-parser response).
    expect(parsed).toEqual(PARSED);

    const created = await createDoc(db.app, A.accountId, {
      title: 'Marina Gate 2 price list', fileName: 'marina-gate-2.pdf', mime: 'application/pdf', asOf,
    });
    expect(created.duplicate).toBe(false);

    const indexed = await indexDocument(db.app, A.accountId, created.docId, parsed, embedder);
    expect(indexed.facts).toBeGreaterThan(0);
    expect(indexed.chunks).toBeGreaterThan(0);

    const doc = await getDoc(db.app, A.accountId, created.docId);
    expect(doc).toMatchObject({ status: 'indexed', asOf, pages: 3 });

    // Facts are dated: as_of is the given upload date (the title has no date, so opts.asOf wins).
    const facts = await searchFacts(db.app, A.accountId, 'AED 1,250,000', embedder, { today: asOf });
    const price = facts.find((h) => h.kind === 'fact' && h.field === 'price');
    expect(price).toBeDefined();
    expect(price!.asOf).toBe(asOf);
    expect(price!.valueNum).toBe(1_250_000);
    expect(price!.unit).toBe('AED');
    expect(price!.listing).toBe('Marina Gate 2 price list');
    for (const h of facts) {
      expect(h.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(h.validUntil === null || /^\d{4}-\d{2}-\d{2}$/.test(h.validUntil)).toBe(true);
    }

    // A doc without an expiry in its text: the price fact expires 30 days after as_of.
    const plain = await createDoc(db.app, A.accountId, {
      title: 'Marina Gate 2 (no expiry)', asOf,
    });
    const plainParsed: ParsedDoc = {
      text: 'Price: AED 1,250,000\nSize: 1,180 sqft', tables: [], pages: 1, title: null,
    };
    await indexDocument(db.app, A.accountId, plain.docId, plainParsed, embedder);
    const live = await searchFacts(db.app, A.accountId, 'AED 1,250,000', embedder, {
      today: addDays(asOf, 10), listing: 'Marina Gate 2 (no expiry)',
    });
    const livePrice = live.find((h) => h.field === 'price');
    expect(livePrice?.asOf).toBe(asOf);
    expect(livePrice?.validUntil).toBe(addDays(asOf, 30));

    // Still valid after the price's 30 days: the size fact has no expiry, so it is still found.
    const size = await searchFacts(db.app, A.accountId, '1,180 sqft', embedder, {
      today: addDays(asOf, 60), listing: 'Marina Gate 2 (no expiry)',
    });
    const sizeHit = size.find((h) => h.field === 'size');
    expect(sizeHit?.valueNum).toBe(1180);
    expect(sizeHit?.validUntil).toBeNull();

    // Expired facts are excluded by default: at 60 days the price of the no-expiry doc is gone ...
    const later = await searchFacts(db.app, A.accountId, 'AED 1,250,000', embedder, {
      today: addDays(asOf, 60), listing: 'Marina Gate 2 (no expiry)',
    });
    expect(later.filter((h) => h.field === 'price')).toHaveLength(0);
    // ... and only come back when the caller asks for expired rows.
    const withExpired = await searchFacts(db.app, A.accountId, 'AED 1,250,000', embedder, {
      today: addDays(asOf, 60), listing: 'Marina Gate 2 (no expiry)', includeExpired: true,
    });
    const old = withExpired.find((h) => h.field === 'price');
    expect(old?.validUntil).toBe(addDays(asOf, 30));
    expect((old?.validUntil ?? '9999-12-31') < addDays(asOf, 60)).toBe(true);
  }, 120_000);
});
