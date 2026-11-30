# 60-second detection test (plan 13: "Detect a disconnected session within 60 seconds")

**The promise:** a session that dies is paged or shown on the agent's devices within 60 seconds, measured from the
kill to the notification. **Tested monthly** with a deliberate kill on a pilot session (r20).

## Timing budget (r20 7.4)

| Step | Delay |
|---|---|
| Inbound to database (pipeline) | ~1-2 s |
| Next scrape picks up the change (15 s scrape) | <= 15 s |
| Rule window, `for: 45s` (three bad scrapes) | 45 s |
| Alertmanager `group_wait: 10s` | ~12 s |
| Webhook to push / page | ~5 s |
| **Total** | **~75 s worst case, ~55 s typical** |

Budget: with `for: 45s`, `group_wait: 10s` and a 5 s delivery, the notification is out at about 60 s from the last good
scrape; the check asserts these three values so a regression (60 s scrape, 5 min `for:`) breaks the test loudly.

## Design (60-second drill, one pilot agent who opted in)

1. T=0: pick one pilot session; record `t_kill` from the session host clock.
2. Kill the socket, not the number: drop the host's network to WhatsApp for the session, or `docker kill` the
   session-host container in staging. Never unlink or log out the pilot's real number in production.
3. The session host must report `mr_session_connected 0` (or `mr_session_last_inbound_age_seconds` climbing) on its
   next scrape.
4. Watch the rule: `AgentWhatsAppDisconnected` (`mr_session_connected == 0`, `for: 45s`) -> agent route.
   If the kill takes the whole fleet down it lands in `SystemSessionsDown` -> page instead.
5. Record `t_notify` when the alert reaches Alertmanager's notifier (or the agent's push is observed).
6. Pass when `t_notify - t_kill <= 60 s` and the alert reached the agent AND the morning list, and no page fired
   for a single-agent problem.
7. Restart the session host; the session reconnects (reconnect p95 < 20 s); `AgentWhatsAppDisconnected` resolves and
   the resolved notice reaches the same receivers.

## Pass / fail

- **Pass:** notification within 60 s, routed to the agent and the morning list, no page for one agent, alert resolves
  after recovery, `mr_session_reconnect_seconds` recorded for the run.
- **Fail:** any of: no notification in 60 s, a page for a single agent, the notification is lost on resolve, or the
  reconnect takes longer than 120 s (leaks into real outage territory).

## Anti-cheat rules

- The kill is real (socket or host), never a hand-set metric.
- Timing is from the session host and Alertmanager clocks, not from the test's own sleep.
- Run it with the real 15 s scrape / 45 s `for` / 10 s `group_wait`; a shortened test only proves the math.
- One agent's silent session is the same drill with traffic paused: `AgentSessionSilent` after 30 minutes (4.12), a
  backstop behind the disconnect path.
- Monthly cadence, logged in `alerts` (scope `system` for fleet runs, `agent` for the pilot) so the drill history is
  in the database, ids only, never message text.
