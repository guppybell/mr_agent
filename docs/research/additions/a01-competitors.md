# a01 — What WhatsApp CRM and real-estate agent tools already offer

## Summary

The market we are entering splits into four groups. (1) WhatsApp-native CRMs sold on the official Meta Cloud API: Kommo, Wati and Interakt. (2) Conversation platforms with an AI agent layer: respond.io and Wati. (3) General-purpose CRMs with AI assistants: Zoho CRM and HubSpot. (4) Dubai property portals: Property Finder and Bayut, which own the listings and lead flow but do not sell an agent-side assistant.
Table stakes we must match: a shared or personal inbox with tags and pipelines, auto-replies and chatbots, broadcast campaigns on approved template messages, booking and reminder flows, chat summaries, and CRM sync.
Where we can win: all of them sell team or company to an inbox on a shared business number. Weak signals in the pages we read: none of them present a tool that drafts in the agent's own voice on the agent's own personal WhatsApp number with a one-tap approve/autopilot choice. They also sell to marketing and support teams, not to one agent who closes deals.
Pricing is per user per month with AI credits on top: Kommo is USD 25 / 35 / 45 per user/month (VERIFIED https://www.kommo.com/); Wati is INR 2,699 / 5,799 / 16,799 per month by plan (VERIFIED https://www.wati.io/pricing/); Interakt is INR 6,897 per quarter for 5 agents on Starter (VERIFIED https://www.interakt.shop/pricing/).
Bayut's public site was unreachable (HTTP 401), so Bayut claims come only from its blog and are marked accordingly (VERIFIED https://www.bayut.com/mybayut/).

## Findings

### 1. Kommo (ex-amoCRM): WhatsApp-first CRM with AI plans

- Product menu lists CRM pipeline, chat inbox, Salesbot, Kommo AI, broadcasting and booking, plus AI agents: AI sales agent, AI CRM assistant, AI booking agent, AI multiagents and AI analyst (VERIFIED https://www.kommo.com/).
- Channels: WhatsApp, Instagram, TikTok, Facebook Messenger and "many more" (VERIFIED https://www.kommo.com/).
- Real Estate is a named industry with sub-types: real estate development, realtors and brokers, property management, property finance (VERIFIED https://www.kommo.com/).
- Pricing tiers, per user per month on a 6-month bill: Base USD 25 with 2,500 leads per user and 750 AI credits per month; Advanced USD 35 with 5,000 leads and 1,250 credits; Pro USD 45 with 10,000 leads, 2,250 credits and unlimited channels; Enterprise custom (VERIFIED https://www.kommo.com/).
- Channel limits matter to a brokerage: Base includes 1 WhatsApp number, Advanced 3, Pro unlimited (VERIFIED https://www.kommo.com/).
- Free trial of 14 days with no card, and a 10 GB storage allowance (VERIFIED https://www.kommo.com/).
- AI capability claims on the home page: reply 24/7, auto-create follow-ups from any chat, track which ads convert, and spot hot leads (VERIFIED https://www.kommo.com/).
- The page shows customer quotes claiming sales gains from AI replies; these are marketing claims, not independent evidence (VERIFIED https://www.kommo.com/, but the numbers are UNVERIFIED as true outcomes).
- Vendor: Kommo is built by a Meta business partner on the WhatsApp Business platform; it sells a WhatsApp pricing calculator, which suggests template-message fees sit on top of the subscription (VERIFIED https://www.kommo.com/). The exact channel type is stated only as the WhatsApp Business platform, so it is the official API, not a linked device (UNVERIFIED for the precise API version).

### 2. respond.io: conversation platform with AI agents and WhatsApp calling

- Product pillars: capture leads, convert (AI Agents, team inbox, performance tracking, instant reply, qualification, routing, appointment booking) and retain (support, promotions, renewal reminders, CSAT/NPS surveys) (VERIFIED https://respond.io/).
- Channels and tools include a WhatsApp Business Calling API integration and a WhatsApp pricing calculator (VERIFIED https://respond.io/).
- Billing model is pay per contact: "Pay only for the contacts you talk to" (VERIFIED https://respond.io/pricing). A contact counts as a Monthly Active Contact when they message you or you start a conversation that month (VERIFIED https://respond.io/pricing).
- Yearly billing saves up to 20% (VERIFIED https://respond.io/pricing). Exact price points are rendered by the page script and were not readable, so tier names and numbers are UNVERIFIED.
- AI agents are sold as the lead-conversion layer next to a human team inbox, with human hand-off (UNVERIFIED as an explicit statement, inferred from the menu structure) (VERIFIED https://respond.io/).
- The site has an Arabic UI language option (VERIFIED https://respond.io/).
- Team-focused: five saved-property/agency style use cases are missing; the industries list is retail, education, healthcare, professional services, automotive and travel. Real estate is not a named industry (VERIFIED https://respond.io/).
- Developer hub exists at developers.respond.io but returned a page with no readable content, so API limits are UNVERIFIED (VERIFIED https://developers.respond.io/ status only).

### 3. Wati: WhatsApp Business API suite plus an Astra AI agent

- Channels: WhatsApp, Instagram DM and comments, TikTok DMs and ads, Facebook, web chat and RCS (VERIFIED https://www.wati.io/).
- Product blocks: team inbox, no-code chatbot, broadcast, catalog, AI support agent, AI Voice Agent, WhatsApp calling, custom notifications and multiple WhatsApp numbers (VERIFIED https://www.wati.io/).
- Two integration paths we may want to copy: WhatsApp Coexistence and an API plus MCP server for developers (VERIFIED https://www.wati.io/). Coexistence is the Meta feature that lets a number keep using the WhatsApp Business app while also running the Cloud API (UNVERIFIED description of the feature itself).
- Astra is the AI agent product: it can build AI agents from natural language, runs voice replies, and hands off to humans (VERIFIED https://www.wati.io/).
- The demo on the home page shows a voice note in Arabic being transcribed, a voice reply in Arabic, a call answered by AI with a summary logged, and a "human takeover" (VERIFIED https://www.wati.io/). This shows Arabic voice handling is already being marketed by a competitor.
- Pricing: Growth INR 2,699 per month billed quarterly with 3 users and 2,000 AI credits; Pro INR 5,799 with 5 users, 2 Astra agents and 5,000 credits; Business INR 16,799 with 5 users and voice AI agents (VERIFIED https://www.wati.io/pricing/).
- Message template fees are separate and vary by category (marketing, utility, authentication) (VERIFIED https://www.wati.io/pricing/).
- Customers praise dashboard ease, broadcast scheduling and fast template approvals; one praised drag-and-drop chatbots for non-technical users; HubSpot users praised unified WhatsApp data (VERIFIED https://www.wati.io/).
- Security claims: SOC 2 and ISO 27001 certified, 99.99% historical uptime, 190+ countries (VERIFIED https://www.wati.io/). Self-reported, so the certificates are UNVERIFIED by us.
- Channel type: Wati describes itself as a Meta Business Partner and sells "WhatsApp Business API" and Coexistence, so it is the official Cloud API only (VERIFIED https://www.wati.io/).

### 4. Interakt: WhatsApp Business API suite with a real-estate playbook

- Products: SOLO AI agents, Marketing Hub, Support Hub, Sales CRM (WhatsApp-first), MyCallGenie AI call receptionist, plus RCS and voice (VERIFIED https://www.interakt.shop/).
- Real Estate is a named industry page (VERIFIED https://www.interakt.shop/).
- The real-estate page lists concrete jobs: schedule property visits and reminders, automated FAQs, share property details as PDF catalogs, collect buyer documents over an encrypted channel and file them in the CRM, assign leads to agents by location, run click-to-WhatsApp ads, and send payment and rent reminders (VERIFIED https://www.interakt.shop/whatsapp-business-for-real-estate/).
- It also lists a seller track: request seller property details, invite property photos and video, and collect verification documents (VERIFIED https://www.interakt.shop/whatsapp-business-for-real-estate/).
- Pricing is in INR. The Sales CRM Starter is INR 6,897 per quarter for 5 sales agents including pipelines, auto-assignment, 30 custom fields, 45 tags and a shared WhatsApp team inbox; there is a separate Instagram Starter at INR 999 per month and a Growth plan at INR 2,799 per month (VERIFIED https://www.interakt.shop/pricing/).
- Message fees are quoted per Indian destination number and vary by category; prices for other regions exist behind a selector (VERIFIED https://www.interakt.shop/pricing/).
- The pricing page bundles "AnswerBot: 4 runs (with max 5 website URLs)", a small self-serve way to answer from a website (VERIFIED https://www.interakt.shop/pricing/).
- Multi-language support is listed as a reason to use WhatsApp for real estate (VERIFIED https://www.interakt.shop/whatsapp-business-for-real-estate/).
- Channel type: WhatsApp Business API, so the official Cloud API (VERIFIED https://www.interakt.shop/).
- Its case studies are mostly Indian retail and ecommerce brands; no UAE real-estate case study was visible (VERIFIED https://www.interakt.shop/).

### 5. Zoho CRM: general CRM with Zia agents, and the only one showing AED

- 1,000+ integrations and a freemium edition for up to 3 users (VERIFIED https://www.zoho.com/crm/).
- AI: a multi-agent platform called Zia Agents, email rewriting, anomaly detection, email intelligence with summaries and sentiment, and an AI sales assistant in the Enterprise tier (VERIFIED https://www.zoho.com/crm/ and https://www.zoho.com/crm/zohocrm-pricing.html).
- Editing: workflows, assignment rules, cadences for multichannel follow-up sequences, sales forecasting, process blueprints, territory management and custom functions (VERIFIED https://www.zoho.com/crm/zohocrm-pricing.html).
- Editions: Standard, Professional, Enterprise, Ultimate, plus a CRM Plus bundle; prices are hidden behind a currency and billing selector, but the selector lists AED, and the page mentions KSA-hosted data centres (VERIFIED https://www.zoho.com/crm/zohocrm-pricing.html).
- Data residency matters to UAE buyers: a Gulf crypto or residency story will come up in sales calls (UNVERIFIED business inference).
- Team users: a second, cheaper licence type for non-sales staff with limited access (VERIFIED https://www.zoho.com/crm/zohocrm-pricing.html).
- WhatsApp is not a first-class native channel in the material we read; it is reached through marketplace apps and the WhatsApp integration tab (UNVERIFIED).

### 6. HubSpot: free CRM as the default starting point for small firms

- Free CRM with contacts, deals, tasks, pipeline board, reporting dashboard and import (VERIFIED https://www.hubspot.com/products/crm).
- Free tier is "100% free with no expiration date" and needs no card (VERIFIED https://www.hubspot.com/products/crm).
- AI is now organised as agents: an AI customer agent, an AI prospecting agent and an AI data agent, managed from an "Agent Hub" (VERIFIED https://www.hubspot.com/products/crm).
- A small-business bundle of Starter editions is sold for startups (VERIFIED https://www.hubspot.com/products/crm).
- 306,000+ customers in 135+ countries (VERIFIED https://www.hubspot.com/products/crm).
- HubSpot does not provide WhatsApp natively in the material we read; WhatsApp arrives through marketplace connectors such as Wati and Interakt, which both advertise HubSpot sync (UNVERIFIED for HubSpot natively; VERIFIED https://www.wati.io/ for the connectors).
- Lesson for pricing: a free or near-free CRM is the customer's mental reference point, so we must sell outcomes, not seats (UNVERIFIED judgement).

### 7. Property Finder and Bayut: portals, not assistants

- Property Finder is a search and listings site with Buy, Rent, New projects, Sell, Mortgage, Find agents and Transactions navigation, plus mortgage, rent-versus-buy and affordability calculators (VERIFIED https://www.propertyfinder.ae/).
- It publishes Dubai Land Department transaction data and says transactions browse is "Powered by Dubai Land Department transaction data" (VERIFIED https://www.propertyfinder.ae/).
- It shows an automated valuation pitch promising what a property is worth now and over six months (VERIFIED https://www.propertyfinder.ae/); the underlying model quality is UNVERIFIED.
- Listing cards and agent contacts carry a WhatsApp button, so buyer enquiries routinely land in the agent's WhatsApp (VERIFIED https://www.propertyfinder.ae/).
- Off-plan projects show launch price, delivery date and payment plans by developer (Emaar, Damac, Azizi, Aldar, Sobha and others) (VERIFIED https://www.propertyfinder.ae/).
- Its "superagents" flow lets a seller pick agents when listing (VERIFIED https://www.propertyfinder.ae/).
- Bayut's main site returned HTTP 401 to our fetcher, so the listing side is UNVERIFIED (VERIFIED https://www.bayut.com/ failed).
- Bayut's blog confirms guides, area and building guides, market intelligence, TruEstimate valuation, Dubai Transactions, floor plans, new projects and "Find my Agent" (VERIFIED https://www.bayut.com/mybayut/).
- Bayut guides cover RERA-style rules a buyer will ask about in chat: tenancy contracts, rent increase rules, rental dispute settlement, snagging, handover, mortgage and POA for selling from abroad (VERIFIED https://www.bayut.com/mybayut/). These are exactly the knowledge questions a chat assistant gets asked.
- Neither portal sells an agent-facing WhatsApp assistant, so our wedge is not their product (UNVERIFIED judgement from the pages read).

### Channel type summary

- Official Cloud API only: Kommo, Wati, Interakt, respond.io (VERIFIED https://www.wati.io/, https://www.interakt.shop/, https://respond.io/; Kommo as WhatsApp Business platform VERIFIED https://www.kommo.com/).
- No product we read claims a WhatsApp Web linked device or unofficial channel (UNVERIFIED, since absence of evidence on home pages is weak).
- Consequence: all of them are bound to approved template messages and opt-in rules for outbound, and none can answer on a number already linked to WhatsApp Business app unless using Coexistence (VERIFIED https://www.wati.io/ for Coexistence as a feature).

### What users praise and what they complain about

Praise we saw: easy dashboards, fast template approval, drag-and-drop chatbots, and WhatsApp data inside HubSpot (VERIFIED https://www.wati.io/). HubSpot users praise the deal board and time saved by one place for data (VERIFIED https://www.hubspot.com/products/crm). Zoho users praise customisation, reporting and privacy posture (VERIFIED https://www.zoho.com/crm/).
Complaints: the pages we read do not publish negative reviews, so complaint themes are UNVERIFIED. Common themes I expect from review sites are template bans and pricing creep on message fees, mobile app limits, and onboarding time; these are marked UNVERIFIED.

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort | Risk | Evidence |
|---|---|---|---|---|---|
| Arabic and English draft regression suite for the same lead | Drafts that read right in Gulf Arabic and English, measured not guessed | Golden set of 200 real Dubai chats per language, stored in Postgres; judge each Claude draft against rubric fields (facts kept, tone, no invented price); gate releases on score | M | accuracy, cost of running evals | Wati markets Arabic voice notes and replies (VERIFIED https://www.wati.io/); Interakt lists multilingual support (VERIFIED https://www.interakt.shop/whatsapp-business-for-real-estate/) |
| Voice-note transcription and draft reply | Agent can answer a 40-second Arabic voice note from a buyer without listening twice | Download audio via Baileys media path already in the mirror, transcribe with a speech model, store text next to the message, feed the draft engine | M | accuracy on Gulf dialect, cost per minute, privacy of voice | Wati shows voice transcription and voice reply in its demo (VERIFIED https://www.wati.io/) |
| Lead scoring and "hot leads" ranking | Agent knows which 5 chats to answer first each morning | Embed chat text with pgvector against closed-deal profiles, plus rules on budget, viewing booked and recency; show a ranked list in the web app | M | wrong ordering erodes trust, needs deal outcome labels we lack at launch | Kommo sells "spot your hottest leads" (VERIFIED https://www.kommo.com/) |
| Pipeline board with stages | Move a lead from new enquiry to viewing to offer to closed, and see the week | New Postgres tables for stages and stage history; kanban view in the black-and-white web app; stage changes can trigger holding replies | S | low; only data modelling | Kommo CRM pipeline and Interakt sales pipeline (VERIFIED https://www.kommo.com/, https://www.interakt.shop/pricing/) |
| Auto-created follow-up tasks from chat | No promise or next step is forgotten | Claude extraction of commitments per thread into a tasks table; reuse the promise-reminder scheduler; PWA push | S | accuracy of extraction, notification fatigue | Kommo "auto-create follow-ups from any chat" (VERIFIED https://www.kommo.com/) |
| Approve from WhatsApp itself (reply "1" to approve, "2" to edit) | One tap without opening the web app | Use Baileys to send the draft as a message to the agent's own chat with self (note-to-self) and read the reply; map replies to pending drafts in Redis | S | ban risk from message volume, misparse, privacy of drafts in chat | Not seen in any page read (UNVERIFIED as a competitor feature) |
| Simple built-in booking and viewing reminders without a calendar account | Agent gets a confirmed slot and reminders with no Google account setup | Distinct from the planned calendar sync: store slots in Postgres, offer picker in chat via Baileys buttons, send reminders via scheduler | S | timezone and no-show, demand for real calendar sync | respond.io books appointments (VERIFIED https://respond.io/); Kommo has Booking (VERIFIED https://www.kommo.com/); Interakt schedules site visits and reminders (VERIFIED https://www.interakt.shop/whatsapp-business-for-real-estate/) |
| Buyer fact sheet (budget, area, beds, timeline, mortgage pre-approval, residency) | Every chat carries a structured brief so drafts and handoffs are sharp | Claude extracts fields into typed columns on the contact; shown in the web app; feeds listing matching | S | wrong extraction, agent must correct it | Interakt assigns leads by location and data points (VERIFIED https://www.interakt.shop/whatsapp-business-for-real-estate/) |
| Seller onboarding pack | Sellers send photos, docs and asking price in a guided flow | Extend listings library with a seller intake chatflow, WhatsApp forms-like lists via Baileys, S3 uploads | M | legal on documents, storage cost | Interakt seller property details, media and verification docs (VERIFIED https://www.interakt.shop/whatsapp-business-for-real-estate/) |
| Dubai knowledge answers for buyer questions | Agents answer rent increase, tenancy and handover questions without hunting | Curate short, dated fact cards from portal guides into the listings library and retrieval; cite the card in drafts | M | legal accuracy, stale rules, liability | Bayut guides on tenancy contracts, rent rules and RDC (VERIFIED https://www.bayut.com/mybayut/) |
| Market context in drafts (recent transactions, launch prices) | "Similar 2-bed sold for X last month" makes the agent sound expert | Cache Dubai Land Department transaction rows and off-plan launch prices per project in Postgres; retrieval into drafts | L | data licensing, ingestion cost | Property Finder shows DLD-powered transactions (VERIFIED https://www.propertyfinder.ae/); Bayut TruEstimate (VERIFIED https://www.bayut.com/mybayut/) |
| Import verification and profile enrichment from WhatsApp chat exports | Cleaner import with fewer duplicate contacts and better reply-voice training | Parse exports already planned, dedupe by phone and LID mapping, build a per-agent style profile stored in Postgres for the draft prompt | S | privacy, weak style signal for new users | Chat-export import is already planned; the AI voice mirroring is what agents value (UNVERIFIED as a competitor feature) |
| Arabic-first onboarding checklist in the app | New agent is live in under 15 minutes | Onboarding stepper in the PWA: link device, pick 3 chats to review, approve first 5 drafts, then offer Autopilot | S | support load | Competitors all push 7 to 14 day trials and self-serve setup (VERIFIED https://www.kommo.com/, https://www.wati.io/pricing/) |
| Team or round-robin assignment for small brokerages | Brokerage splits new enquiries between agents fairly | Rules table in Postgres keyed on source and area; reuses the mirror and the privacy picker to limit who sees what | M | privacy across agents, duplicate replies | respond.io and Wati offer routing and round-robin (VERIFIED https://www.wati.io/pricing/); Interakt auto-assigns (VERIFIED https://www.interakt.shop/pricing/) |
| Quality review of sent messages by AI | Broker sees where drafts were over-edited and where the agent went off script | Compare draft versus sent text already mirrored, store edit distance and Claude review labels, weekly report | S | privacy of agent-to-agent review, false positives | Wati sells CX scoring and agent performance insights (VERIFIED https://www.wati.io/pricing/) |
| WhatsApp Calling awareness and call summaries | Agent sees missed calls and gets a short summary of calls they took | Baileys exposes call events; log them in the inbox timeline, summarise only when audio is available | M | legal on recording, consent, ban risk | respond.io integrates the WhatsApp Business Calling API (VERIFIED https://respond.io/); Wati has WhatsApp calling (VERIFIED https://www.wati.io/) |

## Limitations

- We do not publish any competitor reviews; praise and complaint samples are the vendors' own sites, so they are biased (VERIFIED https://www.wati.io/, https://www.hubspot.com/products/crm). Independent complaint themes are UNVERIFIED.
- Bayut's main site returned HTTP 401 and propertyfinder agents pages returned 404, so Bayut listing and pricing details are UNVERIFIED.
- Pricing pages change often and are currency and billing-cycle specific. Zoho, HubSpot and respond.io hide numbers behind selectors, so their exact prices are UNVERIFIED.
- INR prices for Wati and Interakt apply to Indian destinations and Indian businesses; UAE pricing will differ (VERIFIED https://www.wati.io/pricing/, https://www.interakt.shop/pricing/).
- All four WhatsApp competitors run on the official Cloud API, which caps outbound to approved template messages and opt-in. Our linked-device channel is different and carries ban risk, so our reliability story must be proven (VERIFIED https://www.wati.io/ for Cloud API and Coexistence; ban mechanics UNVERIFIED here).
- Arabic voice handling is already marketed by Wati, so voice transcription is not a unique feature (VERIFIED https://www.wati.io/).
- Market-data additions depend on using Dubai Land Department data; Property Finder already republishes it, so licensing terms must be checked before we cache it (UNVERIFIED on licensing).
- Auto-approve by WhatsApp reply adds message volume on the agent's own number, which raises ban risk (UNVERIFIED).
- Legal accuracy of Dubai rules baked into drafts needs review by a UAE-licensed person, otherwise an AI reply could misstate a rent rule (UNVERIFIED).
- Several candidates overlap the already-planned calendar, listing library and autopilot gate, so work must be merged, not duplicated (VERIFIED local plan files under ./plan/).
- Vendor feature lists are marketing; claimed accuracy figures, uptimes and certifications are self-reported (VERIFIED https://www.wati.io/).

## Recommendations for Mr. Agent

1. Ship Arabic and English draft quality as measured capability plus voice-note transcription. Competitors already market Arabic voice replies, and draft quality is our whole product. A repeatable eval set protects trust and lets sales show proof (VERIFIED https://www.wati.io/, https://www.interakt.shop/whatsapp-business-for-real-estate/).
2. Add a light pipeline board with auto-created follow-up tasks and a buyer fact sheet. This is table stakes that every CRM on this list has, it is cheap on our stack, and it makes Autopilot safer because the brief is structured (VERIFIED https://www.kommo.com/, https://www.interakt.shop/pricing/).
3. Add approve-from-WhatsApp and a 15-minute Arabic onboarding. Both protect the one-tap promise and cut support load in the first months; approve-from-chat must be rate-limited to limit ban risk (UNVERIFIED).

Do not build: a market-data or valuation engine of our own. Property Finder and Bayut already publish DLD-backed transactions and valuations; we should read and cite, not compete (VERIFIED https://www.propertyfinder.ae/, https://www.bayut.com/mybayut/).
Do not build: a broadcast or mass-campaign engine. It is where template bans and message fees come from, and it is a marketing-team product, not a closing tool (VERIFIED https://www.wati.io/pricing/ for template fees).
Do not build: WhatsApp voice calling. Recording rules and ban risk are high and agents can call from the phone (UNVERIFIED).
Do not build: a general-purpose CRM with territory management, CPQ or custom widgets. Zoho and HubSpot own that ground at AED and free tiers (VERIFIED https://www.zoho.com/crm/zohocrm-pricing.html, https://www.hubspot.com/products/crm).

## Sources

https://www.kommo.com/
https://www.kommo.com/pricing/
https://www.kommo.com/buy/tariff/
https://respond.io/
https://respond.io/pricing
https://developers.respond.io/
https://www.wati.io/
https://www.wati.io/pricing/
https://www.interakt.shop/
https://www.interakt.shop/pricing/
https://www.interakt.shop/whatsapp-business-for-real-estate/
https://www.zoho.com/crm/
https://www.zoho.com/crm/zohocrm-pricing.html
https://www.hubspot.com/products/crm
https://www.propertyfinder.ae/
https://www.bayut.com/
https://www.bayut.com/mybayut/
