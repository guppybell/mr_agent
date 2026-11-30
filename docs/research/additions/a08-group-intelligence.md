# a08 — Group intelligence: value from the agent's broker WhatsApp groups

## Summary

Dubai agents live inside broker groups on WhatsApp. Hundreds of brokers post raw listings and raw client requirements, and the same villa appears in six groups under three spellings. We already mirror groups, so the raw material is already in our system. This note proposes additions that turn that noise into three cheap wins: requirements that match a listing the agent holds, other brokers' listings that match a client the agent holds, and the same listing collapsed to one canonical record with every group and poster kept as evidence. A searchable board follows for free. Co-broking introductions are the riskiest addition and should stay a human-approval flow that the agent always sends. The hard constraints are that group members never agreed to our processing, that UAE data law has no catch-all legitimate-interest basis, and that reading at scale plus any auto-posting is exactly the pattern WhatsApp says it bans. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law), VERIFIED (https://faq.whatsapp.com/5957850900902049), UNVERIFIED.

## Findings

### 1. Why broker groups matter and what the data looks like

- A broker group is a normal WhatsApp group that the agent already joined. Baileys gives the linked account the full group surface: list groups, read metadata and participants, receive every group message with its sender. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- Group content is delivered to the linked device as regular messages, so mirroring already covers it, but the value needs structure: a listing post and a requirement post are free text, often with photos, a price in shorthand, and a phone number. UNVERIFIED
- Who posted matters: in groups the sender is `key.participant`, and in Baileys 7 this is usually a LID (an opaque per-user id) with the phone-number JID in `participantAlt`. Any "reply to this broker" or "introduce these two brokers" feature needs that identity mapping. VERIFIED (vendor/baileys/lib/Types/Message.d.ts), VERIFIED (research/r02-baileys-groups.md)
- Abu Dhabi/Dubai ideas that brokers already exchange in these groups: price changes on a building, new handovers, a buyer's deadline, "who has a buyer for X". Those are the things an agent monetises. UNVERIFIED
- A community links a parent to sub-groups through `linkedParent`, so the same posts cross community sub-groups; that is a second source of duplicates. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)

### 2. Extraction from free text

- Each mirrored group message is already in the database. A Claude extraction pass can turn it into a candidate row: kind (listing or requirement), area, building, bedrooms, size, price, furnishing, handover, deadline, poster name. VERIFIED (context/BUILD-PLAN-v3.md) for the mirroring, UNVERIFIED for the extraction design
- Dubai text is not clean: "2BR", "2 bdr", "2 bedrooms", "2غرف", "برج خليفة", "Burj Khalifa Tower", "BK", "IB2", emirates vs areas vs buildings, and prices written as "1.2M" or "١.٢ مليون". Extraction must output a confidence and keep the raw text next to it. UNVERIFIED
- Two passes work better than one: Claude extracts in English normalised form for matching, and the raw Arabic text is kept for the board and for the draft that goes back into the group. UNVERIFIED
- Requirements are shorter and vaguer than listings ("client wants 3BR in the Springs, budget 2.5M, cash"). A matcher must treat missing fields as wildcards, not as mismatches. UNVERIFIED
- A confidence threshold plus an "unknown" bucket is cheaper than a wrong match. A broker who gets a wrong match stops reading alerts. UNVERIFIED

### 3. Matching listings to requirements and requirements to clients

- pgvector is a Postgres extension for vector similarity search, built for "nearest neighbors" queries. VERIFIED (https://raw.githubusercontent.com/pgvector/pgvector/master/README.md)
- It supports exact and approximate nearest neighbour search, L2, inner product, cosine, L1, Hamming and Jaccard distance, and runs inside Postgres with JOINs and ACID. VERIFIED (https://github.com/pgvector/pgvector)
- It offers HNSW and IVFFlat indexes, half-precision (`halfvec`) and binary vectors with `binary_quantize`, and a `RANK`-style hybrid search with Postgres full-text search. VERIFIED (https://raw.githubusercontent.com/pgvector/pgvector/master/README.md)
- Our database is Postgres 17 with pgvector, so group listings and group requirements can live in the same database as the agent's listings library and client list, and a match is a SQL query rather than a second system. VERIFIED (context/BUILD-PLAN-v3.md)
- Practical design: store a structured row per listing/requirement plus a text embedding; filter with SQL on hard facts (area, bedrooms, price band, deal type) and rank with `<=>` cosine distance on the free text; then re-score the top 20 with a Claude call that reads both texts and says yes/no with a reason. UNVERIFIED
- Hybrid search is documented by pgvector itself: combine vector similarity with Postgres full-text search and fuse results, for example with Reciprocal Rank Fusion. VERIFIED (https://raw.githubusercontent.com/pgvector/pgvector/master/README.md)
- Export the agent's own WhatsApp chat-export import already gives our system a client corpus; matching group listings against backlogged client conversations turns old chats into new demand. VERIFIED (research/r15-chat-export.md) for the export feature, UNVERIFIED for the reuse

### 4. De-duplication of the same listing across groups

- The same listing gets posted by many brokers, sometimes with the agent's own ID, sometimes without. Three signals separate "same listing" from "same building": building + unit number + size, price within a tolerance, and photo hashes (perceptual hash of downloaded photos). UNVERIFIED
- Group media is end-to-end encrypted and must be downloaded and decrypted per message before hashing; Baileys exposes the download helper. VERIFIED (vendor/baileys/lib/Utils/messages-media.d.ts)
- Storing photo hashes rather than photos is smaller and reduces the privacy footprint; the listing board can show a thumbnail from the group post only to members of that same group. UNVERIFIED
- Dedup output is a canonical listing with a list of (group, poster, time, raw text) sightings. This is also the evidence trail we need if a broker disputes who posted first. UNVERIFIED
- Dedup can run in Redis with a short-lived key per (building, unit, price band) signature and be confirmed in Postgres; that avoids a second database. VERIFIED (context/BUILD-PLAN-v3.md) for Redis, UNVERIFIED for the scheme

### 5. Alerting the agent

- Alerting should reuse the existing PWA push channel and app inbox. Push should be rate-limited to the few matches that pass the Claude re-score, or agents will silence it. VERIFIED (context/BUILD-PLAN-v3.md) for push, UNVERIFIED for the policy
- Alerts should be one line of context plus a one-tap action: "Open requirement", "Reply in group", "Save to board". UNVERIFIED
- A daily digest at 08:00 Gulf time is the safest default for the first month, with push only for high-confidence matches. UNVERIFIED
- The agent's voice rule stays: the AI drafts the reply to the group, the agent approves or, in Autopilot, only routine acknowledgement goes out with AI disclosure. VERIFIED (context/BUILD-PLAN-v3.md) for the modes, UNVERIFIED for applying them to groups
- Silence rules matter: a group the agent muted, or a group posted in a language they do not read, should not wake them. UNVERIFIED

### 6. Searchable group-listings board

- A board is a web page on the existing black-and-white app with filters (area, building, beds, price, furnishing, handover, source group, poster) plus free-text search. VERIFIED (context/BUILD-PLAN-v3.md) for the app, UNVERIFIED for the board
- "Group list price" is a real market signal: if 40 brokers list the same unit at 1.4M, that is the ask. A price-history strip per building is cheap once listings are canonical. UNVERIFIED
- A requirement board ("who is buying in Dubai Marina this week") is the flip side and is easier to act on than a listing board. UNVERIFIED
- Every board item should deep-link back to the original message in the group so the agent can verify by reading the source. UNVERIFIED

### 7. Co-broking introductions

- Co-broking is two brokers splitting a commission around one client and one property. Dubai brokers do this informally on WhatsApp every day. UNVERIFIED
- The safe version is an introduction, not an action: our system finds a match, drafts a short message, names the closest match reason, and the agent sends it from their own number after approving. VERIFIED (context/BUILD-PLAN-v3.md) for approval mode, UNVERIFIED for the flow
- The AI should never agree commission splits, exclusivity, or who represents the buyer. That is money and commitment, which the product rules already exclude from Autopilot. VERIFIED (context/BUILD-PLAN-v3.md)
- Introduce only inside the group the two brokers already share, addressed to the poster, so we do not create a cold one-to-one thread with a stranger; cold DMs to group members read as spam and are a known ban trigger. VERIFIED (research/r08-ban-risk.md) for cold DMs, UNVERIFIED for the rule
- A lightweight broker reputation record (how often their listings were confirmed accurate, how fast they answer) would make introductions trustworthy, but it is essentially a profile about people who never signed up. UNVERIFIED

### 8. Legal and privacy: group members never agreed

- The UAE Personal Data Protection Law, Federal Decree Law No. 45 of 2021, came into effect on 2 January 2022, with enforcement to start six months after executive regulations are published. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- It applies to controllers and processors outside the UAE that process personal data of people inside the UAE, so our processing cannot be moved out of scope by hosting it elsewhere. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- It uses GDPR-style roles: controller decides purpose, processor acts on instructions. For the agent's groups, the agent is likely the controller and we are the processor, which means a written controller-processor arrangement is the minimum. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law), UNVERIFIED for the role classification
- Lawful bases are a closed list: consent, public interest, data made public by the data subject, legal claims, health, archiving/statistics, legal obligation, protecting the data subject, employment, and performance of a contract. There is no "legitimate interests" basis. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Purpose limitation and data minimisation are explicit: data must be collected for a specific and clear purpose, not reused incompatibly, and kept to what the purpose needs. Indexing everything in every group for "future leads" is hard to defend. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Data subjects must be told, before processing, the purposes and the sectors or establishments the data is shared with, so sharing group content across customers needs disclosure. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Retention is strict: data may not be kept after the purpose is met unless anonymised. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Breach notification to the UAE Data Office is immediate where privacy is affected, plus notice to data subjects. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- A DPO is required where processing is high risk because of new technology or volume, or involves systematic and comprehensive assessment such as profiling or automated processing with limited human involvement. Mass classification and ranking of brokers and clients is close to that line. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law), UNVERIFIED for where the line falls
- Companies in special free zones with their own regime (DIFC, ADGM, Dubai Healthcare City) are out of the DPL's scope, so a DIFC brokerage may sit under a different law. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Other UAE privacy and cybercrime law survives alongside the DPL, including Federal Law No. 34 of 2021 on rumours and cybercrimes with criminal liability for violating personal data rules. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Consent cannot be collected from hundreds of brokers who never installed our app, so the honest design is: the agent is the controller, we are a processor acting only on the agent's instruction and only for their own groups, we keep everything inside the agent's tenant, and we never sell or share group content across tenants. UNVERIFIED
- Real estate requirement posts often carry client names, budgets and sometimes passport or Emirates ID photos; those are special-care items and should not be extracted into structured rows at all. UNVERIFIED

### 9. WhatsApp terms and ban risk of reading and acting at scale

- WhatsApp's Terms ban "bulk messaging, auto-messaging, auto-dialing" and non-personal use unless authorised. VERIFIED (https://www.whatsapp.com/legal/terms-of-service)
- WhatsApp states its products are "not intended for bulk or automated messaging" and that such use has always violated its Terms, and it enforces with machine-learning classifiers and bans. VERIFIED (https://faq.whatsapp.com/5957850900902049)
- Since 7 December 2019 WhatsApp says it will take legal action based on off-platform evidence, such as public claims about what a tool can do. Marketing a "group scraping" feature is itself evidence. VERIFIED (https://faq.whatsapp.com/5957850900902049)
- WhatsApp may temporarily or permanently ban an account that linked to an unofficial app, even for past links, so every user of Mr. Agent already carries this risk before any group feature. VERIFIED (https://faq.whatsapp.com/378279804439436)
- Baileys itself is unaffiliated with WhatsApp, does not condone Terms-breaking use, and asks users to use it fairly. VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md)
- Reading is the cheap part: messages arrive on the socket anyway, and no extra requests are made to fetch group history. Acting is expensive: group sends require the member list and sender keys unless metadata is cached, which is how rate limiting gets triggered. VERIFIED (research/r02-baileys-groups.md)
- Bulk group scraping in Baileys is achieved by joining many groups; mass joining is a join-flood signal and, in our product, also means the agent's number suddenly joins hundreds of groups. That is the highest ban-risk pattern in this whole note. UNVERIFIED
- Group sizes are capped by WhatsApp, which limits how far a scrape can go per group. The exact current caps are not on the pages we can read. UNVERIFIED
- Baileys supports rate-limited sending, presence updates, and a reachability/timelock check; these are the surfaces our anti-ban policy already uses. VERIFIED (research/r08-ban-risk.md)
- Server IP and consistency matter; a Dubai-linked number should stay on a stable UAE egress. VERIFIED (research/r13-proxies-hosting.md) for hosting, UNVERIFIED for the group-specific rule

### 10. What must stay manual

- Joining a group: the agent joins, or accepts an invite. We never auto-join on the agent's behalf from a list. UNVERIFIED
- The first contact with a broker found in a group: the agent sends it. UNVERIFIED
- Any post that goes back into a group (a listing, a requirement, "who has a buyer"): the agent approves, because it is visible to hundreds of people and carries the ban risk. VERIFIED (research/r02-baileys-groups.md) for group sends being highest risk
- Commission, exclusivity, viewing times, and money: never the AI. VERIFIED (context/BUILD-PLAN-v3.md)
- Verifying that a group listing is real before passing it to the agent's client: the agent checks. UNVERIFIED
- Deleting a broker's data on request: a human process with a record. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law) for the erasure right, UNVERIFIED for the process

### 11. Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort (S = days, M = 1-3 weeks, L = more) | Risk (ban, legal, privacy, cost, accuracy) | Evidence (who already offers it, or the source) |
|---|---|---|---|---|---|
| A1 Group post extractor | Every group message turned into a structured listing or requirement with a confidence score | Claude extraction over mirrored messages (already stored), new `group_posts` table in Postgres, raw text kept, tenant-scoped | M | Accuracy (code-switching EN/AR, shorthand prices); Claude cost per message | pgvector-based search is standard; Claude extraction is our own design. VERIFIED (https://github.com/pgvector/pgvector), UNVERIFIED |
| A2 Requirement-to-listing matcher | "This broker wants 3BR Springs at 2.5M cash; you have one" pushed to the agent | Postgres hard filters + pgvector `<=>` on the listings library embeddings + Claude re-score of top 20 with a reason | M | False positives annoy agents; misses cost deals; capacity cost of real-time queries | pgvector supports exact and approximate search with JOINs. VERIFIED (https://raw.githubusercontent.com/pgvector/pgvector/master/README.md) |
| A3 Listing-to-client matcher | Group listings that fit a client the agent already has in the inbox | Reuse chat-export corpus and inbound chat text; embed requirements per client; same hybrid SQL + Claude re-score | M | Privacy: a group listing matched to a client means client facts leave the client thread only as an alert to the same agent | Export import already planned. VERIFIED (research/r15-chat-export.md), UNVERIFIED |
| A4 Cross-group listing de-duplicator | One canonical listing with every group and poster as a sighting; no more reading the same villa six times | Signature key (building, unit, beds, price band) in Redis, confirmation in Postgres, perceptual hash of decrypted photos | M | Photo hashing downloads and stores media (storage cost, privacy); wrong merges misattribute listings | Baileys media download is available. VERIFIED (vendor/baileys/lib/Utils/messages-media.d.ts), UNVERIFIED |
| A5 Match alert with one-tap action | Push or digest with the reason and a button to open the group message | Reuse PWA push and app inbox; server-side rate limit; morning digest default | S | Push fatigue; over-alerting looks like spam and trains agents to ignore | Push planned. VERIFIED (context/BUILD-PLAN-v3.md), UNVERIFIED |
| A6 Group-listings board | Searchable, filterable board of canonical group listings plus a requirement board | Existing web app + Postgres queries on `group_posts` and canonical listings; deep link to original message | M | Accuracy of dedup shows up here; a wrong "list price" damages trust | Dubai brokers self-host sheets today. UNVERIFIED |
| A7 Building ask-price pulse | Price trend and newest asks per building from deduplicated group postings | Nightly aggregation into a price-history table; show latest asks and count of postings | S | Low-quality data makes a noisy pulse; small samples mislead | Standard idea in property portals. UNVERIFIED |
| A8 Co-broking introduction draft | A ready message introducing the agent to the broker whose listing or requirement fits, for one-tap approve | Match record + Claude draft in the agent's voice; sent from the agent's number into the shared group, replying to the poster | M | Tiny volume of cold contact; ban risk if scaled; commission misstatements if drafted badly | Group replies with `quoted` are supported. VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts), UNVERIFIED |
| A9 Broker contact card | A card per poster: groups they share with the agent, what they post, how they responded before | Derive from mirror with `key.participant` LID and `participantAlt` PN; no external lookup | S | Building profiles of non-users is a privacy law problem; DPL needs a purpose and could need a DPO | LID/PN mapping documented. VERIFIED (research/r02-baileys-groups.md), UNVERIFIED |
| A10 Group source consent log | A per-group switch plus a record of what the agent authorised us to read, with retention | Settings table + audit log + hard delete pipeline; mirrors the privacy picker already planned | S | Legal due diligence item; does not by itself make the processing lawful | DPL needs records and breach reporting. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law) |
| A11 Post-and-share own listing to selected groups | The agent ticks groups, approves the draft, and their listing goes out with one tap to each | Claude drafts per-group variant; queue with 3-5s gaps and caps; pause on capping signals | M | Highest ban risk: repeated identical posts to many groups is classic bulk messaging | Terms ban auto-messaging. VERIFIED (https://www.whatsapp.com/legal/terms-of-service) |
| A12 Group-noise digest and mute advice | Which groups produce matches and which only produce noise, with a quiet-week suggestion | Count posts and match rate per group; suggest the agent leave or mute in the app themselves | S | Suggesting "leave group" is fine; leaving for them would be a visible action on a social space | Baileys exposes mute settings. VERIFIED (vendor/baileys/lib/Socket/chats.d.ts), UNVERIFIED |

### 12. Notable extra sources and features

- pgvector hybrid search with Reciprocal Rank Fusion is documented and lets us mix keywords and embeddings in one query, which handles "BK" and "Burj Khalifa" variants that embeddings alone mix up. VERIFIED (https://raw.githubusercontent.com/pgvector/pgvector/master/README.md), UNVERIFIED for the Dubai-specific claim
- Baileys exposes `cachedGroupMetadata` to avoid re-fetching members on each group send, which is the documented path to rate limits. VERIFIED (research/r02-baileys-groups.md)
- Baileys surfaces reachout timelock and new-chat caps via connection state, which we can use as a hard stop for A8 and A11. VERIFIED (vendor/baileys/lib/Types/State.d.ts)
- The CMS note warns processors have no direct relationship with data subjects and cannot verify consent, so they should rely on contractual commitments from the controller. That is exactly our case with a brokerage. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- The DPL requires informing data subjects of the purposes and the sectors the data is shared with, so an alert that passes group content to the agent's client view needs a disclosure path. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)

## Limitations

- No lawful basis covers scraping hundreds of brokers who never agreed. There is no legitimate-interest basis in the DPL, and "data made public by the data subject" does not clearly cover a post in a private group. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law), UNVERIFIED for the private-group point
- Storage of group media (photos) has a cost and a privacy footprint; photograph hashes reduce but do not remove it. UNVERIFIED
- Reading is technically free but acting is not: every group send needs member metadata and eats into rate limits. VERIFIED (research/r02-baileys-groups.md)
- Mass joining groups to widen coverage is a join-flood ban signal and the single most dangerous idea in this topic. UNVERIFIED
- Group messages are end-to-end encrypted, but the linked device decrypts them; we then store a copy in S3 and Postgres, so the E2E property ends at our servers. VERIFIED (https://faq.whatsapp.com/378279804439436), UNVERIFIED for the storage point
- Accuracy: Gulf Arabic and English code-switching, building nicknames, price shorthand, and image-only posts ("photo + price") break extraction regularly. UNVERIFIED
- Dedup can merge two different units in the same building into one, which misattributes a listing. UNVERIFIED
- Contact numbers posted in groups belong to the poster, not to a lead; using them for outbound marketing is exactly the bulk pattern that gets bans. VERIFIED (https://faq.whatsapp.com/5957850900902049)
- Profiles and reputation scores about brokers who never signed up risk DPO-triggering automated processing and breach the data minimisation rule. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law), UNVERIFIED
- Retention: keeping every group message forever "for the board" conflicts with the DPL rule that data may not be kept after the purpose is met unless anonymised. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
- Meta can pursue legal action on off-platform evidence, so marketing a group-scraping feature is a product risk, not only a legal footnote. VERIFIED (https://faq.whatsapp.com/5957850900902049)
- The official Cloud API cannot read the agent's existing groups, so if the Web channel dies the group intelligence dies with it. VERIFIED (research/r02-baileys-groups.md) for the Cloud API group limits
- Meta Cloud API Groups are invite-only groups the business itself creates, which is not a fallback for reading broker groups. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups) , UNVERIFIED on page availability
- The WhatsApp FAQ landing page returned no readable content during this research, so FAQ claims here rest on the specific article pages. VERIFIED (https://faq.whatsapp.com/), UNVERIFIED
- No public source we could read documents a WhatsApp API for searching group history at scale, so any "search all history" claim would be our own behaviour against the Web socket. UNVERIFIED
- We could not verify any third-party product that sells Dubai broker-group intelligence; any competitor claim in this note is inference. UNVERIFIED

## Recommendations for Mr. Agent

1. **Ship A1 plus A2 plus A5 in the first 6 months.** Extract listings and requirements from the groups the agent is already in, match requirements against the agent's own listings with pgvector plus a Claude re-score, and push one daily digest plus a handful of high-confidence pushes. This is the cheapest path to the "it found me a deal" moment, it touches only data we already mirror, and it sends nothing into any group. VERIFIED (https://raw.githubusercontent.com/pgvector/pgvector/master/README.md) for the matching stack, UNVERIFIED for the priority.
2. **Second: A4 plus A6, the de-duplicator and the board.** Collapsing the same villa across six groups is what makes the board readable and the price pulse believable. Doing dedup before the board prevents a board full of duplicates from killing trust. VERIFIED (research/r15-chat-export.md) for reuse of canonical records, UNVERIFIED for the ordering.
3. **Third: A8 co-broking introduction drafts, capped and approved every time.** Start with one introduction per agent per day, drafted from a real match, sent by the agent into the group they share. Expand only if the ban signals stay quiet. VERIFIED (research/r08-ban-risk.md) for the ban-signal policy, UNVERIFIED for the cap.
4. **Do not build auto-joining of groups, group scraping accounts, or a separate "intelligence number".** Creating a second account to join hundreds of groups is bulk and non-personal use, and WhatsApp acts on it with bans and legal action. VERIFIED (https://www.whatsapp.com/legal/terms-of-service), VERIFIED (https://faq.whatsapp.com/5957850900902049)
5. **Do not build auto-posting of the agent's listing into many groups.** Repeated identical posts across groups is the textbook bulk pattern; at most offer a per-group draft the agent approves one by one. VERIFIED (https://www.whatsapp.com/legal/terms-of-service)
6. **Do not build broker reputation scores or a cross-tenant broker directory yet.** It profiles people who never agreed, needs a DPO-level assessment under the DPL, and is the part a brokerage's legal reviewer will refuse first. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)
7. **Do not build cold DM outreach to group posters.** It is the fastest route to a ban and to complaints from brokers who did not ask to be contacted. VERIFIED (research/r08-ban-risk.md)
8. **Always keep a per-group switch, a retention limit, and a hard delete.** That is the minimum that makes the feature defensible under a purpose-limitation and retention regime. VERIFIED (https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law)

## Sources

https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://faq.whatsapp.com/
https://faq.whatsapp.com/5957850900902049
https://faq.whatsapp.com/378279804439436
https://www.whatsapp.com/legal/terms-of-service
https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law
https://github.com/pgvector/pgvector
https://raw.githubusercontent.com/pgvector/pgvector/master/README.md
https://developers.facebook.com/documentation/business-messaging/whatsapp/groups
https://baileys.wiki/features/groups.md
https://baileys.wiki/concepts/jids.md
https://baileys.wiki/faq.md
vendor/baileys/lib/Socket/groups.d.ts
vendor/baileys/lib/Types/GroupMetadata.d.ts
vendor/baileys/lib/Types/Message.d.ts
vendor/baileys/lib/Types/State.d.ts
vendor/baileys/lib/Socket/chats.d.ts
vendor/baileys/lib/Socket/messages-send.d.ts
vendor/baileys/lib/Utils/messages-media.d.ts
context/BUILD-PLAN-v3.md
research/r02-baileys-groups.md
research/r08-ban-risk.md
research/r13-proxies-hosting.md
research/r15-chat-export.md
