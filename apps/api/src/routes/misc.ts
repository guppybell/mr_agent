// Events catch-up, web-push registration and multipart uploads (library docs and chat exports).
// Rules (plan 8.4, S4 import/library, CONTRACTS rules 6/7): every database call runs inside
// tenant(deps, req, fn); the account id comes only from authOf(req); anything not visible to the
// tenant answers 404; uploads are limited per account and never stored truncated.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { UiEventEnvelope } from '@mr-agent/shared';
import { DEFAULT_LIMITS, type ApiDeps } from '../deps';
import { tenant, HttpError } from '../app';
import { authOf, limitAction } from '../auth/plugin';
import { listUiEvents } from '../../../../packages/db/src/ui-events';
import { createExportUpload, createLibraryDoc, enqueueUploadJob, type UploadKind } from './uploads';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOADS_PER_MINUTE = 10;

interface FilePart {
  filename: string;
  mimetype: string;
  toBuffer(): Promise<Buffer>;
}
interface MultipartRequest {
  isMultipart(): boolean;
  file(opts?: { throwFileSizeLimit?: boolean }): Promise<FilePart | undefined>;
}
type UploadReq = FastifyRequest & MultipartRequest;

/** Accepted extensions per upload route. */
const UPLOAD_EXTS: Record<UploadKind, readonly string[]> = {
  library: ['.pdf', '.xlsx', '.csv', '.docx', '.txt'],
  exports: ['.txt', '.zip'],
};

const CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.zip': 'application/zip',
};

/** Lower-case extension including the dot, from the client filename (used only for checks, never as a key). */
function extensionOf(filename: string): string {
  const name = filename.trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot);
}

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

/** Signature of the content: PDF starts with %PDF-, ZIP (also xlsx/docx) with PK, csv/txt are UTF-8 text. */
function contentKind(buf: Buffer): 'pdf' | 'zip' | 'text' | null {
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf';
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buf, [0x50, 0x4b, 0x05, 0x06])) return 'zip';
  if (buf.includes(0)) return null;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return 'text';
  } catch {
    return null;
  }
}

/** Extension and magic bytes must agree: .pdf -> %PDF-, .xlsx/.docx/.zip -> PK, .csv/.txt -> text. */
function accepted(kind: UploadKind, filename: string, buf: Buffer): boolean {
  const ext = extensionOf(filename);
  if (!UPLOAD_EXTS[kind].includes(ext)) return false;
  const content = contentKind(buf);
  if (ext === '.pdf') return content === 'pdf';
  if (ext === '.zip' || ext === '.xlsx' || ext === '.docx') return content === 'zip';
  return content === 'text';
}

/**
 * Web-push endpoints are POSTed to by the server, so refuse hosts that only make sense inside a
 * private network: localhost, bare IP addresses, *.local and *.internal (SSRF guard).
 */
function endpointAllowed(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (/^[0-9.]+$/.test(host)) return false;                    // IPv4 literal
  if (host.includes(':')) return false;                        // IPv6 literal
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) return false;
  return true;
}

export function miscRoutes(deps: ApiDeps) {
  return async (app: FastifyInstance) => {
    app.setErrorHandler((err: Error, _req, reply) => {
      if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
      if (err.message === 'session_not_found') return reply.code(404).send({ error: { code: 'not_found', message: 'not found' } });
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 413) return reply.code(413).send({ error: { code: 'too_large', message: 'file too large' } });
      if (status === 400) return reply.code(400).send({ error: { code: 'invalid_file', message: 'invalid multipart body' } });
      app.log.error({ err: { name: err.name, code: (err as { code?: string }).code } }, 'route error');
      return reply.code(500).send({ error: { code: 'internal', message: 'internal error' } });
    });

    // Catch-up cursor: events of one visible session after sinceSeq, oldest first (plan 8.4).
    app.get<{ Querystring: { sessionId: string; since?: number } }>('/v1/events', {
      schema: {
        querystring: {
          type: 'object', required: ['sessionId'], additionalProperties: false,
          properties: { sessionId: { type: 'string', maxLength: 64 }, since: { type: 'integer', minimum: 0, default: 0 } },
        },
      },
    }, async (req, reply): Promise<UiEventEnvelope[] | FastifyReply> => {
      const sessionId = req.query.sessionId ?? '';
      const since = req.query.since ?? 0;
      if (!UUID_RE.test(sessionId)) throw new HttpError(404, 'not_found', 'not found');
      return tenant(deps, req, async db => {
        const seen = await db.query('SELECT 1 FROM wa_sessions WHERE id = $1', [sessionId]);
        if (seen.rowCount === 0) throw new HttpError(404, 'not_found', 'not found');
        return listUiEvents(db, sessionId, since);
      });
    });

    // Web push / Expo token registration for the signed-in user; re-subscribing replaces the row.
    app.post<{ Body: { platform?: 'web' | 'expo'; endpoint: string; keys?: { p256dh?: string; auth?: string } } }>(
      '/v1/push/subscribe', {
      schema: {
        body: {
          type: 'object', required: ['endpoint'], additionalProperties: false,
          properties: {
            platform: { type: 'string', enum: ['web', 'expo'], default: 'web' },
            endpoint: { type: 'string', minLength: 1, maxLength: 2000 },
            keys: {
              type: 'object', additionalProperties: false,
              properties: {
                p256dh: { type: 'string', minLength: 1, maxLength: 200 },
                auth: { type: 'string', minLength: 1, maxLength: 200 },
              },
            },
          },
        },
      },
    }, async (req, reply) => {
      const { accountId, userId } = authOf(req);
      const platform = req.body.platform ?? 'web';
      const { endpoint, keys } = req.body;
      if (platform === 'web' && (!keys?.p256dh || !keys?.auth || !endpointAllowed(endpoint))) {
        return reply.code(400).send({ error: { code: 'invalid_request', message: 'invalid push subscription' } });
      }
      await tenant(deps, req, db => db.query(
        `INSERT INTO push_devices (account_id, user_id, platform, endpoint, p256dh, auth)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, endpoint) DO UPDATE
           SET platform = EXCLUDED.platform, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
        [accountId, userId, platform, endpoint, platform === 'web' ? keys?.p256dh : null, platform === 'web' ? keys?.auth : null],
      ));
      return { ok: true };
    });

    app.post('/v1/library/docs', async (req, reply) => upload(deps, req as UploadReq, reply, 'library'));
    app.post('/v1/exports', async (req, reply) => upload(deps, req as UploadReq, reply, 'exports'));
  };
}

/**
 * Shared multipart handler: one file, extension + magic bytes, size limit from deps.limits.uploadMaxBytes,
 * 10 uploads a minute per account, then the object goes to S3 under '<accountId>/<id>' (never the client
 * filename) and the parse/import job is queued with a deterministic job id.
 */
async function upload(deps: ApiDeps, req: UploadReq, reply: FastifyReply, kind: UploadKind) {
  const { accountId } = authOf(req);

  // Limit before reading any bytes of the body.
  if (await limitAction(deps, req, reply, `upload:${kind}`, UPLOADS_PER_MINUTE)) return reply;

  if (typeof req.isMultipart !== 'function' || !req.isMultipart()) {
    throw new HttpError(400, 'invalid_file', 'multipart file required');
  }
  // Our own size check below (a truncated stream is rejected explicitly, never stored).
  const part = await req.file({ throwFileSizeLimit: false });
  if (!part) throw new HttpError(400, 'invalid_file', 'multipart file required');

  const maxBytes = deps.limits?.uploadMaxBytes ?? DEFAULT_LIMITS.uploadMaxBytes;
  let body: Buffer;
  try {
    body = await part.toBuffer();
  } catch (err) {
    throw new HttpError(400, 'invalid_file', (err as Error).message);
  }
  const truncated = (part as unknown as { file?: { truncated?: boolean } }).file?.truncated === true;
  if (truncated || body.length > maxBytes) throw new HttpError(413, 'too_large', 'file too large');
  const fileName = part.filename ?? '';
  if (!accepted(kind, fileName, body)) throw new HttpError(400, 'invalid_file', 'unsupported file');

  const mime = CONTENT_TYPES[extensionOf(fileName)] ?? 'application/octet-stream';
  // Creates the library_docs / exports row inside withTenant and stores the file under
  // '<accountId>/<id>' (BACKEND-REMAINING 0.9). The job is queued only after that committed (2.2).
  const input = { accountId, fileName, mime, bytes: body };
  const made = kind === 'library' ? await createLibraryDoc(deps, input) : await createExportUpload(deps, input);
  await enqueueUploadJob(deps, kind, made.id, accountId);
  return kind === 'library' ? { docId: made.id } : { exportId: made.id };
}

