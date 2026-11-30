# Runbook 3: A leak of stored logins

Plan 13, item 3, and plan 4.4 (storing the WhatsApp login safely).

The stored login is the most sensitive thing we hold: anyone with it can read and send as the agent (plan 4.4).

## When to use

- A key store, KMS agent key, backup or database dump is exposed, copied or seen by someone who should not have it.
- **`SystemDataErrors`** or **`AgentSessionNeedsRelink`** for many sessions at once together with signs of unauthorised
  use.
- A CloudTrail alert on unusual KMS decrypt volume, or an alert that a host unlocked keys for sessions it does not hold
  a lease on (plan 4.4, point 8).

## Steps

1. **Stop sending at once.** Switch the global kill switch to "view and draft only".
2. **Contain.** Revoke the exposed credentials (host role, database role, KMS grant) and, if the exposure is live,
   cut the path that leaked. Do not delete evidence.
3. **Log every session out.** For each affected session call `sock.logout()` through the session host. A logout is a
   401: mark the session `needs_relink` and **delete** the login's keys immediately (plan 4.4, point 7). Keep only the
   audit record: session id, time, reason.
4. **Rotate keys.** Rotate the KMS master key and re-encrypt every agent key with a new agent key, bumping
   `dek_version` (plan 4.4, point 3). Rotating the master key alone does not fix a leaked agent key.
5. **Flush caches.** Clear the in-process key caches and the Redis caches, so no stale key survives in memory.
6. **Ask the agents to re-link**, one message each, and have them check the linked devices on their phone and remove
   anything they do not recognise.
7. **Tell the agents what happened** in plain words (see **Tell**).
8. **Decide whether personal data was involved.** If logins alone leaked, say so; if message content or client data
   leaked with them, also run [runbook 5](5-data-breach.md).
9. **Notify the UAE Data Office immediately if personal data is involved** (plan 12). Our plan says "immediately"
   under federal law; any other timeframe is "confirm with lawyer".
10. **Record** the timeline, the scope, the rotations and who was told in the `alerts` table.

## Done when

- Every leaked login is dead: its keys are deleted and its session is `needs_relink`.
- New agent keys are in use under a rotated master key, and caches hold nothing old.
- Every affected agent has been told and given the re-link steps.
- The breach-notice question has a written answer, with the lawyer if personal data was involved.

## Tell

- **Every affected agent:** push plus an in-app notice. Wording: "We found a security problem and logged your WhatsApp
  out of Mr. Agent. Please re-link and check the linked devices on your phone. We will not use anything from your chats
  for anything else."
- **The UAE Data Office:** immediately if personal data is involved; the exact form and content are "confirm with
  lawyer".
- **The lawyer:** as soon as personal data may be involved; the notice wording is "confirm with lawyer".
- **Us (on call):** the page already woke you; keep the incident thread updated with ids, times and rotations only.
