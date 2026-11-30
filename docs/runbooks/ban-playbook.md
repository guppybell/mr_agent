# Ban playbook: one number is banned or restricted

Plan 4.13 ("Ban playbook"): detect it, stop everything for that number, guide the agent through WhatsApp's in-app
"Request a review", record what happened. Run [runbook 2](2-ban-wave.md) instead if several numbers are hit at once.

## When to use

- A **403 forbidden** disconnect, or a logout (401) together with a ban notice on the phone: that is a ban.
- Error `463` (time-lock or account restriction), `475` (capping) or `479` (stale device session): treat as an
  incident, not a routine log line (plan 4.13).
- A capping warning (`message-capping.update`, status FIRST_WARNING, SECOND_WARNING or CAPPED) or the in-app warning
  that the account may be restricted.
- `AgentWhatsAppDisconnected` or `AgentSessionNeedsRelink` for one number where the agent says WhatsApp shows a
  warning.

## Steps

1. **Detect and confirm which signal it is.** Ban: logout plus ban notice on the phone. Restriction, time-lock or
   capping: the session may still look "working" (plan 4.13), so poll the restriction state, do not trust the socket.
2. **Stop everything for that number.** Set that number's kill switch to "view and draft only"; autopilot is off for
   it. Other numbers are untouched unless runbook 2 applies.
3. **Never restart, log out or re-link to "fix" it.** That adds suspicious device events (plan 4.13). Leave the session
   as WhatsApp left it.
4. **Mark the state.** Ban or restriction: the session is `restricted`; a logout is `needs_relink` and its keys are
   deleted (plan 4.4). In every case a person is alerted.
5. **Give the agent the in-app guide.** Open WhatsApp on the phone: Settings, then Account, then Request a review (use
   the exact wording WhatsApp shows; it changes). Tell them to write it in their own words and to mention nothing about
   Mr. Agent or automation. Appeals often fail; say so honestly.
6. **For a warning rather than a ban, act by level** (plan 4.13): on FIRST_WARNING or error `463`, freeze new-contact
   sends and halve volume; on SECOND_WARNING, error `475` or a visible in-app warning, stop all sends and keep the
   number draft-only for 7 days.
7. **After the state clears,** release the number to "Approve mode only" and keep it inside its own normal sending
   pattern. Mark it as watched for 7 days.
8. **Record what happened:** which signal, when, what was sent in the last day (counts only), what we did, what the
   agent did. Use the `alerts` table.
9. **Offer the official channel once it exists.** After the Cloud API launch, offer to move the number to it; it has no
   unofficial-client ban risk (plan 5.1).

## Done when

- The number's state is set, its kill switch is at "view and draft only" or better per this playbook, and nothing sends
  for it.
- The agent has the review steps in writing and knows a failed appeal is likely.
- A 7-day watch is set if the number recovered, or the loss is documented if it did not.
- The incident record is written.

## Tell

- **The agent who owns the number:** push, then their own message with the review steps. Only their own status.
- **Us (on call):** a person is alerted for every ban or restriction; a ban also goes on the morning list.
- **The lawyer:** when the agent disputes it or a client is involved in the lost chats; the wording we publish about
  it is "confirm with lawyer".
