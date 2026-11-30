# Mr. Agent metrics (ops)

From plan 13 (Monitoring). Every metric is prefixed `mr_`, uses base units (seconds, bytes), uses `_total` on
counters and `_seconds` / `_bytes` suffix on units. **No label ever holds a chat id, phone number, JID, session id or
user id** (unbounded labels; Prometheus naming guide, r20). Per-agent and per-session views live on dashboards built
from logs and traces, not on metric labels. Every metric used in `ops/prometheus/rules.yml` is listed here.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `mr_session_connected` | gauge 0/1 | `version` | 1 while the socket is open. 0 means the session is down. |
| `mr_sessions_total` | gauge | `version` | number of sessions the fleet is tracking (denominator for the 10% rule). |
| `mr_session_disconnect_total` | counter | `version`, `reason` (enum text, not a code) | every disconnect, by cause (`loggedOut`, `forbidden`, `connectionReplaced`, ...). |
| `mr_session_reconnect_seconds` | histogram | `version` | reconnect latency (the 20 s p95 target). |
| `mr_session_last_inbound_age_seconds` | gauge | `version` | seconds since the last inbound event; silent-session detection. |
| `mr_wa_message_received_total` | counter | `version`, `type` (notify/append), `chat_type` (dm/group) | inbound throughput. |
| `mr_wa_message_sent_total` | counter | `version`, `chat_type`, `result` (ok/failed) | outbound, with failures. |
| `mr_inbox_oldest_age_seconds` | gauge | none | age of the oldest unprocessed `inbox_work` row; pipeline stall detector (5 min page). |
| `mr_inbox_duplicate_total` | counter | `version`, `source` (live/replay/history/retry) | dedupe events (0 rows in the DB is the proof). |
| `mr_message_end_to_end_seconds` | histogram | `stage` (intake/db), `chat_type` | phone to database latency (the 5-second promise). |
| `mr_db_errors_total` | counter | `op`, `code` | Postgres errors (data errors; a page). |
| `mr_redis_errors_total` | counter | `op` | Redis errors. |
| `mr_queue_dead_letter_total` | counter | `queue`, `reason` | poison jobs after retries. |
| `mr_ai_draft_seconds` | histogram | `model`, `lang` | draft latency. |
| `mr_ai_tokens_total` | counter | `model`, `direction` (input/output) | cost. |
| `mr_ai_draft_failed_total` | counter | `model`, `reason` (timeout/429/invalid_json) | brain health. |
| `mr_ai_draft_feedback_total` | counter | `verdict` (accepted/edited/rejected) | the real quality signal. |
| `mr_wa_capping_status` | gauge | `version` | WhatsApp capping/time-lock status as a first-class signal. |
| `mr_wa_restriction_total` | counter | `version`, `kind` (restriction/time_lock/capping) | restrictions seen (surge detector). |
| `mr_wa_ban_total` | counter | `version` | bans seen (surge detector; page). |

## Queries the alerts use

- Fleet down share: `1 - avg(mr_session_connected)` (more than 10% down = `< 0.9`).
- Pipeline stall: `max(mr_inbox_oldest_age_seconds) > 300`.
- Data errors: `increase(mr_db_errors_total[5m]) > 0`.
- Surge of restrictions or bans: `increase(mr_wa_restriction_total[10m]) > 0 or increase(mr_wa_ban_total[10m]) > 0`.
- Oldest row warning: `mr_inbox_oldest_age_seconds > 5` (warning; the 5-second pipeline promise).
