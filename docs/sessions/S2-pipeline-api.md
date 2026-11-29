# S2 Pipeline + API + Workers (plan stage 2; sections 8.2, 8.4, 4.10, 11)

1. `packages/db/src/inbox.ts`, `outbox.ts`, `ui-events.ts`: implement exactly the functions listed in `packages/shared/src/pipeline.ts`:
   - ingest with the privacy gate, message_keys dedupe through the deferred key, live-only seq, inbox_work, NOTIFY;
   - claimNext: lowest seq per chat with SKIP LOCKED; failWork with dead letters after 5;
   - enqueueSend (idempotent), claimOutbox, markSent (writes message_keys so the echo dedupes), markSendFailed after 3, cancelSend;
   - appendUiEvent with the per-session counter on `wa_sessions.next_ui_seq`.
   Tests use `createTestDb()` and cover concurrency: two claimers never get the same row, and order per chat is kept. Ask the master (contract request) to add the `export * from` lines to `packages/db/src/index.ts`; meanwhile import from the files directly.
2. `apps/workers`:
   - LISTEN on a direct connection with a 1-2 s polling fallback; per-account claiming through `accounts_with_due_work()` + `withTenant`; back-pressure (8.2 step 9);
   - BullMQ side jobs from `shared/queues.ts` (`enableOfflineQueue: false`); a dead-letter replay command; web push for `notify` jobs;
   - draft jobs call the brain over HTTP per `shared/brain.ts` (a fake brain server in tests).
3. `apps/api` (Fastify 5 + Socket.IO 4 with the Redis Streams adapter):
   - every route in `shared/api.ts` `ROUTES`, with request schemas;
   - sign-in with authenticator code (TOTP) and passkeys (WebAuthn); short-lived access token plus refresh token; accountId only from the token; per-account rate limits (429 + retry-after); socket auth middleware;
   - `ui` events and `catchup` from `ui_events`;
   - multipart uploads to S3 for library docs and exports, then enqueue their jobs;
   - `POST /v1/chats/:id/messages` → `enqueueSend`, with the send guard pre-check for instant feedback; draft send / discard; kill switch; privacy picker; autopilot activity log; delete-for-everyone (forwarded to the session host's internal API); health.
4. Write the auth and token code yourself (security). Migrations 200-299.

**Done when:** a scripted end-to-end test with a fake engine stand-in and a fake brain shows ingest → claim in order → draft job → approve through the API → outbox claimed → markSent → echo is a duplicate → a socket client receives the events and catches up after a reconnect. A two-tenant API test shows no leak.
