# Runbooks: index and house rules

Step-by-step guides for the incidents that can hit Mr. Agent. They follow plan section 13 ("Runbooks") and the ban
playbook in plan 4.13. They were written before beta (plan review O5). Read one once before you need it, not during.

| Runbook | Use it when |
|---|---|
| [1 Baileys broken](1-baileys-broken.md) | A WhatsApp update breaks the Baileys engine (plan 4.15). |
| [2 Ban wave](2-ban-wave.md) | Several numbers are restricted, time-locked or banned at once (plan 4.13). |
| [3 Login leak](3-login-leak.md) | Stored WhatsApp logins may have leaked (plan 4.4). |
| [4 Redis or Postgres outage](4-redis-postgres-outage.md) | Redis is down, or Postgres is down, slow or failing writes. |
| [5 Data breach](5-data-breach.md) | Personal data may have been exposed (plan 12). |
| [6 Offboarding](6-offboarding.md) | An agent leaves and their session and data must go (plan 13, item 6). |
| [Ban playbook](ban-playbook.md) | One number is banned or restricted; the guide for the agent. |

## What every runbook has

Each runbook has the same four sections:

- **When to use**: the signal that starts it, including the alert name from `ops/prometheus/rules.yml`.
- **Steps**: numbered, in order. Do not skip steps; if a step does not apply, say so in the incident record.
- **Done when**: the observable condition that lets you close the incident.
- **Tell**: who must be told, by what channel, and what they must hear.

## House rules for everyone on call

1. **Never log message text, phone numbers, JIDs, login keys or tokens.** Log ids only. Anything you paste into a
   ticket, a chat or a call notes doc follows the same rule.
2. **Never restart, log out or re-link a number to "fix" a restriction.** Plan 4.13: that adds suspicious device
   events. The kill switch and the existing session are what you use.
3. **The kill switch has two levels** (plan 4.13): "Approve mode only" (stops autopilot) and "view and draft only"
   (stops all sending). Both exist per number and globally.
4. **Never stop or change the shared Docker services** (`docker-compose.yml`, project `mr-agent`); other work depends
   on them. Never apply Terraform. Never push code while handling an incident unless the fix is reviewed.
5. **Write the incident record** in the `alerts` table (migration 700): what fired, when, what you did, who you told.
   Keep it to ids and timings, never client content.
6. **Unknown legal deadlines are marked "confirm with lawyer".** Do not quote a number you cannot point to.
7. **One agent's problem goes to that agent and the morning work list; a system-wide problem pages us** (plan 4.12).
   Alert routing is in `ops/prometheus/rules.yml` and `ops/alertmanager/alertmanager.yml`.

## Alerts used in these runbooks

From `ops/prometheus/rules.yml`:

- `AgentWhatsAppDisconnected`, `AgentSessionSilent`, `AgentSessionNeedsRelink`,
  `AgentSessionReconnectStorm` (severity agent: push to that agent and the morning list).
- `SystemSessionsDown`, `SystemPipelineStalled`, `SystemDataErrors`, `SystemRestrictionSurge`,
  `SystemBanSurge` (severity page: wakens a person on our side).
- `InboxOldestRowWarning` (warning: morning list only).

The 5-minute pipeline stall and the 10% sessions-down rule are the two pages people will meet most often.

## Checking this folder

`node docs/runbooks/check.mjs` checks that every runbook exists, has the four sections, that the plan's required
steps for each one are present, and that the alert names used here still exist in `ops/prometheus/rules.yml`. Run it
after editing any runbook.
