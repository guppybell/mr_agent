# What is left to build in the backend (plan, 2026-11-30)

## Progress (2026-12-01)

- **Merged:** all seven session branches; the restart message-loss fix (confirmed 8 runs in a row); the claim loop code; instant wake-up; fake WhatsApp mode; brain demo mode; the post-merge fixes (brain tests, API groups tables, push test paths).
- **Running, worker plan `p-mx45f8z5`:** claim loop tests → workers start the claim loop → `scripts/dev-all.mjs` + `scripts/smoke.mjs` (the end-to-end proof).
- **Running, worker plan `p-mx45kcu8` (19 jobs):**
  - wave 0: contract additions;
  - wave 1: recovery of stuck sends; closing sockets on revoke;
  - wave 2: uploads create rows; privacy cache invalidation; Meta webhook mounted; export, library, promise, Meta and media consumers; brain hybrid search;
  - wave 3: service role for RDS; Meta store tests and lock; sign-in hardening;
  - screens: CORS, web app against the real API, and a usability pass that stays black and white.
- **After both:** register the new consumers in the workers' startup; add the web app to `dev-all`; Playwright against the real stack; wave 4 (chaos drills, alerts, runbooks).

Written by the master from the seven sessions' notes (`docs/sessions/*-notes.md` on each branch) and plan v4.3. It starts after all seven branches are merged (see [INTEGRATION.md](INTEGRATION.md)). Building rule: **Cline workers write all code and tests**; Claude only writes contracts and job briefs, and checks results.

## How the remaining work runs

- From the merged branch, not from seven separate sessions: the remaining work crosses the old folder lines, and one place avoids merge clashes. The master launches worker plans directly; at most one Claude helper session (Sonnet, low effort) if a wave needs judgment.
- Lessons applied to every job (from this build):
  - one file of code plus its test per job, about 200 lines of code at most;
  - wall-clock 40 minutes, 60 round trips;
  - vitest and tsc as separate check commands (the combined check passed 25 s, and worker shells cut off at about 30 s);
  - "never leave log files in the repo";
  - a job that fails twice is split smaller and moved to the other model, never dropped silently.
- Kit safety: one worker force-stopped every `node` process on the machine, and two wrote outside their copy (S3 notes). Before wave 1, the master adds a kit protected-command rule (no `taskkill` / `Stop-Process` / `pkill`) with the owner's OK, since kit config is owner-approved.

## Wave 0: contract fixes (master, during the merge)

| # | Fix | Asked by |
|---|---|---|
| 0.1 | `packages/db/src/index.ts`: export inbox, outbox, ui-events (`enqueueSend` etc.) | S2, S3 |
| 0.2 | Local S3 port is 9000, not 8333 (`config.ts`, CONTRACTS) | S1, S2, S4 |
| 0.3 | `queues.ts`: add `metaWebhook`; `config.ts` ENV: `META_VERIFY_TOKEN`, `META_APP_ID`, `DOC_PARSER_URL`, `EMBEDDINGS_URL`; NOTIFY channel `ui` | S2, S4, S6 |
| 0.4 | `api.ts` ROUTES: passkey options/register routes; internal endpoints for supervisor link and host delete-for-everyone | S2 |
| 0.5 | `engine.ts`: a "caught up" event, chat names for the privacy picker, Cloud-only events | S1, S6 |
| 0.6 | `outbox`: `quoted_id`, `by` columns (new 0xx migration); pipeline accepts `<BSUID>@bsuid` jids | S1, S6 |
| 0.7 | `groups` columns the brain expects (`jid`, `size`, `autopilot_large_confirmed`) | S3 |
| 0.8 | Root `tsx` dev dependency; one lockfile | S7 |
| 0.9 | Who creates `library_docs` / `exports` rows: the API, at upload, then queues the job | S2, S4 |

## Wave 1: finish the message path (the beta's critical path)

| Job | What | Was |
|---|---|---|
| 1.1-1.3 | Quarantine: crypto, S3 store, hold-and-release (S1 split) | failed 3 times as one job |
| 1.4 | Outbox sender in the session host (claim, re-run send guard, human-wins cancel, markSent) | failed twice |
| 1.5 | Session host core + `main.ts` (supervisor starts it) | blocked on 1.1-1.4 |
| 1.6 | Session host internal control API (127.0.0.1 + token) | blocked |
| 1.7 | FakeEngine end-to-end: restart with no missed, duplicated or out-of-order messages; logout to needs_relink; quarantine until the picker | blocked |
| 1.8 | Find and fix the ordering race (`inbound.test` seq 101 vs 100 under load); do not weaken the test | open |
| 1.9 | API chat routes: chats, messages, send, drafts, autopilot log, delete-for-everyone (untested start in `cw/j-mx2xfn3o`) | failed twice |
| 1.10 | Workers claim loop with human-wins and back-pressure (`cw/j-mx2zn7tt` fails 10 tests) | failed twice |
| 1.11 | LISTEN/NOTIFY instant wake-up on a direct connection (polling every 1.5 s is the fallback now) | dropped after 2 fails |
| 1.12 | Recover outbox rows stuck in `sending` after a host crash | open (S2) |
| 1.13 | Disconnect sockets when a sign-in is revoked | open (S2) |
| 1.14 | The whole-system end-to-end test on FakeEngine (message in → stored once → draft → approve and autopilot → outbox → sent → echo deduped → socket event) and the two-tenant API leak test | **the gate for wave 1** |

## Wave 2: connect the parts

| Job | What |
|---|---|
| 2.1 | Queue consumers: `media` (session host downloads to S3), `export-import`, `library-parse`, `promise-due`, `meta-webhook` |
| 2.2 | Upload routes create rows and enqueue (0.9); scheduled `sweepRawFiles` (72-hour raw export deletion) |
| 2.3 | Brain reads facts through S4's hybrid search (the `facts` seam), not newest-first |
| 2.4 | Workers call the brain on `PORTS.brain`; brain writes drafts; autopilot sends through the real `enqueueSend` with `notBefore` |
| 2.5 | API mounts S6's webhook plugin at `/v1/webhooks/meta`; webhook processor runs in workers |
| 2.6 | Privacy changes invalidate the session host's private-list cache |
| 2.7 | Start-everything script: all services against the local Docker stack, one command |

## Wave 3: security and correctness

| Job | What |
|---|---|
| 3.1 | RLS on RDS: functions that must see all tenants (`accounts_with_due_work`, S6 owner lookups, S7 system alerts) run as a dedicated role with BYPASSRLS, because on RDS the table owner is not a superuser and FORCE RLS applies to it (S7 finding) |
| 3.2 | S6 store tests (failed twice): definer lookups, append-only `channel_switches`, concurrent switch events |
| 3.3 | S6: a lock so two processors never handle one webhook event twice; encrypt or drop the short-lived signup code; a retention rule for `cloud_webhook_events.payload` (holds message text) |
| 3.4 | S2 weak tests the mutation probe found (login body schema flag, 15-minute email limit); a passkey test with a real assertion |
| 3.5 | S3: remove the database-clock shortcut in the sender-loop count; review the gate keyword lists against real chats once real chats exist |
| 3.6 | S6: media-history placeholder ids must not be dropped by dedupe |

## Wave 4: operations (from S7)

Chaos drills in a separate compose project (ports 56432 / 56379); alert rules, metrics list, the 60-second detection test; runbooks 1-6 and the ban playbook; Terraform for me-central-1 (needs Terraform installed: owner step).

## Owner steps (cannot be done by workers)

1. Install Terraform; install Python + Docling (or let the doc-parser build in Docker).
2. Choose the embedding model (bge-m3 is the candidate).
3. Approve a small real Claude test run (cost first), to check drafts and the autopilot gate beyond the fakes.
4. Spike A: link a spare, aged number (plan Stage 0).
5. AWS account and quotas; Meta business verification; the lawyer questions.

## Size

About 45 worker jobs: wave 0 is master work; wave 1 is 14 jobs, wave 2 is 7, wave 3 is 6, wave 4 is about 10, before retries. Worker cost so far has been well under $1 per session round, so this should be a few dollars (our guess). Time: waves 1-3 are a few hours of worker time if the models are healthy; wave 4 and the owner steps run alongside.
