// Public surface of @mr-agent/meta-adapter (package.json "exports" -> ./src/index.ts).
// Nothing else in the package is meant to be imported from outside: everything callers need is
// re-exported here, values and types alike. No side effects, no I/O at import time.

// ---------------------------------------------------------------- contract (types.ts)
export {
  GRAPH_VERSION,
  GRAPH_BASE,
  META_CODES,
  GraphError,
  TemplateRequiredError,
  CapabilityError,
  phoneJid,
  bsuidJid,
  SYNC_WINDOW_MS,
  MAX_SENDS_PER_SEC,
} from './types';
export type {
  FetchFn,
  MediaInfo,
  PhoneStatus,
  GraphApi,
  GraphClientOptions,
  CloudOnlyEvent,
  CloudEvent,
  CloudRaw,
  WebhookChange,
  WindowState,
  SwitchState,
  SendChannel,
  SwitchSnapshot,
  SwitchEvent,
  SwitchEffect,
  SwitchResult,
} from './types';

// ---------------------------------------------------------------- Graph client
export { GraphClient } from './graph-client';

// ---------------------------------------------------------------- webhook mapping (pure)
export { splitWebhook, mapChange, mapWebhook } from './map';

// ---------------------------------------------------------------- CloudApiAdapter (ChannelAdapter)
export { CloudApiAdapter, cloudRecipient, isEngineEvent } from './adapter';
export type { CloudApiAdapterOptions } from './adapter';

// ---------------------------------------------------------------- persisted webhook queue
export { processEvent } from './processor';
export type { EventHandler, ProcessResult } from './processor';

// ---------------------------------------------------------------- signatures + Fastify plugin
export { SIGNATURE_HEADER, signBody, verifySignature } from './signature';
export { metaWebhookPlugin, WEBHOOK_BODY_LIMIT } from './webhook-plugin';
export type { WebhookPluginOptions } from './webhook-plugin';

// ---------------------------------------------------------------- 24-hour window
export { WindowTracker, WINDOW_MS } from './window';

// ---------------------------------------------------------------- send rate (T8)
export { SendRateLimiter } from './rate-limit';

// ---------------------------------------------------------------- Embedded Signup
export {
  EmbeddedSignupRunner,
  initProgress,
  cloneProgress,
  EmbeddedSignupError,
  SignupContractError,
  NumberNotVerifiedError,
  SignupStateError,
  initialSnapshot,
} from './embedded-signup';
export type {
  TokenSaver,
  TokenRef,
  SavedTokenRef,
  SignupProgress,
  SignupStep,
  EmbeddedSignupOptions,
  SignupOutcome,
  SignupResult,
} from './embedded-signup';

// ---------------------------------------------------------------- switch state machine (plan 5.3, R11)
export { channelFor, maySend, transition } from './switch-machine';

// ---------------------------------------------------------------- storage + registry (Postgres)
export {
  ownerOfNumber,
  ownersOfWaba,
  ownersOfChange,
  eventKey,
  storeChange,
  loadEvent,
  pendingEventIds,
  markProcessed,
  markFailed,
  loadSwitch,
  applySwitchEvent,
  saveNumberDetails,
} from './store';
export type { NumberOwner, StoredEvent } from './store';
