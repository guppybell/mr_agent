# S2 Pipeline + API: notes (2026-11-30, round 2). NOT COMPLETE

Test result: 226/226 pass (15 files), tsc clean for packages/db, apps/api, apps/workers.
`node scripts/check.mjs --tsc=packages/db,apps/api,apps/workers packages/db/test apps/api/test apps/workers/test`

## FIX FIRST (found reading merged code, not fixed)
apps/api/src/send-check.ts clamps toContactLastHour to 3, so the 4-per-contact-per-hour send limit never fires.
Pass the real count and add a test that the cap blocks.

## Done
Migration 200, db pipeline, sign-in, sessions, events/push/upload, live updates, startup wiring, worker side jobs.
Round 2: send message, draft list/send/discard, autopilot log, delete-for-everyone, send-limit helper (see bug),
workers' single-item processing (not yet called by anything).

## NOT done
- Chat list, chat settings (PATCH) and message history routes (chat-list.ts is empty). Branch cw/j-mx38a7ot (failed).
- Workers claim loop. Branch cw/j-mx3f9acl (failed, has stray files). Wake-up helper: cw/j-mx38a1rl (1 test fails).
- End-to-end test and two-tenant API leak test: never ran. The brief's "done when" is not met.
Stopped because the kit's shared $5 daily cap was reached ($5.29, UTC day); not overridden. Claim loop retry never started.

## Faked in tests
Brain, queues, blob store, session host/supervisor, push sender, drafts table (copy of S3's 300_brain.sql).

## Open issues
- Outbox rows stuck 'sending' after a host crash are never recovered. Sockets stay open after revocation until token expiry.
- A reused send idempotency key on another chat returns the first chat's message id (same account only).
- Weak tests on login schema flag and 15-minute email limit; passkey assertion and real Redis/S3 untested.
- Not built (other owners): media, import, library parse and promise reminder consumers.

## Contract requests
Export inbox/outbox/ui-events from packages/db index; NOTIFY channel `ui`; passkey routes in ROUTES; config S3 port 8333
vs compose 9000; internal delete/link endpoints (apps/api/src/adapters.ts); who creates library_docs/exports rows.
