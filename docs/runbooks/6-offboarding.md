# Runbook 6: An agent leaving (offboarding)

Plan 13, item 6.

## When to use

- A brokerage or an agent ends their agreement with Mr. Agent, or an individual agent's access is removed while the
  account stays.
- The owner asks for a deletion, or the retention policy has expired for an account that is no longer active.

## Steps

1. **Identify the sessions and the data.** List the agent's sessions and their ids. Never paste a phone number or a
   client name into the request.
2. **Log the session out.** For each session call `sock.logout()` through the session host. This is a 401: the session
   goes `needs_relink` and sending stops for it.
3. **Delete the login keys at once.** Remove the `wa_auth_creds` and `wa_signal_keys` rows for the session; keep only
   the audit record (session id, time, reason). Do not archive a dead login (plan 4.4, point 7).
4. **Delete or export their data per the retention policy.** Export first if the agent asked for a copy; then delete
   messages, media, drafts, promises, exports and derived samples under the retention window (plan 4.5; the lawyer
   decides the window). Record what was deleted and what was kept and why.
5. **Remove access.** Revoke the user's login, devices and passkeys, and remove the membership. Anyone who could see
   the agent's chats must lose that access too.
6. **Check nothing still sends for that account.** Confirm no queued job can send on the logged-out session; the outbox
   rows for it are cancelled or failed, not retried.
7. **Confirm to the agent in writing** what was logged out, what was deleted, what was kept, and when.
8. **Record** the offboarding in the `alerts` table with ids and times only.

## Done when

- The session is logged out, and its login keys are deleted (only the audit record remains).
- The data is exported (if asked) and deleted or kept exactly as the retention policy and the lawyer say.
- The agent has the written confirmation, and no access or unsent job remains for them.

## Tell

- **The agent (or brokerage owner):** in writing, listing what was logged out, deleted and kept. Legal wording is
  "confirm with lawyer".
- **The lawyer:** when the request is disputed or the retention question is unclear; the window is "confirm with
  lawyer".
- **Us (on call):** add it to the morning list so the deletion is double-checked the next working day.
