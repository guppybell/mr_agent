# S2 Pipeline + API: notes (PARTIAL, stopped at the usage limit on 2026-11-29)

Branch: `claude/unruffled-nash-25cba0`.

## Built
- `packages/db/migrations/200_pipeline_api.sql`: user_devices, user_mfa, refresh_tokens, push_devices, labels,
  chat_labels, message_receipts, send_details (sent_by, quoted_id, draft_id), all with forced RLS. Three
  SECURITY DEFINER sign-in lookups returning ids only: auth_find_user, auth_find_refresh, auth_find_passkey.
- `packages/db/test/pipeline.test.ts`: the full contract (header comment) for inbox.ts, outbox.ts, ui-events.ts.
  A Cline worker (`cw do`, job started from this session) was building those three files; check `git log` and
  `cw list` for whether it merged. If not merged, rerun the same `cw do` (task = implement the header of that test).
- `apps/api` (written by the lead, security): auth/crypto.ts (AES-256-GCM, HKDF, ids as AAD), auth/totp.ts
  (RFC 6238, single-use steps), auth/tokens.ts (HS256 access JWT 15 min; hashed rotating refresh tokens with
  family revoke on reuse), auth/service.ts (code + passkey sign-in, lockout after 5 wrong codes, passkey
  registration, createAccountWithUser), auth/plugin.ts (requireAuth, per-account 429 + retry-after), kv.ts
  (Memory/Redis), routes/auth.ts, app.ts (signed-in scope, `tenant()` helper), deps.ts (fakeable outside world),
  drafts.ts (SqlDraftStore on S3's drafts columns), test/harness.ts, test/auth.test.ts.

## Test results
- `packages/db/test/rls.test.ts`: 8/8 pass with migration 200.
- `apps/api/test/auth.test.ts`: 15/16 pass. The one failure is expected: `GET /v1/me` is not built yet (404 instead of 401).
- `tsc -p apps/api`: clean.

## Left to do
1. Route files `apps/api/src/routes/{sessions,chats,misc}.ts` are placeholders. Planned behaviour (write tests, then workers):
   sessions list/get/start-link (internal.startLink)/privacy picker (upsert chats by jid, delete messages of private
   chats, privacy_done)/kill switch; chats list (cursor, exclude private), PATCH, messages page, send (send guard
   pre-check via core checkSendGuard; only quiet_hours -> queue with notBefore; other reasons -> 422 send_blocked;
   30 sends/min limit), drafts list/send/discard, autopilot activity, delete-for-everyone (48 h window, internal client);
   misc: me, events (listUiEvents), push subscribe, multipart uploads to S3 + `library-parse` / `export-import` jobs.
2. `apps/api/src/socket.ts`: Socket.IO + Redis Streams adapter, JWT middleware, room `account:<id>`, `catchup`,
   LISTEN on channel `ui` (payload `accountId:sessionId:seq`), emit with `io.local` to avoid duplicates across nodes,
   >20 events in 10 s disconnects.
3. `apps/workers`: package.json and deps installed only. Claim loop (LISTEN `inbox` + 1-2 s poll, accounts_with_due_work,
   back-pressure 500 rows / 10 s), human-wins (fromMe live -> cancelPendingForChat + autopilot pause 2 h), draft jobs
   to the brain over HTTP, notify via web-push, dead-letter replay CLI.
4. End-to-end test and two-tenant API leak test.
5. `apps/api/src/main.ts` real wiring (ioredis, S3 client, BullMQ producer, internal HTTP client).

## Contract requests (for the master)
- Add `export * from './inbox'; export * from './outbox'; export * from './ui-events';` to `packages/db/src/index.ts`.
- New NOTIFY channel `ui` (payload `accountId:sessionId:seq`, ids only) so API instances learn of events written by other services.
- New routes: `POST /v1/auth/passkeys/options`, `POST /v1/auth/passkeys` (signed-in passkey registration).
- `config.ts` says S3 port 8333 but docker-compose maps 9000.
- Who creates the `library_docs` / `exports` rows for uploads (S4)? The API currently only generates the id and stores the file at `<accountId>/<id>`.
- Session host / supervisor internal endpoints for delete-for-everyone and start-link are not in a contract yet.
- `send_details` table exists because 001's outbox has no column for `by` / `quotedId`.
