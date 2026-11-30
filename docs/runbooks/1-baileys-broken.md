# Runbook 1: Baileys broken by a WhatsApp update

Plan 13, item 1, and plan 4.15 (engine fallback).

## When to use

- **`SystemSessionsDown`** pages (more than 10% of sessions down at once), or `SystemPipelineStalled` pages
  (oldest unprocessed message older than 5 minutes) and the reconnect logs show one shared cause.
- Many hosts log the same Baileys error, decryption failures that do not clear after reconnecting, or a version
  mismatch against WhatsApp's servers, within one short window and across numbers. That pattern is a library or
  protocol break, not one agent's problem.
- Single numbers failing is **not** this runbook: `AgentWhatsAppDisconnected` and `AgentSessionSilent` go to that
  agent on the morning list.

## Steps

1. **Confirm it is a Baileys problem, not an account problem.** Check `mr_wa_ban_total` and
   `mr_wa_restriction_total`. If bans are the story, use runbook 2 instead.
2. **Record the start time and the affected engine version** in the `alerts` record. Ids and versions only.
3. **Pull the kill switch to "view and draft only" globally.** Agents keep their inbox and drafts; nothing is sent
   from our side (plan 4.13, two-level kill switch).
4. **Do not wipe logins.** A 500 or a decryption failure is not a broken login (plan 4.11); a wipe forces a re-link,
   and re-links can break group decryption.
5. **Tell the agents** (see **Tell**): sending is paused from Mr. Agent, the phone still works, nothing is lost.
6. **Check whether the WAHA fallback (GOWS engine) is proven.** It was stood up in staging with two spare numbers in
   Stage 4 (plan 4.15). If a fixed Baileys release is not likely within the hour, plan the switch.
7. **Switch the affected numbers one at a time** by setting the session's engine (`wa_engine`) to the WAHA engine
   through the session host, never by re-linking on the phone. Watch the WAHA webhook parse for the chosen engine:
   the payload shapes differ between engines.
8. **Verify on the switched numbers** that inbound messages arrive, that a draft is produced, and that one approved
   send goes out from an internal test number, before widening.
9. **Release the kill switch per number** as each one proves healthy. Leave it at "view and draft only" for numbers
   that did not move.
10. **When a fixed Baileys release exists:** pin it, run the soak test (`scripts/soak`) on the local stack, then a
    day on one spare number before moving numbers back.

## Done when

- Every affected number is either connected on a working engine or parked at "view and draft only" with its agent
  told.
- Inbound messages are flowing again and `SystemSessionsDown` and `SystemPipelineStalled` have cleared.
- The incident record says which engine each number is on and why.

## Tell

- **The agents affected:** push in the app, plus the morning list. Wording: "Sending from Mr. Agent is paused while
  we fix a WhatsApp change. Your WhatsApp on the phone is not affected; reply from the phone as usual."
- **Us (on call):** the page already woke you; post a follow-up on the incident thread with the start time, the
  affected engine version and the switch over plan.
- **Everyone else at beta:** a short note on the morning list.
