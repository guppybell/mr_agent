// The `export-import` queue consumer (BACKEND-REMAINING wave 2 job 2.1). The API creates the
// `exports` row at upload and enqueues { accountId, exportId } (apps/api/src/routes/misc.ts,
// contract QUEUES.exportImport, jobId export-<exportId>); this consumer runs the S4 importer
// pipeline on it (packages/importer/src/pipeline.ts, docs/sessions/S4-import-library.md item 2).
//
// What one job does (pipeline steps 3-6):
//   1. load the exports row inside withTenant (RLS; ids only);
//   2. read the raw file from the injected RawStore (the S3 raw store in production);
//   3. pick the chat (stored choice of the agent, else auto-pick when the ranked candidate's
//      score is high enough) and "me" (stored me_name, else the confident guess);
//   4. stageExport: masked rows, Dubai->UTC times, UNMASKED fingerprints, dedupe against the
//      live chat, mask map sealed into export_mask_maps.
//
// Not done here: the agent's confirm (confirmImport runs when the agent accepts the gaps in the
// UI - plan 10 step 7; a queued import must never accept or reject rows on the agent's behalf).
//
// Privacy (CONTRACTS rule 7, plan 10): every query runs inside withTenant; nothing unmasked is
// ever stored; nothing is logged at all - the result and errors carry ids, counts and masked
// tokens only. Never logs message text, phone numbers or secrets.
//
// Deps are injected (pool, raw store, vault, agent names) so tests use fakes (createTestDb +
// memoryRawStore + localMaskVault); production wires s3RawStore + the real vault in main.ts,
// which another job owns - do NOT register this consumer there from here.
import type { Pool, PoolClient } from 'pg';
import { parseExport, type ExportMessage, type ParseReport } from '@mr-agent/core';
import { withTenant } from '@mr-agent/db';
import type { ExportJob } from '@mr-agent/shared';
// @mr-agent/importer is not a declared dependency of apps/workers (contract: this consumer is the
// only importer integration here), so the S4 pipeline comes in by relative path - the same pattern
// packages/library/test/e2e.test.ts uses for the same pipeline.
import type { Masker as MaskerType, MaskVault, RawStore } from '../../../../packages/importer/src/index';
import {
  Masker,
  ExportFileError,
  chatNameFromFileName,
  maskMapAad,
  senderStats,
  guessMe,
  isGroupExport,
  rankChats,
  readExportFile,
  stageExport,
} from '../../../../packages/importer/src/index';

/** Minimum match score a candidate chat needs to be picked without the agent (auto-pick). */
const AUTO_PICK_SCORE = 0.7;

export interface ExportImportDeps {
  pool: Pool;
  /** Raw file store: s3RawStore() in production, memoryRawStore() in tests. */
  raw: RawStore;
  /** Seals the reversible mask map into export_mask_maps (plan 10 step 6). */
  vault: MaskVault;
  /** Agent display names for guessMe (the account membership name; names only, never logged). */
  agentNames: string[];
}

export interface ExportImportResult {
  exportId: string;
  chatId: string | null;
  sessionId: string;
  /** How the chat was chosen: the agent's stored pick, the ranked auto-pick, or nothing (pending). */
  chatPickedBy: 'stored' | 'auto' | 'none';
  meName: string | null; // masked token or a sender name as it appears in the report
  meGuessed: boolean;
  staged: number;
  liveDup: number;
  dup: number;
  gap: number;
  skipped: number;
  status: 'staged' | 'pending_pick';
}

/** The exports row the consumer needs (ids, states and the already-masked file name only). */
interface ExportRow {
  session_id: string;
  chat_id: string | null;
  status: string;
  file_name: string;
  date_order: string | null;
  me_name: string | null;
  raw_key: string | null;
}

/** Anything wrong with the job or its export that a retry cannot fix. */
export class ExportImportError extends Error {
  readonly code:
    | 'invalid_job_data'
    | 'export_not_found'
    | 'raw_missing'
    | 'bad_export'
    | 'no_session';

  constructor(code: ExportImportError['code'], message: string) {
    super(message);
    this.name = 'ExportImportError';
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs one export-import job (queue `export-import`, contract in packages/shared/src/queues.ts).
 * Idempotent: stageExport upserts per (export_id, idx) and never overwrites rows the agent has
 * already confirmed, so BullMQ retries (JOB_DEFAULTS: 5 attempts) and duplicate deliveries with
 * the same deterministic jobId change nothing.
 */
export async function handleExportImport(
  job: ExportJob,
  deps: ExportImportDeps,
): Promise<ExportImportResult> {
  // Job data from Redis is untrusted (same rule as parseDraftJob in apps/workers/src/queues.ts).
  if (!UUID.test(job.accountId) || !UUID.test(job.exportId)) {
    throw new ExportImportError('invalid_job_data', 'invalid_job_data: export-import');
  }

  return withTenant(deps.pool, job.accountId, async (db) => {
    // 1. The exports row (created by the API at upload time, 0.9).
    const exp = await db.query<ExportRow>(
      `SELECT session_id, chat_id, status, file_name, date_order, me_name, raw_key
         FROM exports WHERE id = $1`,
      [job.exportId],
    );
    if (exp.rowCount === 0) throw new ExportImportError('export_not_found', 'export not found');
    const row = exp.rows[0];
    // An already staged/imported export is never re-parsed: staged rows are idempotent anyway,
    // but skipping keeps a retry from touching rows the agent is looking at.
    if (row.status === 'staged' || row.status === 'imported') {
      const counts = await stagedCounts(db, job.exportId);
      return {
        exportId: job.exportId, chatId: row.chat_id, sessionId: row.session_id,
        chatPickedBy: row.chat_id === null ? 'none' : 'stored',
        meName: row.me_name, meGuessed: false,
        ...counts, status: row.status === 'imported' ? 'staged' : 'staged',
      };
    }
    if (row.raw_key === null) throw new ExportImportError('raw_missing', 'raw file missing');

    // 2. The raw upload from the S3 raw store (key = exports/<accountId>/<exportId>, ids only).
    const bytes = await deps.raw.get(row.raw_key);
    if (bytes === null) throw new ExportImportError('raw_missing', 'raw file missing');
    const parsed = parseStored(bytes, row.file_name, row.date_order);

    // 3. Which chat and which sender is "me" - the agent's stored pick first, else the pipeline's
    //    ranked guess (plan 10 steps 3-4). The agent can always change both in the UI later.
    const chats = await db.query<{ id: string; title: string | null; kind: 'dm' | 'group' }>(
      'SELECT id, title, kind FROM chats WHERE session_id = $1',
      [row.session_id],
    );
    if (chats.rowCount === 0) throw new ExportImportError('no_session', 'no chats for this session');

    const masker = new Masker();
    const stats = senderStats(parsed.messages);
    // Sender names are masked in senderStats order first, so the tokens here match the tokens a
    // later stageExport produces with its own Masker (same deterministic order).
    const senders = stats.map((s) => ({ ...s, name: masker.mask(s.name) }));

    let chatPickedBy: ExportImportResult['chatPickedBy'] = 'none';
    let chatId: string | null = row.chat_id;
    if (chatId !== null) {
      chatPickedBy = 'stored';
    } else {
      const chatName = chatNameFromFileName(row.file_name);
      const group = isGroupExport(parsed.messages);
      const candidates = chats.rows.map((c) => ({
        chatId: c.id,
        title: c.title === null ? null : masker.mask(c.title),
        kind: c.kind,
      }));
      const ranked = rankChats(chatName, candidates, { group });
      if (ranked.length > 0 && ranked[0].score >= AUTO_PICK_SCORE) {
        chatId = ranked[0].chatId;
        chatPickedBy = 'auto';
      }
    }

    // "Me": the stored me_name (confirmed by the agent or a previous run), else the confident
    // guessMe over the agent's names. Both a raw name and its masked token match in stageExport.
    let meName = row.me_name;
    let meGuessed = false;
    if (meName === null) {
      const guessed = guessMe(stats, deps.agentNames);
      if (guessed.meName !== null && guessed.confident) {
        meName = masker.mask(guessed.meName);
        meGuessed = true;
      }
    }

    // No chat we are allowed to pick: park the export as 'parsed' for the agent's picker screen.
    // The mask map is still sealed now, so the picker can show masked titles (plan 10 step 6).
    if (chatId === null || meName === null) {
      await sealMaskMap(db, deps, job.accountId, job.exportId, masker);
      await db.query(
        `UPDATE exports SET status = 'parsed', date_order = $1, report = report || $2::jsonb WHERE id = $3`,
        [parsed.report.dateOrder, JSON.stringify(pendingReport(parsed.report, masker)), job.exportId],
      );
      return {
        exportId: job.exportId, chatId, sessionId: row.session_id, chatPickedBy: chatId === null ? 'none' : chatPickedBy,
        meName, meGuessed, staged: 0, liveDup: 0, dup: 0, gap: 0, skipped: 0, status: 'pending_pick',
      };
    }

    // 4. Stage: masked rows, fingerprints from UNMASKED text, dedupe, sealed mask map.
    // Only DMY/MDY are passed on: a stored YMD is already proven and needs no override.
    const order = row.date_order === 'DMY' || row.date_order === 'MDY' ? row.date_order : undefined;
    const staged = await stageExport(deps, {
      accountId: job.accountId,
      exportId: job.exportId,
      chatId,
      meName,
      ...(order ? { dateOrder: order } : {}),
    });

    // Persist the chat + me choice (masked name, like stageExport stores it) so the UI shows the
    // same pick on retry. stageExport itself does not write chat_id/me_name until now.
    await db.query('UPDATE exports SET chat_id = $1, me_name = $2 WHERE id = $3', [
      chatId, masker.mask(meName), job.exportId,
    ]);

    return {
      exportId: job.exportId,
      chatId,
      sessionId: row.session_id,
      chatPickedBy,
      meName: masker.mask(meName),
      meGuessed,
      staged: staged.staged,
      liveDup: staged.liveDup,
      dup: staged.dup,
      gap: staged.gap,
      skipped: staged.skipped,
      status: 'staged',
    };
  });
}

/** Parses the stored bytes (.txt or .zip; only the transcript is inflated, media never extracted). */
function parseStored(
  bytes: Uint8Array,
  fileName: string,
  dateOrder: string | null,
): { messages: ExportMessage[]; report: ParseReport } {
  try {
    const { transcript } = readExportFile(bytes, fileName);
    return parseExport(
      transcript,
      dateOrder === 'DMY' || dateOrder === 'MDY' ? { dateOrder } : undefined,
    );
  } catch (err) {
    if (err instanceof ExportFileError) throw new ExportImportError('bad_export', `unreadable export: ${err.code}`);
    // A parser message can quote the input (a bad line, a date): mask it, so the error can never
    // carry a raw phone number or email (same rule as pipeline.parseTranscript).
    const detail = new Masker().mask((err as Error).message).slice(0, 80);
    throw new ExportImportError('bad_export', `parse failed: ${detail}`);
  }
}

/** Counts of the already-staged rows, for the short-circuit path of an idempotent retry. */
async function stagedCounts(
  db: PoolClient,
  exportId: string,
): Promise<{ staged: number; liveDup: number; dup: number; gap: number; skipped: number }> {
  const r = await db.query<{ status: string; n: string }>(
    'SELECT status, count(*)::text n FROM export_rows WHERE export_id = $1 GROUP BY status',
    [exportId],
  );
  const get = (s: string) => Number(r.rows.find((x) => x.status === s)?.n ?? 0);
  return {
    staged: r.rows.reduce((a, x) => a + Number(x.n), 0),
    liveDup: get('live_dup'),
    dup: get('dup'),
    gap: get('gap'),
    skipped: get('skipped'),
  };
}

/** Seals the reversible token map for this export (plan 10 step 6), bound to account + export. */
async function sealMaskMap(
  db: PoolClient,
  deps: ExportImportDeps,
  accountId: string,
  exportId: string,
  masker: MaskerType,
): Promise<void> {
  const sealed = deps.vault.seal(Buffer.from(JSON.stringify(masker.map()), 'utf8'), maskMapAad(accountId, exportId));
  await db.query(
    `INSERT INTO export_mask_maps (export_id, account_id, key_version, ciphertext)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (export_id) DO UPDATE SET key_version = EXCLUDED.key_version, ciphertext = EXCLUDED.ciphertext`,
    [exportId, accountId, deps.vault.keyVersion, sealed],
  );
}

/** Stored report while waiting for the agent's pick: counts and ids only, never message text. */
function pendingReport(report: ParseReport, masker: MaskerType): Record<string, unknown> {
  return {
    parse: report,
    maskCounts: masker.counts(),
  };
}

