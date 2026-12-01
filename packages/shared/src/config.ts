// CONTRACT (master-owned). Ports, environment variable names and S3 buckets, so every service agrees.
export const PORTS = {
  web: 3000,
  api: 4000,
  brain: 4100,
  supervisor: 4200,
  sessionHostBase: 4300,   // internal control API, one per host process, 127.0.0.1 only, token required
  docParser: 4500,
  metaWebhook: 4000,       // served by apps/api under /v1/webhooks/meta (plugin from packages/meta-adapter)
} as const;

export const ENV = {
  DATABASE_URL: 'owner role, migrations only',
  APP_DATABASE_URL: 'app_user, everything else (RLS applies)',
  DIRECT_DATABASE_URL: 'unpooled app_user connection for LISTEN',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://localhost:9000 locally',
  S3_ACCESS_KEY: '', S3_SECRET_KEY: '',
  KMS_MODE: "'local' (dev master key from LOCAL_MASTER_KEY) or 'aws'",
  LOCAL_MASTER_KEY: '32-byte hex, dev only',
  INTERNAL_TOKEN: 'shared secret for internal HTTP between our services',
  JWT_SECRET: 'access-token signing key',
  ANTHROPIC_API_KEY: 'brain only; tests never call the real API',
  BRAIN_PROVIDER: "'anthropic' | 'bedrock'",
  META_APP_SECRET: 'meta-adapter webhook signature check',
  META_VERIFY_TOKEN: 'metawebhook GET verification (hub.verify_token)',
  META_APP_ID: 'Meta app id (embedded signup)',
  DOC_PARSER_URL: 'http://localhost:4500 (internal, app servers)',
  EMBEDDINGS_URL: 'embeddings service base URL (brain)',
} as const;

export const BUCKETS = { media: 'media', library: 'library', exports: 'exports', quarantine: 'quarantine' } as const;

/** Postgres NOTIFY channels (payload: a single id, never data). */
// payload: chatId / sessionId / accountId (ui: wake every dashboard socket of the account)
export const NOTIFY = { inbox: 'inbox', outbox: 'outbox', ui: 'ui' } as const;

/** Migration number ranges: each session writes only files in its own range (packages/db/migrations). */
export const MIGRATION_RANGES = {
  master: '000-099', connector: '100-199', pipelineApi: '200-299', brain: '300-399',
  importLibrary: '400-499', web: 'none', meta: '600-699', ops: '700-799',
} as const;
