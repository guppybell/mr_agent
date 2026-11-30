# Runbook 2: A wave of restrictions or bans

Plan 13, item 2, and plan 4.13 (anti-ban policy and kill switch).

## When to use

- **`SystemRestrictionSurge`** pages (any restriction or time-lock seen in the last 10 minutes), or
  **`SystemBanSurge`** pages (any ban seen in the last 10 minutes).
- **`AgentSessionReconnectStorm`** on several numbers, or two or more numbers in one window show a restriction, a
  time-lock, a capping warning, error `463`/`475`, or a logout with a ban notice on the phone. One number alone is the
  [ban playbook](ban-playbook.md), not this runbook.

## Steps

1. **Stop all sends.** Switch the global kill switch to "view and draft only".
2. **Stop autopilot everywhere.** It is already stopped by the kill switch; confirm no autopilot job is queued by
   checking the queues drain without new sends.
3. **Assess.** Read the last 24 hours for the affected numbers: sends per hour and per day against each number's
   normal pattern, any broadcast, any status upload, any re-link, any proxy change (plan 4.13 rules). Log counts and
   ids only.
4. **Classify each affected number.** Restriction or time-lock (recoverable), capping warning (recoverable, volume
   too high), ban (logout plus ban notice on the phone). Do not restart, log out or re-link a restricted number.
5. **Check the shared cause.** If every affected number shares one proxy address or one host, treat that host or
   address as suspect and move nothing onto it until it is checked.
6. **Tell the agents** (see **Tell**) with the honest wording: an in-app warning is not a ban, and a restriction
   usually lifts on its own if the number stays quiet.
7. **Give each banned agent the [ban playbook](ban-playbook.md)** step by step, including WhatsApp's in-app "Request
   a review". Appeals often fail; say so.
8. **Recover one number at a time.** After the restriction state clears, release that number to "Approve mode only"
   for 7 days (plan 4.13: after a SECOND_WARNING or ban, draft-only for 7 days) and watch its metrics before the next.
9. **Record everything** in the `alerts` table: which numbers, which signal, which action, which time.

## Done when

- No new restrictions or bans arrive for an hour, and the pages have cleared.
- Every affected agent has been told and has the ban playbook if they were banned.
- Every number is either healthy, under a 7-day watch, or documented as lost, and the incident record is written.

## Tell

- **Every agent whose number was affected:** push and the morning list, one message per agent, with their own status
  only. Never put another agent's number or name in it.
- **The whole beta cohort:** a short note that sending is paused while we investigate, if more than a handful were
  hit.
- **The lawyer, when a ban is disputed or a client complains in writing:** confirm the wording of what we promise
  with lawyer before replying in writing.
- **The lead/beta owner:** a direct message with totals, not with client content.
