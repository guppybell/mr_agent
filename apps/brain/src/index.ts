// Public surface of the brain HTTP service (@mr-agent/brain-service). Contract: packages/shared/src/brain.ts,
// docs/sessions/S3-brain.md item 4. main.ts is the process entry (`tsx src/main.ts`) and is not re-exported.

export {
  createBrainServer, tokenMatches, parseDraftRequest, consoleLogger, redactToken,
  DRAFTS_PATH, TOKEN_HEADER, DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_CONCURRENT,
} from './server';
export type { BrainServer, BrainServerOptions, BrainLogger } from './server';

export { startBrain, loadDbModule, resolveEnqueueSend, StartupError } from './main';
export type { BrainApp, MainDeps, StartupErrorCode } from './main';
