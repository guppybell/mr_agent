# Review of Build Plan v4, with proposed changes

Date: 2026-11-28. Reviews [BUILD-PLAN.md](BUILD-PLAN.md) (v4, commit `f8bcd17`). Nothing here has been applied to the plan yet. Each change is marked:
- **Correction:** the plan states something wrong; fix it.
- **Gap:** something the plan needs but does not have.
- **Decision:** a choice that is yours to make.

## How this review was done

The question asked was: who would have to approve this plan before money and an agent's phone number are put on it, and what would each of them refuse to sign? Eight reviewers were imagined, each with a "would block on" list. Their findings are below, merged and ranked.

| Reviewer | Would block the plan if… |
|---|---|
| Someone who has run hundreds of Baileys sessions in production | sessions get banned or go silent, history floods the servers, or anything the plan assumes about WhatsApp is untested |
| Backend reliability engineer | a message can be lost, doubled, reordered, or sent twice, or a design rule contradicts the database's own rules |
| Security reviewer | stolen WhatsApp logins, a poisoned library, or a weak Mr. Agent login could hand an attacker hundreds of agents' WhatsApp |
| Ops engineer (and the one person on call) | the system cannot be run, deployed and paged by one person without burning out |
| Product advisor / investor | we build for 4 months before learning whether agents will accept the ban risk, or the price does not cover the cost |
| UAE data-protection lawyer | the plan assumes a legal basis, data location or contract position that is not established |
| AI engineer | drafts are slow, expensive, wrong or fragile because model settings are missing |
| A busy Dubai agent | onboarding is long, the first week is useless, or the product blocks what they do every day (follow-ups, groups) |

**Checks behind the findings:**
- 6 Cline worker jobs re-checked 69 of the plan's load-bearing facts against original sources (Baileys source code, GitHub issues, WhatsApp and Meta docs, WAHA, AWS, Postgres, Socket.IO, npm, legal sources). They were told to try to disprove each fact. Results are in section 1.
- The Claude facts were checked against Anthropic's own reference.
- Baileys' type files were spot-checked by hand.

## Verdict

The plan is thorough, honest about uncertainty, and its core architecture is sound: Postgres as the single source of truth, one owner per session, an engine seam, and human approval on every send. Three things would stop a careful reviewer signing it as it stands:
1. **It takes the biggest risk first, and learns about it last.** The riskiest action, an unofficial client *sending* from an agent's own number, ships in the first beta. We only learn whether agents accept that risk after about 4 months of building.
2. **A handful of real design holes** in the message pipeline and the AI settings. Each is small to fix on paper but expensive to discover in production.
3. **Missing business basics:** a cost-per-agent model, customer validation, kill criteria, and the brokerage visibility rules that plan v1 had and v4 dropped.

The top proposals below change the launch shape, not the architecture.

---

## 1. Fact verification results

### 1.1 Scorecard

| Check | Claims | Confirmed | Partly | Refuted | Unclear | Report |
|---|---|---|---|---|---|---|
| Baileys source code (tag v7.0.0-rc14) | 9 | 6 | 3 | 0 | 0 | [v1](research/verify/v1-baileys-source.md) |
| Baileys GitHub issues the plan cites | 16 | 15 | 1 | 0 | 0 | [v2](research/verify/v2-baileys-issues.md) |
| WhatsApp help centre and Meta docs | 12 | 11 | 1 | 0 | 0 | [v3](research/verify/v3-whatsapp-meta-docs.md) |
| WAHA, anti-ban numbers, licences | 17 | 13 | 1 | **3** | 0 | [v4](research/verify/v4-waha-and-ban-numbers.md) |
| Infrastructure facts (Postgres, Socket.IO, AWS, models, tools) | 14 | 13 | 1 | 0 | 0 | [v5](research/verify/v5-infra-facts.md) |
| Security and law | 8 | 4 | 3 | 0 | 1 | [v6](research/verify/v6-security-legal.md) |
| Claude models, prices, caching (Anthropic's reference) | 12 | 10 | 1 | 0 | 1 | this review |

The plan's research holds up well. Nearly every Baileys issue number, WhatsApp rule and Meta limit it cites is real and says what the plan claims. The misses below are few, but some of them change the design.

### 1.2 What the checks changed

| # | Finding | Verdict | Effect on the plan |
|---|---|---|---|
| F1 | **A custom device name loses the full-history identity.** In Baileys' source, the second part of the browser setting decides the platform type. `Browsers.macOS('Mr. Agent')` registers as **Chrome**; only the exact word `'Desktop'` registers as a desktop device, which is what gets the larger history. | REFUTES the plan's "readable name *and* desktop history" (4.2, 4.3) | **Correction (C1).** Choose `Browsers.macOS('Desktop')` for the larger history and tell agents to look for "Desktop" in Linked devices, or keep "Mr. Agent" and accept less history. Recommended: `'Desktop'`, since groups and voice learning are why we take history at all. |
| F2 | **Code 500 ("bad session") is often a mislabelled routine stream error.** Issues #2899 and #2858: an unacknowledged status message triggers a stream error about every 50 minutes, and Baileys reports it as 500. | Confirms the issues; REFUTES the plan's handling | **Correction (C2).** Section 4.11 says "500: retry twice, then treat as logged out", which would force needless re-links, and re-links can break group decryption (#2884). Treat 500 as a normal reconnect with backoff, never wipe the login on it, and expect a reconnect roughly every 50 minutes on rc14. |
| F3 | **The anti-ban numbers 25 per hour, 200 per day and a 1-2 week warm-up are not on WAHA's page.** WAHA does say: 30-60 seconds between messages, at most 4 per hour per contact who replied, stop for an hour after a "package" of sends, and 5-10 spam reports can get you banned. | 3 REFUTED | **Correction (C3).** Relabel 25/200/warm-up as our own unsourced caution, and make W2 (limits based on the agent's own history) the main rule. |
| F4 | **Our sent messages cannot be told apart from phone-typed ones by their id.** Baileys ids start with `3EB0`, but so do many phones' ids. | PARTLY | **Correction (C4).** "Sent from the phone" = an own-side message whose id is not in our outbox. This drives the phone-activity reminder and the "human wins" cancel rule. |
| F5 | **Read receipts already respect the agent's privacy setting.** Baileys' `readMessages` sends a private "read-self" receipt when the agent has read receipts off. | CONFIRMED | Proposal W4 becomes simply: only ever use `readMessages`, never the lower-level receipt call. |
| F6 | **Some WhatsApp Business-app accounts currently fail to link at all**, a server-side change also hitting whatsmeow (#2935, open). | CONFIRMED | **Gap (G1).** Onboarding must handle a failed link calmly (retry later; offer QR vs code) and log it; it is not always our bug. |
| F7 | **Fake "Baileys" packages that steal WhatsApp sessions are real.** "lotusbail", 56,000 downloads (Koi Security, December 2025), copied every message and **linked the attacker's own device** with a built-in pairing code. Also: the npm name `baileys` is published by an individual maintainer account, not the WhiskeySockets organisation, though rc14 carries a signed provenance record. | CONFIRMED / PARTLY | **Gap (strengthens P10).** Check that the provenance record points to the WhiskeySockets/Baileys repository, or build from the tagged GitHub source ourselves. Ask agents to check Linked devices for unknown devices at onboarding and monthly. |
| F8 | **WhatsApp's terms also forbid charging for its services without permission**, besides automation and reverse engineering. No named lawsuit against a WhatsApp-automation vendor was found; WhatsApp states a policy of legal action, and its NSO case rested partly on its terms. | CONFIRMED / PARTLY | **Gap (L3 updated).** Selling a Baileys-based product sits close to the "charge for our Services" line. The lawyer question: what is the company's own exposure, not just the agents'? |
| F9 | **UAE law (PDPL) also allows processing needed to take steps a client asked for before a contract**, besides consent. Free zones DIFC and ADGM have their own laws, and data moving between the mainland and those zones counts as a transfer. Breach notice is "immediately" under federal law; "72 hours" is the ADGM rule. Whether the executive regulations are issued is unclear. | CONFIRMED / PARTLY / UNCLEAR | L1, L2 and L4 confirmed as lawyer questions, with the wording corrected. |
| F10 | **Claude API inference can be pinned only to "us" or "global"**, not the UAE. | CONFIRMED (Anthropic reference) | **Correction (C5).** Section 9 must say client messages are processed outside the UAE unless another route is proven (see v5 for Bedrock). |
| F11 | **Coexistence is listed by vendors at "up to" 20 messages per second**, and has more limits than the plan lists: no blue badge, no Calling API, live location off. Meta pricing changed again on 1 October 2026 (5 categories, AED billing available). | CONFIRMED | Minor additions to plan section 5. |
| F12 | **WAHA is maintained mainly by two people** (475 open issues), not one. Evolution API's telemetry is stated, but "on by default" is not shown in its README. | PARTLY | Minor wording fixes in plan 4.15. |
| F13 | **Baileys' "native binary" is WebAssembly bundled inside the package**, so there is no per-platform install risk; it runs wherever Node 20+ runs. | PARTLY | None (good news for ARM servers). |
| F14 | Issue #2658 (phone warning) was **closed by a stale-bot, not fixed**, and describes an in-app alert, not a toast. | PARTLY | Cite it as a past report only. |

| F15 | **Amazon Bedrock lists the current Claude models (Sonnet, Opus, Haiku 5.5) in the UAE region, me-central-1.** Bedrock offers in-region, geographic and global modes; only in-region keeps data in the UAE. | CONFIRMED (listing); in-region mode to be confirmed in the console | **Correction to C5:** UAE-resident drafting is possible through Bedrock in-region. Build the brain for both the Claude API and Bedrock; decide with the lawyer. |
| F16 | **Socket.IO's Redis Streams adapter supports built-in connection-state recovery and survives Redis disconnects;** the classic Redis adapter does not. | CONFIRMED | Use the Redis Streams adapter; keep our own cursor for long gaps. |
| F17 | **Postgres: a unique key on a partitioned table must include the partition column.** PgBouncer transaction mode does not support `LISTEN` (sending `NOTIFY` is fine). NOTIFY payloads must be under 8,000 bytes. | CONFIRMED / PARTLY | P7.1 and P7.2 confirmed; wording refined. |
| F18 | **AWS: every public IPv4 address costs $0.005 an hour; the default limit is 5 Elastic IPs per region; several private addresses per network card, each with its own Elastic IP; Node supports `localAddress`.** | CONFIRMED | W1 confirmed as designed. |
| F19 | **Tools:** `bge-m3` gives 1024-number embeddings and is multilingual; Docling is Python-only; self-hosted Langfuse v3 needs ClickHouse; Expo's push service processes data in the US; iOS web push needs the home-screen install and iOS 16.4+. | CONFIRMED | P9.6, P9.7, O2 confirmed. |

**Status: applied.** Every **Correction** and **Gap** in this review was applied to [BUILD-PLAN.md](BUILD-PLAN.md) v4.1 on 2026-11-29. The **Decisions** (P1, P4, P5's choice of rule, O2, S1, and the lawyer questions) were added to the plan's section 17 as Q11-Q16, with recommendations, and are **not** applied until you decide.

---

## 2. Top 10 proposed changes (most important first)

### P1 (Decision) Launch the beta as "read, draft, and send from your phone"; turn on sending from Mr. Agent later

> **Owner's decision, 2026-11-29: not taken.** Mr. Agent sends replies itself from launch (plan D7), and agents choose per chat between Approve mode and Autopilot (plan D8). The ban and accuracy risks this proposal aimed to reduce are handled instead by the autopilot gate, pacing, the number's own volume pattern, warning-signal switch-offs and the two-level kill switch (plan 4.10, 4.13, 9).

**Reviewers:** Baileys operator, product advisor, lawyer, agent.

**Why:**
- Every source agrees that bans are driven mainly by **sending** behaviour (r08). A linked device that only reads looks much more like an ordinary WhatsApp Web user. That it is lower risk is a reasonable inference, not a published fact (UNVERIFIED), and reading through an unofficial client still breaks WhatsApp's terms.
- In the current plan, week 1 of every new agent (the warm-up week) is useless, because nothing can be sent.

**Change:** in beta, the Send button opens WhatsApp on the agent's phone with the draft already typed in, using WhatsApp's own click-to-chat link `https://wa.me/<number>?text=<draft>`. The agent taps send in WhatsApp itself. Our linked device sees the message arrive (the echo) and marks the draft as sent. For groups, where click-to-chat cannot open an existing group, the button copies the draft and the agent pastes it.

- **Phase 2:** for agents who opt in after some clean weeks (for example 4), turn on "Send now" from Mr. Agent for one-to-one replies, with the full send guard.
- **Phase 3:** group sending.

**Costs:** one extra tap per reply, and a copy-paste for groups. This needs testing with real agents, and P2 covers that.

**Gains:** the beta ships about 3 weeks earlier (our guess), because pacing, caps, the typing indicator and restriction handling come off the beta's critical path. Every agent gets value from day 1, and the first beta tells us about reliability and draft quality without betting agents' numbers on sending.

### P2 (Gap) Ask 10-15 agents before building: would you link your main number?

**Reviewers:** product advisor, agent.

The whole Web-only bet rests on agents accepting WhatsApp's ban warning for their business number. Nobody has asked them. In Stage 0, show 10-15 Dubai agents the actual consent text (section 4.2), plus the "send from your phone" flow from P1. Ask:
- Would you link your number?
- How many client messages do you send a day?
- How do you use groups?
- What would you pay?

This takes about a week of conversations, against roughly 4 months of building. If most agents say no, we learn it now.

### P3 (Gap) A cost-per-agent model, and a cheap first step that decides whether to draft at all

**Reviewer:** product advisor.

The plan never adds up what an agent costs us.

**AI cost per draft:** rough sums from verified Sonnet 5.5 prices ($2 per million input tokens, $10 per million output tokens, $0.10 per million for cached reads). The assumptions are ours: about 3,000 cached tokens of rules and style, about 3,500 fresh tokens of chat and facts, and about 400 output tokens including some thinking at low effort. That gives **about $0.01 per draft**.
- 100 drafts a day is about $1 a day, roughly $30 a month per agent.
- 50 drafts a day is about $15 a month.

**Other costs per agent:**
- an Elastic IP (one dedicated public IP address): about $3.65 a month at $0.005 per hour (confirmed, F18);
- servers: about $1-3 a month at scale;
- shared database, cache and storage: a fixed cost that dominates while the beta is small.

**Against the price:** v1's founding price was AED 149-199, about $40-54 a month. Margins are **thin for busy agents**.

**Changes:**
1. A Haiku 5.5 step (about 20 times cheaper per input token) first decides whether a reply is needed at all ("ok, thanks" needs none) and whether the simple model can handle it. Sonnet is only called when needed.
2. Use the Message Batches API, at half price, for the nightly style-guide rebuild and eval runs.
3. Put a fair-use draft cap per plan.
4. Measure real cost per agent from day 1 of beta.

All figures are UNVERIFIED estimates until measured.

### P4 (Decision) Kill criteria and success measures for the beta, written before it starts

**Reviewers:** product advisor, lawyer.

Examples to adopt or change:
- **Stop the Web channel:** any permanent ban in the first 4 weeks, or more than 1 in 15 numbers restricted, pauses Web-mode sending for everyone and triggers a rethink. Options then are official-only, read-only, or a different market.
- **Continue:** at least 40% of drafts sent with little or no editing by week 4, at least 60% of beta agents still using it weekly, and zero wrong prices.
- **Reliability:** the soak-test gates (plan section 13) also hold in production for 2 weeks.

### P5 (Gap) Who in a brokerage can see what (this was in plan v1 and was lost)

**Reviewers:** lawyer, backend engineer.

Plan v1 listed "brokerage visibility" as a decision needed in the database design from day 1. v4 has `accounts` and `memberships`, but no rule. Questions to settle before Stage 1 (row-level security depends on the answers):
1. Can a brokerage owner read an agent's client chats?
2. Never their personal chats?
3. What happens to the chats and leads when an agent leaves the brokerage?
4. Who is the data controller in each case?

**Recommendation:** each agent's chats are visible only to that agent by default. The brokerage sees leads and statistics, not message text, unless the agent shares a chat.

### P6 (Gap) Live messages that arrive before the privacy picker is finished

**Reviewers:** lawyer, backend engineer.

The plan quarantines **history** until the agent marks private chats. But live messages also start arriving the moment the phone is linked. The privacy gate cannot know yet which chats are private, so those messages would be stored unfiltered.

**Change:**
- Until the picker is complete, **all** incoming messages also go to quarantine, and no drafts are made.
- Chat names and contact names (no message text) are extracted at once, so the picker can show them.
- Raw quarantine chunks are stored encrypted in S3, not as Postgres rows, because a full history can be gigabytes. An S3 rule deletes them after 72 hours.

### P7 (Gap) Pipeline holes the database itself would reject

**Reviewer:** backend engineer.

1. **Monthly partitions vs the duplicate check.** Postgres requires a unique key on a partitioned table to include the partition column (confirmed, F17). Partitioning `messages` by month would therefore stop the `(session, message id)` duplicate check working across months. **Change:** keep a small, unpartitioned `message_keys` table as the duplicate ledger, or partition by session instead of by month.
2. **Wake-up calls through a connection pooler.** The plan uses Postgres `LISTEN/NOTIFY` and also suggests a connection pooler. A pooler in transaction mode (PgBouncer) does not support `LISTEN` (confirmed, F17; sending `NOTIFY` through it is fine). **Change:** every listener keeps one direct, unpooled connection.
3. **Who actually sends.** The plan writes outgoing messages to an outbox table but never says who reads it. Only the session host holds the WhatsApp connection. **Change:** each session host claims outbox rows for the sessions it owns. It re-runs the send guard at the moment of sending, because a restriction may have started since the agent tapped Send. It cancels a queued send if the agent replies from the phone first.
4. **One duplicate key, not two.** Replace the two overlapping unique keys with one, `(session_id, wa_message_id)`, after resolving the chat to its single canonical id.
5. **Processing order vs display order.** `seq` decides processing order. The screen sorts by WhatsApp's timestamp, then `seq`. History rows are backfill: they get no processing number and are never drafted.
6. **The live-update cursor has a hidden race.** A global id counter lets a screen skip an event that commits late. The plan's per-account counter avoids that, but it makes every agent in a brokerage wait on one counter row. **Change:** use one counter per session (per agent number).

### P8 (Gap) Honour deletions, edits, disappearing messages and view-once

**Reviewers:** lawyer, agent.

The plan stores messages but never handles what clients do to them afterwards. **Change:**
- **Delete for everyone:** when a client or the agent deletes a message for everyone, delete our copy (text and media) and any draft built on it.
- **Edits:** update the stored text.
- **Disappearing messages:** in chats with a timer, our copy expires on the same timer.
- **View-once media:** never stored.

This is basic trust and data minimisation, and the lawyer will ask about it.

### P9 (Correction + Gap) The AI settings the plan leaves out

Reviewer: AI engineer. Checked against Anthropic's reference.

1. **Thinking and effort.** Sonnet 5.5 runs "adaptive thinking" by default, at effort `high`. It cannot be switched off with `disabled`, which returns an error; the options are a lower effort or the `between_tools` mode. Thinking tokens are billed as output. Without settings, drafts will be slower and costlier than the plan's 4-second target assumes. **Change:** set effort explicitly (start at `low` for chat-style drafts, the level Anthropic's guidance suggests for chat), measure against the eval set, and only raise it where quality needs it. Haiku 5.5 defaults to `medium`; set `low` for classification.
2. **Refusals.** Sonnet 5.5 can decline a request (`stop_reason: "refusal"`). The pipeline must show "couldn't draft this one" rather than fail silently. Anthropic recommends a server-side fallback setting for this model.
3. **Structured outputs.** Lead extraction and tags must use `output_config.format`. The older tricks are rejected: pre-filling the answer, or forcing a tool.
4. **Where the AI runs (correction).** The Claude API can pin where it runs only to `"us"` or `"global"`. There is **no UAE option**. The plan's section 9 suggests Bedrock as a UAE route; **update (F15): Bedrock does list the current Claude models in the UAE region**, so UAE-resident drafting is possible if in-region inference is confirmed for them. Build for both and decide with the lawyer.
5. **Tokenizer note (correction).** "Newer models produce about 30% more tokens" compares models from Opus 4.7 onwards with older models, so it does not add cost on top of current prices. Replace it with "measure prompts with token counting".
6. **No embedding model is chosen.** The library uses 1024-number embeddings, but nothing produces them, and Anthropic has no embedding model. **Candidates:** a self-hosted multilingual model such as BAAI `bge-m3`, which makes 1024-number embeddings, supports Arabic and can run inside the UAE (confirmed, F19), or a hosted API. Test both on Arabic listing questions.
7. **Docling is Python** (confirmed, F19). Our stack is TypeScript, so this means a small Python service, or another parser.
8. **Where the 300 test chats come from.** Nobody has them yet. Plan about a week: generate candidates with Claude, have 2-3 agents correct them, and add consented beta chats later.

### P10 (Gap) Security basics for something that controls hundreds of WhatsApp accounts

**Reviewer:** security.

1. **Threat model.** The worst case is someone stealing the stored logins, which gives them every agent's WhatsApp at once. Write down the attackers: outside attacker, insider, compromised library, other tenant, malicious client message. For each, write down what stops it.
2. **Poisoned library risk (confirmed, F7).** A fake Baileys package ("lotusbail", 56,000 downloads) stole sessions and linked the attacker's own device. The real `baileys` npm name is published by an individual account, with a signed provenance record. **Change:**
   - check that provenance points to the WhiskeySockets/Baileys repository, or build from the tagged GitHub source;
   - pin exact versions with lockfile integrity checks;
   - read the diff of every upgrade;
   - never auto-update;
   - **only let session hosts connect to WhatsApp and our own services** (an egress allow-list), so a compromised package cannot send keys anywhere else;
   - ask agents to check their Linked devices for anything unknown at onboarding and monthly.
3. **The Mr. Agent login is a remote control for the agent's WhatsApp.** A magic link alone is too weak. Add passkeys or an authenticator-app code, alerts on new devices, and a device list the agent can revoke.
4. **Our own admin screen:** company sign-in with MFA, and no access to message text by default. A logged "break-glass" step is required to see any.
5. **Credential-leak runbook:** log out every session, rotate keys, tell the agents, notify the regulator if required.

---

## 3. Other proposed changes

### WhatsApp connection

| # | Type | Change |
|---|---|---|
| W1 | Gap | **One dedicated IP per number on AWS, concretely:** give each session an Elastic IP (one dedicated public IP address) through a secondary private IP on the host, and bind the session's connection to it with Node's `localAddress` option (confirmed, F18). When a session moves to another host, its Elastic IP moves with it, so WhatsApp never sees the address change. Request an Elastic IP quota increase early: the default is 5 per region (confirmed, F18). |
| W2 | Gap | **Base send limits on the agent's own past behaviour,** not on folklore numbers. History sync shows how many messages this number normally sends per hour and per day. Mr. Agent stays inside that pattern, under a hard ceiling. The plan's 25-per-hour and 200-per-day figures are **not** WAHA's (F3), so they become our own conservative defaults, labelled as ours. WAHA's real guidance stays: 30-60 seconds between messages, at most 4 per hour per contact, a 1-hour pause after a burst. |
| W3 | Gap | **Draft timing:** clients send bursts. Wait about 20-45 seconds after the client's last message before drafting. Redo the draft if another message arrives, and mark old drafts "out of date". |
| W4 | Gap | **Read receipts follow the agent's own privacy setting:** Baileys' `readMessages` already sends a private "read-self" receipt when the agent has read receipts off (F5). Rule: only ever use `readMessages`, never the lower-level receipt call. |
| W5 | Gap | **Group media:** Dubai listing groups are photo- and video-heavy. Download one-to-one media at once, but group media only when opened. Otherwise storage, bandwidth and any per-gigabyte proxy charges explode. |
| W6 | Correction (C1) | **Device name vs history depth (F1):** the plan's `Browsers.macOS('Mr. Agent')` registers as Chrome and loses the desktop history identity; only `'Desktop'` gets it. Use `Browsers.macOS('Desktop')` and tell agents to look for "Desktop" under Linked devices. Stage 0 still measures how much history actually arrives. |
| W7 | Correction | Sections 4.4 and 4.11 disagree: "archive and delete" vs "archive, never reuse". Decide on: delete the keys immediately and keep only an audit record. |
| W9 | Correction (C2) | **Code 500 is usually not a broken login (F2).** Replace "500: retry twice, then treat as logged out" with: reconnect with backoff; never wipe the login on a 500; only treat the session as unusable after persistent decryption failures. Expect a routine reconnect about every 50 minutes on rc14 (issue #2858), and do not count it as an outage. |
| W10 | Correction (C4) | **Telling phone sends from ours (F4):** ids cannot separate them. An own-side message whose id is not in our outbox was sent from the phone or another device. This drives the 14-day phone reminder and the "human wins" cancel rule. |
| W11 | Gap (G1) | **Linking can fail on WhatsApp's side (F6):** some Business-app accounts currently fail to link even with correct code (issue #2935). Onboarding shows a calm "WhatsApp didn't accept the link; try again later or use the QR code" message and logs the case. |
| W8 | Gap | **Spare numbers for testing should be aged, not brand-new SIMs,** because new numbers are higher ban risk and would skew the results. UAE SIMs are registered to an Emirates ID, so plan who owns them. |

### Running it (one person on call)

| # | Type | Change |
|---|---|---|
| O1 | Gap | **Paging rules for a one-person team.** One agent's disconnect goes to that agent (push notification) and to a morning list. A human is woken only for system-wide problems: many sessions down, the pipeline stalled, or data errors. The plan's "page within 60 seconds" per session would page all night. |
| O2 | Decision | **Lighter monitoring for beta.** The plan's Prometheus, Grafana, Alertmanager, Loki, Sentry, OpenTelemetry and self-hosted Langfuse is a lot for one person; Langfuse alone needs a ClickHouse database (confirmed, F19). Beta: CloudWatch in the UAE region, structured logs, Sentry with text removed, and our own `drafts` table for AI quality and cost. Add the rest when there is a team. |
| O3 | Gap | **Deploys must not reconnect everything at once:** hand sessions over one by one. Spread the daily recycle across the night with random timing. |
| O4 | Gap | **Survive a data-centre zone failure:** database standby (RDS Multi-AZ) and a Redis replica. A session moving between zones keeps its Elastic IP (W1). |
| O5 | Gap | **Runbooks** for: Baileys broken by a WhatsApp update (kill switch, then fallback engine), a wave of bans, a login leak, a Redis or Postgres outage, and a personal-data breach (regulator notice). |
| O6 | Gap | **Offboarding:** when an agent leaves, log the session out (`sock.logout()`), delete the keys at once, delete or export their data per the retention policy, and confirm to them in writing. |

### Law

| # | Type | Change |
|---|---|---|
| L1 | Decision (lawyer) | **Lawful basis for one-to-one chats:** UAE law (PDPL) also allows processing needed to take steps a client asked for before a contract (confirmed via CMS, F9). Answering a client's property enquiry may fit that, which would be stronger than relying on consent. Groups remain the hard case. |
| L2 | Decision (lawyer) | **Where the company is registered matters:** the DIFC and ADGM free zones have their own data laws, and data moving between the mainland and those zones counts as a transfer (confirmed, F9). Choose with the lawyer. |
| L3 | Gap | **Risk to the company, not just to numbers (F8):** WhatsApp's terms forbid automation, reverse engineering, **and charging for its services without permission**. WhatsApp states a policy of legal action (no named case against an automation vendor was found). Ask the lawyer about the company's own exposure, and plan the company structure, insurance and marketing language accordingly. |
| L4 | Gap | **Breach notification and a data-protection officer:** under federal law a breach must be reported to the UAE Data Office **immediately** (72 hours is the ADGM rule, F9). Add both to the DPA and the runbooks. The status of the executive regulations is unclear, so make no public claims about it. |

### Scope and timeline

| # | Type | Change |
|---|---|---|
| S1 | Decision | **Beta scope with P1:** connector (read), pipeline, inbox, drafts, and send-from-phone. Moved after beta: pacing, caps, typing, restriction handling, WAHA fallback proof, self-hosted Langfuse, and iPhone share import. The soak test stays the launch gate. Rough effect: beta around weeks 11-14 instead of 14-18 (our guess). |
| S2 | Gap | **Stage 0 gets two cheap additions:** the agent interviews (P2), and a cost spreadsheet (P3). |

---

## 4. What the reviewers liked (keep as is)

- Postgres as the only source of truth, with idempotent inserts and per-chat order.
- One lease per session, and the explicit disconnect table.
- The engine seam (Baileys / WAHA / whatsmeow) and the inbox adapter (Web / Cloud API).
- Login keys encrypted per agent, with row-level security.
- "Facts or silence" for prices.
- The soak test as the launch gate, and chaos drills.
- The honesty: VERIFIED and UNVERIFIED on everything.

## 5. Suggested order of work if you accept the top changes

1. This week: agent interviews (P2), the cost sheet (P3), the brokerage visibility decision (P5), lawyer questions L1-L3, kill criteria (P4).
2. Stage 0 as planned, plus the device-name and history check (W6) and the Elastic IP setup test (W1).
3. Update the plan to v5 with the accepted changes. The connector build then starts on the read-only path.
