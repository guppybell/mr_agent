# S7 Ops + Hardening: notes (PARTIAL, stopped at the usage limit on 2026-11-29)

Branch: `claude/brave-cray-042bd7`. Nothing pushed or merged.

## Built
- `packages/waha-adapter`: `WahaEngine implements ChannelAdapter` over WAHA's HTTP API (GOWS). Checked against WAHA's docs
  (how-to/sessions, send-messages, events, groups, receive-messages, security) on 2026-11-29.
  - `src/hmac.ts` (lead): webhook HMAC-SHA512 check, constant-time, algorithm pinned, 5-minute replay window.
  - `src/map.ts` (worker): WAHA payloads -> NormalizedMessage / EngineEvent / GroupInfo. Jids are stored Baileys-style
    (`@c.us` -> `@s.whatsapp.net`) so rows match across engines. GOWS and v2 group shapes.
  - `src/engine.ts` (worker, reviewed): sessions, signed webhooks, sendText (463 -> timelock, 475 -> capped, restriction
    event), sendSeen, typing, delete, groups, media (API key only sent to the WAHA host), time-lock/capping polling.
  - `test/mock-waha.ts`: mock WAHA server.
- `packages/db/migrations/700_ops.sql`: `soak_runs`, `alerts` (agent + system scope; system rows invisible to tenants,
  written via `record_system_alert` / `resolve_system_alert`). Forced RLS.
- `scripts/soak/`: `src/ledger.ts` + `src/traffic.ts` (contracts + specs; a worker job was still running at the stop,
  check `git log`), `src/sink.ts` (stand-in for `ingestMessage`, switches to the real one automatically once merged),
  `run.ts` (fake mode against the local stack; real mode with a sent-log from the second account).

## How to run
- `node scripts/check.mjs --tsc=packages/waha-adapter packages/waha-adapter/test/map.test.ts packages/waha-adapter/test/engine.test.ts`
- `node scripts/check.mjs --tsc= scripts/soak/test/ops-migration.test.ts packages/db/test/rls.test.ts`
- After ledger/traffic land: `node scripts/check.mjs --tsc=scripts/soak scripts/soak/test/ledger.test.ts scripts/soak/test/traffic.test.ts`
  and `node_modules/.bin/tsx scripts/soak/run.ts --sim-minutes 60 --speed 120`

## Test results (at the stop)
- waha-adapter map + engine: pass (verified by the worker pipeline twice incl. the merged tree).
- ops-migration (7) + rls (8): 15/15 pass locally.
- soak ledger/traffic: worker job in flight; soak run.ts not yet run end to end.

## Not done yet
- `scripts/chaos/` drills (separate compose project `mr-agent-chaos`, ports 56432/56379; kill host, drop Redis, Postgres
  restart, network cut, duplicate delivery, history out of order, two hosts on one number). Design: fake WhatsApp feed
  with ack + replay, verify with `analyzeSoak`.
- `infra/aws/` Terraform. **Terraform is not installed on this machine**, so `terraform validate` cannot run here.
- `ops/` (alert rules, metrics list, 60-second detection test) and `docs/runbooks/` 1-6 + ban playbook.

## Faked
- WAHA (mock server). sendText's exact response body was not in the docs; the engine accepts three shapes.
- `ingestMessage` (local stand-in until S2 merges).

## Open issues / contract requests
1. Add `tsx` to root devDependencies (it only works now because pnpm hoists it from apps/wa-connector).
2. Under FORCE RLS a non-superuser owner (RDS) is subject to policies; `accounts_with_due_work()` in 001 may return
   nothing on RDS. 700 adds a `system_rows` policy for this reason; master should check 001.
3. `pnpm-lock.yaml` changed by `pnpm install` (new package); left uncommitted for the master to regenerate.
