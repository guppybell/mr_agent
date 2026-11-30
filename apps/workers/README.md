# apps/workers

Pipeline workers for Mr. Agent (plan 8.2, S2 session). This package holds the **side jobs** that run after
an inbox transaction commits (plan 8.2 step 7) and the dead-letter replay tool. Everything is TypeScript,
ESM, Node 22, run with `tsx` (no build step).

## What is built here

| File | What it does |
|---|---|
| `src/draft.ts` | `handleDraftJob(job, {brainUrl, internalToken, fetch?})`: `POST {brainUrl}/internal/drafts` with header `x-internal-token: INTERNAL_TOKEN` and `DraftRequest {accountId, chatId, triggerMessageId: messageId}` (`packages/shared/src/brain.ts`). A `429` throws `RateLimitedError` carrying `retryAfterMs` (from `Retry-After`, seconds or HTTP date); any other non-2xx, a network error or the 60 s timeout throws. |
| `src/queues.ts` | BullMQ producers for `draft` and `notify` (queue names and `JOB_DEFAULTS` from `packages/shared/src/queues.ts`, deterministic ids `draft-<messageId>` and `notify-<kind>-<refId>`), producer connections with `enableOfflineQueue: false`, strict uuid validation of job data, and the two consumers (`startConsumers`). A `429` from the brain moves the draft job back to *delayed* (`moveToDelayed`) so **no attempt is used**; if the 429 arrives on the last attempt the job simply fails and stays as a failed job for the ops screen instead of sitting delayed forever. |
| `src/notify.ts` | `handleNotifyJob(job, {pool, send})`: loads `push_devices` inside `withTenant` (only the `userId`'s devices when the job names one), sends a payload that holds **only** `{kind, refId}`, deletes devices that answer **404 or 410**, skips non-`https`, `localhost`, bare IP, `*.local`, `*.internal` endpoints and `expo` platform devices (no Expo sender here), and lets one failing device never stop the others. A skipped device is not deleted. |
| `src/replay.ts` | `listDeadLetters(pool, accountId)` and `replayAll(pool, accountId, messageId?)` through `replayDeadLetter` (`packages/db/src/inbox.ts`): original per-chat seq kept, attempts reset to 0. Ids, attempt counts and times only. |
| `src/cli/replay.ts` | `tsx src/cli/replay.ts --account <uuid> [--message <uuid>] [--list]`. Without `--list` it replays every dead letter of the account (or the one message). Uses `APP_DATABASE_URL`. |
| `src/main.ts` | Entry point: env `APP_DATABASE_URL`, `DIRECT_DATABASE_URL` (reserved for the future `LISTEN` connection), `REDIS_URL`, `BRAIN_URL`, `INTERNAL_TOKEN`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`. Web push is **disabled without VAPID** (notify jobs then fail fast). `SIGINT`/`SIGTERM` close the workers, the producers and the pool in that order (graceful shutdown). |
| `src/index.ts` | Package surface (`exports` → `src/index.ts`). |

## What is NOT built here

- **The claim loop** (`src/pipeline.ts`) is not built: no `LISTEN` on `inbox`, no polling fallback, no
  per-account claiming through `accounts_with_due_work()`, no back-pressure. `main.ts` starts **only** the
  BullMQ consumers.
- **Media download**, **export-import**, **library-parse** and **promise-due** consumers are not built
  here. Their queues exist in the contract (`QUEUES.mediaDownload`, `exportImport`, `libraryParse`,
  `promiseDue`) and are consumed by other services (session host, importer, doc-parser, brain-side reminder).
- The Expo push sender (Expo tokens are stored and skipped, not sent).

## Run

```sh
# local services first: docker compose up -d (Postgres, Redis)
APP_DATABASE_URL=postgres://app_user:app_user_dev@localhost:55432/mr_agent \
REDIS_URL=redis://localhost:6379 BRAIN_URL=http://localhost:4100 INTERNAL_TOKEN=dev \
node --import tsx apps/workers/src/main.ts

# dead letters
tsx apps/workers/src/cli/replay.ts --account <uuid> --list
tsx apps/workers/src/cli/replay.ts --account <uuid> [--message <uuid>]
```

## Tests

`apps/workers/test/side.test.ts` (vitest) uses a fake brain HTTP server, a fake push sender and in-memory
producers, so **no real Redis is needed**. The notify and replay tests use the local Postgres through
`packages/db/test/helpers.ts` (`createTestDb()`).

```sh
node scripts/check.mjs --tsc=apps/workers apps/workers/test/side.test.ts
```

## Privacy (CONTRACTS rule 7)

Nothing here logs or prints message text, phone numbers, push endpoints or tokens: logs and job data carry
ids only, and the push payload is `{kind, refId}` alone.
