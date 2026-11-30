# S2 Pipeline + API: notes (2026-11-30). NOT COMPLETE

Test result: 173/173 pass (10 files), tsc clean for packages/db, apps/api, apps/workers.
`node scripts/check.mjs --tsc=packages/db,apps/api,apps/workers packages/db/test apps/api/test apps/workers/test`

## Done
Migration 200; db inbox/outbox/ui-events (+2 fixes); API sign-in and tokens, session routes, events/push/upload routes,
Socket.IO live updates, startup wiring (see apps/api/README.md); worker side jobs (draft, push, replay: apps/workers/README.md).

## NOT done (each failed its first try and one retry)
1. Chat routes (`routes/chats.ts` is a placeholder): chats, messages, send, drafts, autopilot log, delete-for-everyone.
   Untested code is in branch cw/j-mx2xfn3o (chats.ts, send-check.ts).
2. Workers claim loop (`apps/workers/src/pipeline.ts`, incl. human-wins and back-pressure). Branch cw/j-mx2zn7tt fails 10 tests.
3. End-to-end and two-tenant leak tests (need 1 and 2). The brief's "done when" is not met.
Likely cause of the stalls (inferred): the check takes 25 s+ and worker shell commands cut off at about 30 s.
Retry with vitest and tsc run separately, in smaller jobs.

## Faked in tests
Brain (fake HTTP), queues, blob store, session host/supervisor, push sender, drafts table (copy of S3's 300_brain.sql).

## Open issues
- An outbox row stuck in 'sending' after a host crash is never recovered.
- An open socket stays connected after a sign-in is revoked, until its token expires.
- Merged with a known weak spot: tests do not catch changes to the login body schema flag or the 15-minute email-limit window.
- Passkey sign-in is not tested with a real assertion. Real Redis/S3 wiring has only fake-based tests.
- Worker consumers for media, import, library parse and promise reminders are not built (other owners).

## Contract requests
- packages/db/src/index.ts: export inbox, outbox, ui-events.
- NOTIFY channel `ui` (payload accountId:sessionId:seq).
- Routes POST /v1/auth/passkeys/options and /v1/auth/passkeys.
- config.ts says S3 port 8333; docker-compose maps 9000.
- Internal endpoints: session host delete-for-everyone, supervisor link (shapes in apps/api/src/adapters.ts).
- Decide who creates library_docs/exports rows (API stores the file as <accountId>/<id> and queues the job).
