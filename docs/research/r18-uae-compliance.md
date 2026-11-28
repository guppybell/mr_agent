# r18 — UAE legal and compliance notes for running Mr. Agent on the agent's own WhatsApp number

## Summary

Mr. Agent runs on the agent's own WhatsApp number through an unofficial WhatsApp Web linked-device connection (Baileys). This note collects the UAE legal points that follow from that choice. Four rules drive the design. First, the UAE Personal Data Protection Law, Federal Decree-Law No. 45 of 2021 (PDPL), applies to us and to the agent; it has no legitimate-interests basis, and it took effect on 2 January 2022 but cannot be enforced until six months after its executive regulations are published (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law). Second, Cabinet Resolutions No. 56 and No. 57 of 2024 restrict marketing calls to 09:00-18:00, require prior TDRA approval, company-registered local numbers and a Do Not Call Registry (DNCR), and fine violations AED 50,000 / 75,000 / 150,000 for first / second / third-and-later violations, effective 27 August 2024 (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne). Third, in Dubai, property advertising runs on DLD's Trakheesi permit system, verifiable through DLD's own "Verify License and Permits" service (VERIFIED https://dubailand.gov.ae/en/). Fourth, WhatsApp's Terms of Service ban auto-messaging and unofficial clients, so our connection breaks the contract and the first exposure lands on the agent's account (VERIFIED https://www.whatsapp.com/legal/terms-of-service). Stack context: Postgres 17 + pgvector, Redis, S3, AWS me-central-1 (VERIFIED context/BUILD-PLAN-v3.md). This is not legal advice; it is engineering research to hand to a UAE lawyer (UNVERIFIED).

## Findings

### PDPL basics and regulator
- The PDPL is the UAE's first nationwide, cross-sector personal-data law. It operates alongside Federal Decree-Law No. 44 of 2021, which established the UAE Data Office as the regulator charged with overseeing, implementing and enforcing the PDPL (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- The PDPL took effect on 2 January 2022, but will not be enforced until six months after the publication of its executive regulations; CMS, writing on 14 January 2022, did not know when they would come (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Definitions follow the GDPR model: "personal data" is any information identifying a natural person directly or indirectly (including combined with other data); a "data subject" is the identified person; a "controller" decides the method, criteria and purpose of processing; a "processor" processes on the controller's instructions; "processing" is any operation on personal data, and the definition appears to cover only electronic processing (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).

### Scope, including extraterritorial reach
- The PDPL applies to any controller or processor located in the UAE regardless of the data subjects' location, and to any controller or processor located outside the UAE that processes the personal data of data subjects inside the UAE (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law). Our stack is in AWS me-central-1 in the UAE (VERIFIED context/BUILD-PLAN-v3.md), so we are squarely in scope.
- Exemptions: government data and government authorities; security and judicial services; purely personal (domestic) processing; health and banking data already regulated elsewhere; and companies in free zones that have their own data-protection laws, today DIFC, ADGM and Dubai Healthcare City (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law). Mr. Agent's planned entity is not a free zone, so assume the federal law applies (UNVERIFIED).
- A WhatsApp JID, phone number, name, voice note, or a requirement like "3-bed in JVC, budget AED 1.2m" identifies a natural person directly or indirectly, so everything we mirror is personal data (application of the definition VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).

### Controller vs processor for Mr. Agent
- For the chat mirror, the agent or brokerage decides why client chats are processed (answering leads, selling property), so they are the controller; Mr. Agent stores, drafts and queues on their instructions, so Mr. Agent is the processor (UNVERIFIED; role definitions VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- For our own uses — selling Mr. Agent, product analytics, any model training on real client chats — we decide the purpose, so we act as an independent controller for those uses (UNVERIFIED).
- Security duties bind both roles: controllers and processors must establish and take appropriate technical and organisational measures, at a level commensurate with the risk (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Both controllers and processors must keep a detailed personal-data record and make it available to the UAE Data Office on request (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- A data protection officer (DPO) is mandatory where processing is high-risk from new technologies or data volume, where it involves a systematic and comprehensive assessment of sensitive personal data including profiling and automated processing, or where it involves a large amount of sensitive personal data; the DPO may sit inside or outside the UAE, their contact details must go to the UAE Data Office, and data subjects have the right to communicate with them directly (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- "Sensitive personal data" means data directly or indirectly revealing family, racial origin, political or philosophical opinions, religious beliefs, criminal records, biometric data, or health, including health-care services revealing health status (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law). Sales chats will carry such data by accident — nationality in "expat family area" requests, religion in greetings — so plan for it (UNVERIFIED).

### Lawful bases and consent
- The listed bases include: protecting the public interest; data made public by an act of the data subject; initiating or defending legal claims; health and medical purposes; archives and scientific, historical or statistical studies; obligations imposed by other UAE laws; protecting the data subject's interests; employment and social-security obligations; and performing a contract with the data subject or taking, at their request, procedures for concluding, amending or terminating a contract (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- CMS confirms there is no legitimate-interests basis, unlike GDPR, and predicts broader reliance on consent; consent can be withdrawn at any time (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Consent conditions: the controller must be able to prove it obtained consent; consent must be given in a clear, simple, unambiguous and easily accessible manner; and it must indicate the right to withdraw in an easy manner (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Applied to Mr. Agent (UNVERIFIED): answering an incoming client message can lean on the contract basis and on protecting the data subject's interests; storing history to learn the agent's style is the same argument; but marketing to non-clients, first-contact outreach, and training shared models need consent from each person, and there is no balancing test to fall back on.

### Data-subject rights
- Rights: to be told what is processed, including third-party sharing, automated decisions and profiling, storage controls and standards, cross-border protection measures, and breach procedures; to obtain data in a structured, machine-readable format and, if technically feasible, transfer to another controller, where processing rests on consent or contract and is automated; correction and completion; erasure, with exceptions; restriction; stopping processing for direct marketing or profiling for direct marketing; and objecting to decisions based on automated processing that produce legal effects or seriously affect the data subject, unless the contract, UAE law, or the data subject's consent covers it (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- There is no standalone right to receive a copy of the data; the portability-style right covers that ground in consent and contract cases (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- No compliance timescale and no sanctions for missing requests are stated in the law; CMS expects the executive regulations to add them (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Design hooks (UNVERIFIED): a delete-my-data flow keyed by chat JID, and a log of every automated decision (lead score, tag, draft) so we can show a human approved the outcome.

### Controls, impact assessments, breach reporting
- Processing controls bind controllers and processors: fair, transparent, lawful processing; a specific, clear purpose with no incompatible later use (a similar or close purpose is allowed); data limited to the purpose; accuracy and updates; erasure or correction of incorrect data; security via appropriate technical and organisational measures; no retention after the purpose is fulfilled unless anonymised; plus whatever the executive regulations add (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Controllers must run an impact assessment before new high-risk processing with new technologies — CMS gives as examples systematic automated assessment including profiling with legal or serious effects, and large amounts of sensitive personal data (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Controllers must report breaches to the UAE Data Office immediately unless the breach would not prejudice privacy, confidentiality and security; where that exemption applies the controller must still contact affected data subjects (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Before processing starts, the controller must notify data subjects of the purposes, any sectors or establishments the data will be shared with, and any measures protecting the data in cross-border transfers (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- The PDPL does not repeal the UAE's criminal privacy laws; CMS flags Federal Law No. 34 of 2021 on cybercrimes as carrying criminal liability for violating personal-data rules (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).

### Executive regulations status
- Enforcement is paused until six months after the executive regulations are published; their content and timing were unknown to CMS in January 2022 (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- As of 28 November 2026, nothing in this repo or the fetched pages says the regulations were published or what they changed, so their current status and the Data Office's enforcement posture are UNVERIFIED. Treat PDPL compliance as a live obligation, not a dormant one (UNVERIFIED).

### Cross-border transfer
- Article 22: the UAE Data Office will designate adequate territories, and the UAE may conclude bilateral or multilateral agreements (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Article 23 fallback grounds: a contract obliging the recipient to implement PDPL-equivalent provisions and submit to a competent supervisory or judicial authority in its country; the data subject's express consent, unavailable if the transfer conflicts with national security or public interest; necessity for judicial claims; necessity for a contract with the data subject, or with a third party in the data subject's interest; international judicial cooperation; and the public interest (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- CMS infers that transfers from mainland UAE into DIFC or ADGM are not "international" under the PDPL, though the reverse direction is treated as international by the free zones (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Keeping primary storage in me-central-1 avoids the transfer question for primary data, but AI providers, monitoring, support tooling and backups may cross borders, so each one needs an Article 23 ground and contract clauses (UNVERIFIED).

### Telemarketing: Cabinet Resolutions 56 and 57 of 2024
- Effective 27 August 2024 (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Scope: marketing of products and services via phone calls; applies to all licensed companies in the UAE including free zones; natural persons are prohibited from making marketing calls using personal phone numbers (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Company obligations: prior TDRA approval before telemarketing; training marketers on professional ethics and the DNCR; calls only from local numbers registered under the company's commercial licence; detailed records of all marketing calls and regular reports to the relevant authorities; calls restricted to 09:00-18:00; no deceptive practices or undue pressure; if a consumer rejects the product or service, the company must not call again; a maximum of one call per day and two calls per week when calls go unanswered (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Consumers can register numbers in the DNCR to avoid unsolicited marketing calls and can complain to the TDRA, which investigates and acts against the company (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Penalties under Resolution 57 for contacting numbers on the DNCR: AED 50,000 first violation, AED 75,000 second, AED 150,000 third and subsequent; further sanctions include warnings, suspension of telemarketing activities, and cancellation of business licences; individuals face fines and interruptions of phone services (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Grievances against penalties must be filed within 15 days and decided within 30 days (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Do the resolutions cover WhatsApp messages? UNVERIFIED. The Clyde & Co summary describes phone calls only, and no fetched page says they cover SMS or WhatsApp text. Treat written outreach to non-clients as outside the literal scope but exposed to TDRA guidance and to the PDPL's consent rules (UNVERIFIED).
- Mr. Agent drafts replies, not cold calls (UNVERIFIED). If we ever add first-contact outreach, borrow the 09:00-18:00 window, the stop-after-rejection rule and the 1-per-day / 2-per-week pacing as product policy (UNVERIFIED).

### Real-estate advertising rules (Dubai)
- Dubai Land Department publishes a "Verify License and Permits" service to "Verify real estate licences and permits issued through Trakheesi" (VERIFIED https://dubailand.gov.ae/en/), which confirms Trakheesi is DLD's permit system for licences and permits.
- DLD also lists a "Real Estate Brokers Application" giving "up-to-date information on Dubai's real estate brokers" and a Real Estate Complaints channel for complaints against companies and brokers "for violating real estate laws and regulations" (VERIFIED https://dubailand.gov.ae/en/).
- The DLD homepage links Ejari tenancy registration, title-deed verification, project status enquiry and the Dubai REST app, showing that ownership and project data sit inside DLD systems (VERIFIED https://dubailand.gov.ae/en/).
- That a WhatsApp advert for a specific property needs a Trakheesi permit, and that the agent must hold a RERA card (BRN) and quote the property's ORN, is standard Dubai practice but was not read in official text here; UNVERIFIED.
- Practical rule (UNVERIFIED): an advert-style draft that promotes a specific property should carry the agent's BRN and the property's ORN and permit number; if those are missing from our listing library, block the draft or strip it to a neutral conversation opener.

### AI disclosure
- No UAE federal rule requiring an AI sales bot to disclose itself was found in the fetched pages; UNVERIFIED.
- The PDPL gives data subjects the right to be informed about decisions based on automated processing and profiling, and to object to automated decisions with legal or similarly serious effects unless contract, law or consent covers them (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Our stance (UNVERIFIED): the human agent approves every send; drafts must never deny being machine-generated when a client asks; and any client-facing explanation of our automation should live in the agent's WhatsApp profile or a pinned intro message the agent controls.

### Storing clients' chats and group chats
- Every mirrored chat contains the client's personal data and third parties' personal data (quoted names, other buyers, group members). Storing it is processing that needs a lawful basis, purpose limitation, and security measures (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Group members never agreed to our product (UNVERIFIED): at most they accepted WhatsApp's terms with Meta, not a third-party mirror. Our build plan already tells the connector to "skip groups and personal chats by default" (VERIFIED context/BUILD-PLAN-v3.md).
- One sales group of 200 members puts 200 people's names, numbers and messages into our Postgres; deleting one person's data from other people's group transcripts is genuinely hard, and that shape of problem should drive the default-off decision (UNVERIFIED).
- WhatsApp's linked-devices page says linked devices are "for personal use, not for accessing someone else's WhatsApp account without their permission", and that an account "may be temporarily or permanently banned" for linking an unofficial app or website, even for past links (VERIFIED https://faq.whatsapp.com/378279804439436).
- Storage rules (UNVERIFIED): encrypt chats, media and auth state at rest (KMS-wrapped per-agent keys, as planned in research/r12-session-storage-security.md), keep access role-based and logged, default groups and personal chats off, turn them on only per agent with recorded consent, and set retention that anonymises or deletes raw chats after a window.

### WhatsApp Terms of Service exposure
- The Terms carry Effective Date January 4, 2021, and WhatsApp LLC provides the Services to non-EU/EEA users (VERIFIED https://www.whatsapp.com/legal/terms-of-service).
- Violating the Terms or policies lets WhatsApp disable or suspend the account, and the user agrees not to create another without permission (VERIFIED https://www.whatsapp.com/legal/terms-of-service).
- Acceptable use bans using the Services for "bulk messaging, auto-messaging, auto-dialing, and the like" and for any non-personal use unless authorized (VERIFIED https://www.whatsapp.com/legal/terms-of-service). A third-party automation layer drafting and queueing sends from the agent's account is auto-messaging and non-personal use (UNVERIFIED).
- The Terms ban reverse engineering, altering, modifying, decompiling or extracting code from the Services (VERIFIED https://www.whatsapp.com/legal/terms-of-service). Baileys exists only because someone reverse engineered WhatsApp Web (UNVERIFIED).
- The Terms ban creating software or APIs that function substantially the same as the Services and offering them to third parties without authorization, and ban distributing the Services over a network for multiple devices except as authorized (VERIFIED https://www.whatsapp.com/legal/terms-of-service). A multi-tenant automation product reads like both clauses (UNVERIFIED).
- The export clause bans disguising your location through IP proxying or other methods (VERIFIED https://www.whatsapp.com/legal/terms-of-service). Any per-number proxy plan sits on this clause (UNVERIFIED).
- Termination is at-will: WhatsApp may modify, suspend, or terminate access anytime for any reason, including creating legal exposure for WhatsApp (VERIFIED https://www.whatsapp.com/legal/terms-of-service). No appeal right, notice period or cure window appears in the Terms (UNVERIFIED).
- For non-US/Canada users, Disputes go exclusively to the US District Court for the Northern District of California or San Mateo County state court, under California law, and WhatsApp may elect any competent court in the user's country (VERIFIED https://www.whatsapp.com/legal/terms-of-service).
- Liability is capped at the greater of $100 or the amount paid WhatsApp in the previous 12 months; users indemnify WhatsApp for third-party claims arising from their use or breach (VERIFIED https://www.whatsapp.com/legal/terms-of-service).
- Practical split (UNVERIFIED): the agent breaches the Terms the moment the unofficial session links; we assisted. WhatsApp can ban the number without notice; the agent's livelihood rides on that number, so the commercial damage is theirs and our contract must price it.

### What our Terms of Service and DPA must say
- Roles: the agent/brokerage is the controller for chat processing; Mr. Agent is a processor acting only on documented instructions, and an independent controller for its own marketing and aggregate analytics (UNVERIFIED).
- Agent warranties: client and group-member data was lawfully collected and a lawful basis exists; the agent indemnifies us for unlawful collection (UNVERIFIED).
- Processor duties: process only on documented instructions; keep the processing record available for a UAE Data Office request; assist with data-subject requests; notify the controller of any breach immediately; delete or return data at termination; allow audits; appoint a DPO when thresholds are hit (drafted from duties VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Sub-processors: name hosting (AWS me-central-1), Postgres/Redis/S3 providers, the AI model provider and monitoring, with change notice and the cross-border ground relied on for each (UNVERIFIED).
- Retention and deletion: exact windows, anonymisation after the window, deletion on agent offboarding and on client request, including a path for data quoted inside other people's chats (UNVERIFIED).
- AI clause: no training of third-party models on mirrored client chats without a separate lawful basis; drafts are suggestions and the agent is responsible for every message actually sent (UNVERIFIED).
- WhatsApp-risk clause: the agent accepts that an unofficial connection can get the number banned, that we cannot prevent it, and that we owe no damages for lost chats or downtime; the agent indemnifies us against WhatsApp-related claims (UNVERIFIED; underlying Terms bans VERIFIED https://www.whatsapp.com/legal/terms-of-service and VERIFIED https://faq.whatsapp.com/378279804439436).
- No-spam clause: the agent must not use Mr. Agent for bulk outreach or cold messaging on their WhatsApp number; this protects the PDPL consent position and the spirit of the telemarketing resolutions at once (UNVERIFIED).

### Checklist before beta
- Check the current status of the PDPL executive regulations and re-plan consent capture if they are out (UNVERIFIED).
- Get a UAE lawyer's read on controller/processor roles, the consent chain, and whether our profiling triggers the DPO duty (UNVERIFIED).
- Ship the connector with groups and personal chats off by default, exactly as the build plan says (VERIFIED context/BUILD-PLAN-v3.md).
- Per-agent group opt-in with a written warning that non-consenting group members' messages will be mirrored; store the opt-in record (UNVERIFIED).
- Signed agent agreement including the WhatsApp-risk clause before the first QR scan (UNVERIFIED).
- Privacy notice to clients covering purposes, sectors shared with, and cross-border measures, since the PDPL requires this before processing starts (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Encryption at rest and in transit for chats, media and auth state; KMS-managed keys; role-based access (UNVERIFIED).
- Client-delete flow per chat JID plus a request log (UNVERIFIED).
- Retention job that anonymises or deletes raw chats after the window (UNVERIFIED).
- No mirrored client chat is ever used to market Mr. Agent or to train third-party models (UNVERIFIED).
- Check RERA card / BRN and, per property, ORN and Trakheesi permit before an advert-style draft goes out; DLD's verify services are the reference point (VERIFIED https://dubailand.gov.ae/en/ for the verify services; the rule itself UNVERIFIED).
- Outbound guardrail: no automated first-contact drafts or sends outside 09:00-18:00, borrowed from the telemarketing window (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne for the window).
- Groups stay draft-only: nothing is ever sent to a group automatically (UNVERIFIED).

### Checklist before paid launch
- Executive regulations reviewed and consent flows updated (UNVERIFIED).
- DPO decision documented against the profiling and sensitive-data thresholds, with contact details filed with the UAE Data Office if required (VERIFIED threshold text https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law; decision UNVERIFIED).
- Impact assessment completed and logged for automated lead scoring and drafting (VERIFIED requirement https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Signed ToS and DPA with every agent; published sub-processor list (UNVERIFIED).
- Processing records for both roles, ready for a Data Office request (VERIFIED duty https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Breach runbook with immediate Data Office notification and data-subject contact (VERIFIED duty https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- TDRA telemarketing approval: needed only if we run outbound campaigns ourselves; our product is a reply tool (UNVERIFIED).
- Brokerage compliance pack: each brokerage confirms its agents hold valid RERA cards and that advertised properties carry Trakheesi permits, ORN and the brokerage's BRN (UNVERIFIED).
- AI disclosure shipped: agents must answer truthfully when asked whether they use automation; drafts never deny it (UNVERIFIED).
- Cloud API channel live behind the same inbox adapter so a ban does not end the service (VERIFIED context/BUILD-PLAN-v3.md).
- Penetration test and access review on the chat store (UNVERIFIED).
- Monthly watch on executive regulations and TDRA guidance (UNVERIFIED).

## Limitations

- uaelegislation.gov.ae returned HTTP 403 for the PDPL (legislations/1972) and for a 2024 telemarketing resolution (legislations/2519), so no official legal text was read; every legal rule here comes from law-firm summaries (CMS, Clyde & Co) plus DLD and WhatsApp pages, so article numbers, exact wording, thresholds and penalty schedules are UNVERIFIED.
- The publication status and content of the PDPL executive regulations are unknown from our sources; CMS (14 January 2022) said enforcement starts six months after publication, and nothing newer was available, so all current-status statements are UNVERIFIED.
- Baker McKenzie's resource hub returned HTTP 403 and dataguidance.com returned an empty body, so neither contributed any verified statement (UNVERIFIED).
- The Clyde & Co summary covers phone calls only; whether Cabinet Resolutions 56/57 reach WhatsApp or SMS messages is UNVERIFIED, as is any TDRA guidance on them.
- Whether a WhatsApp message advertising a property legally requires a Trakheesi permit is UNVERIFIED; the DLD pages confirm the permit system and its verification service but do not state when a permit is required.
- BRN and ORN definitions and their exact legal duty were not read in official text; UNVERIFIED.
- No UAE AI-disclosure statute was found in the fetched pages; the AI-disclosure position is UNVERIFIED.
- PDPL penalties are left to a future Cabinet decision per CMS, so current fine amounts for PDPL violations are UNVERIFIED.
- Enforcement risk against UAE agents using unofficial clients is analyzed in research/r08-ban-risk.md, not in the legal sources here; the practical ban likelihood is UNVERIFIED.
- No source read here addresses a processor mirroring chats of people who never consented; the lawful basis for holding group members' messages is UNVERIFIED.
- The claim that me-central-1 storage fully avoids cross-border transfer rules is UNVERIFIED; backups, disaster recovery and support access may still cross borders, and no source states any country's adequacy status.
- The controller/processor split proposed for Mr. Agent is our own analysis, not guidance from the UAE Data Office; UNVERIFIED.
- Not legal advice; the checklists do not replace UAE counsel. UNVERIFIED.

## Recommendations for Mr. Agent

- Fix the roles in writing: the agent or brokerage is the controller for chat processing, we are the processor; give ourselves independent-controller status only for our own marketing and aggregates (UNVERIFIED).
- Treat consent as the default lawful basis for anything beyond answering an incoming message, and log proof of consent wherever we can, because there is no legitimate-interests basis to fall back on (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Ship with groups and personal chats OFF by default and keep them off at launch; make group ingestion a per-agent opt-in with a written warning about non-consenting group members (plan agrees VERIFIED context/BUILD-PLAN-v3.md).
- Write the DPA around the PDPL duties: documented instructions, processing records, assistance with data-subject requests, immediate breach notice, deletion at termination, audit rights, DPO clause (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law for the duties).
- Put a WhatsApp-risk clause in the ToS: unofficial linking can get the number banned, the agent bears that risk, no damages from us, and the agent indemnifies us; ground it in the Terms' auto-messaging and unofficial-client bans (VERIFIED https://www.whatsapp.com/legal/terms-of-service, VERIFIED https://faq.whatsapp.com/378279804439436).
- Build the client-delete flow now: delete by chat JID plus every transcript that JID appears in, with a request log; erasure is a PDPL right and group transcripts make it hard (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law).
- Set retention per chat type — suggest raw chat 90 days, then anonymised aggregates for style learning — and run it as a scheduled job (UNVERIFIED).
- Never use mirrored client chats to market Mr. Agent or to train third-party models; keep style learning inside each agent's own data (UNVERIFIED).
- Guardrail every draft: refuse advert-style sends without the agent's BRN and the property's ORN and Trakheesi permit, and strip property claims when they are missing (UNVERIFIED).
- Keep the human approval step on every send; it is simultaneously the anti-ban control, the spam filter, and the answer to the automated-decision objection right (VERIFIED https://www.whatsapp.com/legal/terms-of-service for the auto-messaging ban; the approval design is UNVERIFIED).
- Borrow the 09:00-18:00 window and the stop-after-rejection rule from Cabinet Resolution 56 as product policy for any future outbound feature, even though the resolutions' literal scope is calls (VERIFIED https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne).
- Host primary data in AWS me-central-1 and gate every cross-border sub-processor (AI, monitoring, support tooling, backups) through Article 23 grounds and contract clauses (VERIFIED https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law for the grounds).
- Run the beta with 5-10 friendly brokerages under signed ToS and DPA, capture consent artifacts, and treat the beta as the evidence base for the impact assessment (UNVERIFIED).
- Hire a UAE data-protection lawyer before paid launch to review this note, the DPA, the consent chain and the group-mirroring question; this note is engineering input, not advice (UNVERIFIED).
- Ship the Cloud API channel behind the inbox adapter quickly and label Web mode as opt-in and risky in the product UI (plan sequence VERIFIED context/BUILD-PLAN-v3.md).
- Track the executive regulations and TDRA guidance monthly; both can move the compliance floor under us (UNVERIFIED).

## Sources

https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law
https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne
https://www.whatsapp.com/legal/terms-of-service
https://faq.whatsapp.com/378279804439436
https://dubailand.gov.ae/en/
https://resourcehub.bakermckenzie.com/en/resources/global-data-and-cyber-handbook/emea/uae/topics/legal-bases-for-processing-of-personal-data
https://dataguidance.com/jurisdictions/united-arab-emirates-federal
https://uaelegislation.gov.ae/en/legislations/1972
