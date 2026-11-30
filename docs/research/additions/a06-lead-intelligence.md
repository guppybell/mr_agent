# a06 — Turning WhatsApp chats into a sales pipeline (lead intelligence)

## Summary

Today Mr. Agent mirrors chats and drafts replies, but the agent still has to remember who is hot, who went quiet and what they wanted. Most agents keep that in their head or in a messy spreadsheet, and the data is lost when the chat is archived. This note looks at turning the same chats into a light pipeline with no manual data entry: automatic stage (new, qualified, viewing, offer, closed, lost), budget/area/bedroom extraction, a hot-lead score, nudges like "5 hot leads are waiting for you", follow-up reminders after silence, a Today view, weekly summaries, lost-deal reasons and conversion numbers. The build path is Claude structured outputs (JSON that must match a schema) over the messages we already store, plus Postgres rows we already have, plus a plain black-and-white screen. Comparable chat-first CRMs (Kommo, respond.io, HubSpot) already sell pipelines, lead qualification, task lists and reporting on top of WhatsApp chats, so this is table stakes rather than a nice extra (VERIFIED https://www.kommo.com/; https://respond.io/; https://www.hubspot.com/products/crm). The main danger is not WhatsApp ban risk at all: it is wrong data. A wrong budget or a wrong "closed" stage makes the agent distrust the product, because the CRM does not send any extra WhatsApp message by itself. Accuracy, confidence and one-tap correction matter more here than model quality.

## Findings

### What the source pages say

- Claude structured outputs constrain the response to a JSON schema in `output_config.format` with type `json_schema`, or through SDK helpers such as `client.messages.parse()` that return a parsed object (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- The docs list data extraction from unstructured text as a use case, with a simple example schema holding a name, email, plan interest and a boolean (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- The guarantee is not absolute. Three cases can break the schema: a refusal (`stop_reason: "refusal"`), hitting `max_tokens` (truncated output), and enum values that differ only in capitalisation (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- The docs warn that asking for the model's step-by-step reasoning as a schema field can trigger a refusal, and advise asking for a short explanation instead (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Schema complexity is capped: 24 optional parameters, 16 union-typed parameters, 20 strict tools per request, plus internal grammar-size limits that return a 400 "Schema is too complex" error (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Unsupported constraints such as `minimum` and `maxLength` are not enforced by the sent schema; SDK helpers move them into field descriptions and validate in our code (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Anthropic positions Claude Haiku for high-volume, latency-sensitive work such as classification, extraction and routing, at the lowest price of the current models, from $0.10 per million input tokens and $0.50 per million output tokens (VERIFIED https://docs.anthropic.com/en/docs/about-claude/models/overview).
- Sonnet and above cost more ($2/$10 and $4/$20 per million tokens for Sonnet 5.5 and Opus 5.5 in the fetched table); all current models accept text and images and support tool use (VERIFIED https://docs.anthropic.com/en/docs/about-claude/models/overview).
- Kommo calls itself an all-in-one AI CRM that automates conversations on WhatsApp, TikTok and Instagram, and its product menu lists a CRM pipeline, a chat inbox, a salesbot, Kommo AI, an AI CRM assistant and an AI analyst (VERIFIED https://www.kommo.com/).
- Kommo markets itself by industry, including Real Estate, Realtors and Brokers, and Property Management, and sells an AI sales agent, AI CRM assistant and AI analyst (VERIFIED https://www.kommo.com/).
- respond.io describes itself as a team inbox for WhatsApp, TikTok, Instagram and Facebook chats with AI Agents, and its navigation promises to capture leads from ads, social, website and offline, then convert them with qualify-lead and route-lead steps (VERIFIED https://respond.io/).
- respond.io also lists track performance, book appointments and renewal reminders as product areas, and bills on monthly active contacts ("Pay only for the contacts you talk to") (VERIFIED https://respond.io/; https://respond.io/pricing).
- HubSpot's free CRM bundles contact management, deals (opportunities), tasks and activities, pipeline management with revenue prediction, and reporting dashboards (VERIFIED https://www.hubspot.com/products/crm).
- HubSpot's own customer quotes on that page praise the deal board for seeing where the pipeline is stuck and for cutting time spent digging through systems (VERIFIED https://www.hubspot.com/products/crm).
- None of the three vendor pages documents a model that infers pipeline stage from WhatsApp text automatically. That is our inference about market gap (UNVERIFIED).
- Several sub-pages I tried to reach for more detail returned errors: respond.io's qualify-leads and lead-scoring blog pages, HubSpot's lead-score knowledge-base page and Kommo's real-estate industry page all returned 404 or were not reachable, so any deeper claim about those vendors is UNVERIFIED. The HubSpot knowledge base and Kommo pipeline sub-pages also served mostly navigation, so only their home-page claims are used. (The build-with-Claude structured outputs URL redirects to platform.claude.com and loaded fine — VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs.)

### What we already hold, and the pieces we need

- We already store every message, participant and chat from Baileys mirroring, plus a `persons` table, per plan §4.7 (VERIFIED plan/BUILD-PLAN-v4.md; context/init.sql).
- Listings with facts and dates already exist, so a bedroom or area mention can be matched to a real listing instead of guessed (VERIFIED plan/BUILD-PLAN-v4.md).
- Holding replies and promise reminders already fire on time, so a lead clock can reuse the same scheduler rather than adding one (VERIFIED plan/BUILD-PLAN-v4.md).
- Postgres 17 and Redis are already in the stack, so stages and events belong in tables, and the "who is waiting" list belongs in a Redis sorted set keyed by last inbound time (VERIFIED context/docker-compose.yml).

### Proposed data model (plain)

- `leads`: one row per person per agent, with `stage` (enum new/qualified/viewing/offer/closed/lost), `stage_source` (rule or ai), `stage_confidence` (0-1), `stage_changed_at`.
- `lead_facts`: extracted facts with provenance: `kind` (budget, area, bedrooms, purpose, timeline, nationality, mortgage), `value`, `unit`, `evidence_message_id`, `confidence`, `superseded_by`. Evidence rows let the UI show "where did you get this".
- `lead_events`: append-only log of stage changes, facts, sent and received messages, plus manual overrides. Every stage change can be rebuilt from this log, so a bad model run is repairable.
- `deals` (optional): a lead can turn into one or more deals (e.g. renting then buying). Keep it separate so lost reasons attach to a deal, not a person.
- `lead_scores`: recalculated with plain SQL, not the model, so scores are explainable and cheap.

### How to run extraction with structured outputs

- Run one extraction call per meaningful inbound batch, not per message: when chat is idle for 60-90 seconds, take the last N messages, the current known facts and the matching listing snippets, and ask Claude for a single JSON judgement (VERIFIED pattern documented at https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Use Claude Haiku for the bulk (classification and extraction) because the model page labels it for high-volume extraction and routing at the cheapest price, and upgrade to Sonnet only for ambiguous cases (VERIFIED https://docs.anthropic.com/en/docs/about-claude/models/overview).
- Ask for a short `reason` string, not chain-of-thought, because the docs say a reasoning field can trigger a refusal (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Keep the schema small: one fact object list plus stage, score inputs and a reason. The API caps optional parameters at 24 and union types at 16, so fewer nullable fields is safer (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Do range checks in code, not in the schema: the SDK does not send `minimum` or `maxLength`, it only describes them (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Handle `refusal` and `max_tokens` as "no change" rather than failing the job: both can return 200 with output that misses the schema (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Normalise enums case-insensitively, because structured outputs do not guarantee enum capitalisation (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).

### Deterministic rules beat the model for stage

- Stage should mostly be computed from signals we own, not asked of the model: a viewing booking or an appointment word gives `viewing`; a listing fact sent plus "offer", "deposit", "form A" or "cheque" gives `offer`; a manual "deal won" gives `closed`; silence for X days with no reply gives `lost` only after a follow-up (VERIFIED plan/BUILD-PLAN-v4.md for the related reminders and booking pieces).
- The model proposes a stage only when the rules are silent, and its proposal is stored as `stage_source = ai` with confidence, never applied silently above a threshold (UNVERIFIED design choice).
- Money and commitments stay out of the model's hands, in line with the Autopilot rule: the model may read "he agreed to 95,000 AED", but the agent confirms before any `offer` or `closed` flag counts as real (VERIFIED plan/BUILD-PLAN-v4.md).

### Accuracy risks specific to Dubai chat text

- Gulf Arabic, mixed Arabic-English and transliterated Arabic in one message ("3 bedrooms", "bedroom ٣", "غرفتين"), plus voice notes that we do not transcribe (UNVERIFIED).
- Budget shorthand: "1.2", "1200", "1.2M", "سعر" and "per year" versus "per month" for rent. "2 bed DSO 45k" could mean rent per year. A single wrong unit flips the budget by a factor of 12 (UNVERIFIED).
- Areas with similar names: JVC, JVT, JGE, JBR, Business Bay versus Downtown, Dubai Hills versus The Hills. A fuzzy area match moves the lead to the wrong listing set (UNVERIFIED).
- Buyers testing the agent or brokers pretending to be buyers: an inflated budget is not a real intent signal (UNVERIFIED).
- One person may be one lead for rent and another for buying; a naive one-stage-per-person model loses one of them (UNVERIFIED).
- Group chats mix several buyers; facts must attach to the person who said them, not the group (VERIFIED plan/BUILD-PLAN-v4.md, group intelligence work).
- Cheque count, mortgage pre-approval and nationality are sensitive buying-power proxies; storing them is a privacy choice, not just a data choice (UNVERIFIED).

### Scoring without a black box

- Build the score with SQL over lead events: recency of inbound, number of listings requested, budget stated, viewing booked, replies in last 7 days, unanswered agent question. Each factor is a visible line in the UI (UNVERIFIED design).
- Use the model only to classify intent labels ("browsing", "serious", "ready to view", "ready to offer") into a small enum, and to catch urgency phrases in Arabic and English (UNVERIFIED).
- Show the score as a simple reason sentence, e.g. "booked a viewing for Friday, budget stated", rather than a number alone, because agents will not trust an unexplained 87/100 (UNVERIFIED).
- Validate scoring against closed deals: if we log outcomes, we can check whether high scores actually converted (return on the data we collect) (UNVERIFIED).

### Plain black-and-white UI

- Today view: three lists only. "Waiting for you" (inbound with no reply, sorted by score and wait time), "Follow up today" (promise reminders and silence timers), "Viewings and offers" (dates) (UNVERIFIED design).
- Lead card: name, last message, stage as a single tap row, facts as chips with an arrow to the source message, score with reason, and buttons Approve draft, Snooze, Wrong (UNVERIFIED design).
- "Wrong" opens a one-line reason picker (wrong budget, wrong area, not a buyer, sold to another agent, duplicate). That is the training data for both scoring and lost reasons (UNVERIFIED).
- Weekly summary as a PWA push and one Monday card: new leads, replies sent, viewings booked, offers, closed, gone quiet, top three leads to contact (UNVERIFIED).
- Conversion funnel: leads by stage, stage-to-stage conversion, average time in stage, median first-reply time, lost reasons bar. All plain Postgres `GROUP BY` queries (UNVERIFIED).

### Nudges and reminders, without spam

- "You have 5 hot leads waiting" should be one digest push per agent per hour at most, suppressed while the agent is actively typing, and never sent as a WhatsApp message to the buyer (VERIFIED push channel exists in plan/BUILD-PLAN-v4.md).
- Follow-up after silence should draft in the agent's voice and use the existing holding-reply and promise-reminder machinery for timing, so we do not introduce a second scheduler with different bugs (VERIFIED plan/BUILD-PLAN-v4.md).
- Automatic follow-up sends stay off by default. A follow-up after 10 days of silence is effectively a re-contact and needs the same care as advertising message rules; keep it Approve-only until compliance is reviewed (VERIFIED research/r18-uae-compliance.md for the compliance surface; the exact rule text is UNVERIFIED here).

### What competitors already do (evidence for demand)

- Kommo sells AI CRM assistant and AI analyst alongside pipeline, which suggests automatic pipeline analysis is a product customers pay for (VERIFIED https://www.kommo.com/).
- respond.io sells "Qualify Leads" and "Route Leads" as named conversion steps in its menu, and tracks performance (VERIFIED https://respond.io/).
- HubSpot's free CRM normalises deals, tasks and pipeline reports as basics, and its users describe spending less time digging through systems as the value (VERIFIED https://www.hubspot.com/products/crm).
- HubSpot also advertises an AI prospecting agent and AI data agent, so AI-driven pipeline insight is mainstream in 2026 (VERIFIED https://www.hubspot.com/products/crm).

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort | Risk | Evidence |
|---|---|---|---|---|---|
| Automatic lead stage (new/qualified/viewing/offer/closed/lost) | No stage bookkeeping; the board fills itself | `leads.stage` updated by rule engine over `lead_events`; Claude Haiku structured output proposes only when rules are silent; every change keeps `stage_source` and confidence | M | Wrong stage erodes trust; model refusals and truncation | Claude outputs (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs); Kommo pipeline (VERIFIED https://www.kommo.com/) |
| Fact extraction (budget, area, bedrooms, purpose, timeline, mortgage) | Auto-filled brief before every call and draft | One structured-output call per idle batch over mirrored messages; write `lead_facts` with `evidence_message_id` and confidence; match areas to a Dubai area list and bedrooms to the listings library | M | Wrong unit (monthly/yearly), area confusion; Gulf Arabic numbers | Docs list extraction as a use case (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs) |
| Confidence and "show me the message" on every fact | Trust; one tap to correct | Store evidence pointer; UI chip opens the quoted message; corrections written to `lead_events` as overrides | S | None beyond build time | HubSpot-style unified contact view (VERIFIED https://www.hubspot.com/products/crm) |
| Hot-lead score with visible reasons | Knows which 5 chats to answer first | SQL scoring over events plus a small Haiku intent label; reason string stored per score; Redis list for ordering | S | Score gaming by brokers; false urgency | respond.io qualify/route leads (VERIFIED https://respond.io/); HubSpot pipeline prediction (VERIFIED https://www.hubspot.com/products/crm) |
| Nudge digest: "5 hot leads waiting" | Catches forgotten chats before the buyer moves on | Hourly job over unpaid inbound messages; PWA push, rate-limited, quiet while typing | S | Notification fatigue; push permission loss | Push already in plan (VERIFIED plan/BUILD-PLAN-v4.md); respond.io track performance (VERIFIED https://respond.io/) |
| Silence follow-up drafts | Revives cold leads without remembering | Timer per lead; drafts via existing draft engine; Approve by default; uses existing reminder scheduler | S | Re-contact resembles advertising rules; EU/UK buyer annoyance | Promise reminders in plan (VERIFIED plan/BUILD-PLAN-v4.md) |
| Today view | One screen that replaces the mental list | Web app page over three queries: waiting, follow up today, viewings and offers; black-and-white cards | S | None major | HubSpot task and activities (VERIFIED https://www.hubspot.com/products/crm) |
| Weekly summary for agent and broker | Shows what was done and what slipped | Sunday 6pm job per agent over `lead_events`; one push plus a card; optional broker roll-up | S | Overlapping with brokerage analytics | Kommo AI analyst (VERIFIED https://www.kommo.com/) |
| Lost-deal reasons and "why lost" picker | Learns why deals die in Dubai | Reason enum on `deals.lost_reason` plus free text; one-tap picker on lead card; weekly bar chart | S | Agents skip the picker; make it one tap | HubSpot deal reporting (VERIFIED https://www.hubspot.com/products/crm) |
| Conversion analytics (funnel, time in stage, first-reply time) | Proves the product pays for itself | Postgres `GROUP BY` queries over `lead_events`; black-and-white funnel chart; export CSV for brokers | M | Vanity metrics; small samples early | HubSpot reporting dashboard (VERIFIED https://www.hubspot.com/products/crm) |
| Missed-lead detector (inbound with no reply over 24h) | Wins back conversations lost in busy days | Same inbound tracking; scan 90 days of history at signup so day one shows value | S | False positives from forwarded leads | Marketed value of "reply instantly" (VERIFIED https://respond.io/) |
| Broker-said lead hints ("my friend is selling") | Catches seller and referral leads inside buyer chats | Second extraction schema for seller intent; links to listings library intake | M | Low volume, high confusion | Kommo real-estate vertical (VERIFIED https://www.kommo.com/) |
| Manual stage override with audit | Agent keeps control and can fix the AI | `stage_source = manual`; overrides logged; model learns from override diffs | S | None major | Autopilot gate philosophy (VERIFIED plan/BUILD-PLAN-v4.md) |
| Stage ageing alerts | Deals that sit in offer or viewing too long get flagged | Nightly job on `stage_changed_at`; card in Today view | S | Nagging | HubSpot pipeline management (VERIFIED https://www.hubspot.com/products/crm) |
| Deal value and commission estimate (manual input) | Rough pipeline value in AED | Simple `deals.deal_value` field, agent-entered, never AI-guessed | S | Agents will expect AI to know it; be explicit it is manual | HubSpot deals (VERIFIED https://www.hubspot.com/products/crm) |
| CSV export and HubSpot/Google Sheets sync | Broker or agent can keep their own tools | Outbox pattern from `lead_events`; HubSpot contact and deal objects or Google Sheets API | M | Token handling; duplicate records | HubSpot CRM (VERIFIED https://www.hubspot.com/products/crm) |

## Limitations

- Wrong extraction is the top risk. A wrong budget, area or monthly-versus-yearly unit misleads the agent and damages trust more than a missing field would (UNVERIFIED).
- Structured outputs still fail on refusal, `max_tokens` and enum capitalisation, so every result needs validation and a safe "no change" path (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Complex schemas hit hard limits: 24 optional parameters, 16 union-typed parameters and slow or failing compilation; this forces several small schemas instead of one big lead schema (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Range constraints such as a budget floor are not enforced by the API schema; validation has to live in our code (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs).
- Voice notes are not transcribed, so many Dubai buyers' real budget or viewing request never reaches extraction unless we add transcription (UNVERIFIED).
- Arabic dialects, Arabic-Indic numerals, transliteration and code-switching within one sentence lower extraction quality; we have no local evaluation set yet (UNVERIFIED).
- Group chats merge several buyers into one thread; per-person attribution needs the group work already planned, and even then a group may hold a buyer and a broker (VERIFIED plan/BUILD-PLAN-v4.md, group intelligence note).
- Cost: a per-message extraction call would multiply Claude spend on a busy agent; batching and Haiku are needed to keep per-agent cost low, and the exact cost per agent is not yet measured (price points VERIFIED https://docs.anthropic.com/en/docs/about-claude/models/overview; estimate UNVERIFIED).
- Storing budgets, mortgage status, nationality and cheque counts is personal data of buyers who never agreed to our privacy policy; a UAE data protection review is needed before enabling these fields (VERIFIED research/r18-uae-compliance.md; field list UNVERIFIED as a legal question).
- Storing the buyer's chat quotations as evidence duplicates message content into a second table; the privacy picker, deletion and retention rules must cover `lead_facts` and `lead_events` too (VERIFIED plan/BUILD-PLAN-v4.md privacy picker; extension UNVERIFIED).
- Scoring by nationality, or by how "rich" a buyer sounds, could become discriminatory in practice and must be excluded from any ranking feature (UNVERIFIED, legal judgement needed).
- Automatic silence follow-ups after long gaps amount to re-contact and may fall under UAE advertising message rules; keep them Approve-only until reviewed (VERIFIED research/r18-uae-compliance.md; specific rule UNVERIFIED).
- Nudges and scores can be demotivating if wrong; a punitive tone ("you ignored 5 leads") in the product invites churn (UNVERIFIED).
- Conversion analytics on a single agent's few deals per quarter are statistically meaningless; broker roll-ups are needed for a readable funnel (UNVERIFIED).
- Stage inference from chat cannot see phone calls, viewings arranged off WhatsApp or meetings at a showroom, so stages will lag reality until manual overrides are habitual (UNVERIFIED).
- Vendor pages I tried gave 404 (respond.io qualify-leads and blog, HubSpot knowledge base, Kommo real-estate page), so any claim that these vendors infer stages automatically is UNVERIFIED.
- A two-way CRM sync can push wrong facts into a broker's HubSpot and is hard to undo; one-way export is safer at first (VERIFIED HubSpot objects exist at https://www.hubspot.com/products/crm; sync risk UNVERIFIED).
- No WhatsApp-side ban risk arises from reading our own mirrored chats, but any outbound follow-up we send goes out on the agent's number and carries the usual linked-device risk (VERIFIED research/r08-ban-risk.md).
- Lighthouse: this feature needs the group-attribution and listings work to be complete first; building it on partial listings gives poor matches (UNVERIFIED dependency judgement).

## Recommendations for Mr. Agent

1. **Ship fact extraction plus a source-linked lead card first (M).** One Haiku structured-output call per idle chat batch, `lead_facts` with `evidence_message_id` and confidence, and a chip that opens the quote. It plugs into chat mirroring and the listings library, gives immediate value (auto-filled brief before drafts) and is the foundation for stage, score and analytics. Start with budget, area, bedrooms, purpose and timeline only; leave nationality and mortgage out until a privacy review.
2. **Ship rules-first stage plus the Today view and missed-lead detector (M).** Stage from our own signals (booking, offer words, manual won/lost), with the model proposing only when rules are silent and everything overridable in one tap. Today view lists "waiting for you", "follow up today" and "viewings and offers", with one hourly push digest. This is the daily habit loop, and scanning 90 days of history at signup makes day one useful.
3. **Ship the weekly summary and lost-reason picker (S).** Cheap SQL jobs, one Monday card, one-tap lost reasons. They create the data our scoring and conversion analytics need, and give the agent a reason to trust the numbers before we show a full funnel.

Do not build yet: a fully automatic stage or score with no visible reason; automatic (Autopilot) silence follow-ups on long-cold leads; nationality- or accent-based lead scoring; a two-way HubSpot or broker CRM sync before one-way export is proven. All four either create legal exposure, break trust with wrong data, or push bad data into systems we cannot clean.

## Sources

https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs
https://docs.anthropic.com/en/docs/about-claude/models/overview
https://www.kommo.com/
https://respond.io/
https://respond.io/pricing
https://www.hubspot.com/products/crm
plan/BUILD-PLAN-v4.md
context/docker-compose.yml
context/init.sql
research/r18-uae-compliance.md
research/r08-ban-risk.md
