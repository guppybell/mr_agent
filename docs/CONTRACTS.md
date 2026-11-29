# Mr. Agent build contracts (read this first, every session)

Written 2026-11-29 by the master session. All phases of [BUILD-PLAN.md](BUILD-PLAN.md) (v4.3) are being built **at the same time** by seven sessions, each using Cline workers. This file fixes everything the parts share, so they connect without rework when the master integrates them.

## 1. Golden rules

1. **Stay in your folders** (table in section 2). Never edit another session's folders.
2. **Master-owned, read-only for everyone else:** `packages/shared/**`, `packages/core/**` (except the Import session's `export-parser.ts` and one line in `packages/core/src/index.ts`), `packages/db/migrations/001_core.sql`, `packages/db/src/{migrate,tenant,index}.ts`, `packages/db/test/{helpers,rls.test}.ts`, `scripts/check.mjs`, `tsconfig.base.json`, `docker-compose.yml`, root `package.json`, `docs/BUILD-PLAN.md`, this file.
3. **Need a contract change?** Do not edit it. Write the exact proposal in your session's `docs/sessions/<yours>-notes.md` under "Contract requests" and tell the master. Until it is accepted, code against the current contract (an adapter in your own folder is fine).
4. **Build against the contracts, never against another session's unfinished code.** Use fakes: `FakeEngine` style stubs, fake brain responses, in-memory queues, a mock API server. Everything must be testable alone.
5. **Database:** only add migration files in your own number range (section 4). Never alter tables from 001 or another session's range; add your own columns with your own migration only when your notes say the master agreed.
6. **Tenant safety:** every query a service makes goes through `withTenant(pool, accountId, fn)` from `@mr-agent/db`, as `app_user`. Never use the owner role outside migrations and test setup. Never disable RLS.
7. **Privacy:** never log message text, phone numbers, invite codes, tokens or keys. Logs carry ids only.
8. **No real WhatsApp, no real Claude, no real Meta calls in tests.** Tests run offline against fakes plus the local Docker services.
9. **Dependencies** go in your own package's `package.json` (`pnpm add --filter <your package> <dep>`), never the root. The master regenerates the lockfile when integrating.
10. **Commit on your own branch only. Never push, never merge.** The master merges branches in the order of section 6.
11. Cline worker rules: never `git push`; never open `providers.json`, `secrets.json`, `.credentials.json`, `claude-accounts`; workers only get jobs inside this repo.

## 2. Who owns what

| Session | Plan stage | Owns (create freely inside) | Migrations |
|---|---|---|---|
| **S1 Connector** | 1 | `packages/wa-engine/**`, `apps/wa-session-host/**`, `apps/wa-supervisor/**`, prototype fixes in `apps/wa-connector/**` | 100-199 |
| **S2 Pipeline + API** | 2 | `packages/db/src/{inbox,outbox,ui-events,queries}*.ts` + their tests, `apps/api/**`, `apps/workers/**` | 200-299 |
| **S3 Brain + Autopilot** | 3 | `packages/brain/**`, `apps/brain/**` | 300-399 |
| **S4 Import + Library** | 3 (export, library) | `packages/core/src/export-parser.ts`, `packages/importer/**`, `packages/library/**`, `apps/doc-parser/**` | 400-499 |
| **S5 Web screens** | 1-3 screens | `apps/web/**` | none |
| **S6 Meta Cloud API** | 6 | `packages/meta-adapter/**` | 600-699 |
| **S7 Ops + Hardening** | 4 | `packages/waha-adapter/**`, `infra/aws/**`, `scripts/soak/**`, `scripts/chaos/**`, `docs/runbooks/**`, `ops/**` | 700-799 |

Plan stage 7 (native Expo app) is not started: decision D3 keeps screens minimal until the engine works.

## 3. Shared code you import

- `@mr-agent/shared` (`packages/shared/src`): types and constants only.
  - `engine.ts`: **`ChannelAdapter`** (the engine seam), `EngineEvent`, `GroupInfo`. S1 builds Baileys + Fake, S6 builds Cloud API, S7 builds WAHA, all against this.
  - `pipeline.ts`: `IngestInput/Result`, `WorkItem`, `EnqueueSendInput`, `OutboxItem`, and the **names and signatures of the db pipeline functions** S2 implements and S1 and the workers call.
  - `events.ts`: `UiEvent`, `UiEventEnvelope`, Socket.IO event names. Ids only, never text.
  - `queues.ts`: BullMQ queue names, job payloads, job ids.
  - `brain.ts`: `DraftRequest`, `DraftResult`, `GateResult`, `GateReason`, `DISCLOSURE_LINE`. Workers call the brain over internal HTTP.
  - `api.ts`: REST `ROUTES`, `SessionView`, `ChatSummary`, `MessageView`, `DraftView`, `Page`. S2 serves exactly these; S5 consumes exactly these.
  - `config.ts`: `PORTS`, `ENV` names, `BUCKETS`, `NOTIFY` channels, `MIGRATION_RANGES`.
- `@mr-agent/core` (`packages/core/src`): pure logic, already built and tested: `normalizeMessage`, `decideDisconnect`/`backoffMs`/`FailureCounter`, `checkSendGuard`/`autopilotDelayMs`/`typingMs`/`dubaiHour`, `groupAutopilotDecision`/`hasAiMarker`/`isComplaint`/`withGroupDisclosure`/`AI_LINE`. Export parser coming from S4.
- `@mr-agent/db`: `migrate`, `withTenant`; S2 adds the pipeline functions.

## 4. Database

- `001_core.sql` (master): accounts, users, memberships, wa_sessions, persons, person_identities, chats, messages, message_keys, inbox_work, inbox_dead_letters, outbox, ui_events, audit_log, `app_account_id()`, `accounts_with_due_work()`. Forced RLS everywhere.
- Each session adds its tables from plan section 8.3 in its range, with the same RLS pattern (copy the DO block from 001: ENABLE + FORCE + one `tenant` policy with USING and WITH CHECK, then GRANT to app_user). Every new tenant table has `account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE`.
  - S1 (100s): `tenant_keys`, `wa_auth_creds`, `wa_signal_keys`, `session_leases`, `session_egress`, `groups`, `group_members`, `quarantine_batches`, `media_objects`.
  - S2 (200s): `user_devices`, `user_mfa`, `refresh_tokens`, `push_devices`, `labels`, `chat_labels`, `message_receipts`.
  - S3 (300s): `drafts`, `promises`, `style_samples`, `autopilot_counters`.
  - S4 (400s): `exports`, `export_rows`, `library_docs`, `listing_facts` (with `embedding vector(1024)` and tsvector).
  - S6 (600s): `cloud_numbers`, `cloud_webhook_events`, `channel_switches`.
  - S7 (700s): `soak_runs`, `alerts`.
- Tests: `packages/db/test/helpers.ts` gives `createTestDb()` (fresh migrated database, `app` pool as app_user) and `seedAccount()`. Every DB test file must also pass the existing `rls.test.ts` ("every public table has forced RLS").
- Local services: `docker compose up -d` (Postgres 55432, Redis 6379, S3 8333). Shared by all sessions; tests use random throwaway databases, so they never collide.

## 5. How to build and test

- One-time in your worktree: `pnpm install`.
- Checks: `node scripts/check.mjs [--tsc=<your projects>] <your test files>`. Give every package you create a `tsconfig.json` that extends `../../tsconfig.base.json`, and a `package.json` with `"exports": { ".": "./src/index.ts" }`.
- **Cline workers do the building** (skill `cline-worker`): you write the contract and tests for each module, then `cw do`. Before running `cw`, set `MR_AGENT_ROOT` to your worktree path so workers see your installed packages, and use `--check "node scripts/check.mjs --tsc=<proj> <test file>"`.
  - The machine is shared by 7 sessions: **at most 2 worker jobs at a time per session**; use `cw do` (it waits for a free slot), not `cw plan`.
  - Write security-sensitive code yourself (encryption, auth, RLS, send guard wiring, webhook signatures).
- Runtime: services are TypeScript run with `tsx`; no build step yet.

## 6. Integration order (master)

S4 export parser into core → S2 db pipeline → S1 connector → S2 api + workers → S3 brain → S4 importer + library → S6 meta adapter → S7 waha + ops → S5 web. After each merge: lockfile regenerated, every test suite run, then an end-to-end run with `FakeEngine`: message in → stored once → draft → approve or autopilot → outbox → sent → echo deduped → screen event.

Each session finishes with `docs/sessions/<yours>-notes.md`: what is built, how to run it, test results, what is faked, open issues, contract requests.
