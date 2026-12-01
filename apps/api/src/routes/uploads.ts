// Upload use cases for the misc routes (POST /v1/library/docs, POST /v1/exports).
//
// Rules (plan 9 / 10 step 1, BACKEND-REMAINING 0.9 and 2.2):
// - the API creates the row: a library_docs row for a document, an exports row for a chat export
//   (packages/db/migrations/400_import_library.sql), always inside withTenant;
// - the file goes to S3 under '<accountId>/<id>' (BUCKETS.library / BUCKETS.exports), never under a
//   client file name: those carry contact names and phone numbers;
// - the parse / import job (QUEUES.libraryParse / QUEUES.exportImport) is enqueued only AFTER the
//   transaction committed, with the deterministic job id 'doc-<id>' / 'export-<id>';
// - a re-upload of the same bytes (same sha256) resolves to the existing row; the object is saved
//   under that row's key again so the job always finds its file, and no second row or job appears
//   for the library (library_docs_hash unique index). An export re-upload updates the existing row
//   back to status 'uploaded' only while it has not been imported yet.
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { BUCKETS, QUEUES } from '@mr-agent/shared';
import { withTenant } from '@mr-agent/db';
import type { ApiDeps } from '../deps';

/** Accepted per upload route, as stored on the row. */
export type UploadKind = 'library' | 'exports';

/** A text value safe to store as a file name: no control characters, capped length. */
function cleanFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
}

/** A title from the file name: the stem, or 'Document' when there is none. */
function titleOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const stem = (dot > 0 ? fileName.slice(0, dot) : fileName).trim();
  return (stem || 'Document').slice(0, 255);
}

export interface UploadInput {
  accountId: string;
  /** Client file name: used for the row and the extension check, never as an S3 key. */
  fileName: string;
  mime: string;
  bytes: Buffer;
}

export interface UploadResult {
  id: string;
  /** S3 key: '<accountId>/<id>'. */
  key: string;
  duplicate: boolean;
}

/** The session the export belongs to (plan 10: one export per agent number). */
async function sessionFor(db: PoolClient, accountId: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    'SELECT id FROM wa_sessions WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1', [accountId]);
  if (r.rowCount === 0) throw new Error('no_wa_session');
  return r.rows[0].id;
}

/** Inserts the library_docs row or returns the one with the same file hash (library_docs_hash). */
async function libraryRow(db: PoolClient, input: UploadInput, sha256: string): Promise<{ id: string; duplicate: boolean }> {
  const fileName = cleanFileName(input.fileName);
  const r = await db.query<{ id: string }>(
    `INSERT INTO library_docs (account_id, title, file_name, mime, file_sha256, status)
     VALUES ($1, $2, $3, $4, $5, 'uploaded')
     ON CONFLICT (account_id, file_sha256) WHERE file_sha256 IS NOT NULL DO NOTHING
     RETURNING id`,
    [input.accountId, titleOf(fileName), fileName, input.mime, sha256]);
  if ((r.rowCount ?? 0) > 0) return { id: r.rows[0].id, duplicate: false };
  // The same bytes were uploaded before: keep that row (it may already be parsed).
  const found = await db.query<{ id: string }>('SELECT id FROM library_docs WHERE file_sha256 = $1 LIMIT 1', [sha256]);
  if (found.rowCount === 0) throw new Error('library_docs insert vanished');
  return { id: found.rows[0].id, duplicate: true };
}

/** Inserts the exports row or returns the one with the same file hash (exports unique key). */
async function exportRow(db: PoolClient, input: UploadInput, key: string, sha256: string): Promise<{ id: string; duplicate: boolean }> {
  const fileName = cleanFileName(input.fileName);
  const r = await db.query<{ id: string }>(
    `INSERT INTO exports (account_id, session_id, file_name, file_sha256, raw_key, status)
     VALUES ($1, $2, $3, $4, $5, 'uploaded')
     ON CONFLICT (account_id, file_sha256) DO NOTHING
     RETURNING id`,
    [input.accountId, await sessionFor(db, input.accountId), fileName, sha256, key]);
  if ((r.rowCount ?? 0) > 0) return { id: r.rows[0].id, duplicate: false };
  // Re-upload: keep the row, but take the new object and (unless it is past this step) reset it.
  const found = await db.query<{ id: string; status: string }>(
    'SELECT id, status FROM exports WHERE account_id = $1 AND file_sha256 = $2', [input.accountId, sha256]);
  if (found.rowCount === 0) throw new Error('exports insert vanished');
  const row = found.rows[0];
  const reset = row.status === 'uploaded' || row.status === 'parsed' || row.status === 'failed';
  await db.query(
    `UPDATE exports SET raw_key = $2, error = NULL,
        status = CASE WHEN $3 THEN 'uploaded' ELSE status END
      WHERE id = $1`,
    [row.id, key, reset]);
  return { id: row.id, duplicate: true };
}

/**
 * Creates the library_docs row, then stores the file under '<accountId>/<id>'. The object is written
 * inside the tenant transaction so a failed put rolls the row back (nothing half-created); the job is
 * enqueued by the caller after this resolves, i.e. after the commit.
 */
export async function createLibraryDoc(deps: ApiDeps, input: UploadInput): Promise<UploadResult> {
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  return withTenant(deps.pool, input.accountId, async (db) => {
    // The row generates the id (gen_random_uuid), so the key is '<accountId>/<that id>'.
    const { id, duplicate } = await libraryRow(db, input, sha256);
    const key = `${input.accountId}/${id}`;
    await db.query('UPDATE library_docs SET s3_key = $2 WHERE id = $1', [id, key]);
    await deps.blobs.put(BUCKETS.library, key, input.bytes, input.mime);
    return { id, key, duplicate };
  });
}

/** Same as createLibraryDoc for an uploaded chat export (BUCKETS.exports). */
export async function createExportUpload(deps: ApiDeps, input: UploadInput): Promise<UploadResult> {
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  return withTenant(deps.pool, input.accountId, async (db) => {
    // Passed in for the first insert; an existing row keeps its own key (same '<accountId>/<id>').
    const { id, duplicate } = await exportRow(db, input, '', sha256);
    const key = `${input.accountId}/${id}`;
    await db.query('UPDATE exports SET raw_key = $2 WHERE id = $1', [id, key]);
    await deps.blobs.put(BUCKETS.exports, key, input.bytes, input.mime);
    return { id, key, duplicate };
  });
}

/** Enqueues the parse / import job. Called only after the create above returned (commit done). */
export async function enqueueUploadJob(deps: ApiDeps, kind: UploadKind, id: string, accountId: string): Promise<void> {
  if (kind === 'library') await deps.queues.add(QUEUES.libraryParse, { accountId, docId: id }, `doc-${id}`);
  else await deps.queues.add(QUEUES.exportImport, { accountId, exportId: id }, `export-${id}`);
}
