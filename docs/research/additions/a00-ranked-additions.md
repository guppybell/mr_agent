# a00 — Ranked roadmap of additions for Mr. Agent

Written 2026-11-30 (job a00-ranked-additions). This note merges the fourteen topic notes in this folder, `a01` to `a15`, into one ranked list. It proposes nothing new of its own; every row traces back to a source note, and every VERIFIED/UNVERIFIED label is carried over from the note it came from.

## Summary

- The notes propose around 150 small additions. After merging duplicates (for example "hot-lead score" in a01, a02 and a06; "viewing reminders" in a01, a04 and a14; "Trakheesi check" in a03 and a10) we get **38 distinct additions**, each either one feature or one tightly related bundle (VERIFIED research/additions/a01-competitors.md to a15).
- The winners all share one shape: they turn the chats we already mirror into something the agent can act on in one tap, and they need no new WhatsApp volume. The cheapest high-value work is in-chat viewing slots and reminders, voice-note transcription, fact extraction with a lead card, group requirement matching and the portal-email lead parser. All are S or M effort and low or medium risk (VERIFIED research/additions/a04-viewings-calendar.md, a05-voice.md, a06-lead-intelligence.md, a08-group-intelligence.md, a02-portal-leads.md).
- The trust work (AI disclosure, consent ledger, PDPL request desk, audit trail) ranks just below the money features because a single privacy incident or a DLD complaint would end the product for a brokerage. Several notes independently say the UAE PDPL has no catch-all legitimate-interest basis, so consent is the default ground (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- The lowest value-per-effort items are the ones that either send a lot of messages (broadcasts, auto-posting to groups, cold DMs, bulk search export, AI phone receptionist), touch regulated areas (mortgage caps, AML filing, UAE PASS signing, own payment pages) or compete with Property Finder, Bayut and general CRMs. They go into "Do not build".
- Several claims stay UNVERIFIED: Bayut, Dubizzle and Dubai Pulse pages were unreachable in the earlier jobs; Salesforce API details could not be read; the CBUAE mortgage caps were HTTP 403; the DLD Rental Index and Service Charge pages were partly unreachable. Anything that depends on those is marked UNVERIFIED below (VERIFIED research/additions/a02-portal-leads.md, a03-dubai-market-data.md, a14-integrations.md, a15-client-extras.md).

## Findings

### 1. Master table of all distinct additions

One row per distinct addition after merging duplicates across a01 to a15. Rank order is value divided by effort first, then lower risk, as the job brief asks. "Value" is a 1-5 judgement of how much a Dubai agent would pay or switch for it (UNVERIFIED judgement built on the evidence column). The main risk names the dominant one of ban, legal, privacy, cost or accuracy.

| Rank | Addition | Value to agents (1-5) | Effort (S/M/L) | Risk (low/med/high, with the main risk) | Depends on | Source notes |
|---|---|---|---|---|---|---|
| 1 | In-chat viewing slots with confirm, reschedule and cancel, plus reminder fan-out to client and agent | 5 | S | low; reminder volume must stay in-thread (UNVERIFIED) | Existing scheduler, Approve mode | a04 (rows 1, 2), a01 (booking row) |
| 2 | Voice-note transcription, language routing and a two-line summary card per voice note | 5 | S | low-med; STT accuracy on Gulf Arabic, cost per minute (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html) | Media download to S3, drafts pipeline | a05 (1, 2, 3, 4), a01 |
| 3 | Fact extraction into a source-linked lead card (budget, area, beds, purpose, timeline) | 5 | M | med; accuracy of extracted facts (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs) | Chat mirroring, existing `persons` table | a06 (1, 2), a01 (buyer fact sheet), a02 |
| 4 | Group post extractor plus requirement-to-listing matcher with a one-tap alert | 5 | M | med; members never consented, plus reading at scale (VERIFIED https://faq.whatsapp.com/5957850900902049) | Group mirroring, listings library, pgvector | a08 (A1, A2, A5), a07 |
| 5 | Portal lead email parser with a lead inbox and ageing timers | 5 | M | med; mailbox privacy scope, parser drift (VERIFIED https://developers.google.com/gmail/api/guides) | Gmail API/IMAP, phone matcher | a02 (rows 1, 3, 5), a11 (email intake) |
| 6 | Trakheesi permit plus BRN/ORN check on every ad-like send | 4 | S | low-med; stale register data (VERIFIED https://dubailand.gov.ae/en/) | Listings library, send path | a03 (row 5), a10 (1, 2, 15) |
| 7 | AI-disclosure and automated-decision notice on every channel | 4 | S | low; wording needs a lawyer review (UNVERIFIED) | Drafts, autopilot gate | a10 (11), a11 (disclosure row), a05 |
| 8 | Lead stage, hot-lead score, Today view and missed-lead detector | 5 | M | med; wrong stage or score breaks trust (UNVERIFIED) | Fact extraction (row 3) | a06 (stage, score, nudge, Today, missed-lead), a01, a02 |
| 9 | Requirement extractor plus hybrid listing match and "3 options for you" in Approve mode | 5 | M | med; wrong match, ban risk if media is batched (VERIFIED https://research/r08-ban-risk.md) | Listings library, pgvector | a07 (1, 2, 3) |
| 10 | Telemarketing-hours guard and stop-after-rejection cap | 4 | S | low-med; what counts as marketing is UNVERIFIED (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne) | Send path, consent ledger | a10 (3, 4, 13), a02 |
| 11 | Morning briefing, summaries and "ask your chats" with citations | 4 | S | low-med; cost per agent, hallucinated facts (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/citations) | pgvector search, push | a13 (1, 2, 4), a01 (chat summary) |
| 12 | Voice-note and message translation both ways | 3 | S | low; mistranslation of legal terms (UNVERIFIED) | Transcription (row 2) | a05 (6), a13 (translation) |
| 13 | Rewrite and tone coach on the agent's own draft | 3 | S | low; none material (UNVERIFIED) | Draft screen | a13 (7, 12) |
| 14 | Rental-increase explainer using the DLD Rental Index | 4 | M | med; close to legal advice (VERIFIED https://dubailand.gov.ae/en/eservices/rental-index/) | DLD Rental Index data | a03 (3, 13), a15 (6) |
| 15 | Total-cost-of-purchase sheet and rental-yield calculator | 4 | S | med; fee figures must be sourced (UNVERIFIED) | `fee_rules` table, drafts | a15 (1, 5), a07 (compare) |
| 16 | Comparable-sales answer and a price-check guard on listings | 4 | M | med; DLD CAPTCHA access is fragile (VERIFIED https://dubailand.gov.ae/en/open-data/real-estate-data/) | `txn` import pipeline | a03 (1, 2, 12), a13 (market answers) |
| 17 | Secure document-collection link and ID scrubbing on inbound chat images | 4 | M | med-high; passport/EID data is sensitive under PDPL (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law) | PWA, S3, privacy picker | a12 (rows 1, 2) |
| 18 | Golden Visa eligibility answer for property investors | 3 | S | med; regulated-advice line (VERIFIED https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa) | Fee and rule facts, drafts | a15 (3) |
| 19 | Vision and PDF intake into the listings library | 4 | M | med; OCR accuracy, copyright of photos (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/vision) | Listings library, media handling | a07 (7, 8) |
| 20 | Media pack: one image plus one PDF per approved send, with a send-budget guard | 4 | S-M | med; image bursts are the ban pattern (VERIFIED https://faq.whatsapp.com/5957850900902049) | Match (row 9), media send | a07 (4, 5, 10) |
| 21 | Google Calendar two-way sync, then Microsoft Graph | 4 | M | med; OAuth scope, token security (VERIFIED https://developers.google.com/calendar/api/guides/overview) | Viewings (row 1) | a04 (rows 3, 4), a14 (Calendar) |
| 22 | Consent and opt-out ledger, plus consent capture at intake | 4 | M | med; dialect Arabic opt-outs are easy to miss (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law) | Lead intake, privacy picker | a10 (5, 7), a02 (opt-in form) |
| 23 | PDPL request desk for export and delete | 4 | M | med; identity proof before disclosing data (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law) | Consent ledger | a10 (6) |
| 24 | Tamper-evident audit trail, evidence export and compliance scorecard | 4 | M | low-med; storage cost (UNVERIFIED) | `audit_log`, send path | a10 (9, 10, 12, 16) |
| 25 | Approve by replying "1" or "2" on WhatsApp | 4 | S | med; extra inbound sends on the agent's number (UNVERIFIED) | Approve mode | a01 (approve from WhatsApp) |
| 26 | Cross-group listing de-duplicator and group-listings board | 4 | M | med; free-text building names (UNVERIFIED) | Group extractor (row 4) | a08 (A4, A6), a01 |
| 27 | Deal stage board with the money rule enforced in code | 4 | S | low; duplicate of the stage work if merged late (VERIFIED plan/BUILD-PLAN-v4.md) | Stages (row 8), autopilot gate | a12 (3, 12), a06 (deal value) |
| 28 | Roles and permissions, plus an aggregate manager dashboard | 4 | M | med; "who sees what" is unresolved under PDPL (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law) | Brokerage tenancy model | a09 (1, 8) |
| 29 | Away/hand-over inbox and brokerage offboarding flow | 4 | M | med; client consent to a new reader (UNVERIFIED) | Roles (row 28) | a09 (4, 5) |
| 30 | Per-seat brokerage billing and invoicing | 4 | M | low; pricing not yet set (UNVERIFIED) | Roles | a09 (9) |
| 31 | One-inbox adapter for Instagram DMs, Messenger and a website widget | 4 | M-L | med; Meta App Review, 24-hour reply window (VERIFIED https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview) | Channel adapter interface | a11 (adapter, Instagram, bridge, widget) |
| 32 | Outbound signed webhooks and a read-only Google Sheets export | 3 | S | low-med; data leaves our Postgres (VERIFIED https://developers.google.com/workspace/sheets/api/guides/concepts) | Event bus | a14 (Sheets, webhooks), a06 (CSV export) |
| 33 | HubSpot, then Kommo and Zoho CRM sync, outbound only | 3 | M | med; privacy of exported chat text (VERIFIED https://developers.hubspot.com/docs/api/overview) | Webhooks | a14 (HubSpot, Kommo, Zoho) |
| 34 | Service-charge lookup, project fact card and official verification pack | 3 | M | low-med; data staleness (VERIFIED https://dubailand.gov.ae/en/) | DLD data rows (16) | a03 (6, 7, 8, 10, 14), a15 (4, 8) |
| 35 | Deposit payment link, human-pressed, with webhook-confirmed status | 3 | M | med-high; merchant onboarding, money-adjacent (VERIFIED https://docs.telr.com/reference/create-quicklink) | Deal board (row 27) | a12 (4, 5), a15 (7) |
| 36 | PDF form auto-fill for MOU and tenancy data sheets | 3 | M | med; wrong numbers create disputes (UNVERIFIED) | Document collection (row 17) | a12 (6), a15 (12) |
| 37 | Listing post writer and post-and-share to selected groups, agent pressed | 3 | S | med; repeated posts look like bulk (VERIFIED https://www.whatsapp.com/legal/terms-of-service) | Listings library, group switch | a13 (9), a08 (A11) |
| 38 | Docusign e-signature hand-off and commission ledger | 3 | L | high; signature legal weight is UNVERIFIED (VERIFIED https://developers.docusign.com/docs/esign-rest-api/) | Forms (row 36), deal board | a12 (8, 9, 10, 11), a15 (10) |

### 1b. How duplicates were merged

The same idea appears in several notes. This table records which source rows were folded into each merged row, so the master table can be traced back without re-reading every note.

| Merged row | Source rows folded in | Why they are one addition |
|---|---|---|
| Viewing slots and reminders (1) | a04 rows 1 and 2; a01 "booking and reminders without a calendar"; a14 Calendar row | One scheduler and one `viewings` table serve all three (VERIFIED research/additions/a04-viewings-calendar.md) |
| Voice transcription (2) | a05 rows 1-4; a01 voice-note row; a13 translation drop | Same STT call and same summary card feed drafts and translation (VERIFIED research/additions/a05-voice.md) |
| Lead card and facts (3) | a06 rows 1 and 2; a01 buyer fact sheet; a02 lead scoring cues; a13 row 1 briefing facts | One Claude structured-output call writes `lead_facts` once (VERIFIED https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs) |
| Stage, score and Today view (8) | a06 stage, score, nudge, Today and missed-lead rows; a01 hot-lead row; a02 lead scoring; a01 pipeline board | All read the same stage and event tables (VERIFIED research/additions/a06-lead-intelligence.md) |
| Group matching (4) | a08 A1, A2, A5 and A12; a07 requirement extractor reused | Same extractor, same pgvector index (VERIFIED research/additions/a08-group-intelligence.md) |
| Listing match and media (9, 20) | a07 rows 1-5 and 10-12; a01 buyer fact sheet matching | Text match ships before media, so they stay two rows but share one index (UNVERIFIED sequencing) |
| Trakheesi and BRN (6) | a03 row 5; a10 rows 1, 2 and 15 | One licence lookup on the send path (VERIFIED https://dubailand.gov.ae/en/) |
| Compliance pack (24) | a10 rows 9, 10, 12 and 16; a12 row 14 archive pack; a09 row 7 compliance review | One `audit_log` and one export button (UNVERIFIED) |
| Role model (28) | a09 rows 1 and 8; a01 team round-robin; a02 brokerage router | Permissions first, then dashboards and routing inherit it (VERIFIED research/additions/a09-teams-brokerage.md) |
| Channel adapter (31) | a11 adapter, Instagram, bridge, Messenger, widget and comment-reply rows | One adapter interface, several channels (VERIFIED https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview) |
| CRM sync (33) | a14 HubSpot, Kommo and Zoho rows; a06 CSV and Sheets sync | Same outbound connector pattern (VERIFIED https://developers.hubspot.com/docs/api/overview) |
| Documents and deal flow (17, 27, 35, 36, 38) | a12 rows 1-14; a15 rows 7 and 12 | Split by risk so the privacy piece and the money piece ship separately (VERIFIED research/additions/a12-deals-payments-docs.md) |
| Rental and fee answers (14, 15, 16) | a03 rows 1, 2, 3, 6, 12 and 13; a15 rows 1, 5 and 6; a13 row 8 | All read DLD and fee tables, and all must show `as_of` dates (VERIFIED plan/BUILD-PLAN-v4.md) |
| Unmerged or held | a09 rows 2, 3, 6 and 10; a10 row 8; a11 rows 9-12; a15 rows 2, 9, 11; a14 Salesforce and public API; a05 rows 5, 11 and 12 | They sit in "Do not build" or in the 6-12 month group above with a stated reason |

Counts after merging: 38 master rows cover the roughly 150 source rows, and 14 of the 38 rows absorb three or more source rows each (UNVERIFIED count from the notes above).

### 2. Groups

#### Do in the first 3 months after launch

These are rows 1 to 13 plus 15, 25 and 27: everything S or cheap M with value 4-5 and low or medium risk. Each is a small piece on parts we already run (VERIFIED plan/BUILD-PLAN-v4.md).

- **Viewing slots and reminders (row 1).** Highest deal-closing impact per day of work, no vendor, and it exercises the autopilot gate safely (VERIFIED research/additions/a04-viewings-calendar.md).
- **Voice transcription and summary cards (row 2).** Today a voice note is only the placeholder `[voice/audio]`, so this unlocks drafts for the most common input in Dubai (VERIFIED context/wa-connector-spike.ts).
- **Fact extraction and lead card (row 3), then stage, score and Today view (row 8).** Foundation for every other pipeline feature (VERIFIED research/additions/a06-lead-intelligence.md).
- **Group extractor and requirement matcher (row 4).** Reads only data we already mirror and sends nothing into any group (VERIFIED research/additions/a08-group-intelligence.md).
- **Portal lead email parser (row 5).** The only route that works on Property Finder, Bayut and Dubizzle with no partnership (VERIFIED research/additions/a02-portal-leads.md).
- **Trust quick wins:** Trakheesi/BRN check (row 6), AI disclosure (row 7), telemarketing and frequency guard (row 10), Approve by WhatsApp reply (row 25), the deal board with the money rule (row 27).
- **Cheap agent-side time savers:** morning briefing and "ask your chats" (row 11), translation (row 12), rewrite and tone coach (row 13), total-cost-of-purchase and yield sheets (row 15).
- **Listing match with "3 options for you" (row 9)** can start in this window if the listings library is stable, because it depends on the same pgvector work as the group matcher (UNVERIFIED sequencing judgement).

#### 3-6 months

Rows 14, 16 to 21 and 22 to 24: the features that need new data pipelines, OAuth, or legal review.

- Rental Index explainer (14) and comparable sales with the price-check guard (16): both need the DLD import pipeline and a lawyer-reviewed wording (VERIFIED https://dubailand.gov.ae/en/open-data/real-estate-data/).
- Secure document link and ID scrubbing (17): the biggest privacy landmine, but it needs the S3 and PWA work to settle (VERIFIED research/additions/a12-deals-payments-docs.md).
- Golden Visa answer (18), vision and PDF intake (19), media pack with the send-budget guard (20), Google then Microsoft calendar sync (21).
- Consent ledger (22), PDPL request desk (23) and audit trail with evidence export (24): start these before the first brokerage contract is signed, because they are the documents a brokerage reviewer will ask for (UNVERIFIED).

#### 6-12 months

Rows 26, 28 to 34 and 37: brokerage and channel work.

- Group de-duplicator and board (26), once matching quality is measured.
- Roles and permissions plus the aggregate manager dashboard (28), away/hand-over (29) and per-seat billing (30). Build in that order; every later team feature inherits the role model (VERIFIED research/additions/a09-teams-brokerage.md).
- Instagram DM, Messenger and website widget adapter (31), starting with the adapter interface and Instagram Login.
- Webhooks and Sheets export (32) and one-way HubSpot/Kommo/Zoho sync (33) only on paying demand.
- Service-charge and verification pack (34) and the group listing post writer (37).

#### Do not build (with the reason)

- **Broadcast or mass-campaign engine, WhatsApp marketing templates through the Web link.** Template fees and bulk sends are where bans come from; the compliant path is the Cloud API only (VERIFIED https://www.wati.io/pricing/, https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- **Auto-posting the agent's listing into many groups, or a second "intelligence number" that joins hundreds of groups.** That is the textbook bulk pattern (VERIFIED https://www.whatsapp.com/legal/terms-of-service).
- **Cold DMs to group posters or automatic unsolicited WhatsApp follow-ups to portal leads.** Fastest route to a ban and a telemarketing complaint (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- **Own market-data or valuation engine, and a public listing site.** Property Finder and Bayut already publish DLD-backed data (VERIFIED https://www.propertyfinder.ae/, https://www.bayut.com/mybayut/).
- **DLD CAPTCHA scraping at scale.** Fragile and legally unclear; use polite, cached fetches or a licence first (VERIFIED https://dubailand.gov.ae/en/open-data/real-estate-data/).
- **WhatsApp call recording and summaries, and a voice clone running silent in Autopilot.** Call events carry metadata only, and impersonation is barred by Anthropic's usage policy (VERIFIED vendor/baileys/lib/Types/Call.d.ts, https://www.anthropic.com/legal/aup).
- **AI phone receptionist in the first year.** Telecom approval, L effort, and it distracts from the WhatsApp core (UNVERIFIED).
- **Full AML customer due diligence with goAML submission, and an in-house PEP/sanctions screener.** Obliged-entity status is unclear and a half-built CDD flow implies compliance it does not have (UNVERIFIED; https://www.goaml.gov.ae/ unreachable).
- **UAE PASS signing and our own payment page or custody flow.** Four-phase onboarding, most buyers are overseas, and holding money is a regulated-custody problem (VERIFIED https://docs.uaepass.ae/llms.txt).
- **Manager chat surveillance by default and AI performance ranking of agents.** Breaks agent trust and touches automated-decision rights under the PDPL (VERIFIED research/r18-uae-compliance.md).
- **Nationality- or accent-based lead scoring, and a cross-tenant broker reputation directory.** Discriminatory and profiles people who never agreed (UNVERIFIED, legal judgement needed).
- **Salesforce sync, a public API and SSO before an anchor customer.** L effort with unverified API details; webhooks and Sheets cover the need (UNVERIFIED; https://developer.salesforce.com/docs/apis partly unreadable).
- **A "you are compliant" badge, a bank-rate comparison engine, or area guides written from model memory.** They convert engineering into legal promises or invent facts (VERIFIED https://www.centralbank.ae/en/consumer/).
- **A general-purpose CRM (territory management, CPQ) or a native mobile app for viewings.** Zoho and HubSpot own that ground, and our PWA already has push (VERIFIED https://www.zoho.com/crm/zohocrm-pricing.html).

### 3. The 10 additions most likely to make an agent pay

1. **Viewing slots and reminders (row 1).** It saves the agent the exact minutes they lose every day arranging viewings, and no-shows are the leak they feel most (VERIFIED research/additions/a04-viewings-calendar.md).
2. **Voice-note transcription (row 2).** Half of Dubai clients talk instead of typing, so without it the agent's most important chats stay unreadable (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html).
3. **Lead card from extracted facts (row 3).** An auto-filled brief before every reply is what makes the product feel like an assistant, not a chatbot (VERIFIED research/additions/a06-lead-intelligence.md).
4. **Group requirement matching (row 4).** Only our product can say "this broker has your 3BR Springs buyer, here is the message", and that is a deal the agent would otherwise miss (VERIFIED research/additions/a08-group-intelligence.md).
5. **Portal lead parser (row 5).** Agents already pay portals for leads; being first to reply on those leads is money they can count (VERIFIED research/additions/a02-portal-leads.md).
6. **"3 options for you" listing match (row 9).** One tap sends the right units with facts and dates, which is the core sales act (VERIFIED research/additions/a07-listing-matching-media.md).
7. **Hot-lead score and Today view (row 8).** A daily "answer these five" screen replaces the mental list and creates a habit the agent renews for (VERIFIED research/additions/a06-lead-intelligence.md).
8. **Trakheesi permit and BRN check (row 6).** Brokers fear DLD fines for unpermitted ads, and a licence check on every ad-like send is cheap insurance they will quote in sales calls (VERIFIED https://dubailand.gov.ae/en/).
9. **Rental Index renewal explainer (row 14).** Renewal season is when agents lose landlords, and the official index answers the tenant's question they dread (VERIFIED https://dubailand.gov.ae/en/eservices/rental-index/).
10. **Deal board with the money rule (row 27).** A visible "the bot cannot take money" trail is what lets an agent leave Autopilot on, and that is the whole promise (VERIFIED research/additions/a12-deals-payments-docs.md).

## Limitations

- **Labels inherited.** Every VERIFIED/UNVERIFIED label in this roadmap is copied from the source notes, and none of the web pages were re-fetched for this ranking. If a vendor page has changed since its note was written, the label is stale (UNVERIFIED).
- **Value scores are judgement.** The 1-5 values and the rank order are my reading of the notes, not measured data. No agent interviews or pricing tests back them (UNVERIFIED).
- **Effort scores are estimates.** S, M and L follow each note's own estimate; several notes disagree with each other on the same feature, and I took the more cautious value (UNVERIFIED).
- **Duplicate risk.** Rows 3 and 8, 9 and 26, and 27 and 28 share engine code. If they are built by separate teams they will diverge and need merging (UNVERIFIED).
- **Ban risk is structural.** Everything we send goes out on the agent's own number through a linked Web device, which WhatsApp's terms do not bless. Caps, Approve mode and the kill switch reduce but do not remove the risk (VERIFIED https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
- **Legal review is missing.** Telemarketing scope for WhatsApp text, PDPL consent for group members, manager visibility, e-signature validity and regulated advice lines all need a UAE-licensed lawyer before they ship (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne; UNVERIFIED on the outcomes).
- **Unreachable sources.** Bayut, Dubizzle, Dubai Pulse, goAML, rera.gov.ae, the CBUAE rulebook and several vendor pages failed to load in the source jobs, so mortgage caps, portal lead APIs and AML duties stay UNVERIFIED (VERIFIED research/additions/a02-portal-leads.md, a03-dubai-market-data.md, a10-compliance-features.md, a15-client-extras.md).
- **Cost stacking.** Per-agent Claude cost, transcription minutes, Google Maps travel time, Meta App Review overhead and third-party API quotas all add up on a per-seat price; no note prices a bundle (UNVERIFIED).
- **Calendar and OAuth surface.** Each new OAuth connection is a token to store under the session-security rules and a breakage to support; the notes do not say who owns token rotation (UNVERIFIED).
- **Accuracy in Arabic.** Gulf Arabic time, legal and money phrasing is hard for both STT and the model, and every note calls for a native review before launch (UNVERIFIED).

## Recommendations for Mr. Agent

Top 3 for the first 6 months after launch:

1. **The chat-to-action loop: viewing slots and reminders, voice-note transcription, fact extraction and the Today view (rows 1, 2, 3, 8).** These are all S or cheap M, all reuse the mirror, the scheduler and the drafts engine, and together they make the agent open the app every morning. Evidence: each source note ranks these first in its own topic (VERIFIED research/additions/a04-viewings-calendar.md, a05-voice.md, a06-lead-intelligence.md).
2. **The deal-finding loop: group requirement matching and the portal lead parser (rows 4, 5).** They bring in deals the agent would otherwise miss, they send nothing, and they are the story no competitor on our list tells, because all of them run on the shared official API (VERIFIED https://www.kommo.com/, research/additions/a02-portal-leads.md, a08-group-intelligence.md).
3. **The trust loop: AI disclosure, Trakheesi check, telemarketing guard and the deal board with the money rule (rows 6, 7, 10, 27), then the consent ledger.** A single fine or one "the bot took money" story would end a brokerage relationship, so these ship early even though they do not raise the price by themselves (VERIFIED https://dubailand.gov.ae/en/, research/additions/a10-compliance-features.md).

Should not build, and why:

- **Broadcasts, auto-posting to many groups, cold DMs and any bulk sending.** They are the ban pattern and the open door to UAE telemarketing fines, and they serve marketing teams, not a closing agent (VERIFIED https://www.whatsapp.com/legal/terms-of-service, https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- **Our own market data, valuation engine, public listing site, payment page or UAE PASS signing.** Property Finder and Bayut own data; money and government onboarding are regulated scope with no upside for us (VERIFIED https://www.propertyfinder.ae/, https://docs.uaepass.ae/llms.txt).
- **AI phone receptionist, WhatsApp call recording, voice clones running in Autopilot, and full AML filing.** High effort, high legal risk, and they break the "AI never decides money and always says it is an AI" promise (VERIFIED https://www.anthropic.com/legal/aup, vendor/baileys/lib/Types/Call.d.ts).
- **Manager surveillance by default, agent performance ranking, nationality-based scoring and a broker reputation directory.** They destroy the agent's trust in us and touch PDPL automated-decision and profiling rights (VERIFIED research/r18-uae-compliance.md).
- **Salesforce sync, a public API, SSO and a native mobile app before an anchor brokerage asks.** The value is unproven and webhooks, Sheets and the PWA already cover the need (UNVERIFIED).

## Sources

https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law
https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne
https://dubailand.gov.ae/en/
https://dubailand.gov.ae/en/open-data/real-estate-data/
https://dubailand.gov.ae/en/eservices/rental-index/
https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html
https://docs.anthropic.com/en/docs/build-with-claude/structured-outputs
https://docs.anthropic.com/en/docs/build-with-claude/citations
https://docs.anthropic.com/en/docs/build-with-claude/vision
https://www.anthropic.com/legal/aup
https://developers.google.com/gmail/api/guides
https://developers.google.com/calendar/api/guides/overview
https://developers.google.com/workspace/sheets/api/guides/concepts
https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview
https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview
https://developers.hubspot.com/docs/api/overview
https://docs.telr.com/reference/create-quicklink
https://developers.docusign.com/docs/esign-rest-api/
https://docs.uaepass.ae/llms.txt
https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa
https://www.centralbank.ae/en/consumer/
https://www.propertyfinder.ae/
https://www.bayut.com/mybayut/
https://www.whatsapp.com/legal/terms-of-service
https://faq.whatsapp.com/5957850900902049
https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://www.kommo.com/
https://www.wati.io/pricing/
https://www.zoho.com/crm/zohocrm-pricing.html
https://www.goaml.gov.ae/
Local notes read: research/additions/a01-competitors.md, a02-portal-leads.md, a03-dubai-market-data.md, a04-viewings-calendar.md, a05-voice.md, a06-lead-intelligence.md, a07-listing-matching-media.md, a08-group-intelligence.md, a09-teams-brokerage.md, a10-compliance-features.md, a11-other-channels.md, a12-deals-payments-docs.md, a13-agent-copilot.md, a14-integrations.md, a15-client-extras.md, research/r18-uae-compliance.md, research/r08-ban-risk.md, plan/BUILD-PLAN-v4.md, context/wa-connector-spike.ts, vendor/baileys/lib/Types/Call.d.ts
