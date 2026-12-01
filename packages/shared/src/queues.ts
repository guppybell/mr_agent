// CONTRACT (master-owned). BullMQ side jobs (plan 8.2 step 7). Added only AFTER the database commit.
// Job ids are deterministic so a retry never creates a second job. Redis connection uses
// enableOfflineQueue: false. Producer -> consumer is listed per queue.
export const QUEUES = {
  draft: 'draft',               // workers -> brain service       { accountId, chatId, messageId }       jobId draft-<messageId>
  mediaDownload: 'media',       // workers -> session host        { accountId, sessionId, messageId }    jobId media-<messageId>
  notify: 'notify',             // anyone  -> workers (push)      { accountId, userId?, kind, refId }    jobId notify-<kind>-<refId>
  exportImport: 'export-import',// api     -> workers (import)    { accountId, exportId }                jobId export-<exportId>
  libraryParse: 'library-parse',// api     -> workers -> doc-parser { accountId, docId }                 jobId doc-<docId>
  promiseDue: 'promise-due',    // brain   -> workers (reminder)  { accountId, promiseId }               jobId promise-<promiseId>
  metaWebhook: 'meta-webhook',  // api     -> workers (meta)      { accountId, eventId }                 jobId meta-<eventId>
} as const;

export interface DraftJob { accountId: string; chatId: string; messageId: string }
export interface MediaJob { accountId: string; sessionId: string; messageId: string }
export interface NotifyJob { accountId: string; userId?: string; kind: 'draft' | 'held' | 'relink' | 'restriction' | 'promise' | 'phone_reminder'; refId: string }
export interface ExportJob { accountId: string; exportId: string }
export interface LibraryJob { accountId: string; docId: string }
export interface PromiseJob { accountId: string; promiseId: string }
/** Wave 0.3: one stored Meta webhook event for the meta-adapter processor. */
export interface MetaWebhookJob { accountId: string; eventId: string }

export const JOB_DEFAULTS = { attempts: 5, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 1000 } as const;
