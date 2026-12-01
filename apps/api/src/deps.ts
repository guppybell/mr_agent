// Everything the API needs from the outside world, injected so tests run offline with fakes.
import type { Pool, PoolClient } from 'pg';
import type { DraftView } from '@mr-agent/shared';
import type { KeyValue } from './kv';
import type { AuthService } from './auth/service';

/** BullMQ producer (shared/queues.ts). Must be called only AFTER the database commit. */
export interface JobQueue {
  add(queue: string, data: object, jobId: string): Promise<void>;
}

/** S3-compatible object store. */
export interface BlobStore {
  put(bucket: string, key: string, body: Buffer, contentType: string): Promise<void>;
}

/**
 * Internal HTTP to our own services (x-internal-token).
 */
export interface InternalClient {
  /** Session host holding the number: delete a sent message for everyone. */
  deleteForEveryone(sessionId: string, chatJid: string, waMessageId: string): Promise<void>;
  /** Supervisor: start linking a number. */
  startLink(sessionId: string, phone: string, method: 'code' | 'qr'): Promise<void>;
}

/**
 * Dev only (DEV_INJECT=1, scripts/dev-all.mjs): hand one inbound message to a session host's FakeEngine.
 * A separate interface, not part of InternalClient, so test doubles of the client stay unchanged; the token
 * stays in the API (the session host's /dev/inject is service to service).
 */
export interface DevInjectClient {
  devInject(sessionId: string, body: { chatJid: string; text: string; waId?: string; fromMe?: boolean }): Promise<unknown>;
}

/**
 * The drafts table belongs to the Brain session (S3, migration 300s). The API reads and updates it only
 * through this interface; SqlDraftStore (drafts.ts) assumes the plan 8.3 columns.
 */
export interface DraftRow extends DraftView { messageId: string | null }
export interface DraftStore {
  listForChat(db: PoolClient, chatId: string): Promise<DraftView[]>;
  get(db: PoolClient, draftId: string): Promise<DraftRow | null>;
  setVerdict(db: PoolClient, draftId: string, verdict: DraftView['verdict'], sentMessageId?: string): Promise<void>;
}

/**
 * Config for the Meta Cloud API webhook mounted at /v1/webhooks/meta (plugin from @mr-agent/meta-adapter).
 * Both values come from META_APP_SECRET and META_VERIFY_TOKEN; an empty value fails closed (CONTRACTS 5).
 * When this is absent the webhook route is not mounted at all.
 */
export interface MetaWebhookConfig {
  appSecret: string;
  verifyToken: string;
}

export interface ApiDeps {
  pool: Pool;               // app_user (RLS applies)
  kv: KeyValue;
  auth: AuthService;
  jwtKey: Uint8Array;
  queues: JobQueue;
  blobs: BlobStore;
  internal: InternalClient;
  drafts: DraftStore;
  meta?: MetaWebhookConfig; // META_APP_SECRET + META_VERIFY_TOKEN (webhook route)
  /** Dev only: the client behind POST /v1/dev/inject; mounted only together with DEV_INJECT=1. */
  devInject?: DevInjectClient;
  now?: () => Date;
  limits?: Partial<Limits>;
}

export interface Limits {
  sendsPerMinute: number;   // per account (plan 8.4: 30)
  requestsPerMinute: number;// per account, all signed-in routes
  loginPerMinutePerIp: number;
  uploadMaxBytes: number;
  socketEventsPer10s: number; // plan 8.4: more than 20 in 10 s disconnects
}
export const DEFAULT_LIMITS: Limits = {
  sendsPerMinute: 30, requestsPerMinute: 600, loginPerMinutePerIp: 20, uploadMaxBytes: 50 * 1024 * 1024, socketEventsPer10s: 20,
};
