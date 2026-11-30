# Research: integrations — CRM sync, Sheets, webhooks, public API, calendar, email, accounting

Job: a14-integrations. Written 2026-11-30.

## Summary

Mr. Agent already owns the hard half of an integration story: every WhatsApp conversation is mirrored in Postgres with an account and a phone number on it. Connecting that data to the CRM, spreadsheet and calendar tools Dubai brokerages already use removes double typing, gives the manager one pipeline, and gives brokerages a second reason to keep paying beyond AI drafts. This note covers HubSpot, Zoho, Salesforce and Kommo sync, Google Sheets export, Zapier/Make/n8n webhooks, a public API for brokerages, calendar and email, and accounting handoff. Order of arrival: read-only Google Sheets export and outbound webhooks at launch (small, no vendor login for the client), HubSpot and Kommo CRM sync in the first quarter after launch, calendar next, Salesforce, two-way CRM writes, email and a public API last and only against paying demand. Every claim is marked VERIFIED (source) or UNVERIFIED.

## Findings

**Candidate additions**

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort (S = days, M = 1-3 weeks, L = more) | Risk (ban, legal, privacy, cost, accuracy) | Evidence (who already offers it, or the source) |
|---|---|---|---|---|---|
| HubSpot CRM sync | New WhatsApp contacts and deals land in HubSpot; the agent never re-types names, phones or chat notes. | Node connector calls the HubSpot REST API; date-versioned paths such as `/crm/objects/2026-09/contacts` on root host `https://api.hubapi.com/` VERIFIED (hubspot-overview). Store the OAuth refresh token in our encrypted Postgres next to the WhatsApp session. Map mirrored contacts and the listings library to HubSpot contact/deal custom properties; chat notes become timeline notes. Reuse account_id row-level security from our schema, where every tenant-scoped query must set app.account_id VERIFIED (context/init.sql). | M | privacy (chat text leaves our Postgres to a US cloud), cost of API calls, accuracy of duplicate contact merges | HubSpot publishes its CRM object APIs VERIFIED (hubspot-overview); OAuth apps are the documented auth path VERIFIED (hubspot-limits). Many real-estate teams run HubSpot (UNVERIFIED). |
| Zoho CRM sync | Same pipeline for Zoho, common with cost-conscious brokerages (UNVERIFIED). | Zoho v7 gives Entity APIs for CRUD over modules, a Composite API that packs up to five calls into one request, Bulk APIs for asynchronous loads, Notification APIs for change events, Query APIs (SELECT) and Metadata APIs VERIFIED (zoho-v7). Use Bulk for the first backfill, Entity for live upserts, Notification for CRM-to-us changes. | M | privacy; token refresh complexity; per-user request caps UNVERIFIED | Zoho documents the v7 API families VERIFIED (zoho-v7). |
| Salesforce sync | Keeps Mr. Agent inside enterprise brokerage stacks. | Salesforce's developer portal groups all its APIs, but the page is a JavaScript app and our fetch returned almost no content, so REST endpoint shapes, Bulk API and per-edition limits are UNVERIFIED. Two-way sync of leads, contacts, opportunities and activities; heaviest connector we would build. | L | privacy; cost; two-way conflict resolution is the hardest sync problem here | Portal exists and lists APIs VERIFIED (salesforce-apis); everything specific UNVERIFIED. |
| Kommo sync | Leads and chat history flow into Kommo pipeline cards, which many sales teams use as their WhatsApp CRM. | Kommo private integrations get a long-lived token for one workspace VERIFIED (kommo-dev); public integrations use OAuth 2.0 with client_id, client_secret and authorization_code VERIFIED (kommo-dev). Use their CRM API for leads/contacts and their webhooks to subscribe to events such as a contact change or a new task VERIFIED (kommo-dev). Do NOT use Kommo's Chats API to make us the WhatsApp pipe inside Kommo; it duplicates the agent's real WhatsApp and risks double replies (decision, UNVERIFIED). | M | privacy; marketplace moderation if published; rate-limit numbers UNVERIFIED | Kommo documents CRM API, Chats API, VoIP API and webhooks VERIFIED (kommo-dev). |
| Google Sheets export | The owner sees chats, listings and follow-ups in the spreadsheet they already live in; zero new UI for us. | Google Sheets API is RESTful and can create spreadsheets and read and write cell values VERIFIED (sheets-concepts), with a Node.js client library VERIFIED (sheets-concepts). Scheduled job in our queue reads Postgres, appends rows via values.append; the agent grants access once through the OAuth consent screen VERIFIED (sheets-concepts). Export-only; we never read the sheet back at first. | S | privacy (a whole export in one file), quota walls, accuracy of flat exports | Google documents the API and its quotas VERIFIED (sheets-concepts, sheets-limits). |
| Zapier / Make / n8n webhooks | Brokers wire "new inquiry, then anything" themselves; we stop hand-coding one connector per tool. | Outbound signed webhooks fired from our existing Redis queue on events: new message, new listing, promise reminder, autopilot reply sent. One public Zapier app built in the Platform UI or CLI, which covers authentication, triggers, actions and searches VERIFIED (zapier-home). n8n is a fair-code workflow automation tool combining AI features with business process automation and can be installed with Docker Compose VERIFIED (n8n-home), so brokerages can self-host a private bridge. | S for outbound webhooks, M for a listed Zapier app | privacy (webhook payloads carry client data), abuse, Zapier marketplace review | Zapier and n8n docs VERIFIED (zapier-home, n8n-home). n8n webhook trigger details UNVERIFIED (not on the fetched page). Make specifics UNVERIFIED. |
| Public API for brokerages | Multi-agent brokerages merge Mr. Agent data into their own dashboards; bigger contracts. | Read-only REST endpoints in our TypeScript backend: contacts, messages, listings, reminders. API keys or OAuth, per-account rate limits held in Redis, full audit log, row-level security enforced by app.account_id as our schema already requires VERIFIED (context/init.sql). Signed webhooks (row above) deliver the same data push-style. | L | security (data exfiltration), support burden, abuse; legal review for data-reseller questions | Our own design UNVERIFIED. |
| Google Calendar sync | Viewing appointments agreed in chat become calendar events with one tap; fewer no-shows. | Google Calendar API is RESTful, callable over HTTP or client libraries, with Event, Calendar, CalendarList and ACL resources and recurring events VERIFIED (calendar-overview); it also supports push notifications for changes VERIFIED (calendar-overview). Reuse the pipeline that already holds replies and raises promise reminders: detect a viewing, ask the agent to approve, create the event, store the event id. Later, read free/busy to avoid double-booking. | M | accuracy of date parsing from chat (Gulf Arabic formats), double-booking, privacy | Google documents the API VERIFIED (calendar-overview). Quota numbers not fetched UNVERIFIED. |
| Email sync | Contracts, MOUs and title deeds that arrive by email join the same contact thread as the WhatsApp chat. | IMAP or Gmail API fetch into S3 in me-central-1; match sender address or phone to mirrored contacts; attachments shown next to the chat. No email API page was fetched, so endpoint specifics are UNVERIFIED. | M | privacy (scanning email is more sensitive than chat), scope creep, storage cost | UNVERIFIED. |
| Accounting handoff | Commission splits and invoices start from real closed deals instead of re-typed totals. | Export closed-won deals with commission percentage as CSV first; later call accounting APIs directly or route through Zapier actions. Kommo's own docs describe sending a payment request from a lead card and showing accounting data on a contact VERIFIED (kommo-dev), so the CRM-to-accounting handoff is an established pattern. Xero/QuickBooks endpoint specifics UNVERIFIED. | M | money accuracy, legal audit trail, privacy | Kommo accounting use cases VERIFIED (kommo-dev); Xero/QuickBooks UNVERIFIED. |

### HubSpot CRM sync

- API and auth: apps use HubSpot's OAuth protocol, or a static token for an app installed in a single account; access tokens carry an expires_in time-to-live and must be refreshed on schedule, and a 401 response alone is not a reliable signal to refresh VERIFIED (hubspot-limits).
- Rate limits: over-limit calls get a 429 with a policyName such as DAILY; responses carry X-HubSpot-RateLimit-Daily and -Remaining headers (not present for OAuth) plus window-based headers; search endpoints return no rate-limit headers at all; the daily limit resets at midnight in the account's time zone VERIFIED (hubspot-limits). HubSpot's own advice is to use batch APIs, cache results, and use webhooks to get updated data instead of polling VERIFIED (hubspot-limits).
- Sync both ways: out — new mirrored contact, deal stage suggestion, chat note with a link back into our app; in — deal stage changes and owner assignments feed the drafting context and the existing promise-reminder flow.
- Effort M. Timing: first quarter after launch, once outbound webhooks exist.
- Number caps per plan tier are not printed on the fetched page, only the structure VERIFIED (hubspot-limits); exact numbers per subscription are UNVERIFIED.

### Zoho CRM sync

- API: the six v7 families above VERIFIED (zoho-v7). Composite API cuts request count on busy accounts VERIFIED (zoho-v7).
- Auth: OAuth 2.0 is Zoho's standard, but the auth page returned 404 on fetch, so grant types and token lifetimes are UNVERIFIED.
- Rate limits: per-user and per-portal caps exist but were not on the fetched page UNVERIFIED.
- Sync both ways: same mapping as HubSpot; Bulk API for the initial import of our existing contacts VERIFIED (zoho-v7).
- Effort M. Timing: after launch, only when a paying brokerage asks; Zoho's share among Dubai brokerages is UNVERIFIED.

### Salesforce sync

- The docs hub page is a JavaScript app; our fetch returned only the shell VERIFIED (salesforce-apis), so REST shapes, Bulk API 2.0, platform events and per-edition daily limits are UNVERIFIED.
- Sync: leads and contacts out; activities and stage changes in. Two-way field-level sync is the hardest variant.
- Effort L. Timing: later, only against a signed enterprise brokerage; do not build on speculation.

### Kommo sync

- Auth: a long-lived token for private integrations inside one workspace VERIFIED (kommo-dev); OAuth 2.0 keys for public marketplace integrations VERIFIED (kommo-dev). Private-first is the cheap path for single brokerages.
- Rate limits: Kommo's docs have a Limitations section, but we did not fetch it, so numbers are UNVERIFIED.
- Sync both ways: out — lead/contact upserts, chat snippets on the card; in — webhook events such as a contact change or a new task VERIFIED (kommo-dev) refresh the drafting context. Kommo also offers a Digital Pipeline that reacts to lead stage changes with automatic actions VERIFIED (kommo-dev), which brokers may already use; our sync must not fight their automations.
- Effort M. Timing: first quarter after launch alongside HubSpot.

### Google Sheets export

- API: RESTful; create spreadsheets, read and write cell values VERIFIED (sheets-concepts); Node.js client library exists VERIFIED (sheets-concepts).
- Auth: configure the OAuth consent screen and choose scopes VERIFIED (sheets-concepts); a server-side refresh token per account is the standard shape UNVERIFIED.
- Rate limits: per-minute quotas refilled every minute; for example a read request limit of 300 per minute per project VERIFIED (sheets-limits); Google recommends a maximum payload of about 2 MB VERIFIED (sheets-limits). Append in batches well inside these limits.
- Sync: one-way out. Sheets with live formulas should stay in Sheets; we append facts (contact, chat summary, listing, stage, reminder due).
- Effort S. Timing: at launch. It is also the cheapest demo for a brokerage owner.

### Zapier / Make / n8n webhooks

- Zapier: integrations are built with the Visual Builder or the CLI, covering authentication, triggers, actions and searches VERIFIED (zapier-home); the marketplace claims over 1 million users VERIFIED (zapier-home); publishing involves a launch and validation process VERIFIED (zapier-home, in the documented publish and validation sections).
- n8n: fair-code licensed workflow automation tool combining AI features with business process automation VERIFIED (n8n-home); installs with Docker Compose VERIFIED (n8n-home); it can also be exposed as an MCP server for AI clients VERIFIED (n8n-home). Webhook-triggered workflows are n8n's normal pattern UNVERIFIED (page not fetched).
- Our side: one outbound webhook table (event, URL, signing secret, last status), HMAC signatures, retries with backoff from the existing Redis queue, and a allowlist of fields so an agent can exclude client-identifying data.
- Effort S for outbound webhooks, M for a public Zapier app. Timing: outbound webhooks at launch; Zapier marketplace listing in the first quarter.

### Public API for brokerages

- Our own design UNVERIFIED. Read-only first; keys per brokerage; Redis token-bucket limits; audit log of every export; account scoping enforced the way our schema already demands VERIFIED (context/init.sql).
- Rate limits: ours to set; start around 60 requests per minute per key UNVERIFIED.
- Effort L. Timing: after launch, with an anchor customer. Signed webhooks cover most needs first.

### Google Calendar sync

- API: RESTful, with Event, Calendar, CalendarList, Setting and ACL resources VERIFIED (calendar-overview); push notifications for changes exist VERIFIED (calendar-overview).
- Auth: same Google OAuth consent and scopes flow as Sheets UNVERIFIED in detail (not fetched).
- Rate limits: not on the fetched page UNVERIFIED.
- Sync both ways: we create viewing events on approval; we later read busy slots before proposing times. Attach the chat link as the event description.
- Effort M. Timing: first quarter after launch; it multiplies the value of promise reminders.

### Email sync

- No email API page fetched; Gmail API and IMAP specifics UNVERIFIED.
- Build only after calendar: store attachments in S3 in me-central-1, match by email or phone to the mirrored contact, render next to the WhatsApp thread.
- Effort M. Timing: later. Privacy-sensitive and rarely the blocker to closing a deal UNVERIFIED.

### Accounting

- Xero and QuickBooks API specifics UNVERIFIED (no page fetched). Start with a CSV/Sheets export of closed deals and commission splits, which needs no third-party credentials.
- Kommo itself documents pushing payment requests from a lead card and surfacing accounting data on contacts VERIFIED (kommo-dev), confirming brokerages expect this handoff from the CRM.
- Effort M for direct API, S for export. Timing: later, after CRM sync exists to define "closed won".

## Limitations

- No web search allowed. Only the six given pages plus the Kommo developer root and two Google sub-pages were fetched. Zoho auth and rate limits, Salesforce API specifics, Kommo's Limitations page, Make, Gmail/IMAP and Xero/QuickBooks details are UNVERIFIED.
- The Salesforce docs hub page rendered almost no content through our fetcher (JavaScript app); every Salesforce claim except the portal's existence is UNVERIFIED VERIFIED (salesforce-apis).
- Zoho's OAuth introduction and Kommo's API tokens pages returned HTTP 404 on fetch; dependent claims are UNVERIFIED.
- Some fetched pages served non-English locales (the Sheets guide came back in Thai); content matched the same English guide, but quoted wording may differ.
- Rate limits and API versions change; HubSpot is moving to date-based versions, so a pinned version needs a migration plan each year VERIFIED (hubspot-overview). Re-check every vendor page before coding.
- Privacy is the top risk across all rows: every integration exports end-client names, phone numbers and chat text from our Postgres to third-party clouds. It must be gated by the existing privacy picker and reviewed against UAE data-protection law before launch (review needed, UNVERIFIED).
- Integrations do not add WhatsApp sends, so ban risk does not rise directly; but synced CRM lists could tempt bulk outreach, which must stay behind the existing autopilot gate and kill switch (inference, UNVERIFIED).
- Cost: every connector adds third-party API quotas, more Claude tokens for summaries, and support surface when a vendor changes its API.
- Two-way sync conflict rules (which side wins on edit) are not designed anywhere yet UNVERIFIED.
- Dubai brokerages' actual tool mix (which CRM is most common) is UNVERIFIED; pricing the roadmap on it would be a guess.

## Recommendations for Mr. Agent

Top 3 for the first 6 months after launch:

1. Outbound signed webhooks plus Google Sheets export (S, at launch). Cheapest trust-builder: brokerages can already wire n8n with Docker Compose VERIFIED (n8n-home) and owners see their data in a familiar sheet. No vendor OAuth for the client, no third-party data risk beyond the agent's own choices.
2. HubSpot CRM sync (M, months 1-3). Biggest CRM name, stable documented REST API on api.hubapi.com VERIFIED (hubspot-overview), and the documented recipe of batch calls plus webhooks instead of polling VERIFIED (hubspot-limits) keeps us inside limits. Outbound-only first; two-way writes only after the pipeline is proven.
3. Google Calendar viewing sync (M, months 2-4). Plugs into the existing holding-replies and promise-reminder pipeline, saves no-shows, and is a concrete deal-closing win rather than plumbing.

Should NOT build (yet), and why:

- Salesforce sync before an enterprise brokerage pays for it: L effort, the portal's API details are UNVERIFIED, and individual agents and small brokerages (our stated users) rarely run Salesforce UNVERIFIED.
- A public API before product-market fit: L effort, permanent security and support burden, while signed webhooks deliver the same integration value push-style. Revisit with an anchor customer.
- Kommo's Chats API as our WhatsApp pipe inside Kommo: it would duplicate the agent's real WhatsApp connection and risk double replies; use Kommo's CRM API and webhooks instead (decision, UNVERIFIED).
- Email sync in the first six months: privacy-sensitive, and no fetched evidence says it closes deals; calendar covers the urgent scheduling need.

## Sources

https://developers.hubspot.com/docs/api/overview
https://developers.hubspot.com/docs/api-reference/latest/overview
https://developers.hubspot.com/docs/developer-tooling/platform/usage-guidelines
https://www.zoho.com/crm/developer/docs/api/v7/
https://developer.salesforce.com/docs/apis
https://developers.google.com/workspace/sheets/api/guides/concepts
https://developers.google.com/workspace/sheets/api/limits
https://developers.google.com/workspace/calendar/api/guides/overview
https://docs.zapier.com/platform/home
https://docs.zapier.com/integrations
https://docs.n8n.io/
https://developers.kommo.com/docs/kommo-for-developers
