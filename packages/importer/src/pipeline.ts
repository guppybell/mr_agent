// The DB-backed export-import pipeline (plan 10 steps 1-8; docs/sessions/S4-import-library.md item 2).
//
// Privacy rules, everywhere:
// - Nothing unmasked is ever stored: message text, sender names, chat titles, attachments and the
//   file name are masked with one Masker per export, and the reversible map (token -> original) is
//   sealed with MaskVault + maskMapAad into export_mask_maps (plan 10 step 6).
// - Fingerprints are the only thing computed from UNMASKED text (plan 10 step 5), so an export copy
//   and its live twin match even though masking rewrote their stored text.
// - Reports and errors carry ids, counts and masked tokens only - never message text, never a raw
//   phone number, never a key.
// - Every query runs through withTenant; the single cross-tenant read is the ids-only SQL function
//   exports_with_raw_due (same pattern as accounts_with_due_work in 001).
//
// Idempotence: createExport is keyed by the (account_id, file_sha256) unique constraint - the same
// file changes nothing; stageExport upserts per (export_id, idx) and never overwrites rows the
// agent has already confirmed; confirmImport inserts each accepted gap once and re-runs change
// nothing.
import type { Pool, PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { parseExport, type ExportMessage, type ParseReport } from '@mr-agent/core';
import { withTenant } from '@mr-agent/db';
import type { RawStore } from './raw-store';
import { Masker } from './mask';
import { localToUtc, fingerprintKey, type FingerprintInput } from './fingerprint';
import {
  senderStats, guessMe, isGroupExport, rankChats,
  type SenderStat, type ChatCandidate,
} from './identify';
import { readExportFile, chatNameFromFileName, ExportFileError } from './read-export';
import { maskMapAad, type MaskVault } from './vault';

const DUBAI_OFFSET_MINUTES = 240; // UTC+4, no daylight saving (plan 10 step 2)

export interface PipelineDeps {
  pool: Pool;
  raw: RawStore;
  vault: MaskVault;
}

export interface CreateExportInput {
  accountId: string;
  sessionId: string;
  fileName: string;
  bytes: Uint8Array;
}

export interface CreateExportResult {
  exportId: string;
  duplicate: boolean;
}

// Decision report for the agent (plan 10 steps 3-4). sampleLines exist only in this return value -
// the report STORED IN THE DATABASE never carries message text, not even masked (see publicReport).
export interface AnalyzeReport {
  exportId: string;
  report: ParseReport;
  senders: SenderStat[]; // masked names
  guessedMe: { meName: string | null; confident: boolean }; // masked name
  group: boolean;
  candidates: { chatId: string; score: number }[]; // chats of the export's session, best first
  dateOrder: ParseReport['dateOrder'];
  ambiguous: boolean;
  sampleLines: string[]; // up to 3, masked; only when the day/month order is a guess
  status: 'parsed';
}

export interface StageExportInput {
  accountId: string;
  exportId: string;
  chatId: string;
  meName: string;
  dateOrder?: 'DMY' | 'MDY';
  offsetMinutes?: number;
}

export type RowStatus = 'live_dup' | 'dup' | 'gap' | 'imported' | 'rejected' | 'skipped';

export interface StageResult {
  exportId: string;
  chatId: string;
  staged: number;
  liveDup: number;
  dup: number;
  gap: number;
  skipped: number;
}

export interface GapRow {
  rowId: string;
  idx: number;
  waTs: Date;
  senderMasked: string | null;
  fromMe: boolean;
  kind: 'text' | 'media' | 'system' | 'deleted';
  textMasked: string;
  attachment: string | null;
  fingerprint: string;
}

export interface ListGapsResult {
  exportId: string;
  chatId: string | null;
  status: string;
  gaps: GapRow[];
}

export interface ConfirmImportInput {
  accountId: string;
  exportId: string;
  acceptRowIds: string[] | 'all';
}

export interface ConfirmImportResult {
  imported: number;
  rejected: number;
  rawDeleted: boolean;
}

// Error names ids and states only - never message text or a raw phone number.
export class PipelineError extends Error {
  readonly code:
    | 'export_not_found'
    | 'session_mismatch'
    | 'chat_not_in_session'
    | 'chat_private'
    | 'no_chat'
    | 'bad_me_name'
    | 'bad_export';

  constructor(code: PipelineError['code'], message: string) {
    super(message);
    this.name = 'PipelineError';
    this.code = code;
  }
}

const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

// The raw upload's key carries ids only - never the agent's original file name, which usually
// names the contact ("WhatsApp Chat with +9715xxx.zip").
const rawKeyFor = (accountId: string, exportId: string): string => `exports/${accountId}/${exportId}`;

// Name normalisation for "which side is me", the same rules as identify.guessMe.
function normName(s: string): string {
  return s
    .normalize('NFC')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

// The stored file name keeps its extension for the UI, but its personal data is masked.
function maskFileName(name: string, masker: Masker): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  return masker.mask(stem) + ext;
}

function parseTranscript(
  bytes: Uint8Array,
  fileName: string,
  dateOrder?: 'DMY' | 'MDY',
): { messages: ExportMessage[]; report: ParseReport } {
  try {
    // Step 1 again on read: the stored bytes may be a .txt or a .zip; only the transcript is
    // inflated, media entries are never extracted (read-export.ts).
    const { transcript } = readExportFile(bytes, fileName);
    return parseExport(transcript, dateOrder ? { dateOrder } : undefined);
  } catch (err) {
    if (err instanceof ExportFileError) throw new PipelineError('bad_export', `unreadable export: ${err.code}`);
    // A parser message can quote the input (a bad line, a date): mask it with a fresh Masker, so
    // the error can never carry a raw phone number or email.
    const detail = new Masker().mask((err as Error).message).slice(0, 80);
    throw new PipelineError('bad_export', `parse failed: ${detail}`);
  }
}

// ---------------------------------------------------------------------------
// Steps 1-3 (upload, clean/parse, show report): createExport + analyzeExport
// ---------------------------------------------------------------------------

/**
 * Stores the raw upload under an ids-only key plus the ids-only exports row. The same file uploaded
 * again (same sha256 in the same account) changes nothing and returns duplicate: true. The stored
 * file_name has phone numbers and emails masked.
 */
export async function createExport(deps: PipelineDeps, input: CreateExportInput): Promise<CreateExportResult> {
  const { accountId, sessionId, fileName, bytes } = input;
  const sha = createHash('sha256').update(bytes).digest('hex');
  return withTenant(deps.pool, accountId, async (db) => {
    const session = await db.query('SELECT id FROM wa_sessions WHERE id = $1', [sessionId]);
    if (session.rowCount === 0) throw new PipelineError('session_mismatch', 'session not found for this account');

    const safeName = maskFileName(fileName, new Masker());
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO exports (account_id, session_id, file_name, file_sha256, status)
       VALUES ($1, $2, $3, $4, 'uploaded')
       ON CONFLICT (account_id, file_sha256) DO NOTHING
       RETURNING id`,
      [accountId, sessionId, safeName, sha],
    );
    if (inserted.rowCount === 0) {
      // Re-upload: resolve to the existing export, change nothing.
      const existing = await db.query<{ id: string }>(
        'SELECT id FROM exports WHERE account_id = $1 AND file_sha256 = $2',
        [accountId, sha],
      );
      return { exportId: existing.rows[0].id, duplicate: true };
    }
    const exportId = inserted.rows[0].id;
    const key = rawKeyFor(accountId, exportId);
    await deps.raw.put(key, bytes);
    await db.query('UPDATE exports SET raw_key = $1 WHERE id = $2', [key, exportId]);
    return { exportId, duplicate: false };
  });
}

/**
 * Parses the stored raw file and builds the agent's decision report: parse report, masked sender
 * stats, a guess of which side is "me" (masked), the group flag, candidate chats of this export's
 * session ranked against the file's chat name, and - when the day/month order is a guess - up to 3
 * masked sample lines so the agent can pick DMY vs MDY. Nothing unmasked leaves this function.
 */
export async function analyzeExport(
  deps: PipelineDeps,
  input: { accountId: string; exportId: string; agentNames: string[]; dateOrder?: 'DMY' | 'MDY' },
): Promise<AnalyzeReport> {
  const { accountId, exportId, agentNames } = input;

  // One transaction for the ids-only reads (RLS scopes both to this account).
  const base = await withTenant(deps.pool, accountId, async (db) => {
    const exp = await db.query<{ session_id: string; file_name: string }>(
      'SELECT session_id, file_name FROM exports WHERE id = $1',
      [exportId],
    );
    if (exp.rowCount === 0) throw new PipelineError('export_not_found', 'export not found');
    const chats = await db.query<{ id: string; title: string | null; kind: 'dm' | 'group' }>(
      'SELECT id, title, kind FROM chats WHERE session_id = $1',
      [exp.rows[0].session_id],
    );
    return { exp: exp.rows[0], chats: chats.rows };
  });

  const bytes = await deps.raw.get(rawKeyFor(accountId, exportId));
  if (bytes === null) throw new PipelineError('bad_export', 'raw file missing');
  const parsed = parseTranscript(bytes, base.exp.file_name, input.dateOrder);

  // One fresh Masker. Sender names are masked first, in senderStats order (messages desc, name
  // asc) - the same deterministic order stageExport uses, so a meName the report shows as a masked
  // token still matches at staging time.
  const masker = new Masker();
  const stats = senderStats(parsed.messages);
  const senders = stats.map((s) => ({ ...s, name: masker.mask(s.name) }));

  const guessed = guessMe(stats, agentNames);
  const guessedMe = {
    meName: guessed.meName === null ? null : masker.mask(guessed.meName),
    confident: guessed.confident,
  };
  const group = isGroupExport(parsed.messages);

  // Rank this session's chats against the file's chat name. Both sides are masked with the same
  // masker, so equal values compare equal and raw personal data never appears in the report.
  const chatName = chatNameFromFileName(base.exp.file_name);
  const candidates: ChatCandidate[] = base.chats.map((c) => ({
    chatId: c.id,
    title: c.title === null ? null : masker.mask(c.title),
    kind: c.kind,
  }));
  const ranked = rankChats(chatName, candidates, { group });

  // The parser falls back to DMY when no date proves the order (plan 10 step 3): ask the agent.
  const ambiguous =
    input.dateOrder === undefined && parsed.report.dateOrder !== 'YMD' && isAmbiguousOrder(parsed.messages);
  const sampleLines = ambiguous
    ? parsed.messages
        .filter((m) => m.sender !== null)
        .slice(0, 3)
        .map((m) => `${m.ts} - ${masker.mask(m.sender!)}: ${masker.mask(m.text.split('\n')[0])}`)
    : [];

  const full: AnalyzeReport = {
    exportId,
    report: parsed.report,
    senders,
    guessedMe,
    group,
    candidates: ranked,
    dateOrder: parsed.report.dateOrder,
    ambiguous,
    sampleLines,
    status: 'parsed',
  };

  // Persist the report (no message text in it) and the detected order. A staged or imported export
  // is never demoted back to 'parsed'.
  await withTenant(deps.pool, accountId, async (db) => {
    await db.query(
      `UPDATE exports SET status = 'parsed', date_order = $1, report = $2
       WHERE id = $3 AND status IN ('uploaded', 'parsed')`,
      [full.dateOrder, JSON.stringify(publicReport(full, masker)), exportId],
    );
  });
  return full;
}

// The parser had to guess the day/month order when no header has a day > 12 (or a month > 12,
// which proves the other reading). Year-first (YMD) is never ambiguous.
function isAmbiguousOrder(messages: ExportMessage[]): boolean {
  for (const m of messages) {
    if (Number(m.ts.slice(8, 10)) > 12) return false;
    if (Number(m.ts.slice(5, 7)) > 12) return false;
  }
  return true;
}

// Stored report: parse report, masked senders, counts, ids. Never message text (400_import_library.sql).
function publicReport(full: AnalyzeReport, masker: Masker): Record<string, unknown> {
  return {
    parse: full.report,
    senders: full.senders.map((s) => ({ name: s.name, messages: s.messages })),
    guessedMe: full.guessedMe,
    group: full.group,
    candidates: full.candidates,
    dateOrder: full.dateOrder,
    ambiguous: full.ambiguous,
    maskCounts: masker.counts(),
  };
}

// ---------------------------------------------------------------------------
// Steps 4-6 (pick chat + me, dedupe, mask + seal): stageExport
// ---------------------------------------------------------------------------

// A live message row a staged export row is matched against (ids only, no text kept).
interface LiveRow {
  id: string;
  fromMe: boolean;
  keys: Set<string>; // fingerprint keys of this row and its +-1 minute neighbours
}

/**
 * Parses the export again, masks every row, converts times from the file's zone (Dubai default),
 * computes fingerprints from UNMASKED text, and classifies each row:
 *   'skipped'  system lines and deleted messages (kept for the report, never imported)
 *   'live_dup' the same message already arrived live/history/outbox for this chat - live wins
 *   'dup'      an earlier export of the same chat already holds the fingerprint
 *   'gap'      in the export but missing from our history - shown to the agent, never dropped
 * The reversible mask map is sealed into export_mask_maps (plan 10 step 6). Re-staging is
 * idempotent and never overwrites rows the agent already confirmed (imported/rejected).
 */
export async function stageExport(deps: PipelineDeps, input: StageExportInput): Promise<StageResult> {
  const { accountId, exportId, chatId, meName } = input;

  return withTenant(deps.pool, accountId, async (db) => {
    const exp = await db.query<{ session_id: string; date_order: string | null; file_name: string }>(
      'SELECT session_id, date_order, file_name FROM exports WHERE id = $1',
      [exportId],
    );
    if (exp.rowCount === 0) throw new PipelineError('export_not_found', 'export not found');
    const safeStoredName = exp.rows[0].file_name;

    // The chat must belong to the export's session and must not be under Advanced Chat Privacy
    // (plan 10 step 8: we do not work around WhatsApp's own setting).
    const chat = await db.query<{ session_id: string; privacy: string }>(
      'SELECT session_id, privacy FROM chats WHERE id = $1',
      [chatId],
    );
    if (chat.rowCount === 0) throw new PipelineError('no_chat', 'chat not found');
    if (chat.rows[0].session_id !== exp.rows[0].session_id) {
      throw new PipelineError('chat_not_in_session', 'chat does not belong to the export session');
    }
    if (chat.rows[0].privacy === 'private') {
      throw new PipelineError('chat_private', 'chat has Advanced Chat Privacy on');
    }

    const bytes = await deps.raw.get(rawKeyFor(accountId, exportId));
    if (bytes === null) {
      // After confirmImport (or the 72h sweep) the raw file is gone by design: re-staging must
      // leave the confirmed rows exactly as they are.
      const staged = await db.query<{ n: number }>(
        'SELECT count(*)::int n FROM export_rows WHERE export_id = $1',
        [exportId],
      );
      if ((staged.rows[0]?.n ?? 0) > 0) {
        return { exportId, chatId, staged: staged.rows[0].n, liveDup: 0, dup: 0, gap: 0, skipped: 0 };
      }
      throw new PipelineError('bad_export', 'raw file missing');
    }

    const override = input.dateOrder ?? ((exp.rows[0].date_order as 'DMY' | 'MDY' | null) ?? undefined);
    const parsed = parseTranscript(bytes, safeStoredName, override);
    const offset = input.offsetMinutes ?? DUBAI_OFFSET_MINUTES;

    // One Masker per export. Sender names are masked first, in senderStats order (messages desc,
    // name asc) - exactly what analyzeExport did, so meName given as the masked name from the
    // report still matches here.
    const masker = new Masker();
    const stats = senderStats(parsed.messages);
    for (const s of stats) masker.mask(s.name);

    // Which sender is "me": the raw name (normalised) or its masked form from the report.
    const meNorm = normName(meName);
    const meRaw = stats.some((s) => normName(s.name) === meNorm);
    const meMasked = stats.some((s) => masker.mask(s.name) === meName);
    if (stats.length > 0 && !meRaw && !meMasked) {
      throw new PipelineError('bad_me_name', 'meName does not match any sender of this export');
    }
    const isMe = (sender: string): boolean => normName(sender) === meNorm || masker.mask(sender) === meName;

    // Live messages of the chat (live/history/outbox), pre-hashed: the fingerprint key of the row
    // and of its +-1 minute neighbours, so a minute-level clock difference still matches.
    const isMediaLive = (type: string): boolean => type !== 'text';
    const live: LiveRow[] = (
      await db.query<{ id: string; wa_ts: Date; from_me: boolean; type: string; text: string | null }>(
        `SELECT id, wa_ts, from_me, type, text FROM messages
         WHERE chat_id = $1 AND wa_ts IS NOT NULL AND source IN ('live', 'history', 'outbox')
           AND status <> 'deleted'`,
        [chatId],
      )
    ).rows
      .map((r) => ({ ...r, at: new Date(r.wa_ts) }))
      .filter((r) => !Number.isNaN(r.at.getTime()))
      .map((r) => {
        const kind: 'text' | 'media' = isMediaLive(r.type) ? 'media' : 'text';
        const keys = [-60_000, 0, 60_000].map((dm) =>
          fingerprintKey({ chatId, at: new Date(r.at.getTime() + dm), fromMe: r.from_me, kind, text: r.text ?? '' }),
        );
        return { id: r.id, fromMe: r.from_me, keys: new Set(keys) };
      });

    // Build every row: masked text + sender, UTC instant, fingerprint from UNMASKED text.
    interface StagedRow {
      idx: number;
      waTs: Date;
      senderMasked: string | null;
      fromMe: boolean;
      kind: 'text' | 'media' | 'system' | 'deleted';
      textMasked: string;
      attachment: string | null;
      baseKey: string | null; // null for skipped rows: they never dedupe against anything
      status: RowStatus;
      fingerprint: string;
    }
    const rows: StagedRow[] = [];
    for (let idx = 0; idx < parsed.messages.length; idx++) {
      const m = parsed.messages[idx];
      const at = localToUtc(m.ts, offset);
      const fromMe = m.sender !== null && isMe(m.sender);
      const fpInput: FingerprintInput | null =
        m.kind === 'text' || m.kind === 'media'
          ? { chatId, at, fromMe, kind: m.kind, text: m.text } // UNMASKED text (plan 10 step 5)
          : null;
      const skip = m.kind === 'system' || m.kind === 'deleted';
      rows.push({
        idx,
        waTs: at,
        senderMasked: m.sender === null ? null : masker.mask(m.sender),
        fromMe,
        kind: m.kind,
        // Every row goes through the masker (plan 10 step 6): system and deleted lines carry
        // personal data too ("+971 50 123 4567 added you").
        textMasked: masker.mask(m.text),
        attachment: m.attachment === undefined ? null : masker.mask(m.attachment),
        baseKey: fpInput === null ? null : fingerprintKey(fpInput),
        status: skip ? 'skipped' : 'gap',
        fingerprint: fpInput === null ? sha256Hex(`skipped|${exportId}|${idx}`) : '',
      });
    }

    // Classify (plan 10 step 5): each live row matches at most one export row - usedLive makes the
    // greedy pairing in export order final.
    const usedLive = new Set<string>();
    const counts = { liveDup: 0, dup: 0, gap: 0, skipped: 0 };
    // Repeat counter: identical keys in this list get #0, #1, ... (same rule as fingerprints()).
    const seen = new Map<string, number>();
    for (const row of rows) {
      if (row.baseKey === null) {
        row.status = 'skipped';
        counts.skipped++;
        continue;
      }
      const n = seen.get(row.baseKey) ?? 0;
      seen.set(row.baseKey, n + 1);
      row.fingerprint = sha256Hex(`${row.baseKey}#${n}`);

      const liveId = matchLive({ baseKey: row.baseKey, fromMe: row.fromMe }, live, usedLive);
      if (liveId !== null) {
        row.status = 'live_dup';
        usedLive.add(liveId);
        counts.liveDup++;
        continue;
      }
      if (await holdsFingerprint(db, chatId, row.fingerprint, exportId)) {
        row.status = 'dup';
        counts.dup++;
      } else {
        row.status = 'gap';
        counts.gap++;
      }
    }

    // Write the rows. Idempotent per (export_id, idx); rows the agent already confirmed
    // (imported/rejected) are never rewritten.
    for (const row of rows) {
      await db.query(
        `INSERT INTO export_rows
           (account_id, export_id, chat_id, idx, wa_ts, sender_name, from_me, kind, text_masked, attachment, fingerprint, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (export_id, idx) DO UPDATE SET
           chat_id = EXCLUDED.chat_id, wa_ts = EXCLUDED.wa_ts, sender_name = EXCLUDED.sender_name,
           from_me = EXCLUDED.from_me, kind = EXCLUDED.kind, text_masked = EXCLUDED.text_masked,
           attachment = EXCLUDED.attachment, fingerprint = EXCLUDED.fingerprint, message_id = NULL,
           status = EXCLUDED.status
         WHERE export_rows.status NOT IN ('imported', 'rejected')`,
        [
          accountId, exportId, chatId, row.idx, row.waTs, row.senderMasked, row.fromMe,
          row.kind, row.textMasked, row.attachment, row.fingerprint, row.status,
        ],
      );
    }

    // Step 6: the reversible mask map, sealed with a key separate from message keys.
    const sealed = deps.vault.seal(Buffer.from(JSON.stringify(masker.map()), 'utf8'), maskMapAad(accountId, exportId));
    await db.query(
      `INSERT INTO export_mask_maps (export_id, account_id, key_version, ciphertext)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (export_id) DO UPDATE SET key_version = EXCLUDED.key_version, ciphertext = EXCLUDED.ciphertext`,
      [exportId, accountId, deps.vault.keyVersion, sealed],
    );

    await db.query(
      `UPDATE exports SET chat_id = $1, me_name = $2, date_order = $3, status = 'staged',
         report = report || $4::jsonb
       WHERE id = $5`,
      [
        chatId,
        masker.mask(meName),
        parsed.report.dateOrder,
        JSON.stringify({
          staged: rows.length, liveDup: counts.liveDup, dup: counts.dup, gap: counts.gap, skipped: counts.skipped,
        }),
        exportId,
      ],
    );
    return { exportId, chatId, staged: rows.length, ...counts };
  });
}

// Live match: same side and the export row's fingerprint key among the live row's keys (its own
// minute and the +-1 neighbours). One live row matches at most one export row.
function matchLive(
  row: { baseKey: string; fromMe: boolean },
  live: LiveRow[],
  used: Set<string>,
): string | null {
  for (const l of live) {
    if (used.has(l.id) || l.fromMe !== row.fromMe) continue;
    if (l.keys.has(row.baseKey)) return l.id;
  }
  return null;
}

// 'dup' when an earlier export of the same chat holds this exact fingerprint (skipped rows hold
// none: their fingerprint is export-specific).
async function holdsFingerprint(
  db: PoolClient,
  chatId: string,
  fingerprint: string,
  exportId: string,
): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM export_rows
     WHERE chat_id = $1 AND fingerprint = $2 AND export_id <> $3 AND status <> 'skipped'
     LIMIT 1`,
    [chatId, fingerprint, exportId],
  );
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Step 7 (show gaps, confirm): listGaps + confirmImport
// ---------------------------------------------------------------------------

/** The export's 'gap' rows, in file order, for the agent's accept/reject screen. */
export async function listGaps(deps: PipelineDeps, input: { accountId: string; exportId: string }): Promise<ListGapsResult> {
  return withTenant(deps.pool, input.accountId, async (db) => {
    const exp = await db.query<{ chat_id: string | null; status: string }>(
      'SELECT chat_id, status FROM exports WHERE id = $1',
      [input.exportId],
    );
    if (exp.rowCount === 0) throw new PipelineError('export_not_found', 'export not found');
    const gaps =
      exp.rows[0].chat_id === null
        ? []
        : (
            await db.query(
              `SELECT id AS "rowId", idx, wa_ts AS "waTs", sender_name AS "senderMasked",
                      from_me AS "fromMe", kind, text_masked AS "textMasked", attachment, fingerprint
               FROM export_rows WHERE export_id = $1 AND status = 'gap' ORDER BY idx`,
              [input.exportId],
            )
          ).rows;
    return { exportId: input.exportId, chatId: exp.rows[0].chat_id, status: exp.rows[0].status, gaps };
  });
}

// Message type for an imported row, from the (masked) attachment name. Exports carry no media
// metadata, so the file extension is the only hint; text stays 'text'.
const IMAGE_RE = /\.(jpe?g|png|gif|webp|heic|bmp)$/i;
const VIDEO_RE = /\.(mp4|mov|mkv|avi|webm|3gp)$/i;
const AUDIO_RE = /\.(mp3|ogg|oga|opus|m4a|wav|amr)$/i;
function exportMessageType(attachment: string | null): string {
  if (attachment === null) return 'text';
  if (IMAGE_RE.test(attachment)) return 'image';
  if (VIDEO_RE.test(attachment)) return 'video';
  if (AUDIO_RE.test(attachment)) return 'audio';
  return 'document';
}

/**
 * The agent confirmed: accepted gaps become messages with source 'export', seq NULL,
 * wa_message_id NULL, MASKED text, no inbox_work and no outbox row; every other gap becomes
 * 'rejected'. Idempotent: already-imported or already-rejected rows keep their state and nothing
 * is inserted twice. Then the raw file is deleted (plan 10 step 7), raw_key cleared,
 * raw_deleted_at set and the status becomes 'imported'.
 */
export async function confirmImport(deps: PipelineDeps, input: ConfirmImportInput): Promise<ConfirmImportResult> {
  const { accountId, exportId } = input;

  return withTenant(deps.pool, accountId, async (db) => {
    const exp = await db.query<{ chat_id: string | null; session_id: string; raw_key: string | null; raw_deleted_at: Date | null }>(
      'SELECT chat_id, session_id, raw_key, raw_deleted_at FROM exports WHERE id = $1',
      [exportId],
    );
    if (exp.rowCount === 0) throw new PipelineError('export_not_found', 'export not found');
    const row = exp.rows[0];
    if (row.chat_id === null) throw new PipelineError('no_chat', 'export has no chat yet');

    const gapRows = (
      await db.query<{ id: string; status: string }>(
        `SELECT id, status FROM export_rows WHERE export_id = $1 AND status IN ('gap', 'imported', 'rejected')`,
        [exportId],
      )
    ).rows;

    // 'all' accepts every still-open gap; an explicit id list accepts only rows that are still open.
    const open = new Set(gapRows.filter((r) => r.status === 'gap').map((r) => r.id));
    const wanted: string[] = input.acceptRowIds === 'all' ? [...open] : input.acceptRowIds;
    const accepted = new Set(wanted.filter((id) => open.has(id)));

    let imported = 0;
    for (const id of accepted) {
      const src = await db.query<{
        wa_ts: Date;
        text_masked: string;
        from_me: boolean;
        kind: string;
        attachment: string | null;
      }>('SELECT wa_ts, text_masked, from_me, kind, attachment FROM export_rows WHERE id = $1', [id]);
      const s = src.rows[0];
      // MASKED text only. A bare media row keeps its (masked) attachment name as the text.
      const text =
        s.kind === 'media' && s.text_masked === '' ? (s.attachment ?? '[media]') : s.text_masked;
      const ins = await db.query<{ id: string }>(
        `INSERT INTO messages
           (account_id, session_id, chat_id, wa_message_id, seq, sender_jid, from_me, sent_by_us,
            source, type, text, status, wa_ts)
         VALUES ($1, $2, $3, NULL, NULL, NULL, $4, false, 'export', $5, $6, 'received', $7)
         RETURNING id`,
        [accountId, row.session_id, row.chat_id, s.from_me, exportMessageType(s.attachment), text, s.wa_ts],
      );
      await db.query(`UPDATE export_rows SET status = 'imported', message_id = $1 WHERE id = $2 AND status = 'gap'`, [
        ins.rows[0].id,
        id,
      ]);
      imported++;
    }

    // The others are declined - but only rows that were still open change state (idempotence).
    const rej = await db.query(
      `UPDATE export_rows SET status = 'rejected'
       WHERE export_id = $1 AND status = 'gap' AND id <> ALL($2::uuid[])`,
      [exportId, [...accepted]],
    );
    const rejected = rej.rowCount ?? 0;

    // Step 7: delete the raw file once the agent confirms; keep only masked rows and fingerprints.
    let rawDeleted = row.raw_deleted_at !== null;
    if (!rawDeleted && row.raw_key !== null) {
      await deps.raw.delete(row.raw_key);
      await db.query(`UPDATE exports SET raw_key = NULL, raw_deleted_at = now() WHERE id = $1`, [exportId]);
      rawDeleted = true;
    }
    await db.query(`UPDATE exports SET status = 'imported' WHERE id = $1`, [exportId]);
    return { imported, rejected, rawDeleted };
  });
}

// ---------------------------------------------------------------------------
// Step 7 (sweeper): raw files never outlive delete_raw_after (72 hours after upload)
// ---------------------------------------------------------------------------

/**
 * Deletes overdue raw files. The cross-tenant lookup goes through the ids-only SQL function
 * exports_with_raw_due (no content, no RLS bypass for content); each deletion then runs inside
 * withTenant for that account.
 */
export async function sweepRawFiles(deps: PipelineDeps, now: Date): Promise<number> {
  const due = await deps.pool.query<{ account_id: string; export_id: string }>(
    'SELECT account_id, export_id FROM exports_with_raw_due($1)',
    [now],
  );
  let swept = 0;
  for (const d of due.rows) {
    const done = await withTenant(deps.pool, d.account_id, async (db) => {
      const cur = await db.query<{ raw_key: string }>(
        'SELECT raw_key FROM exports WHERE id = $1 AND raw_key IS NOT NULL AND delete_raw_after <= $2',
        [d.export_id, now],
      );
      if (cur.rowCount === 0) return false;
      const key = cur.rows[0].raw_key;
      await db.query(`UPDATE exports SET raw_key = NULL, raw_deleted_at = now() WHERE id = $1`, [d.export_id]);
      await deps.raw.delete(key);
      return true;
    });
    if (done) swept++;
  }
  return swept;
}
