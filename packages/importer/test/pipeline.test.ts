// Contract tests for the export-import pipeline (plan 10, all 8 steps).
// Real Postgres via createTestDb/seedAccount; raw store in memory; localMaskVault for the map.
//
// Covering: createExport (sha256 dedupe, ids-only raw key, masked file name), analyzeExport (parse
// report, masked senders, guessed me, group flag, ranked candidates, 3 masked samples when the date
// order is ambiguous), stageExport (masked rows, Dubai -> UTC times, UNMASKED fingerprints,
// skipped/live_dup/dup/gap, sealed mask map, idempotence, session + privacy guards), listGaps,
// confirmImport (masked export-source messages, no inbox_work/outbox, rejected others, idempotence,
// raw deleted), sweepRawFiles (exports_with_raw_due), tenant isolation, re-upload, no raw phone
// number anywhere, and an end-to-end zip import.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import type { PoolClient } from 'pg';
import { createTestDb, seedAccount, type TestDb } from '../../db/test/helpers';
import { withTenant } from '@mr-agent/db';
import {
  memoryRawStore, localMaskVault, maskMapAad,
  createExport, analyzeExport, stageExport, listGaps, confirmImport, sweepRawFiles, PipelineError,
} from '../src/index';

const MASTER_KEY = 'ab'.repeat(32);

let db: TestDb;
let raw: ReturnType<typeof memoryRawStore>;
let A: { accountId: string; sessionId: string };

const deps = () => ({ pool: db.app, raw, vault: localMaskVault(MASTER_KEY) });

// An Android-style transcript with a phone number, an email and prices that must survive masking.
// The salt line is added by uniq() where distinct bytes are needed.
const TXT_LINES = [
  '05/03/2024, 14:07 - Messages and calls are end-to-end encrypted.',
  '05/03/2024, 14:08 - Ahmed Khan: Hello, is the Marina apartment still available?',
  '05/03/2024, 14:09 - Sara (Agent): Yes! Price AED 1,250,000. Call me on +971 50 123 4567',
  '05/03/2024, 14:10 - Ahmed Khan: Sent details to ahmed.khan@example.com',
  '05/03/2024, 14:11 - Sara (Agent): Viewing tomorrow at 14:30?',
];

// Every export in this file needs distinct bytes (createExport dedupes by sha256 within one
// account): a hidden marker line at the end makes each transcript unique without changing any
// message count or sender order the tests assert on.
let salt = 0;
const uniq = (lines: readonly string[]): string => {
  salt++;
  return [...lines, `${salt}==================== marker ${salt}`].join('\n');
};

// Insert a chat + live messages directly (ids only; texts are the live twins of the export lines).
async function seedChat(opts: {
  accountId: string;
  sessionId: string;
  jid: string;
  kind?: 'dm' | 'group';
  title?: string | null;
  privacy?: 'normal' | 'private' | 'ai_off';
  messages?: { ts: string; fromMe: boolean; type?: string; text?: string | null; source?: string }[];
}): Promise<string> {
  return withTenant(db.app, opts.accountId, async (c: PoolClient) => {
    const chat = await c.query<{ id: string }>(
      `INSERT INTO chats (account_id, session_id, jid, kind, title, privacy)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [opts.accountId, opts.sessionId, opts.jid, opts.kind ?? 'dm', opts.title ?? null, opts.privacy ?? 'normal'],
    );
    const chatId = chat.rows[0].id;
    for (const m of opts.messages ?? []) {
      await c.query(
        `INSERT INTO messages (account_id, session_id, chat_id, wa_message_id, seq, from_me, sent_by_us,
             source, type, text, status, wa_ts)
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8, $9, 'received', $10)`,
        [
          opts.accountId, opts.sessionId, chatId, `waid-${Math.random().toString(36).slice(2)}`,
          null, m.fromMe, m.source ?? 'live', m.type ?? 'text', m.text ?? null, new Date(m.ts),
        ],
      );
    }
    return chatId;
  });
}

beforeAll(async () => {
  db = await createTestDb();
  raw = memoryRawStore();
  A = await seedAccount(db, 'A');
}, 60_000);
afterAll(async () => {
  await db?.drop();
});

describe('createExport', () => {
  it('stores the raw file under an ids-only key with a masked file name', async () => {
    const text = uniq(TXT_LINES);
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId,
      fileName: 'WhatsApp Chat with +971 50 123 4567.txt', bytes: strToU8(text),
    });
    expect(r.duplicate).toBe(false);
    const row = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ file_name: string; raw_key: string; status: string }>(
        'SELECT file_name, raw_key, status FROM exports WHERE id = $1', [r.exportId]));
    expect(row.rows[0].file_name).toBe('WhatsApp Chat with [PHONE_1].txt');
    expect(row.rows[0].status).toBe('uploaded');
    // Key: ids only, no file name, no contact name, no phone number.
    expect(row.rows[0].raw_key).toBe(`exports/${A.accountId}/${r.exportId}`);
    const stored = await raw.get(row.rows[0].raw_key!);
    expect(new TextDecoder().decode(stored!)).toBe(text);
  });

  it('re-uploading the same file changes nothing and reports duplicate', async () => {
    const bytes = strToU8(uniq(TXT_LINES));
    const first = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    const again = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    expect(again.exportId).toBe(first.exportId);
    expect(again.duplicate).toBe(true);
    const sha = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ sha: string }>('SELECT file_sha256 sha FROM exports WHERE id = $1', [first.exportId]));
    const rows = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM exports WHERE file_sha256 = $1', [sha.rows[0].sha]));
    expect(rows.rows[0].n).toBe(1);
  });

  it('rejects a session of another account before touching anything', async () => {
    const B = await seedAccount(db, 'B');
    await expect(createExport(deps(), {
      accountId: B.accountId, sessionId: A.sessionId, fileName: 'x.txt', bytes: strToU8(uniq(TXT_LINES)),
    })).rejects.toThrow(/session/);
    await expect(createExport(deps(), {
      accountId: B.accountId, sessionId: A.sessionId, fileName: 'x.txt', bytes: strToU8(uniq(TXT_LINES)),
    })).rejects.toBeInstanceOf(PipelineError);
  });
});

describe('analyzeExport', () => {
  let exportId: string;
  let chatId: string;
  beforeAll(async () => {
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    exportId = r.exportId;
    chatId = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234567@s.whatsapp.net',
      title: 'Ahmed Khan', messages: [],
    });
  });

  it('returns the parse report, masked senders, guessed me, group flag and ranked chats', async () => {
    const rep = await analyzeExport(deps(), {
      accountId: A.accountId, exportId, agentNames: ['Sara (Agent)'],
    });
    expect(rep.status).toBe('parsed');
    expect(rep.report).toMatchObject({ format: 'android', dateOrder: 'DMY' });
    expect(rep.group).toBe(false);
    expect(rep.senders.map((s) => s.name)).toEqual(['Ahmed Khan', 'Sara (Agent)']);
    expect(rep.guessedMe).toEqual({ meName: 'Sara (Agent)', confident: true });
    expect(rep.candidates.map((c) => c.chatId)).toEqual([chatId]);
    // All day/month numbers are <= 12, so the parser had to guess DMY: the agent is asked.
    expect(rep.ambiguous).toBe(true);
    expect(rep.sampleLines.length).toBeGreaterThan(0);
    expect(rep.sampleLines.length).toBeLessThanOrEqual(3);
    expect(rep.sampleLines.every((l) => l.includes('Ahmed Khan') || l.includes('Sara (Agent)'))).toBe(true);
  });

  it('masks a phone-number sender everywhere, and meName as the masked name still matches later', async () => {
    const phoneTxt = [
      '05/03/2024, 14:08 - +971 50 123 4567: Hi there',
      '05/03/2024, 14:09 - Sara (Agent): Hello!',
    ].join('\n');
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId,
      fileName: 'WhatsApp Chat with +971 50 123 4567.txt', bytes: strToU8(phoneTxt),
    });
    const rep = await analyzeExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, agentNames: ['Sara (Agent)'],
    });
    expect(rep.senders.map((s) => s.name)).toEqual(['[PHONE_1]', 'Sara (Agent)']);
    expect(rep.guessedMe.meName).toBe('Sara (Agent)');
    // Staging with the masked name as meName must work.
    const st = await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId,
      meName: rep.guessedMe.meName ?? rep.senders[0].name,
    });
    expect(st.staged).toBe(2);
    const me = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ from_me: boolean }>('SELECT from_me FROM export_rows WHERE export_id = $1 ORDER BY idx', [r.exportId]));
    expect(me.rows.map((x) => x.from_me)).toEqual([false, true]);
  });

  it('shows up to 3 masked sample lines when the date order is ambiguous, none when decided', async () => {
    const amb = [
      '03/04/2024, 09:01 - Sara (Agent): which day is it',
      '03/04/2024, 09:02 - Sara (Agent): tell me the day please',
      '03/04/2024, 09:03 - Sara (Agent): the day matters a lot',
    ].join('\n');
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Zaid.txt', bytes: strToU8(amb),
    });
    const rep = await analyzeExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, agentNames: ['Sara (Agent)'],
    });
    expect(rep.ambiguous).toBe(true);
    expect(rep.sampleLines).toHaveLength(3);
    for (const line of rep.sampleLines) {
      expect(line).not.toMatch(/\+?971|@/); // masked: no raw phone number, no raw email
      expect(line).toContain('Sara (Agent)');
    }
    // A decided order (day > 12) never asks.
    const decided = await analyzeExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, agentNames: ['Sara (Agent)'], dateOrder: 'MDY',
    });
    expect(decided.ambiguous).toBe(false);
    expect(decided.sampleLines).toEqual([]);
  });

  it('stores a report without message text, and never a raw phone number', async () => {
    const stored = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ report: Record<string, unknown> }>('SELECT report FROM exports WHERE id = $1', [exportId]));
    const s = JSON.stringify(stored.rows[0].report);
    expect(s).not.toContain('971 50 123 4567');
    expect(s).not.toContain('ahmed.khan@example.com');
    expect(s).not.toContain('Marina apartment');
    expect(s).toContain('Ahmed Khan');
  });
});

describe('stageExport', () => {
  it('writes masked rows with Dubai->UTC times and fingerprints from UNMASKED text', async () => {
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan 3.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234568@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    const st = await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)',
    });
    expect(st.staged).toBe(5);
    expect(st.skipped).toBe(1); // the encryption system line
    expect(st.gap).toBe(4);
    const rows = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ wa_ts: Date; sender_name: string | null; text_masked: string; from_me: boolean; kind: string; status: string }>(
        'SELECT wa_ts, sender_name, text_masked, from_me, kind, status FROM export_rows WHERE export_id = $1 ORDER BY idx',
        [r.exportId]));
    // Dubai 14:08 -> 10:08 UTC.
    expect(new Date(rows.rows[1].wa_ts).toISOString()).toBe('2024-03-05T10:08:00.000Z');
    expect(rows.rows[1].sender_name).toBe('Ahmed Khan');
    expect(rows.rows[1].text_masked).toBe('Hello, is the Marina apartment still available?');
    expect(rows.rows[2].text_masked).toContain('[PHONE_1]');
    expect(rows.rows[2].text_masked).toContain('AED 1,250,000'); // prices survive
    expect(rows.rows[3].text_masked).toContain('[EMAIL_1]');
    expect(rows.rows[0].kind).toBe('system');
    expect(rows.rows[0].status).toBe('skipped');
    expect(rows.rows[0].sender_name).toBeNull();
  });

  it('marks live twins live_dup (minute +-1, side, text) and each live row matches at most once', async () => {
    const live = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234569@s.whatsapp.net', title: 'Ahmed Khan',
      messages: [
        // Live copy of export line 2, 30 seconds earlier (same minute fingerprint-wise +-1).
        { ts: '2024-03-05T10:07:45Z', fromMe: false, text: 'Hello, is the Marina apartment still available?' },
      ],
    });
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const st = await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: live, meName: 'Sara (Agent)',
    });
    expect(st.liveDup).toBe(1);
    expect(st.gap).toBe(3);
    const statuses = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ idx: number; status: string }>(
        'SELECT idx, status FROM export_rows WHERE export_id = $1 ORDER BY idx', [r.exportId]));
    expect(statuses.rows.map((x) => x.status)).toEqual(['skipped', 'live_dup', 'gap', 'gap', 'gap']);
  });

  it("marks a fingerprint already held by an earlier export of the chat as 'dup'", async () => {
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234570@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    const one = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    await stageExport(deps(), { accountId: A.accountId, exportId: one.exportId, chatId: chat, meName: 'Sara (Agent)' });
    // A second export holding one of the same messages (plus a new one).
    const txt2 = [
      '05/03/2024, 14:09 - Sara (Agent): Yes! Price AED 1,250,000. Call me on +971 50 123 4567',
      '05/03/2024, 14:12 - Ahmed Khan: A completely different new line',
    ].join('\n');
    const two = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan 2.txt', bytes: strToU8(txt2),
    });
    const st = await stageExport(deps(), {
      accountId: A.accountId, exportId: two.exportId, chatId: chat, meName: 'Sara (Agent)',
    });
    expect(st.dup).toBe(1);
    expect(st.gap).toBe(1);
  });

  it('seals the mask map with the vault and the export-bound AAD', async () => {
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234571@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    await stageExport(deps(), { accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)' });
    const map = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ key_version: number; ciphertext: Uint8Array }>(
        'SELECT key_version, ciphertext FROM export_mask_maps WHERE export_id = $1', [r.exportId]));
    expect(map.rows).toHaveLength(1);
    const opened = localMaskVault(MASTER_KEY)
      .open(map.rows[0].ciphertext, maskMapAad(A.accountId, r.exportId), map.rows[0].key_version)
      .toString();
    const parsed = JSON.parse(opened) as Record<string, string>;
    expect(Object.values(parsed)).toContain('+971 50 123 4567');
    expect(Object.keys(parsed)).toContain('[PHONE_1]');
    // Another account's AAD cannot open it.
    const B = await seedAccount(db, 'B2');
    expect(() => localMaskVault(MASTER_KEY).open(map.rows[0].ciphertext, maskMapAad(B.accountId, r.exportId), 1)).toThrow();
  });

  it('re-staging is idempotent and never overwrites confirmed rows', async () => {
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234572@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    await stageExport(deps(), { accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)' });
    const gaps = await listGaps(deps(), { accountId: A.accountId, exportId: r.exportId });
    await confirmImport(deps(), { accountId: A.accountId, exportId: r.exportId, acceptRowIds: [gaps.gaps[0].rowId] });
    const before = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>("SELECT count(*)::int n FROM messages WHERE source = 'export'"));
    // Re-stage after confirmation: counts repeat, imported row untouched.
    const st = await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)',
    });
    expect(st.staged).toBe(5);
    const after = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>("SELECT count(*)::int n FROM messages WHERE source = 'export'"));
    expect(after.rows[0].n).toBe(before.rows[0].n + 0); // no new messages from re-staging
    const importedRow = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ status: string; message_id: string | null }>(
        "SELECT status, message_id FROM export_rows WHERE export_id = $1 AND status = 'imported'", [r.exportId]));
    expect(importedRow.rows[0].status).toBe('imported');
    expect(importedRow.rows[0].message_id).not.toBeNull();
  });

  it('refuses a chat of another session and a private chat', async () => {
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const B = await seedAccount(db, 'B3');
    const foreignChat = await seedChat({ accountId: B.accountId, sessionId: B.sessionId, jid: 'x@s.whatsapp.net' });
    await expect(stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: foreignChat, meName: 'Sara (Agent)',
    })).rejects.toBeInstanceOf(PipelineError);
    const priv = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234573@s.whatsapp.net', privacy: 'private',
    });
    await expect(stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: priv, meName: 'Sara (Agent)',
    })).rejects.toThrow(/privacy/i);
  });

  it('never stores a raw phone number or raw email in export_rows', async () => {
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234574@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    await stageExport(deps(), { accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)' });
    const dump = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ t: string }>("SELECT sender_name || ' ' || coalesce(text_masked,'') || ' ' || coalesce(attachment,'') t FROM export_rows WHERE export_id = $1", [r.exportId]));
    const all = dump.rows.map((x) => x.t).join('\n');
    expect(all).not.toContain('971 50 123 4567');
    expect(all).not.toContain('971501234567');
    expect(all).not.toContain('ahmed.khan@example.com');
    expect(all).toContain('[PHONE_1]');
    expect(all).toContain('[EMAIL_1]');
  });
});

describe('listGaps and confirmImport', () => {
  it('lists gaps, imports accepted ones masked, rejects the others, deletes the raw file', async () => {
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234575@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    await stageExport(deps(), { accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)' });
    const gaps = await listGaps(deps(), { accountId: A.accountId, exportId: r.exportId });
    expect(gaps.chatId).toBe(chat);
    expect(gaps.gaps).toHaveLength(4);
    expect(gaps.gaps[1].textMasked).toContain('[PHONE_1]');

    // Accept only the phone-number line.
    const accept = gaps.gaps[1].rowId;
    const res = await confirmImport(deps(), {
      accountId: A.accountId, exportId: r.exportId, acceptRowIds: [accept],
    });
    expect(res.imported).toBe(1);
    expect(res.rejected).toBe(3);
    expect(res.rawDeleted).toBe(true);
    expect(await raw.get(`exports/${A.accountId}/${r.exportId}`)).toBeNull();

    const msg = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ source: string; seq: number | null; wa_message_id: string | null; text: string | null; type: string }>(
        "SELECT source, seq, wa_message_id, text, type FROM messages WHERE chat_id = $1 AND source = 'export'", [chat]));
    expect(msg.rows).toHaveLength(1);
    expect(msg.rows[0].source).toBe('export');
    expect(msg.rows[0].seq).toBeNull();
    expect(msg.rows[0].wa_message_id).toBeNull();
    expect(msg.rows[0].text).toContain('[PHONE_1]');
    expect(msg.rows[0].text).not.toContain('971 50 123 4567');
    expect(msg.rows[0].type).toBe('text');

    // No pipeline work rows for an import (plan 10: import is backfill, never work).
    const work = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM inbox_work'));
    expect(work.rows[0].n).toBe(0);
    const outbox = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM outbox'));
    expect(outbox.rows[0].n).toBe(0);

    const exp = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ status: string; raw_key: string | null; raw_deleted_at: Date | null }>(
        'SELECT status, raw_key, raw_deleted_at FROM exports WHERE id = $1', [r.exportId]));
    expect(exp.rows[0].status).toBe('imported');
    expect(exp.rows[0].raw_key).toBeNull();
    expect(exp.rows[0].raw_deleted_at).not.toBeNull();

    // The others were rejected and stay rejected; idempotence: a second confirm changes nothing.
    // Ordered by idx: the accepted phone line is at idx 2, the rest were declined.
    const statuses = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ idx: number; status: string }>('SELECT idx, status FROM export_rows WHERE export_id = $1 ORDER BY idx', [r.exportId]));
    expect(statuses.rows.map((x) => x.status)).toEqual(['skipped', 'rejected', 'imported', 'rejected', 'rejected']);
    const again = await confirmImport(deps(), { accountId: A.accountId, exportId: r.exportId, acceptRowIds: 'all' });
    expect(again.imported).toBe(0);
    expect(again.rejected).toBe(0);
    const msgCount = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>("SELECT count(*)::int n FROM messages WHERE chat_id = $1 AND source = 'export'", [chat]));
    expect(msgCount.rows[0].n).toBe(1);
  });

  it('accept all imports every gap, once', async () => {
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234576@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    await stageExport(deps(), { accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)' });
    const res = await confirmImport(deps(), { accountId: A.accountId, exportId: r.exportId, acceptRowIds: 'all' });
    expect(res.imported).toBe(4);
    const msg = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ text: string | null }>("SELECT text FROM messages WHERE chat_id = $1 AND source = 'export' ORDER BY wa_ts", [chat]));
    expect(msg.rows).toHaveLength(4);
    expect(msg.rows.every((m) => (m.text ?? '').includes('971 50 123 4567') === false)).toBe(true);
    const again = await confirmImport(deps(), { accountId: A.accountId, exportId: r.exportId, acceptRowIds: 'all' });
    expect(again.imported).toBe(0);
  });
});

describe('sweepRawFiles', () => {
  it('deletes overdue raw files through exports_with_raw_due and leaves fresh ones', async () => {
    const fresh = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Fresh.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const old = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Old.txt', bytes: strToU8(uniq(['05/03/2024, 14:20 - Ahmed Khan: an old transcript line'])),
    });
    // Make `old` overdue (owner connection: test setup only).
    await db.owner.query(`UPDATE exports SET delete_raw_after = now() - interval '1 hour' WHERE id = $1`, [old.exportId]);

    const swept = await sweepRawFiles(deps(), new Date());
    expect(swept).toBe(1);
    expect(await raw.get(`exports/${A.accountId}/${old.exportId}`)).toBeNull();
    expect(await raw.get(`exports/${A.accountId}/${fresh.exportId}`)).not.toBeNull();

    const row = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ raw_key: string | null; raw_deleted_at: Date | null; status: string }>(
        'SELECT raw_key, raw_deleted_at, status FROM exports WHERE id = $1', [old.exportId]));
    expect(row.rows[0].raw_key).toBeNull();
    expect(row.rows[0].raw_deleted_at).not.toBeNull();
    expect(row.rows[0].status).toBe('uploaded'); // the export itself stays
  });

  it('sweeps other tenants too, but only deletes inside the owning tenant', async () => {
    const B = await seedAccount(db, 'B4');
    const b = await createExport(deps(), {
      accountId: B.accountId, sessionId: B.sessionId, fileName: 'b.txt', bytes: strToU8(uniq(['05/03/2024, 14:21 - Ahmed Khan: B transcript line'])),
    });
    await db.owner.query(`UPDATE exports SET delete_raw_after = now() - interval '1 hour' WHERE id = $1`, [b.exportId]);
    const swept = await sweepRawFiles(deps(), new Date());
    expect(swept).toBe(1);
    expect(await raw.get(`exports/${B.accountId}/${b.exportId}`)).toBeNull();
  });
});

describe('tenant isolation', () => {
  it("another tenant's export id is invisible: analyze/stage/confirm all fail", async () => {
    const B = await seedAccount(db, 'B5');
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const chat = await seedChat({ accountId: B.accountId, sessionId: B.sessionId, jid: 'b@s.whatsapp.net' });
    await expect(analyzeExport(deps(), { accountId: B.accountId, exportId: r.exportId, agentNames: [] })).rejects.toBeInstanceOf(PipelineError);
    await expect(stageExport(deps(), { accountId: B.accountId, exportId: r.exportId, chatId: r.exportId, meName: 'x' })).rejects.toBeInstanceOf(PipelineError);
    await expect(listGaps(deps(), { accountId: B.accountId, exportId: r.exportId })).rejects.toBeInstanceOf(PipelineError);
    await expect(confirmImport(deps(), { accountId: B.accountId, exportId: r.exportId, acceptRowIds: 'all' })).rejects.toBeInstanceOf(PipelineError);
    // A's export_rows are invisible from B even directly.
    const n = await withTenant(db.app, B.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM export_rows WHERE export_id = $1', [r.exportId]));
    expect(n.rows[0].n).toBe(0);
    expect(chat).toBeTruthy();
  });

  it('no raw phone number, email or message text leaks in exports rows of another tenant', async () => {
    const B = await seedAccount(db, 'B6');
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with +971 50 123 4567.txt', bytes: strToU8(uniq(TXT_LINES)),
    });
    const b = await withTenant(db.app, B.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM exports WHERE id = $1', [r.exportId]));
    expect(b.rows[0].n).toBe(0);
  });
});

describe('end-to-end zip import', () => {
  it('imports a real zip with media entries: analyze -> stage -> gaps -> confirm', async () => {
    const zip = zipSync({
      '_chat.txt': strToU8(uniq(TXT_LINES)),
      '00000012-PHOTO-2024-03-05-14-09-30.jpg': new Uint8Array(1234),
    });
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId,
      fileName: 'WhatsApp Chat with Ahmed Khan.zip', bytes: zip,
    });
    expect(r.duplicate).toBe(false);
    const rep = await analyzeExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, agentNames: ['Sara (Agent)'],
    });
    expect(rep.report.format).toBe('android');
    expect(rep.report.messages).toBe(5);

    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234577@s.whatsapp.net', title: 'Ahmed Khan',
      // The live copy already has line 2, so exactly 3 gaps remain.
      messages: [{ ts: '2024-03-05T10:08:10Z', fromMe: false, text: 'Hello, is the Marina apartment still available?' }],
    });
    const st = await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Sara (Agent)',
    });
    expect(st.staged).toBe(5);
    expect(st.liveDup).toBe(1);
    expect(st.gap).toBe(3);

    const mediaRow = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ kind: string; attachment: string | null; text_masked: string }>(
        'SELECT kind, attachment, text_masked FROM export_rows WHERE export_id = $1 AND kind = \'media\'', [r.exportId]));
    // This transcript has no media lines; the zip's photo entry is never imported as a row.
    expect(mediaRow.rows).toHaveLength(0);

    const gaps = await listGaps(deps(), { accountId: A.accountId, exportId: r.exportId });
    expect(gaps.gaps).toHaveLength(3);
    const res = await confirmImport(deps(), { accountId: A.accountId, exportId: r.exportId, acceptRowIds: 'all' });
    expect(res.imported).toBe(3);
    expect(res.rawDeleted).toBe(true);
    const msg = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ text: string | null }>(
        "SELECT text FROM messages WHERE chat_id = $1 AND source = 'export' ORDER BY wa_ts", [chat]));
    expect(msg.rows).toHaveLength(3);
    expect(msg.rows.some((m) => (m.text ?? '').includes('[PHONE_1]'))).toBe(true);
  });
});

describe('privacy: skipped rows and exports metadata', () => {
  // System and deleted lines carry phone numbers and emails too; they are stored for the report,
  // so they must be masked exactly like message text.
  const LINES = [
    '05/03/2024, 14:07 - +971 50 123 4567 added you',
    '05/03/2024, 14:08 - Ahmed Khan: Hello, is the Marina apartment still available?',
    '05/03/2024, 14:09 - Sara (Agent): You deleted this message',
    '05/03/2024, 14:10 - Messages to this chat and calls are now secured. Contact ahmed.khan@example.com or +971 50 987 6543',
  ];

  const RAW = ['971 50 123 4567', '971501234567', '971 50 987 6543', '971509876543', 'ahmed.khan@example.com'];

  it('masks system and deleted lines in every export_rows column', async () => {
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId,
      fileName: 'WhatsApp Chat with +971 50 123 4567.txt', bytes: strToU8(uniq(LINES)),
    });
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234578@s.whatsapp.net', title: 'Ahmed Khan', messages: [],
    });
    const st = await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Ahmed Khan',
    });
    expect(st.skipped).toBe(3);
    expect(st.gap).toBe(1);

    const rows = await withTenant(db.app, A.accountId, (c) =>
      c.query<Record<string, unknown>>(
        'SELECT * FROM export_rows WHERE export_id = $1 ORDER BY idx', [r.exportId]));
    expect(rows.rows).toHaveLength(4);
    const dump = rows.rows.map((x) => JSON.stringify(x)).join('\n');
    for (const raw of RAW) expect(dump).not.toContain(raw);
    expect(dump).toContain('[PHONE_1]');
    expect(dump).toContain('[PHONE_2]');
    expect(dump).toContain('[EMAIL_1]');

    // Only the id/account/export/chat columns may hold digits; every text column is masked.
    const texts = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ kind: string; text_masked: string; sender_name: string | null; attachment: string | null }>(
        'SELECT kind, text_masked, sender_name, attachment FROM export_rows WHERE export_id = $1 ORDER BY idx',
        [r.exportId]));
    expect(texts.rows[0].kind).toBe('system');
    expect(texts.rows[0].text_masked).toBe('[PHONE_1] added you');
    expect(texts.rows[0].sender_name).toBeNull();
    expect(texts.rows[2].kind).toBe('deleted');
    expect(texts.rows[3].text_masked).toContain('Contact [EMAIL_1] or [PHONE_2]');
  });

  it('keeps exports.report, me_name, file_name and error free of raw phone numbers and emails', async () => {
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId,
      fileName: 'WhatsApp Chat with +971 50 123 4567 (ahmed.khan@example.com).txt', bytes: strToU8(uniq(LINES)),
    });
    await analyzeExport(deps(), { accountId: A.accountId, exportId: r.exportId, agentNames: ['Ahmed Khan'] });
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234579@s.whatsapp.net',
      title: 'Ahmed Khan +971 50 987 6543', messages: [],
    });
    await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: 'Ahmed Khan',
    });

    const exp = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ file_name: string; me_name: string | null; report: unknown; error: string | null }>(
        'SELECT file_name, me_name, report, error FROM exports WHERE id = $1', [r.exportId]));
    expect(exp.rows[0].file_name).toContain('[PHONE_1]');
    expect(exp.rows[0].file_name).toContain('[EMAIL_1]');
    expect(exp.rows[0].me_name).toBe('Ahmed Khan');
    const dump = JSON.stringify(exp.rows[0]);
    for (const raw of RAW) expect(dump).not.toContain(raw);
  });

  it('masks a phone-number meName before it is stored, even when the agent confirms it as given', async () => {
    // System-only transcript so the sender list stays empty and any meName is accepted.
    const only = [
      '05/03/2024, 14:07 - +971 50 987 6543 added you',
      '05/03/2024, 14:08 - Messages and calls are end-to-end encrypted.',
    ].join('\n');
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(uniq([only])),
    });
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971501234580@s.whatsapp.net',
      title: 'Ahmed Khan +971 50 987 6543', messages: [],
    });
    await stageExport(deps(), {
      accountId: A.accountId, exportId: r.exportId, chatId: chat, meName: '+971 50 987 6543',
    });
    const exp = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ me_name: string | null }>('SELECT me_name FROM exports WHERE id = $1', [r.exportId]));
    expect(exp.rows[0].me_name).toBe('[PHONE_1]');
    const rows = await withTenant(db.app, A.accountId, (c) =>
      c.query<Record<string, unknown>>('SELECT * FROM export_rows WHERE export_id = $1 ORDER BY idx', [r.exportId]));
    expect(rows.rows[0].text_masked).toBe('[PHONE_1] added you');
    const dump = JSON.stringify(rows.rows);
    for (const raw of RAW) expect(dump).not.toContain(raw);
  });

  it('masks a parse error so it cannot carry a raw phone number or email', async () => {
    const bad = [
      '05/03/2024, 14:07 - Messages and calls are end-to-end encrypted.',
      'not a valid line from +971 50 987 6543 or ahmed.khan@example.com',
    ].join('\n');
    const r = await createExport(deps(), {
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes: strToU8(bad),
    });
    // Whatever the parser does with the line (accept or fail), an error must never leak it raw.
    try {
      const rep = await analyzeExport(deps(), { accountId: A.accountId, exportId: r.exportId, agentNames: [] });
      const stored = await withTenant(db.app, A.accountId, (c) =>
        c.query<{ report: unknown; error: string | null }>('SELECT report, error FROM exports WHERE id = $1', [r.exportId]));
      const dump = `${JSON.stringify(rep)}${JSON.stringify(stored.rows[0])}`;
      expect(dump).not.toContain('971 50 987 6543');
      expect(dump).not.toContain('ahmed.khan@example.com');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain('971 50 987 6543');
      expect(msg).not.toContain('ahmed.khan@example.com');
    }
  });
});
