# S2 Pipeline + API: notes (2026-11-30, round 3). NOT COMPLETE
Test result: 19/19 test files pass, tsc clean for packages/db, apps/api, apps/workers.
`node scripts/check.mjs --tsc=packages/db,apps/api,apps/workers packages/db/test apps/api/test apps/workers/test`

## Done
Migration 200, db pipeline, sign-in, all session/chat/send/draft/autopilot/delete/events/upload routes, live updates,
startup wiring, worker side jobs, single-item processing, two-tenant API leak test (reported no leak).
Fixed: per-contact send limit never fired; chat settings left autopilot on for private/ai_off chats.

## NOT done
- Workers claim loop (apps/workers/src/pipeline.ts), so nothing processes the inbox. Loop failed twice.
  Retry branch cw/j-mx3id0rf: kit recheck passes its 5 tests, but BLOCKED for 2 stray dbg-view.tmp files, so not merged.
  It covers runOnce only (no start/stop, back-pressure). To finish: take its 2 real files through a clean job.
- Start the loop in workers main.ts, and the end-to-end test: never ran (need the loop). "Done when" not met.
- Instant wake-up on NOTIFY (branch cw/j-mx38a1rl, 1 test fails).
## Worker safety flag
Job j-mx3id0rf wrote debug scripts outside its worktree, into D:/cline-worker. dbg-clock.mjs and dbg-view.mjs
are still there (they use the local test database login); delete them. Not checked: what else those commands touched.
## Faked in tests
Brain, queues, blob store, session host/supervisor, push sender, drafts table (copy of S3's 300_brain.sql).

## Open issues
- History/list/activity cursors cut times to milliseconds: rows within the same millisecond could be skipped (from reading).
- Outbox rows stuck 'sending' after a host crash never recover. Sockets stay open after revocation until token expiry.
- A reused send idempotency key on another chat returns the first chat's message id (same account).
- Weak tests on login schema flag and 15-minute email limit; passkey assertion and real Redis/S3 untested.
- Not built (other owners): media, import, library parse and promise reminder consumers.
- Leak test file not read by the lead.
## Contract requests
Export inbox/outbox/ui-events from packages/db index; NOTIFY channel `ui`; passkey routes in ROUTES; S3 port 8333 vs
compose 9000; internal delete/link endpoints (apps/api/src/adapters.ts); who creates library_docs/exports rows.
