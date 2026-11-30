# Runbook 4: A Redis or Postgres outage

Plan 13, item 4.

## When to use

- **`SystemDataErrors`** pages (Postgres write failures in the last 5 minutes).
- **`SystemPipelineStalled`** pages (oldest unprocessed message older than 5 minutes) or
  **`InboxOldestRowWarning`** sits in the morning list while the session hosts report connection errors to Redis or
  Postgres.
- A chaos drill (`scripts/chaos`) is running on the separate `mr-agent-chaos` stack and a service is expected to be
  down; use this runbook to check the app behaved, not to "fix" the drill.

## Steps

1. **Check before waking anyone.** Redis down on its own is often recoverable; Postgres down means writes are failing
   and `SystemDataErrors` is the proof. Read the error rate in `mr_db_errors_total` and `mr_redis_errors_total`.
2. **Never stop or change the shared Docker services** (`docker-compose.yml`, project `mr-agent`). Local services are
   not production; production is the managed instance in `me-central-1` (Terraform in `infra/aws/`, applied by the
   owner only).
3. **If Redis is down:** queues and leases stall. Sends stop, which is safe. Session hosts must not steal leases
   blindly; wait or restart only the affected session host processes so they re-acquire a lease cleanly. Do not
   re-link anything.
4. **If Postgres is down or failing writes:** stop all sends by switching the kill switch to "view and draft only";
   the outbox must not retry into a dead database faster than its backoff. Confirm the session hosts keep inbound
   messages buffered or re-delivered by WhatsApp, not dropped.
5. **Fail over** to the standby if it exists, using the documented owner-approved procedure; never apply Terraform
   yourself during the incident.
6. **After a restore, flush caches** (plan 4.4, point 6). Old backups carry stale login keys; if errors persist, ask
   the affected agents to re-link.
7. **Watch recovery in this order:** Postgres accepting writes (`mr_db_errors_total` flat), Redis accepting leases,
   `mr_inbox_oldest_age_seconds` back under 5 seconds, `mr_session_connected` back to 1 for the fleet.
8. **Release the kill switch** to "Approve mode only" and then per number, after the pipeline is flat for 15 minutes.
9. **Record** the outage window, what failed first and what you did, in the `alerts` table.

## Done when

- `SystemDataErrors` and `SystemPipelineStalled` have cleared and the oldest unprocessed message is under 5 seconds
  again.
- Every message that arrived during the outage is processed once: check `mr_inbox_duplicate_total` moved and the
  duplicate count in the database stays zero.
- Sends have resumed for the numbers that were released, and no session was re-linked as a side effect.

## Tell

- **The agents affected:** push and the morning list, only if their sends were paused for more than a few minutes.
  Wording: "Mr. Agent is catching up after a short interruption. Your WhatsApp on the phone was not affected."
- **Us (on call):** the page woke you; keep the incident record current.
- **The owner for anything in `infra/aws/`:** only the owner applies Terraform; ask, do not apply.
