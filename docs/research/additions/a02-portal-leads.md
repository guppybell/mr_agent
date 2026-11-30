# a02 — Bringing portal leads (Property Finder, Bayut, Dubizzle) into Mr. Agent

## Summary

Dubai agents get most new enquiries from Property Finder, Bayut and Dubizzle, not from WhatsApp first. Today our product starts working only after the client writes on WhatsApp. If we can pull in the portal lead, the email lead and the website form lead within seconds, Mr. Agent can have a draft ready before a competitor even opens the portal app. The portal websites we could read are consumer pages; none of them publishes a public lead API or webhook, and Property Finder already sells its own CRM (myCRM) to brokers (VERIFIED https://www.propertyfinder.ae/en/about-us.html). So the realistic launch route is email and form ingestion, not a portal API partnership. Bayut returned HTTP 401 and Dubizzle was blocked by its bot protection (Incapsula), so portal-side claims about those two are UNVERIFIED. Every addition below must obey our reply-only rule: we never cold message a number.

## Findings

### What the portals actually expose

- Property Finder's own timeline says it launched myCRM, a real-estate CRM for agents, in September 2014, and bought Propspace.com, a broker technology platform, in May 2019 (VERIFIED https://www.propertyfinder.ae/en/about-us.html).
- The same page shows the partner links "Partner Hub" and "PF Expert" in the footer for real-estate professionals (VERIFIED https://www.propertyfinder.ae/en/about-us.html). Their landing URLs (`/en/partner-hub.html`, `/en/pf-expert.html`) both returned HTTP 404 when fetched, so what PF Expert offers is UNVERIFIED.
- Property Finder ranks agents partly by a system it launched in June 2022 under the name SuperAgent, described as an AI-driven ranking (VERIFIED https://www.propertyfinder.ae/en/about-us.html). A slower responder plausibly ranks lower and shows to fewer buyers; that link is our inference (UNVERIFIED).
- The Property Finder home page and the search flow push buyers into a "Request callback" form that captures a phone number (VERIFIED https://www.propertyfinder.ae/). This is the kind of lead that reaches an agent as a portal notification and, for many agents, as an email.
- The Bayut home page loaded, but the `/faq/` and `/leads/` paths returned HTTP 401 (VERIFIED status codes from fetch attempts). MyBayut is a consumer blog and guides section; it shows no leader, CRM or API information (VERIFIED https://www.bayut.com/mybayut/).
- Dubizzle Dubai returned a bot-protection page rather than content, so nothing on its lead flow could be read (VERIFIED https://dubai.dubizzle.com/).
- The Property Finder blog index (`/en/blog/`) returned HTTP 404, but `/blog/` worked and is a consumer editorial site with no developer or CRM documentation (VERIFIED https://www.propertyfinder.ae/blog/).
- Conclusion: on the pages we could reach, no portal published a lead API, a webhook or a public CRM integration for agents (VERIFIED by absence across the fetched pages; the portals may have partner-only docs we cannot see — UNVERIFIED).

### Gmail as the practical pipe

- The Gmail API lets an app read a user's mailbox with an OAuth scope, and it offers server-side push notifications built on Google Cloud Pub/Sub, so the app does not have to poll for new mail (VERIFIED https://developers.google.com/gmail/api/guides).
- The same docs cover search and filter of messages, listing messages, client sync and push notifications as standard operations (VERIFIED https://developers.google.com/gmail/api/guides).
- Gmail also still exposes IMAP with OAuth 2.0 for mailboxes (VERIFIED https://developers.google.com/gmail/api/guides). IMAP is a plain mailbox protocol; it needs no Google Cloud project, which makes it the cheaper fallback for agents on Outlook or custom-domain mail.

### Response-time impact

- The fetched portal pages do not publish a response-time-to-conversion study (VERIFIED by absence). Claims such as "reply within five minutes to convert much better" are memory from generic lead-response research, not from these sources (UNVERIFIED).
- Our own logic: a portal lead who gets a WhatsApp reply within a minute, while they are still browsing, is far more likely to keep talking than one answered an hour later (UNVERIFIED). We should measure it ourselves: median time from lead arrival to first send, and first-reply time versus booked viewings.

### The reply-only rule for portal leads (legal question)

- Our baseline is that we never message a number that has not written to us first, because cold messaging from a personal WhatsApp number is exactly the pattern that gets 5-10 spam reports and a ban (VERIFIED https://waha.devlike.pro/docs/overview/how).
- A portal lead gave their number and asked to be contacted. That is a request, not a chat that the client started on WhatsApp. Whether an unsolicited WhatsApp reply to that request is lawful is a legal question for a UAE lawyer (UNVERIFIED).
- UAE telemarketing rules under Cabinet Resolutions 56 and 57 of 2024 restrict marketing calls to 09:00-18:00, require prior TDRA approval, a company-registered local number and a Do Not Call Registry check, with fines of AED 50,000 / 75,000 / 150,000 for repeat violations (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne). Whether WhatsApp messages count as "calls" under those resolutions is UNVERIFIED.
- The PDPL has no legitimate-interests basis, so a reply to a portal lead needs consent or a contract basis (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Our safe default (UNVERIFIED): a portal lead is "invited" only if the lead form explicitly includes a WhatsApp opt-in, or the client replies on WhatsApp first. Until legal sign-off, portal leads get a draft for the agent to tap, and the portal's own reply channel stays the first contact.

### Matching a lead to a WhatsApp chat

- A portal lead gives a phone number; WhatsApp chats may be keyed by an anonymous LID rather than a phone number (VERIFIED plan/BUILD-PLAN-v4.md §4.7).
- LID to phone number only resolves for pairs WhatsApp has already shown us, and phone-number to LID can be looked up through WhatsApp (VERIFIED plan/BUILD-PLAN-v4.md §4.7).
- So matching must be by normalised phone (E.164, UAE +971, handling `05x` local form and leading `00`), stored in our `persons` table next to the LID and PN ids, with a "pending match" state when the number does not exist in WhatsApp yet (UNVERIFIED design).
- Because we must never operate on ids as plain text (VERIFIED plan/BUILD-PLAN-v4.md §4.7), the matcher converts the lead number once, at intake, into a PN id through Baileys helpers, never by string joining.

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort (S = days, M = 1-3 weeks, L = more) | Risk (ban, legal, privacy, cost, accuracy) | Evidence (who already offers it, or the source) |
|---|---|---|---|---|---|
| Portal lead email parser | Every PF/Bayut/Dubizzle lead alert turns into a structured lead in Mr. Agent | Connect the agent's mailbox once (Gmail API or IMAP); a rules engine per sender domain extracts name, phone, property reference and message; Postgres `leads` table; feeds the drafts engine | M | Accuracy: email formats change; privacy: reading a whole mailbox | Gmail API mailbox read and search (VERIFIED https://developers.google.com/gmail/api/guides); PF alert emails are a common agent workflow (UNVERIFIED) |
| Auto-reply within seconds for invited leads | First reply while the buyer is still browsing | Lead triggers a pre-approved template or AI draft; in Approve mode a push (our existing PWA push) so the agent taps once; Autopilot only when the lead opted in on WhatsApp | M | Ban and legal: unsolicited reply to a portal number | High-speed lead response is standard CRM practice (UNVERIFIED); ban basis (VERIFIED https://waha.devlike.pro/docs/overview/how) |
| Phone-number to WhatsApp-chat matcher | Every portal lead is linked to the right chat, or flagged "new number" | Normalise to E.164, look up LID via Baileys helpers, write into the `persons`/identity tables from plan §4.7 | S | Accuracy: wrong-person link if the buyer shares a number | plan/BUILD-PLAN-v4.md §4.7 (VERIFIED) |
| WhatsApp opt-in web form (agent's own site or link) | Form fills arrive with a clear WhatsApp consent tick | Hosted form page on our web app; on submit, POST to our API, insert lead with a consent timestamp, then send the opener | M | Legal: the consent wording must be reviewed; we must keep a log | PF and Bayut both run phone-capture callback forms on their own sites (VERIFIED https://www.propertyfinder.ae/; https://www.bayut.com/mybayut/) |
| "Lead inbox" screen with ageing timers | One list of new portal, email and form leads with "waiting 4 min" counters | New Postgres table plus the existing black-and-white web app; Redis timer for the SLA badge | S | Low; mainly UI work | Our plan already flags portal-lead email parsing as Stage 5 work (VERIFIED plan/BUILD-PLAN-v4.md line 751) |
| Reply-channel router (WhatsApp vs portal reply) | The agent stops copying answers into two apps | Rule: if the buyer wrote on WhatsApp, answer there; if not yet invited, produce a portal-ready text the agent can paste, or send via the portal if it supports email reply | M | Accuracy and legal: getting the channel wrong is a cold message | Portals do not publish an outbound API (UNVERIFIED); our reply-only rule (UNVERIFIED) |
| Lead scoring and "ready to buy" cues | Agent spends time on the serious leads first | Score from budget vs listings library, area, timeline words; store in `leads`; show as a badge | M | Accuracy: bias and false confidence | Our listings library with facts and dates (VERIFIED plan/BUILD-PLAN-v4.md) |
| Duplicate-lead detector across portals | Same buyer from PF and Bayut shows as one lead, not two | Match on normalised phone number; merge into one lead row with source list | S | Accuracy: shared office numbers | Number-based matching (VERIFIED plan/BUILD-PLAN-v4.md §4.7) |
| Email-to-WhatsApp "first touch" templates in English and Gulf Arabic | Faster, on-brand first message | Template store in Postgres, rendered by the drafts engine, previewed in Approve mode | S | Accuracy: tone mismatch; must include AI disclosure | We already draft in the agent's voice (UNVERIFIED product description) |
| SLA and conversion analytics | Agent and brokerage see first-reply time and viewings booked per source | Aggregate from `leads` and the message log; a report page | M | Low; accuracy of source labels | No portal-side benchmark published (UNVERIFIED) |
| Brokerage round-robin lead router | Small brokerages send each lead to the free agent in seconds | Brokerage entity plus assignment rules; push notification to the chosen agent's device | M | Privacy: one agent's phone number and mailbox handled by an admin | Not covered by our current plan (UNVERIFIED) |
| Portal-account plug-in (partner API) | Direct, reliable lead feed without email parsing | Only if the portal grants partner access under an NDA; then map their payload into our `leads` table | L | Blocker: partner terms unknown; possible ban for scraping | PF sells its own CRM, myCRM (VERIFIED https://www.propertyfinder.ae/en/about-us.html) |

### Design notes on parsing lead emails

- Lead alerts are HTML emails with the buyer's name, phone and a property reference. Keep parsing rules per sender domain in versioned config, not hard-coded (UNVERIFIED).
- Store the raw email in S3 with a pointer, so a parsing miss can be replayed later (UNVERIFIED design).
- Use the Gmail API's search to fetch only messages from known portal sender addresses, to keep privacy exposure small (VERIFIED https://developers.google.com/gmail/api/guides).
- If the agent's mailbox is Outlook or a broker domain, IMAP with an app password is the fallback (VERIFIED https://developers.google.com/gmail/api/guides).
- A parsing rule has three parts: sender check, field extractors and a confidence score. A low-confidence parse still creates a lead, but with the raw text attached so the agent can fix it in one tap (UNVERIFIED design).
- The `leads` table should carry: source, source_ref (portal listing reference), name, phone_e164, raw_message, consent flag, received_at, first_reply_at and person_id (UNVERIFIED design).

### Worked example: a lead arriving in fifteen seconds

1. A buyer taps "Request callback" on a Property Finder listing and checks the WhatsApp box (VERIFIED that PF runs a phone-capture callback form: https://www.propertyfinder.ae/).
2. The portal emails the agent. Gmail Pub/Sub push reaches our webhook in a second or two (VERIFIED https://developers.google.com/gmail/api/guides).
3. The parser extracts the name, phone and listing reference and writes a lead row (UNVERIFIED design).
4. The matcher converts `05x xxxxxxx` to `+9715xxxxxxxx` and finds, or creates, a `persons` row (UNVERIFIED design; §4.7 in plan/BUILD-PLAN-v4.md VERIFIED).
5. Because consent is recorded, a template opener is sent through the drafts engine, or an Approve draft plus push arrives on the agent's phone (UNVERIFIED).
6. The first reply is logged with `first_reply_at`, which feeds the SLA report (UNVERIFIED).

### Questions to settle with a UAE lawyer

- Does a portal lead who ticked a WhatsApp box count as having started the conversation for WhatsApp's own policy? (UNVERIFIED)
- Do Cabinet Resolutions 56 and 57 of 2024 cover WhatsApp messages, or only voice calls? (VERIFIED that the resolutions exist: https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne)
- Can the lead email itself serve as the consent record under the PDPL, which has no legitimate-interests basis? (VERIFIED PDPL point: https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Must the AI disclosure be in the first message to a portal lead, given the PDPL's rules on automated processing? (UNVERIFIED)

### What would make a portal partnership worth it

- A real lead API would remove email parsing and give reliable, real-time events (UNVERIFIED).
- Attempts to read PF partner pages failed with 404, and Bayut/Dubizzle knowledge pages were blocked (VERIFIED status codes from fetch attempts).
- Property Finder both sells myCRM and owns ranking data, so a third-party lead feed may be seen as competing with its own product (UNVERIFIED reading of https://www.propertyfinder.ae/en/about-us.html).

### Intake channels compared

| Channel | Speed to us | Reliability | Effort | Notes |
|---|---|---|---|---|
| Portal email alert, Gmail API push | Seconds | Medium; depends on email format | M | Works for all three portals (UNVERIFIED assumption on formats) |
| Portal email alert, IMAP polling | Under a minute | Medium | S | No Google Cloud setup needed; some polling delay (UNVERIFIED) |
| Agent's own web form | Seconds | High; we own the fields | M | Needs consent wording review |
| Portal partner API | Seconds | High | L | Not available to us today (UNVERIFIED) |
| WhatsApp message from the buyer | Instant | High | Already built | Only the first option when the client writes first (UNVERIFIED) |

## Limitations

- Bayut (`/faq/`, `/leads/`) returned HTTP 401 and Dubizzle was blocked by Incapsula, so any portal-side claim for those two is UNVERIFIED.
- No portal page we reached documents a lead API, webhook or CRM integration; if one exists it is partner-only and behind an NDA (UNVERIFIED).
- Reading an agent's mailbox is the widest privacy surface we would touch: every email in the account is visible to our OAuth scope (VERIFIED https://developers.google.com/gmail/api/guides). Scope creep, token theft and misuse are real risks.
- Replying to a portal lead on WhatsApp is a potential cold message; ban risk and UAE telemarketing rules apply (VERIFIED https://waha.devlike.pro/docs/overview/how; https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Wrong phone matching can disclose one buyer's details to another; a shared brokerage switchboard number would merge unrelated leads (UNVERIFIED).
- Email formats change without notice, and parsing breaks quietly; accuracy needs monitoring.
- Gmail push notifications need a Google Cloud Pub/Sub setup and app verification; OAuth review for restricted scopes (reading mail) takes time and is a launch blocker for Google-hosted agents (UNVERIFIED).
- Portal terms may forbid automated access to an agent's portal account; scraping or logging in with the agent's credentials risks the agent's listing account (UNVERIFIED).
- Development cost is low, but each new portal format adds ongoing maintenance (UNVERIFIED).
- Effects on the agent's SuperAgent-style ranking from faster replies are plausible but not proven (UNVERIFIED).

## Recommendations for Mr. Agent

1. **Ship the portal lead email parser plus the lead inbox first (M).** It is the only route that works on all three portals with no partnership. Gmail API with Pub/Sub push, IMAP for non-Google mailboxes, versioned per-portal rules, raw email kept in S3. It plugs straight into our existing drafts engine and PWA push.
2. **Ship phone matching and duplicate detection together (S).** Normalise to E.164, resolve through Baileys helpers, write into the `persons` table from plan §4.7, flag "not on WhatsApp". Without this the lead never lands in the right chat, which is the whole promise.
3. **Ship a hosted WhatsApp opt-in form, and keep portal auto-sends off until a UAE lawyer signs off (M).** The form gives us clean consent and a same-second opener. For portal numbers, default to a one-tap Approve draft, and only move to Autopilot when the buyer has opted in.

Do not build now: a portal-account scraper or "log in as the agent" bot. It risks the agent's listing account and breaks portal terms (UNVERIFIED). Do not build an automatic unsolicited WhatsApp follow-up to portal leads before legal sign-off; that is a cold message and the fastest way to a ban.

## Sources

https://www.propertyfinder.ae/
https://www.propertyfinder.ae/en/about-us.html
https://www.propertyfinder.ae/blog/
https://www.bayut.com/mybayut/
https://dubai.dubizzle.com/
https://developers.google.com/gmail/api/guides
https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law
https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne
https://waha.devlike.pro/docs/overview/how
plan/BUILD-PLAN-v4.md
