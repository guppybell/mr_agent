# S7 Ops + Hardening: notes (2026-11-30)
Branch `claude/brave-cray-042bd7`. Nothing pushed or merged.

## Done
- `packages/waha-adapter` (WahaEngine, signed webhooks, mock WAHA server). WAHA docs checked 2026-11-29.
- Migration `700_ops.sql` (soak_runs, alerts, forced RLS). `scripts/soak/` harness, tests, README.
- `infra/aws/` Terraform + check.mjs; `ops/` alert rules, metrics, detection test; `docs/runbooks/` 1-6 + ban playbook.
- `scripts/chaos/`: code and offline tests only.

## NOT done
- Chaos drills do NOT run for real: compose.ts omits `compose` from the docker argv ("unknown shorthand flag: 'p'").
  The network-cut command is also invalid and run.ts copies migrations needlessly. The fake-runner tests miss this.
  Two fix attempts failed (job j-mx3fq1o7; 93fc04a merged without fixing it). Done-when "chaos runs on local stack" is unmet.
- `terraform validate` never ran: Terraform is not installed. check.mjs only parses the .tf text (39 checks).
- ops/ and runbooks are checked by their own worker-written scripts; no promtool/amtool run; not human-reviewed.

## Tests (2026-11-30; unit tests re-run after the chaos fix attempts, same result)
- 137/137 pass (waha, soak, chaos offline, RLS) + type checks. infra, ops, runbook checks pass.
- Soak fake run, 60 sim-minutes, 3 profiles: PASS, 2027 sent/stored, 0 missed/duplicated/out of order.

## Faked
WAHA (mock; sendText response shape unconfirmed), ingestMessage (local stand-in until S2 merges), WhatsApp traffic.

## Contract requests
1. Add `tsx` to root devDependencies. 2. Check 001's `accounts_with_due_work()` under FORCE RLS with a non-superuser
owner (RDS). 3. `pnpm-lock.yaml` left uncommitted for the master.
