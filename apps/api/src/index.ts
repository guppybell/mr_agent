// Package surface of @mr-agent/api: what the lead and other services import.
// main.ts is the process entry point; it is not re-exported here (it starts nothing at import time, but
// keeps the process wiring out of this surface).
export { buildApp, tenant, HttpError } from './app';
export { attachSocket, checkHandshake } from './socket';
export { createAccountWithUser } from './auth/service';
export { loadConfig } from './config';
export type { ApiEnv } from './config';
export { BullQueue, S3Blobs, HttpInternal } from './adapters';
export type { ApiDeps } from './deps';
