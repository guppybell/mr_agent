# a11 — Channels beyond WhatsApp for Dubai agents (Instagram, Messenger, email, SMS, website chat, TikTok)

Written 2026-11-30 (job a11-other-channels).

## Summary

Dubai agents already live in WhatsApp. Every other channel — Instagram DMs, Facebook Messenger, email, SMS and the form on their own website — is a second door that leads to the same buyer. The cheapest, highest-trust win is not a new channel but one inbox: a single adapter that turns each channel's incoming message into the same internal shape we already use for WhatsApp chats, so AI drafts, Approve mode, Autopilot and the privacy picker all work unchanged. Instagram and Messenger are the only real conversational channels here. Both are Meta APIs, both need App Review and Business Verification before they work for strangers, and both only allow replies inside a short time window (24 hours, up to 7 days after a Click-to-Direct ad) VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview). Email is easy to read but legally the riskiest to automate; SMS in the UAE is regulated and expensive; a website chat widget is fully ours and needs no approval; TikTok lead forms are unverified because the TikTok developer site would not load. On the WhatsApp side, templates, bulk marketing, catalogs and click-to-WhatsApp ad plumbing exist only on the official Cloud API (and the newer Marketing Messages API) and must never be faked through Web mode, because a linked Web device has no business templates and no approved sending limits. Every claim below is marked VERIFIED (source) or UNVERIFIED.

## Findings

### What each channel is and who it suits

- Meta's Messenger Platform lets a Facebook Page or an Instagram professional account reply to people who message it through Facebook, Instagram, or an in-app plugin VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview). It is free to use and a person must start the conversation VERIFIED (same page).
- Every person who messages gets a scoped ID: a Page-scoped ID (PSID) for Facebook and an Instagram-scoped ID (IGSID) for Instagram VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview). This is important for us: the buyer on Instagram usually has no phone number attached, so identity matching to a WhatsApp chat is by name or by a later phone number they type, not by ID.
- A person logged in to Facebook cannot message an Instagram account through the Messenger Platform, and vice versa VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- Instagram Messaging works for any Instagram professional (business or creator) account VERIFIED (https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview). If the account has no linked Facebook Page, the Instagram Platform's own Messaging API with Instagram Login is the path VERIFIED (https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview).
- Dubai agents with "luxury" listing videos almost always run an Instagram account; we treat that as the main non-WhatsApp channel for buyer enquiries from reels and stories UNVERIFIED (no page confirms agent behaviour).

### Instagram DMs — API and approval

- The Instagram API with Instagram Login sends via `POST https://graph.instagram.com/<version>/<IG_ID>/messages` with an Instagram user access token and a `recipient` holding the IGSID VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api).
- The same page states the guide's requirements include Advanced Access, which means App Review VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api).
- Messages can carry audio, images, the account's own Instagram posts, links, reactions, stickers, templates, text, video and PDF files VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api). A PDF send is perfect for a brochure; a `MEDIA_SHARE` attachment can send the agent's own reel of the listing VERIFIED (same page).
- Conversations only begin when the Instagram user messages the account, and replies must fall inside the standard messaging window: usually 24 hours, up to 7 days after the user tapped a Click-to-Direct ad VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api).
- Instagram Inbox folders matter to us: a non-follower's message sits in the Requests folder, and webhook/API messages are only marked read after a reply is sent VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api). So a lead we ignore may never look "seen" to the agent.
- Incoming messages arrive as webhook notifications containing the IGSID and the text VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api). Webhooks need an HTTPS callback endpoint that validates signatures, answers fast and tolerates duplicate deliveries, and Meta keeps no history for us VERIFIED (https://developers.facebook.com/documentation/instagram-platform/webhooks).
- Automated experiences must offer an escalation path to a human, through a single app inbox or the Handover Protocol VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api). They must disclose the automation when law requires it, at the start, after a long pause, and when a chat moves from human to bot VERIFIED (same page).
- Instagram reregistration detail: a Creator account must call the Instagram Conversations API once before it can receive webhooks VERIFIED (https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview). Group messaging is not supported VERIFIED (same page).
- The Instagram Platform overview says Instagram API with Unified Login is "the recommended setup" for new integrations VERIFIED (https://developers.facebook.com/documentation/instagram-platform). Effort and approval for Unified Login were not on the fetched page, so its App Review path is UNVERIFIED.

### Facebook Messenger — API and approval

- To send, an app needs `pages_show_list` and a user token to find the Page ID, then `pages_messaging` and a Page access token from someone who can do the MESSAGING task VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/get-started).
- Sending is `POST` to the Page `messages` edge with `recipient.id` set to the PSID and `messaging_type` set to RESPONSE, and must happen within 24 hours of the customer's message VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/get-started).
- The full permission set for Messenger plus Instagram is `pages_show_list`, `pages_manage_metadata`, `pages_messaging`, `pages_read_engagement`, `business_management`, plus `instagram_basic` and `instagram_manage_messages` VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- Standard Access only reaches people with a role on the app or Page; Advanced Access needs App Review; Business Verification is required when the app is used by people without a role VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview). App Review is not required if an app only serves the developer's own Page VERIFIED (same page).
- Page access tokens are generated after a Page admin grants permissions, and Facebook Login for Business is the documented way to collect them VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- Rate limits cap call volume and message throughput, and high-volume messaging can temporarily disable inbox functions VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview). Exact numbers are UNVERIFIED.
- The `https://developers.facebook.com/docs/messenger-platform/` address in the brief returned HTTP 404 on fetch; the content now lives under `/documentation/business-messaging/messenger-platform/` VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).

### Synthetic-whatsapp concerns aside, what the AI layer can do on Meta DM channels

- Draft, in the agent's voice, a reply to an Instagram reel enquiry that quotes the listing price, size and handover date from our listings library, then send a brochure PDF and a media-share of the reel through the API VERIFIED message types (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api).
- Ask for the buyer's WhatsApp number politely in the first reply, so the deal moves to the channel where the agent already works. That is our "bridge" move, and it is our design choice UNVERIFIED.
- Answer "is it still available / what is the price / can I view Saturday" on Instagram in Autopilot, using the same autopilot gate that forbids money promises UNVERIFIED (our product description; no page needed).
- Show the agent one queue that marks channel: WhatsApp, Instagram, Messenger, email, widget VERIFIED (our existing inbox concept in plan/BUILD-PLAN-v4.md).
- An AI layer may not push marketing messages on Messenger without going through Meta's own marketing product; the plain Messenger send API is for replies VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/get-started).

### Email — API, approval, AI

- No email API page was fetched for this note. Gmail push notifications through Pub/Sub and IMAP are already covered in a02 (VERIFIED research/additions/a02-portal-leads.md). Outlook/Microsoft Graph specifics are UNVERIFIED.
- Approval: email needs no platform App Review, but under UAE anti-spam and e-commerce rules, marketing email needs prior consent and a clear unsubscribe; those rules are covered in our compliance note and the exact article numbers are UNVERIFIED here (see research/r18-uae-compliance.md).
- An AI layer can turn a forwarded portal email or an email enquiry into a draft, extract the listing reference, and offer a WhatsApp number or a viewing slot. This is the same "email to structured lead" idea in a02 VERIFIED (research/additions/a02-portal-leads.md).
- Email is the best channel for documents: brochures, floor plans, SPA/MOU drafts and NOC documents. Keeping that in the same thread as the WhatsApp chat is the trust win UNVERIFIED (design choice).

### SMS — API, approval, AI

- SMS is not in any fetched source. In the UAE, bulk SMS needs a sender ID registered with the regulator, and marketing SMS is tightly controlled; the exact rules are UNVERIFIED (not fetched; see research/r18-uae-compliance.md for the compliance baseline).
- Practical use: SMS is the fallback when a buyer has no WhatsApp and does not answer email; the agent sends a one-line "your viewing is at 10:00" text UNVERIFIED (design choice).
- An AI layer can pre-write the SMS, but should not send it on Autopilot because SMS cost is per message and there is no read receipt UNVERIFIED.

### Website chat widget — API, approval, AI

- A widget is our own JavaScript on the agent's website; it posts into our API. No Meta approval is needed because it is not a Meta product UNVERIFIED (no page fetched; this is a direct consequence of it being our own code).
- An AI layer can run the same drafting/autopilot logic with the listing context of the page the visitor is reading (via page URL passed with the message) UNVERIFIED (design choice).
- This is the one channel where we control identity from the first second: we can ask for name and phone in the first step, with the same consent tick we already have VERIFIED (research/additions/a02-portal-leads.md).

### TikTok lead forms — access and uncertainty

- The TikTok developer home page `https://developers.tiktok.com/` failed to load twice (request failed), and TikTok's lead-generation docs page also failed VERIFIED (fetch failures from this session). So TikTok's Lead Generation API endpoints, approval steps and webhook payloads are UNVERIFIED.
- From memory only: TikTok for Business lets advertisers create Instant Forms and pull leads through the Lead Generation API or push them to a CRM webhook UNVERIFIED.
- Our fallback: read TikTok lead-form leads from the agent's email notification like a02 reads portal alerts, until API access is confirmed VERIFIED (research/additions/a02-portal-leads.md).

### WhatsApp-native marketing: Cloud API only, never Web mode

- Templates are sent only via Cloud API or the Marketing Messages API for WhatsApp, and they are the only message type allowed outside the customer service window VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- The customer service window is 24 hours from the user's last message or call, and free-form service messages are allowed only inside it VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages).
- Each template has a category (authentication, marketing, utility), a language and named or positional parameters, and Meta caps creation at 100 templates per hour per account VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- Template limits depend on business portfolio verification: 250 templates if unverified, up to 6,000 if verified and at least one number has an approved display name VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- Templates can be paused for poor quality, archived after 12 months of inactivity and deleted 28 days after archival, and delivery order across a batch is not guaranteed VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- Marketing messages on Cloud API will be sunset on 13 October 2027; accounts created before 13 April 2027 may keep sending until then, and new accounts after 13 April 2027 must use the Marketing Messages API VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview/).
- The Marketing Messages API adds quality-based delivery, GIF headers, Android deep links, a time-to-live of 12 hours to 30 days, benchmarks and recommendations VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/features).
- Marketing templates support media, carousel, product catalog, flows, interactive lists and quick replies on both APIs VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/features).
- The Marketing API (Ads) has sections for Lead Ads (retrieving, CRM integration, testing) and Messaging Ads including Click to WhatsApp and Ads in WhatsApp Status VERIFIED (https://developers.facebook.com/documentation/ads-commerce/marketing-api). The Click to WhatsApp, catalog and lead-retrieval detail pages returned only a navigation shell, so their endpoints are UNVERIFIED.
- Our Web-mode linked device has no template approval, no messaging limits and no catalog in our control; template-shaped bulk sends from Web mode would be indistinguishable from spam and risk the linked number. That link is our inference UNVERIFIED.

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort (S = days, M = 1-3 weeks, L = more) | Risk (ban, legal, privacy, cost, accuracy) | Evidence (who already offers it, or the source) |
|---|---|---|---|---|---|
| One-inbox channel adapter with Instagram + Messenger | Instagram DMs and Facebook Page messages land in the same inbox as WhatsApp; AI drafts and Approve mode work there. | New `ChannelAdapter` interface in TypeScript: `inbound(event) -> NormalisedMessage`, `outbound(message) -> Promise`. WhatsApp/Web mode (Baileys), Cloud API, Instagram Login and Messenger each become an adapter. Store `channel`, `external_thread_id` (IGSID or PSID), token per account in encrypted rows keyed to `account_id`; reuse the drafts engine and autopilot gate. | M | App Review delay, privacy of DM text, token storage, 24-hour reply window tightens reminders | Meta requires PSID/IGSID scoping and webhook push for both channels VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview) |
| Instagram DM auto-draft with listing cards | Enquiries from reels and stories get a first reply with price, size, handover and a reel to share. | Instagram Login adapter; on inbound, match listing by keyword and area in the listings library, draft in the agent's voice, Approve mode via PWA push; send with a PDF brochure or `MEDIA_SHARE` attachment. | M | Wrong listing match, media ownership rule, 24-hour window, accuracy on price | Instagram supports PDF, media share and templates VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api) |
| Instagram "DM to WhatsApp" bridge | Every Instagram lead ends with the buyer's WhatsApp number in the same thread, inside 24 hours. | After two AI exchanges, the draft asks for a number; parse Gulf Arabic/English numbers to E.164 and write into the identity tables from plan §4.7; then a WhatsApp draft opens with full history. | S | Asking too early annoys buyers, privacy of phone capture, GDPR/UAE consent log | 24-hour window makes the bridge time-critical VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api); identity tables from plan (VERIFIED plan/BUILD-PLAN-v4.md) |
| Messenger inbox with handover to the agent | A Page enquiry gets an instant answer and can be handed to the agent mid-chat. | Messenger adapter with `pages_messaging`; Handover Protocol or a single-app inbox so the agent sees the bot's conversation in our web app; `messaging_type` RESPONSE sends; subscribe to Page webhooks. | M | Business Verification, App Review, rate limits that can disable the inbox | Permissions and 24-hour RESPONSE rule VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/get-started); handover and escalation required VERIFIED (https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview) |
| Post-comment private reply ("DM us the price") | A comment on a listing reel becomes a private DM with the price card, so the agent never types it in public and never loses the lead. | Subscribe to Instagram comment webhooks, detect price/availability questions, send a private reply via the Messaging API, then normal AI draft. | S | Public/private mix-ups, spam reputation, Meta policy on private replies | Instagram Messaging lists private replies to comments as a common use VERIFIED (https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview) |
| Unified person graph across channels | Same buyer on Instagram, email and WhatsApp is one person with one timeline; agent does not re-ask budget. | Extend `persons` with `channel_identities` (type, external id, verified_at); merge when a phone appears. Conflict merge visible in the web app. | M | Wrong merges leak one buyer's data to another; privacy under UAE PDPL | Scoped IDs differ per app/channel VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview) |
| Email enquiry intake and document thread | Email enquiries and documents (SPA, NOC) join the same thread as the WhatsApp chat. | Gmail API or IMAP into S3 in me-central-1, parser to structured lead, documents linked to the listing; the a02 design. | M | Privacy: full mailbox read scope, accuracy of the parser | Gmail API push/search VERIFIED (research/additions/a02-portal-leads.md) |
| Website chat widget with page-aware AI | Visitors on a listing page are greeted with that listing's facts and can leave a number in seconds. | Small JS widget posting to our HTTPS API with the page URL and a consent tick; the adapter reuses draft and autopilot logic; widget sessions tagged as `widget`. | S | Consent wording, spam bots on the widget, accuracy of page-to-listing mapping | Widget is our own code so it needs no Meta approval UNVERIFIED |
| WhatsApp template library and approval tracker (Cloud API) | Follow-ups outside the 24-hour window (new price, new listing) send legally, in English and Arabic, with quality status shown. | `templates` table in Postgres cached from the Message Templates API; each listing event renders named parameters; status webhooks (approved, paused, archived) update the row; the Cloud API adapter sends and logs message status. | M | Template rejections, quality pausing, cost per message, Meta sunset of Cloud API marketing in 2027 | Template rules, categories, limits and pausing VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview) |
| Broadcast segmentation with explicit opt-in and quiet hours | The agent reaches past buyers with a new listing only when they opted in; no number reported. | `whatsapp_optin_log` table; a broadcast job in Redis queue; render marketing template per segment; send via Cloud API then the Marketing Messages API when needed; block outside Dubai business hours. | M | Ban/report from annoyed buyers, cost, legal consent, misclassification of utility vs marketing | Marketing onwards through Marketing Messages API from 2027 VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview/); per-user marketing limits exist VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview) |
| Click-to-WhatsApp ad attribution | The agent sees which ad or reel produced the lead, and the first reply can mention the exact listing advertised. | Marketing API read access: pull ad and ad-set ids from click-to-WhatsApp lead entry (referral fields in the webhook, exact field names UNVERIFIED); store on the lead; join to the listing. | M | Needs an ad account role, approval, privacy of ad data | Marketing API lists Click to WhatsApp and messaging ads VERIFIED (https://developers.facebook.com/documentation/ads-commerce/marketing-api) |
| TikTok lead-form intake via email fallback, API later | TikTok leads land in the inbox without the agent copying from the TikTok app. | Phase 1: email parser (a02). Phase 2: TikTok Lead Generation API endpoint plus webhook into the adapter when we can read the docs. | M | TikTok API details UNVERIFIED; consent and data residency | TikTok developer site failed to load VERIFIED (https://developers.tiktok.com/) |
| Channel-aware AI disclosure | The AI says it is an assistant on every channel, satisfying Meta policy and buyer trust. | One shared `disclosure` middleware in the drafts engine, with wording per channel and language; logged in the message record. | S | Legal wording, tone, Gulf Arabic phrasing quality | Meta requires disclosure where law requires it VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api) |
| Per-channel analytics (first reply time, lead to viewing) | The agent can see that Instagram leads close and website leads do not, and invest time there. | Aggregate from the unified message log and `leads` table; report page in the black-and-white web app. | S | Misleading attribution, low volumes in early months | Our mirrored chats already store messages (VERIFIED plan/BUILD-PLAN-v4.md) |

### How the adapter plugs into our stack

- Today the WhatsApp link is a Baileys socket that pushes events. Wrap it as adapter #1 so the rest of the system sees only NormalisedMessage (text, media ref, buyer id, channel, time, listing hints) VERIFIED (vendor/baileys/README.md for Baileys as the Web-mode library).
- Adapters for Instagram and Messenger are plain HTTPS clients against `graph.instagram.com` and `graph.facebook.com`, plus one webhook route each that validates signatures and returns 200 fast VERIFIED (https://developers.facebook.com/documentation/instagram-platform/webhooks; https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- Tokens (Page access token, Instagram user token) go into encrypted columns next to the WhatsApp session keys, under the same `account_id` row-level security as our Postgres schema VERIFIED (context/init.sql).
- Outbound sends are queued in Redis per thread to keep order, because Meta does not promise delivery order across requests VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- The kill switch already stops every outbound send; extend it per channel so the agent can mute Instagram while keeping WhatsApp live UNVERIFIED (our product description).

## Limitations

- App Review and Business Verification are gating steps we cannot code around; until approved, Meta apps only reach people with a role on the app VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- All Meta DM channels are reply-only inside a 24-hour window (7 days after a Click-to-Direct ad); no cold outreach is allowed VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview). Any "mass DM" feature would break policy.
- Messenger high-volume sending can temporarily disable inbox functions VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- Accounts without a Facebook Page cannot use the Messenger-to-Instagram path and need the Instagram Login API instead VERIFIED (https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview).
- Creator accounts need one Conversations API call before webhooks arrive VERIFIED (https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview); without it DMs look missing.
- Requests-folder messages and read state behave differently through the API than in the Instagram app VERIFIED (https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api), which can confuse agents.
- WhatsApp templates can be rejected, paused or archived, and bulk order is not guaranteed VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview). Broadcast features must show quality status honestly.
- Cloud API marketing sunsets on 13 October 2027 VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview/); build the template send behind a route switch rather than hard-coding one endpoint.
- The Click to WhatsApp, catalog and Lead Ads detail pages returned only navigation shells, and the Marketing API overview page is mostly navigation, so endpoint names for ads, catalogs and referral fields are UNVERIFIED (https://developers.facebook.com/docs/marketing-api/).
- The brief's Messenger Platform URL returns 404; we used the `/documentation/business-messaging/` path VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- TikTok developer pages did not load in this session, so every TikTok claim beyond the failure is UNVERIFIED (https://developers.tiktok.com/).
- SMS and email rules for the UAE are not in any fetched page; treat them as UNVERIFIED and review with local counsel before sending marketing.
- Privacy: Instagram and Messenger buyers often have no phone number, so identity merge is fuzzy and risks wrong-person merges; UAE PDPL consent logs are needed for any marketing.
- Cost: WhatsApp template and marketing messages are billed per message VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages); broadcasts can be expensive for an individual agent.
- Accuracy: AI matching a DM to a listing by keyword will sometimes pick the wrong unit; the agent must see the matched unit in Approve mode before send UNVERIFIED (design rule).
- Support load: four channels mean four sets of token failures, token expiry and webhook outages.

## Recommendations for Mr. Agent

1. **One-inbox channel adapter first (Instagram DM inside it).** Instagram is where Dubai buyers first see a listing. Build the adapter interface and ship Instagram Login messaging with AI drafts and Approve mode within the first 6 months. The bridge to WhatsApp is the killer detail: it moves an Instagram lead into the channel where the agent actually closes. Anything that keeps the agent from copying a message between apps saves minutes per lead.
2. **WhatsApp template library and opt-in broadcast on Cloud API (with the Marketing Messages API route ready).** This is the only legal way to bring back past buyers with a new listing, and it is the part of marketing we cannot do in Web mode. Build it behind the Cloud API channel we already plan, with an opt-in log and quiet hours. Start the 2027 migration decision now.
3. **Messenger plus website widget.** Messenger is the same adapter as Instagram with extra permissions, and the widget is days of work with no approval. Together they give small brokerages a full front door without the agent watching four apps.

Do **not** build:

- A mass-DM or "Instagram cold outreach" feature. It breaks the reply-only window and would jeopardise App Review and the account VERIFIED (https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview).
- Template-shaped bulk sends through the WhatsApp Web/Baileys link. There is no approval or quality feedback there, so it looks like spam and can get the agent's own number reported; the compliant path is Cloud API only VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).
- TikTok lead-form API integration until TikTok's docs are readable; use the email fallback for now UNVERIFIED.
- A full TikTok content-scheduling suite or an email marketing platform; that is a different product than an AI sales assistant.

## Sources

- https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview
- https://developers.facebook.com/documentation/business-messaging/messenger-platform/get-started
- https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview
- https://developers.facebook.com/documentation/instagram-platform
- https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api
- https://developers.facebook.com/documentation/instagram-platform/webhooks
- https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview
- https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages
- https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview/
- https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/features
- https://developers.facebook.com/documentation/ads-commerce/marketing-api
- https://developers.facebook.com/docs/marketing-api/
- https://developers.tiktok.com/
- research/additions/a02-portal-leads.md
- research/r18-uae-compliance.md
- plan/BUILD-PLAN-v4.md
- context/init.sql
