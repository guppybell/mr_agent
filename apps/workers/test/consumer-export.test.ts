import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import type { ExportJob } from '@mr-agent/shared';
import { withTenant } from '../../../packages/db/src/tenant';
import { createTestDb, seedAccount } from '../../../packages/db/test/helpers';
import type { TestDb } from '../../../packages/db/test/helpers';
import { memoryRawStore, localMaskVault } from '../../../packages/importer/src/index';
import { handleExportImport, ExportImportError } from '../src/consumers/export-import';

// Tests for the export-import consumer (wave 2 job 2.1) against real Postgres (createTestDb) with
// fakes for everything else: memoryRawStore for the S3 raw store, localMaskVault for the mask map.
// The synthetic export is an Android-style .txt with a phone number, an email and a date that
// proves DMY. Ids, counts and masked tokens only - nothing here prints message text or numbers.
// Every test seeds its own account: the auto-pick ranks ALL chats of the session, so tests must
// not share one.
const MASTER_KEY = 'ab'.repeat(32);

let db: TestDb;
let raw: ReturnType<typeof memoryRawStore>;

beforeAll(async () => {
  db = await createTestDb();
  raw = memoryRawStore();
}, 60_000);
afterAll(async () => {
  await db?.drop();
});

/** One fresh account + session per test, so no chat leaks into another test's auto-pick. */
async function freshAccount(name = 'Sara (Agent)'): Promise<{ accountId: string; sessionId: string }> {
  return seedAccount(db, name);
}

// Fresh fakes per call: a test never sees another test's vault (per-export mask maps are
// independent anyway); the raw store is shared on purpose - it stands in for S3.
const deps = (A: { accountId: string }, agentNames = ['Sara (Agent)']) => ({
  pool: db.app,
  raw,
  vault: localMaskVault(MASTER_KEY),
  agentNames,
});

// A small synthetic export: encryption system line, a customer line with a phone number, an agent
// reply with a price, and a customer line with an email. "Sara (Agent)" is the agent's own name.
const TXT_LINES = [
  '05/03/2024, 14:07 - Messages and calls are end-to-end encrypted.',
  '05/03/2024, 14:08 - Ahmed Khan: Hello, is the Marina apartment still available?',
  '05/03/2024, 14:09 - Sara (Agent): Yes! Price AED 1,250,000. Call me on +971 50 123 4567',
  '05/03/2024, 14:10 - Ahmed Khan: Sent details to ahmed.khan@example.com',
];
const EXPORT_TXT = TXT_LINES.join('\n');

/** UTF-8 bytes of a transcript (the exporter uploads .txt exports; zips are only an S4 test concern). */
const txtBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Inserts a chat (and optional live twin messages) as the pipeline tests do. */
async function seedChat(opts: {
  accountId: string;
  sessionId: string;
  jid: string;
  kind?: 'dm' | 'group';
  title?: string | null;
  privacy?: 'normal' | 'private' | 'ai_off';
  messages?: { ts: string; fromMe: boolean; text?: string | null }[];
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
         VALUES ($1, $2, $3, $4, $5, $6, false, 'live', 'text', $7, 'received', $8)`,
        [
          opts.accountId, opts.sessionId, chatId,
          `waid-${Math.random().toString(36).slice(2)}`, null, m.fromMe, m.text ?? null, new Date(m.ts),
        ],
      );
    }
    return chatId;
  });
}

/** Creates the exports row exactly as the API does at upload time (0.9): file name, sha, raw key. */
async function createExportsRow(opts: {
  accountId: string;
  sessionId: string;
  fileName: string;
  bytes: Uint8Array;
}): Promise<string> {
  return withTenant(db.app, opts.accountId, async (c: PoolClient) => {
    const r = await c.query<{ id: string }>(
      `INSERT INTO exports (account_id, session_id, file_name, file_sha256, status)
       VALUES ($1, $2, $3, $4, 'uploaded') RETURNING id`,
      [opts.accountId, opts.sessionId, opts.fileName, opts.bytes.reduce((a, b) => a + b, 0).toString(16)],
    );
    const exportId = r.rows[0].id;
    await c.query('UPDATE exports SET raw_key = $1 WHERE id = $2', [`exports/${opts.accountId}/${exportId}`, exportId]);
    return exportId;
  });
}

const job = (A: { accountId: string }, exportId: string): ExportJob => ({ accountId: A.accountId, exportId });

describe('handleExportImport', () => {
  it('loads the exports row, reads the raw file and stages masked rows through the importer pipeline', async () => {
    const A = await freshAccount();
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971500000001@s.whatsapp.net', title: 'Ahmed Khan',
    });
    const bytes = txtBytes(EXPORT_TXT);
    const exportId = await createExportsRow({
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    await raw.put(`exports/${A.accountId}/${exportId}`, bytes);

    const res = await handleExportImport(job(A, exportId), deps(A));

    // The chat matched the file name, "me" was guessed from the account name.
    expect(res.status).toBe('staged');
    expect(res.chatId).toBe(chat);
    expect(res.chatPickedBy).toBe('auto');
    expect(res.meGuessed).toBe(true);
    expect(res.staged).toBe(4);
    expect(res.skipped).toBe(1);
    expect(res.gap).toBe(3);
    expect(res.liveDup).toBe(0);
    expect(res.dup).toBe(0);

    // The exports row now points at the chat and holds me_name + status 'staged'. Sender names are
    // personal data but not masker tokens (no phone/email in them), so me_name is the name itself,
    // exactly as the pipeline's stageExport stores it.
    const row = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ chat_id: string | null; status: string; me_name: string | null }>(
        'SELECT chat_id, status, me_name FROM exports WHERE id = $1', [exportId]));
    expect(row.rows[0].chat_id).toBe(chat);
    expect(row.rows[0].status).toBe('staged');
    expect(row.rows[0].me_name).toBe('Sara (Agent)');

    // Staged rows are masked; a raw phone number or email must not appear anywhere.
    const rows = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ idx: number; status: string; text_masked: string; kind: string }>(
        'SELECT idx, status, text_masked, kind FROM export_rows WHERE export_id = $1 ORDER BY idx', [exportId]));
    expect(rows.rows.map((x) => x.status)).toEqual(['skipped', 'gap', 'gap', 'gap']);
    expect(rows.rows[2].text_masked).toContain('[PHONE_1]');
    expect(rows.rows[2].text_masked).toContain('AED 1,250,000'); // prices survive masking
    expect(rows.rows[3].text_masked).toContain('[EMAIL_1]');
    const allText = rows.rows.map((x) => x.text_masked).join('|');
    expect(allText).not.toContain('+971 50 123 4567');
    expect(allText).not.toContain('ahmed.khan@example.com');

    // The mask map was sealed and is bound to this export.
    const map = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM export_mask_maps WHERE export_id = $1', [exportId]));
    expect(map.rows[0].n).toBe(1);
  });

  it('is idempotent: a second run for the same export changes nothing', async () => {
    const A = await freshAccount();
    await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971500000011@s.whatsapp.net', title: 'Ahmed Khan',
    });
    const bytes = txtBytes(EXPORT_TXT + '\nsalt-1'); // distinct bytes: exports dedupe by sha256
    const exportId = await createExportsRow({
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    await raw.put(`exports/${A.accountId}/${exportId}`, bytes);
    const d = deps(A);

    const first = await handleExportImport(job(A, exportId), d);
    expect(first.status).toBe('staged');
    const second = await handleExportImport(job(A, exportId), d);

    expect(second.staged).toBe(first.staged);
    expect(second.chatId).toBe(first.chatId);
    const rows = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int n FROM export_rows WHERE export_id = $1', [exportId]));
    expect(rows.rows[0].n).toBe(first.staged); // no duplicate rows
  });

  it('marks live twins live_dup and stages only the real gaps', async () => {
    const A = await freshAccount();
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971500000002@s.whatsapp.net', title: 'Ahmed Khan',
      messages: [
        { ts: '2024-03-05T10:07:45Z', fromMe: false, text: 'Hello, is the Marina apartment still available?' },
      ],
    });
    const bytes = txtBytes(EXPORT_TXT + '\nsalt-2');
    const exportId = await createExportsRow({
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    await raw.put(`exports/${A.accountId}/${exportId}`, bytes);

    const res = await handleExportImport(job(A, exportId), deps(A));

    expect(res.status).toBe('staged');
    expect(res.chatId).toBe(chat);
    expect(res.liveDup).toBe(1);
    expect(res.gap).toBe(2);
    const statuses = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ status: string }>(
        'SELECT status FROM export_rows WHERE export_id = $1 ORDER BY idx', [exportId]));
    expect(statuses.rows.map((x) => x.status)).toEqual(['skipped', 'live_dup', 'gap', 'gap']);
  });

  it("falls back to the agent's stored me_name and chat pick before guessing", async () => {
    const A = await freshAccount();
    const chat = await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971500000003@s.whatsapp.net', title: 'Something Else Entirely',
    });
    const bytes = txtBytes(EXPORT_TXT + '\nsalt-3');
    const exportId = await createExportsRow({
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    await raw.put(`exports/${A.accountId}/${exportId}`, bytes);
    await withTenant(db.app, A.accountId, (c) =>
      c.query("UPDATE exports SET me_name = 'Sara (Agent)', chat_id = $1 WHERE id = $2", [chat, exportId]));

    // A wrong agent name cannot be guessed, so the stored pick must carry it.
    const res = await handleExportImport(job(A, exportId), deps(A, ['Nobody']));

    expect(res.status).toBe('staged');
    expect(res.chatId).toBe(chat);
    expect(res.chatPickedBy).toBe('stored');
    expect(res.meGuessed).toBe(false);
    expect(res.staged).toBe(4);
  });

  it('parks the export as parsed with a sealed mask map when no chat matches well enough', async () => {
    const A = await freshAccount();
    await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971500000004@s.whatsapp.net', title: 'Unrelated Title',
    });
    const bytes = txtBytes(EXPORT_TXT + '\nsalt-4');
    const exportId = await createExportsRow({
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    await raw.put(`exports/${A.accountId}/${exportId}`, bytes);

    const res = await handleExportImport(job(A, exportId), deps(A));

    expect(res.status).toBe('pending_pick');
    expect(res.chatId).toBeNull();
    expect(res.chatPickedBy).toBe('none');
    expect(res.meName).not.toBeNull(); // me was guessed; only the chat is missing
    const row = await withTenant(db.app, A.accountId, (c) =>
      c.query<{ status: string; chat_id: string | null }>(
        'SELECT status, chat_id FROM exports WHERE id = $1', [exportId]));
    expect(row.rows[0].status).toBe('parsed');
    expect(row.rows[0].chat_id).toBeNull();
  });

  it('fails with export_not_found for an unknown export and raw_missing without the raw file', async () => {
    const A = await freshAccount();
    const missing = '11111111-2222-4333-8444-555555555555';
    await expect(handleExportImport(job(A, missing), deps(A, [])))
      .rejects.toMatchObject({ code: 'export_not_found' });

    await seedChat({
      accountId: A.accountId, sessionId: A.sessionId, jid: '971500000005@s.whatsapp.net', title: 'Ahmed Khan',
    });
    const bytes = txtBytes(EXPORT_TXT + '\nsalt-5');
    const exportId = await createExportsRow({
      accountId: A.accountId, sessionId: A.sessionId, fileName: 'WhatsApp Chat with Ahmed Khan.txt', bytes,
    });
    // No raw.put: the row exists but the raw file is gone from the store.
    await expect(handleExportImport(job(A, exportId), deps(A)))
      .rejects.toMatchObject({ code: 'raw_missing' });
  });

  it('rejects malformed job data before any query', async () => {
    const A = await freshAccount();
    await expect(handleExportImport({ accountId: 'nope', exportId: 'nope' } as unknown as ExportJob, deps(A)))
      .rejects.toBeInstanceOf(ExportImportError);
  });
});
