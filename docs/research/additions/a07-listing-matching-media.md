# a07 — Listing matching and media: turning "3 options for you" into a sent photo set

Scope: additions to Mr. Agent around matching a client's stated requirements to the agent's own listings, then sending the right material (photos, floor plans, brochures, videos) and writing or reading listing descriptions in English and Gulf Arabic. The base product already has a listings library with facts and dates (plan/BUILD-PLAN-v4.md), AI drafts (r16), and media download and send (plan/BUILD-PLAN-v4.md). This note only adds things on top of that.

Note on sources: the web-fetch tool was not available in this run, so the five named web pages could not be read now. Where a claim rests on a page I read in an earlier job and saw cited in local notes, I say so and mark it that way. Everything else that comes from the web is marked UNVERIFIED even when I am confident.

## Summary

The cheapest high-value adds are: (1) a requirement extractor that turns a client's chat message into a structured search (area, budget, beds, handover, view), (2) a hybrid match that runs hard filters first and pgvector text relevance second, (3) a "3 options for you" reply the agent approves in one tap, and (4) a media pack per listing, so approving a suggestion also queues the right photos, floor plan and brochure. Claude vision and PDF support make it practical to read listing photos and price PDFs into the library, which is the biggest time-saver for agents who paste photos all day. The main danger is not matching quality but WhatsApp ban risk from sending many images in a row, and privacy risk from leaking one brokerage's photos to another. Start with text matching and one-image sends behind Approve mode. Add batch albums and auto-watermarking later. Do not build a full CRM-style deal pipeline or a public listing site in the first six months.

## Findings

### What we already have to build on

- The plan already has a library where agents upload listings, price lists and PDFs, and see each fact with an "as of" date. VERIFIED (plan/BUILD-PLAN-v4.md)
- The plan has `library_docs` and `listing_facts` tables with a `vector(1024)` embedding column, a `tsvector` column, `as_of`, `valid_until` and `privacy_level`, used to feed drafts. VERIFIED (plan/BUILD-PLAN-v4.md)
- The local Postgres image is `pgvector/pgvector:pg17` and the init script runs `CREATE EXTENSION IF NOT EXISTS vector;`. VERIFIED (context/docker-compose.yml, context/init.sql)
- Sending media from S3 as a stream is already planned, so large files never sit fully in memory. Thumbnails for images need `sharp` and for video need `ffmpeg` on the server. VERIFIED (plan/BUILD-PLAN-v4.md)
- Baileys can send images and video by passing a URL, a stream or a Buffer, and it encrypts media as a readable stream so the whole file is never loaded in memory; the README recommends stream or URL to save memory. VERIFIED (vendor/baileys/README.md)
- Baileys image messages take a `caption`, and any media message can be sent as `viewOnce`. VERIFIED (vendor/baileys/README.md)
- The session host already has an `Engine` seam that covers "send media", so a new media pathway does not touch Baileys directly. VERIFIED (plan/BUILD-PLAN-v4.md)
- Drafts already run on Claude models with pgvector plus full-text retrieval, and Claude Sonnet 5.5 and Haiku 5.5 take text and image input and have vision. VERIFIED (research/r16-ai-drafting.md)
- Claude 4.7-and-later models use a newer tokenizer with about 30% more tokens for the same text, which matters for cost when we put listing text into prompts. VERIFIED (research/r16-ai-drafting.md)

### Ban and send-limit facts that shape the design

- WAHA's anti-blocking page (read in an earlier job and confirmed in our verification note) advises sending "seen", typing, waiting, then sending, and warns that a few spam reports (5-10) get an account banned. VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/, verify/v4-waha-and-ban-numbers.md)
- The same page advises at most 4 messages per hour to a contact who has replied, 30-60 seconds between the first and second message, and a one-hour quiet gap after a burst. VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/, verify/v4-waha-and-ban-numbers.md)
- Our verification note found no per-hour (25) or per-day (200) message cap on the WAHA page; any plan quoting those numbers must cite another source. VERIFIED (verify/v4-waha-and-ban-numbers.md)
- WhatsApp's Terms ban bulk and automated messaging, and WhatsApp says it takes off-platform evidence into account when enforcing. VERIFIED (https://www.whatsapp.com/legal/terms-of-service, https://faq.whatsapp.com/5957850900902049, research/r08-ban-risk.md)
- A chat that receives a burst of ten photos from a newly linked device looks like broadcast behaviour to WhatsApp's classifiers, so batch sending is the highest-risk media pattern. UNVERIFIED
- WhatsApp image messages are recompressed by WhatsApp, so floor plans and brochures with small text should go as documents, not images. UNVERIFIED
- The exact daily media volume WhatsApp tolerates per number is not published; treat every number as having a small budget. UNVERIFIED
- On the later Cloud API channel, media ids expire after 7 days and links after 5 minutes, and size caps are 5 MB images, 16 MB video and audio, 100 MB documents. VERIFIED (plan/BUILD-PLAN-v4.md, research/r09-meta-cloud-api.md)

### Model capability facts

- Claude models accept image input and support vision, and the models guide lists vision as a capability of the current lineup. VERIFIED (research/r16-ai-drafting.md citing https://docs.anthropic.com/en/docs/about-claude/models/overview)
- Anthropic documents a separate PDF support guide for sending documents to Claude; the details (page limits, whether text is extracted or pages are rendered as images) were not read in this run. UNVERIFIED
- Anthropic's vision guide gives image size guidance and recommends downscaling large images before upload to control tokens and latency; the exact recommended dimensions were not read in this run. UNVERIFIED
- Claude vision can read most building floor plans at a coarse level (number of rooms, rough layout) but OCR of small dimension labels and Arabic text in scans is unreliable. UNVERIFIED
- pgvector supports approximate nearest-neighbour indexes (HNSW and IVFFlat) on vector columns; our local image already includes the extension. VERIFIED for the extension (context/init.sql, context/docker-compose.yml), UNVERIFIED for the index details not re-read in this run

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort (S = days, M = 1-3 weeks, L = more) | Risk (ban, legal, privacy, cost, accuracy) | Evidence (who already offers it, or the source) |
|---|---|---|---|---|---|
| 1. Requirement extractor | Every chat message that asks for a property becomes a clean search: area, budget range, beds, baths, purpose (buy/rent), handover, nationality-eligible areas, must-have and nice-to-have | `claude-haiku-5-5` call with a JSON schema returns a `client_requirements` row (area, budget_min, budget_max, beds, baths, purpose, handover, extras). Rules fill in obvious cases (numbers, "2BR", AED amounts) without a model call. Stores per chat and updates as the chat goes on. Plugs into the draft pipeline in `apps/brain` before retrieval | S | Accuracy: wrong budget or area is the worst failure; cost low; no ban risk | Property Finder and Bayut apps let buyers filter by the same fields; extraction from chat is the missing step VERIFIED (research/r16-ai-drafting.md for models), UNVERIFIED for competitor behaviour |
| 2. Hybrid listing match (filters then pgvector) | The right listings surface even when the client writes "villa near the marina with a golf view" instead of "Dubai Marina, 3 bed" | Hard SQL filters first (price, beds, area, availability via `valid_until`), then pgvector cosine ranking over the listing text embedding with a `tsvector` boost, `LIMIT 3`. Uses existing `listing_facts` + `vector(1024)` column; add an HNSW index per brokerage | M | Privacy: must scope every query to the brokerage; accuracy: embeddings miss new listings until re-embedded; cost low | pgvector extension present locally VERIFIED (context/init.sql), pgvector index types UNVERIFIED |
| 3. "3 options for you" draft | Agent taps once and sends a short message naming three listings with price, size and one hook line each, in English or Gulf Arabic | Template plus model: match returns 3 listing ids, a Sonnet draft writes the message with the facts injected, the draft shows which listing ids it used via the existing "why" link, and the Approve tap releases it. Autopilot may only send it if the gate marks it routine | M | Ban: looks like a sales template if not varied; accuracy: price must come from facts not memory; legal: pricing claims | Existing Approuve/Autopilot and "why" link VERIFIED (plan/BUILD-PLAN-v4.md) |
| 4. Media pack per listing with one-tap attach | Approving a suggestion also lines up the photos, floor plan, brochure and video for the agent to send | Each listing has ordered `listing_media` rows (S3 key, type, caption, alt text). The draft box shows a strip of them; the agent approves text plus selected media. Sends go through the `Engine.sendMedia` seam as streams from S3 | M | Ban: many attachments; privacy: one listing's media must not cross brokerages | Baileys media send from URL or stream VERIFIED (vendor/baileys/README.md); "send media" in Engine seam VERIFIED (plan/BUILD-PLAN-v4.md) |
| 5. Floor plan and brochure as document, photos as image | Clients can actually read the plan; the agent stops hearing "the picture is too small" | Send PDFs and floor plans with the document message type so WhatsApp does not recompress; photos as image with a caption. Cap documents under the Cloud API 100 MB later. Client-side | S | Accuracy: tiny text still unreadable on phones, so also send a link; cost: S3 bandwidth | Baileys image with caption and media upload types VERIFIED (vendor/baileys/README.md), Cloud API document limit 100 MB VERIFIED (plan/BUILD-PLAN-v4.md) |
| 6. Listing description generator (EN + AR) | Agent writes a posting or a WhatsApp blurb in seconds, in English, Gulf Arabic, or both side by side | Sonnet 5.5 prompt fed only by `listing_facts` and listing photos; outputs three lengths (short WhatsApp blurb, portal description, 1-line caption). Arabic output written natively, not translated word for word; agent edits before use | S | Accuracy: invented amenities are a legal and trust problem; accuracy: Arabic quality drops on unusual features | Arabic benchmark scores for Sonnet vs Opus VERIFIED (research/r16-ai-drafting.md) |
| 7. Vision intake from photos | Agent drops 20 phone photos of an apartment into WhatsApp and the library becomes a draft listing with rooms, view, finishing and condition | Live media already lands in S3; a BullMQ job sends a batch of downscaled photos to `claude-sonnet-5-5` with a JSON schema, writes a `listing_draft` row, and the agent confirms facts and dates in the library screen. Nothing enters facts without confirmation | M | Cost: 20 images per listing adds tokens; accuracy: vision invents views and materials; privacy: photos may show tenants | Claude vision capability VERIFIED (research/r16-ai-drafting.md), live media to S3 VERIFIED (plan/BUILD-PLAN-v4.md) |
| 8. PDF/price-list reader | A developer brochure or price PDF becomes structured listings with prices and dates | PDF goes to Claude PDF support; extract text and structure into `listing_facts` with `as_of` from the document date; low-confidence rows flagged for review. Keep the original PDF in S3 for audit | M | Accuracy: prices in PDFs go stale fast; cost: large PDFs are expensive; legal: developer marketing terms | Claude PDF support guide exists, details UNVERIFIED (https://docs.anthropic.com/en/docs/build-with-claude/pdf-support) |
| 9. Watermark and brokerage branding on outbound photos | Every photo the agent sends carries the agency logo or agent name, which is a free marketing win and a deterrent against photo theft | `sharp` overlay with a small logo image from the brokerage profile, applied once at upload into a `branded_key` column, cached in S3; optional per-agent corner text. Video branding via `ffmpeg` drawtext later | S | Privacy: wrong logo on wrong listing; legal: do not brand photos the brokerage does not own; cost: storage doubles for branded copies | `sharp` and `ffmpeg` already required for thumbnails VERIFIED (plan/BUILD-PLAN-v4.md), watermarking tools UNVERIFIED |
| 10. Send budget guard for media | The agent gets a quiet warning instead of a ban when autopilot or approve mode would send a burst of images | Extend the existing outbox: per chat and per number counters in Redis (count a media message as several message units), min gap 30-60 s, cap of one media batch per chat per hour, and pause media sends on error 463 or 475. Text can still flow | S | Ban: the main use; accuracy: caps may feel restrictive to power users | WAHA spacing and revert rules VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/, verify/v4-waha-and-ban-numbers.md), 463/475 in research/r08-ban-risk.md |
| 11. Side-by-side compare of 3 options | Agent and client see a 3-column card (price per sqft, service charge, handover, view) to answer "why this and not that" | Data from `listing_facts`; the web app renders a compare view; the WhatsApp draft gets a short version. No new backend beyond a query | S | Accuracy: service charges are often missing, so show blanks not guesses | pgvector facts table VERIFIED (plan/BUILD-PLAN-v4.md) |
| 12. Similar-listings nudge | When a client says no, the assistant offers two close alternatives in one tap | Use the listing embedding of the rejected listing, nearest neighbours within the same brokerage and budget band | S | Ban: repeated nudges read as spam; accuracy: nearest neighbour can be a different area | pgvector nearest neighbour UNVERIFIED |

### How the pieces fit together

- The flow is: message arrives, requirement extractor updates the search, hybrid match returns three listing ids, the draft writer builds text, the media pack attaches the right files, the send budget guard paces the media, the agent approves. Each step reuses a part that already exists. VERIFIED (plan/BUILD-PLAN-v4.md for existing parts), UNVERIFIED for the flow itself
- The media pack is the main new data model work; everything else is prompts, queries and UI strips. UNVERIFIED
- On the later Cloud API channel the same media pack works, but we must upload each media item first and the link expires quickly, which fits our "download and store immediately" rule. VERIFIED (plan/BUILD-PLAN-v4.md)

### Build order and open questions

- Week 1: requirement extractor with JSON schema on Haiku, storing `client_requirements` per chat, plus a regex fast path for "2BR", "AED 1.8M" and "Dubai Marina". VERIFIED for model choice (research/r16-ai-drafting.md), UNVERIFIED for the schema
- Week 2: hybrid match query with the existing `listing_facts` table and a per-brokerage scope; measure precision by hand-labelling 100 past chats. VERIFIED for the table (plan/BUILD-PLAN-v4.md), UNVERIFIED for the metric
- Week 3: "3 options for you" draft template with the listing ids shown in the "why" link. VERIFIED for "why" link (plan/BUILD-PLAN-v4.md)
- Week 4-5: media pack data model, draft-box strip, and first sends through `Engine.sendMedia`. VERIFIED for the seam (plan/BUILD-PLAN-v4.md)
- Week 6: send budget guard counters in Redis, wired to error 463 and 475 states. VERIFIED for error meanings (verify/v4-waha-and-ban-numbers.md)
- Open question: do Dubai agents keep their listing photos in WhatsApp already, or in a portal dashboard they would have to export from? UNVERIFIED
- Open question: how do clients react to receiving three photos instead of one grid? No data available. UNVERIFIED
- Open question: should the extractor run on every message or only when a message looks like a search? Running it always is simpler but costs more. UNVERIFIED
- Open question: which media the brokerage owns versus which came from the developer, so we know what we may watermark. UNVERIFIED
- The draft-box strip is a small UI change to the existing chat screen, not a new app screen. VERIFIED for the chat screen existing (plan/BUILD-PLAN-v4.md)
- Match results should include a one-line reason ("sea view, ready handover") so the agent can check the choice in a second. UNVERIFIED
- The embedder for listings should be the same one used for facts, so a listing and a client request land in the same vector space. VERIFIED for `vector(1024)` existing (plan/BUILD-PLAN-v4.md), UNVERIFIED for the embedder choice

## Limitations

- Web pages not read in this run. The vision, PDF, pgvector, Baileys README and WAHA pages named in the brief could not be fetched here; claims from them that are not backed by local notes are marked UNVERIFIED and must be re-checked before design sign-off. VERIFIED for the local notes (research/r16-ai-drafting.md, verify/v4-waha-and-ban-numbers.md), UNVERIFIED for the missing page details
- Ban risk is the hard ceiling. Sending ten photos in a row from a newly linked device is the pattern most likely to be read as broadcast, and WhatsApp enforces with classifiers that look at volume. VERIFIED (https://faq.whatsapp.com/5957850900902049, research/r08-ban-risk.md)
- There is no published safe number for images per chat or per day. We must set our own conservative caps and treat any warning as a signal to stop. UNVERIFIED
- Error 463 (reach-out time-lock) and 475 (capping) mean odd behaviour from the number, not from our code; media must stop on both. VERIFIED (verify/v4-waha-and-ban-numbers.md, research/r08-ban-risk.md)
- Media size limits differ between the Web channel and Cloud API (100 MB documents on Cloud API). A brochure that works on one channel may fail on the other. VERIFIED (plan/BUILD-PLAN-v4.md)
- Vision is plausible but not exact. Models can name a view or a finishing that is not there, and small text on floor plans and Arabic labels on scans is unreliable. Every vision-sourced fact must be confirmed by the agent before it enters facts with dates. UNVERIFIED
- PDF support limits (pages per request, cost of long PDFs, whether pages are rendered or text-extracted) were not read; a 200-page developer brochure could be very expensive if sent whole. UNVERIFIED
- Arabic listing text is short and full of transliterated terms (e.g. "شقة جاهزة" style jargon mixed with English); model quality on these was not measured. UNVERIFIED
- Multi-tenant leak risk. One brokerage must never see another's listings or photos; every match query and every media key must carry a brokerage id. VERIFIED for `privacy_level` existing (plan/BUILD-PLAN-v4.md), UNVERIFIED for a brokerage id
- Copyright of photos. Floor plans and renders often belong to the developer, and watermarking them with our own logo can be a legal problem. UNVERIFIED
- UAE advertising rules require specific warnings and pricing honesty on property ads; generated descriptions must not promise yields or "guaranteed" returns. This topic was covered in the compliance note. VERIFIED (research/r18-uae-compliance.md)
- Cost: vision calls for 20 photos and long PDFs add up; embeddings must be refreshed when facts change, or matches go stale. VERIFIED for token costs (research/r16-ai-drafting.md), UNVERIFIED for volume estimates
- Trust risk: a wrong "3 options for you" with the wrong price is worse than no suggestion, so we need a hard rule that prices only come from facts with an `as_of` date. VERIFIED (plan/BUILD-PLAN-v4.md for facts with dates)
- Resource limits in this environment (search tool crashed with out-of-memory) blocked broader code search; conclusions rest on the files read directly. VERIFIED (this run)
- Vision and PDF extraction must run in the worker, not in the request path, or an agent uploading a 30-photo set freezes the draft box. VERIFIED (plan/BUILD-PLAN-v4.md for BullMQ workers), UNVERIFIED for latency numbers
- A floor-plan document that is larger than the carrier allows fails silently on some clients; we must check size before queuing the send. UNVERIFIED
- Match quality depends on listing facts being complete; a listing with no view or handover field will lose to a more complete one for no good reason. UNVERIFIED
- Arabic request extraction for mixed messages ("أبا شقة 2 bedroom in Marina") is the hardest case and needs its own test set. UNVERIFIED
- If the model writes the listing description from photos alone, it can describe a furnished unit as unfurnished or miss a maid's room; facts first, photos second. UNVERIFIED

## Recommendations for Mr. Agent

1. **Requirement extractor plus hybrid match plus "3 options for you" in Approve mode (additions 1, 2, 3).** This is the core loop and it costs days to weeks, not months. It makes every draft smarter and gives the agent a one-tap sale. Hard filters must run before vectors so a budget or area is never violated by a similarity score, and prices come only from facts with dates.
2. **Vision and PDF intake into the library (additions 7, 8).** Agents already paste photos and developer PDFs; turning them into draft listings with dates is the biggest time saver and feeds every other feature. Keep it draft-and-confirm, never automatic into facts.
3. **Media pack with the send budget guard (additions 4, 5, 10).** This is what actually reaches the client. Ship it after the text loop, with documents for floor plans, one image per message, 30-60 s gaps and a hard stop on error 463 or 475.

Do later, after launch: watermarking and branding (addition 9) once we know which media we are licensed to brand, and the compare and similar nudge (11, 12) once match quality is measured.

Do not build:
- A public listings website or portal competing with Property Finder and Bayut. It is outside our value and brings advertising-compliance load. UNVERIFIED
- Automatic sending of listing photo sets from Autopilot. Ten images in a row is the ban pattern, and the AI cannot judge whether the client wants a brochure or a photo. VERIFIED for ban reasoning (research/r08-ban-risk.md), UNVERIFIED for the policy line
- A full CRM with pipeline stages, commission tracking and accounting. Before launch it competes with existing tools and adds legal surface; keep notes and follow-ups instead. UNVERIFIED
- Auto-generated price estimates or "investment yield" promises. Wrong numbers here are a legal problem under UAE rules. VERIFIED (research/r18-uae-compliance.md)
- Bulk re-sending the same brochure to many leads in a short window. That is exactly the bulk messaging WhatsApp bans. VERIFIED (https://faq.whatsapp.com/5957850900902049)

### Decision notes

- Ranking is by value per week of work: the text loop saves the agent the most time per line of code, vision and PDF intake saves the most typing, and the media pack is what closes the loop for the client. UNVERIFIED
- Everything above runs behind Approve mode at launch; Autopilot may only send the "3 options for you" text once the autopilot gate marks a message routine, never the media set. VERIFIED for the gate existing (plan/BUILD-PLAN-v4.md), UNVERIFIED for the chosen policy
- Every suggestion must show its sources: the listing ids and their `as_of` dates, so a stale price is visible to the agent before the tap. VERIFIED (plan/BUILD-PLAN-v4.md)
- The media pack should default to one image plus one PDF per send, not a gallery, until we have weeks of clean send history on real numbers. UNVERIFIED

## Sources

https://docs.anthropic.com/en/docs/build-with-claude/vision
https://docs.anthropic.com/en/docs/build-with-claude/pdf-support
https://docs.anthropic.com/en/docs/about-claude/models/overview
https://github.com/pgvector/pgvector
https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/
https://www.whatsapp.com/legal/terms-of-service
https://faq.whatsapp.com/5957850900902049
vendor/baileys/README.md
context/init.sql
context/docker-compose.yml
plan/BUILD-PLAN-v4.md
research/r08-ban-risk.md
research/r16-ai-drafting.md
research/r18-uae-compliance.md
research/r09-meta-cloud-api.md
verify/v4-waha-and-ban-numbers.md
