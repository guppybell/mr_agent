# Runbook 5: A personal-data breach

Plan 13, item 5, and plan 12 (law and privacy).

Personal data here means chat content, client names, phone numbers, media, drafts and the data we derive from them.

## When to use

- Message content, client data, exports or media may have been seen, copied, sent to the wrong place or lost.
- A log, dashboard or error report turns out to contain message text or phone numbers.
- An AI provider or another supplier tells us of a breach on their side.
- This is also used with [runbook 3](3-login-leak.md) when a login leak may have exposed content.

## Steps

1. **Stop the leak.** Remove the exposed copy, revoke the token or link, and turn off whatever wrote the data (for
   example a log filter that failed). Do not delete the original evidence; copy it somewhere access-controlled.
2. **Find the scope.** Which clients, which accounts, which fields, how long exposed, who could reach it. Counts and
   ids only; do not paste message text or phone numbers into tickets or chat.
3. **Apply the minimum needed.** If the exposed data is still inside Mr. Agent, use delete-for-everyone semantics
   (plan 4.16): delete our copy of text, media and drafts built on it, and record that it was done.
4. **Decide with the lawyer** whether this is a notifiable breach and what content the notice must have. Deadlines
   and the exact form are "confirm with lawyer".
5. **Notify the UAE Data Office immediately if personal data is involved** (plan 12). Our plan says "immediately"
   under federal law; any other timeframe is "confirm with lawyer".
6. **Tell the controllers.** The agent (or brokerage) is the controller under our proposed reading; they need facts
   and timings to meet their own duties. Keep each notice to that agent's own data.
7. **Tell the affected clients** only if the lawyer says their notice is ours to send; otherwise the agent tells them.
8. **Fix the cause** and add a check so the same leak cannot recur (a log filter test, a permission test, a pipeline
   test).
9. **Record** the timeline, scope, notices and fixes in the `alerts` table and in the incident notes.

## Done when

- The leak is closed and the exposed copies are gone.
- The scope is written down and the lawyer has given a yes/no on notification in writing.
- Every controller affected has been told, with facts and timings.
- A fix and a check exist so the same leak is caught next time.

## Tell

- **The lawyer:** first, before any external notice; the notice wording and deadline are "confirm with lawyer".
- **The UAE Data Office:** immediately if personal data is involved; content "confirm with lawyer".
- **The affected agents (controllers):** by phone or direct message, recorded, then in writing.
- **Us (on call):** a page-free but same-hour note to the lead and the owner if this might reach clients.
