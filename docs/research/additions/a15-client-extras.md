# a15 — Client extras: calculators and verified answers that help the agent's client decide

## Summary

- Mr. Agent drafts the agent's replies. This note covers "client extras": calculators, fact cards and verified answers that the agent sends to buyers and tenants while they decide. All of them go out through the normal Approve flow. Autopilot never sends a message that contains a money or visa figure.
- The official sources confirm a lot of buildable surface. Dubai Land Department (DLD) runs a Rental Index that can "calculate rental increases and average rents by area", plus a Service Charge Index for jointly owned properties, title-deed, property-status and project-status checks, Ejari certificate download and Trakheesi permit verification (VERIFIED https://dubailand.gov.ae/en/).
- u.ae publishes the Golden Visa rules for property investors: real-estate investors qualify with at least AED 2 million of capital and get a 5-year visa; the visa is "a long-term, renewable residence visa valid for 5 or 10 years" (VERIFIED https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa).
- The Central Bank of the UAE (CBUAE) site exposes the base rate (kept at 3.9% per its 28 October 2026 news item), FOREX and EIBOR pages, its rulebook, and a consumer-protection channel (VERIFIED https://www.centralbank.ae/ and VERIFIED https://www.centralbank.ae/en/).
- Two blockers found while fetching: DubaiPulse would not load at all, and the CBUAE rulebook page for real-estate financing returned HTTP 403. The exact mortgage loan-to-value (LTV) caps are therefore UNVERIFIED and must be confirmed before we ship any mortgage cap number.
- Twelve candidate additions follow, each mapped to our stack, with the effort, the risk and the evidence.

## Findings

### Verified building blocks on the official sites (checked 30 November 2026)

- DLD homepage services: Rental Index; Service Charge Index; Download Rental Certificate (Ejari); To Whom It May Concern certificate; Property Status Enquiry; Project Status Enquiry with completion percentages; Verify Title Deed; Register or renew a Tenancy Contract (Ejari); Verify License and Permits (Trakheesi); payment of Rental Disputes Center fees and deposits (VERIFIED https://dubailand.gov.ae/en/).
- DLD also promotes a "First Home in Dubai" registration that connects buyers to approved developers, publishes support numbers (800 4488 and 600 503 036) and runs its own OpenAI-powered virtual assistant called Malik on the same pages (VERIFIED https://dubailand.gov.ae/en/).
- The DLD Rental Index page covers residential, commercial, industrial, industrial lands and staff accommodation; it searches by DEWA premise number, Ejari contract number or area, and takes contract end date, property type, area, rooms and current annual rent as inputs; the form is captcha-protected (VERIFIED https://dubailand.gov.ae/en/eservices/rental-index-overview/rental-index/).
- The DLD Service Charge Index page looks up a property by title deed number or by certificate number, certificate year, property type (land, building, unit) and budget year, or by project, usage and year; results show the managing party and the budget period; the page states that "Service charge does not include arrears", and that for invoices issued after 2019 the balcony area counts at 0.25% of the unit area (VERIFIED https://dubailand.gov.ae/en/eservices/service-charge-index-overview/service-charge-index/).
- u.ae Golden Visa benefits: no sponsor needed, the right to stay outside the UAE beyond the usual six months, and the right to sponsor a spouse and children (VERIFIED https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa).
- u.ae Golden Visa real-estate investor category: 5-year residency, minimum capital of AED 2 million through property ownership or a stake in a company paying at least AED 250,000 in yearly taxes; the page links an ICP eligibility checker and GDRFA golden-visa services and was updated on 28 July 2026 (VERIFIED https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa).
- CBUAE: the base rate was kept at 3.9% per the news item dated 28 October 2026; the site publishes FOREX and EIBOR pages, an open-data section and a rulebook (VERIFIED https://www.centralbank.ae/ and VERIFIED https://www.centralbank.ae/en/).
- CBUAE consumer protection: the department handles financial misconduct and points complaints to the Sanadak ombudsman at sanadak.gov.ae (VERIFIED https://www.centralbank.ae/en/consumer/).
- DLD e-services are captcha-protected and owner services (JOP) require UAE Pass login, so we build guidance and deep links, not scrapers (VERIFIED https://dubailand.gov.ae/en/eservices/service-charge-index-overview/service-charge-index/ and VERIFIED https://dubailand.gov.ae/en/).

### How these extras fit the pipeline we already have

- Facts live in the listings library with as_of and valid_until dates, and retrieval uses pgvector hybrid search over Postgres (VERIFIED plan/BUILD-PLAN-v4.md).
- Calculated answers render in the existing draft box with Send, Edit and Discard, and the "why" link shows which facts the draft used (VERIFIED plan/BUILD-PLAN-v4.md).
- The drafts table already records that a human approved each send, which is our decision log for AI-assisted money answers (VERIFIED plan/BUILD-PLAN-v4.md).
- Hosting is RDS Postgres 17, ElastiCache Redis, S3, KMS in me-central-1, so a nightly rate fetch and PDF one-pagers on S3 need no new infrastructure (VERIFIED plan/BUILD-PLAN-v4.md).
- Every extra is drafted in English or Gulf Arabic in the agent's voice, and the agent approves it. Nothing here changes the sending path (UNVERIFIED design judgment).
- Design rule: all arithmetic runs in TypeScript functions in the backend; the Claude model only words the output and never computes numbers (UNVERIFIED design judgment).

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort (S = days, M = 1-3 weeks, L = more) | Risk (ban, legal, privacy, cost, accuracy) | Evidence (who already offers it, or the source) |
| --- | --- | --- | --- | --- | --- |
| 1. Total-cost-of-purchase sheet | One approved message with the DLD transfer fee, mortgage registration, agency fee and the cash the client needs on transfer day; kills the "what will it really cost me" stall late in the deal. | TypeScript calculator in the backend; price and property type come from the listings library record; fee constants live in a fee_rules table with as_of and valid_until like every other fact (VERIFIED plan/BUILD-PLAN-v4.md); Claude words the output in English or Gulf Arabic; renders in the existing draft box. | S | Accuracy and legal: the specific fee percentages were not verifiable on the pages fetched (UNVERIFIED); every sheet shows an as-of date and a DLD link; never autopilot. | DLD offers fee and deposit payment services and ownership certificates (VERIFIED https://dubailand.gov.ae/en/); the commonly quoted 4% transfer figure is UNVERIFIED. |
| 2. Mortgage affordability and monthly-payment calculator | The client learns a realistic maximum budget and monthly payment before viewings; the agent spends time on serious buyers only. | TypeScript function: LTV cap table plus current rate into a standard annuity payment; the rate snapshot is stored as a fact from the CBUAE site; inputs (income, existing debt, target price) are collected in a guided draft flow; plugs into the listings library price and the draft pipeline. | M | Regulated-advice and accuracy risk: the CBUAE rulebook page returned HTTP 403, so exact LTV and debt-burden caps are UNVERIFIED; must ship with a "your bank decides" line and a mortgage-broker referral. | CBUAE publishes its rulebook, base rate and EIBOR pages (VERIFIED https://www.centralbank.ae/en/); the exact cap values themselves are UNVERIFIED. |
| 3. Golden Visa property-eligibility answer | The top question of overseas buyers ("does my AED 2m flat qualify?") answered in one approved message with the official link. | Store the current rule as a fact row (real-estate category, 5-year visa, AED 2 million minimum capital) with as_of; Claude words the answer and appends the u.ae link and the ICP eligibility-checker link; the existing autopilot gate keeps it agent-approved. | S | Immigration-advice risk; rules change, and the u.ae page was updated 28 July 2026 (VERIFIED), so the fact row carries valid_until and a review reminder. | u.ae Golden Visa category table and ICP eligibility service (VERIFIED https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa). |
| 4. Service-charge lookup helper | The agent quotes the RERA-approved charge for a building instead of guessing or underselling running costs. | No public API and the DLD form is captcha-protected (VERIFIED https://dubailand.gov.ae/en/eservices/service-charge-index-overview/service-charge-index/), so we do not scrape; the agent enters or confirms per-building figures, stored on the listing record with as_of and source; drafts deep-link to the DLD Service Charge Index so the client can verify. | M | Accuracy: charges exclude arrears and budgets reset yearly (VERIFIED service-charge page); a wrong charge number misprices ownership for the client. | DLD Service Charge Index (VERIFIED https://dubailand.gov.ae/en/eservices/service-charge-index-overview/service-charge-index/). |
| 5. Rental-yield calculator | "What yield do I get?" answered in one tap; the core question of investor chats. | Code-only formula: gross yield is annual rent over price; net yield subtracts service charge (row 4), community fees and a vacancy allowance; inputs come from the listings library; the draft prints its assumptions. | S | Not investment advice: always print assumptions and a "not a guarantee" line; the service-charge input is often missing, so defaults are UNVERIFIED. | Standard industry metric; portals advertise yields per building (UNVERIFIED). |
| 6. Rental-increase explainer with the DLD Rental Index | Tenant and landlord rent-increase questions answered with the official calculator instead of opinion. | We cannot automate the DLD form (captcha, VERIFIED https://dubailand.gov.ae/en/eservices/rental-index-overview/rental-index/), so the draft sends the official link plus a short how-to listing the inputs needed: contract end date, property type, area, current rent; per-area index values could later be stored if we license an official feed (UNVERIFIED possibility). | S | Low; if the client disputes an increase, the matter belongs to the Rental Disputes Center, so the draft carries a referral line. | DLD Rental Index (VERIFIED https://dubailand.gov.ae/en/eservices/rental-index-overview/rental-index/). |
| 7. Off-plan payment-plan explainer and milestone tracker | Developer payment plans compared cleanly side by side; the agent never misses an instalment milestone that needs a client decision. | Store the plan as dated facts on the listing record (the listings library already keeps facts and dates, VERIFIED plan/BUILD-PLAN-v4.md); reuse the existing promise-reminder scheduler to nudge the agent before each instalment; client-facing reminders stay agent-approved; deep-link the DLD Project Status Enquiry for construction percentage. | M | Developer plans change and escrow rules are technical; commitments always carry a lawyer line; never autopilot. | DLD lists Project Status Enquiry with completion percentages (VERIFIED https://dubailand.gov.ae/en/); typical instalment structures are UNVERIFIED. |
| 8. Official verification pack (title deed, property status, project) | Trust: the agent invites the client to verify the unit and the developer on DLD itself. | Static deep links to Verify Title Deed, Property Status Enquiry and Project Status Enquiry, plus a template the agent fills with the reference number the client holds; no scraping, no login. | S | Minimal; the only risk is a client misreading a result, so the draft explains what a cleared record means (UNVERIFIED wording risk). | DLD homepage services (VERIFIED https://dubailand.gov.ae/en/). |
| 9. Area guide cards (schools, commute, amenities) | "Which schools are near this villa?" answered consistently in English and Gulf Arabic, in the agent's voice. | Agent-curated and reviewed facts per area stored in Postgres; retrieval through the existing pgvector hybrid search like all facts (VERIFIED plan/BUILD-PLAN-v4.md); each fact carries source and as_of; Claude assembles the card but may not add facts of its own. | M | Hallucination is the main risk: school admissions and commute times change; KHDA ratings and RTA travel times are the candidate sources but were not fetched (UNVERIFIED). | No single official page fetched for area content; treat all area-guide specifics as UNVERIFIED until school and transport sources are added. |
| 10. Renting-in starter pack (Ejari steps) | New tenants get the exact steps and the official certificate link; fewer repeated questions for the agent. | Static guide plus a deep link to DLD's Ejari certificate download; draft templates in both languages; mention the DLD support number for portal problems. | S | Fees and steps change; keep a review date on the guide text; Ejari fee amounts are UNVERIFIED. | DLD homepage lists Ejari certificate download and tenancy registration (VERIFIED https://dubailand.gov.ae/en/). |
| 11. Rate snapshot card (CBUAE base rate, EIBOR) | When clients ask "are rates moving?", the agent quotes today's benchmark with its date, not a rumour. | A nightly job fetches the CBUAE base-rate figure into a fact row (3.9% per the 28 October 2026 news item, VERIFIED https://www.centralbank.ae/); if the fetch fails the card hides rather than going stale; drafts always show the date. | S | Stale numbers are the only real risk; never forecast rate moves. | CBUAE news and FOREX/EIBOR sections (VERIFIED https://www.centralbank.ae/en/). |
| 12. Mortgage document checklist (salaried vs self-employed) | Clients arrive at the bank prepared; fewer failed applications; the agent looks professional. | Two static checklists stored as facts; Claude personalises wording only; the bank's own list always wins, so the draft says the bank confirms the final list. | S | Bank-specific variations; not checked against any bank site (UNVERIFIED). | Candidate bank sources not fetched (UNVERIFIED). |

### When each tool must carry a "check with a professional" line

- Always, before any send: mortgage numbers (rows 2, 11, 12), because the bank and CBUAE rules decide, not us; Golden Visa answers (row 3), because ICP and GDRFA decide, and u.ae itself links an ICP eligibility checker (VERIFIED https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa); total-cost sheets (row 1), because the final figure is the one printed by the DLD trustee office (UNVERIFIED); off-plan commitments (row 7), because the developer contract and escrow terms need a lawyer (UNVERIFIED).
- Conditional: service charges (row 4), where any quoted figure carries a note that arrears are excluded and next year's budget can change (VERIFIED https://dubailand.gov.ae/en/eservices/service-charge-index-overview/service-charge-index/); rental increases (row 6), which refer disputes to the Rental Disputes Center, whose fee payment DLD hosts (VERIFIED https://dubailand.gov.ae/en/); yields (row 5), which always print their assumptions.
- Never needed: the official verification pack (row 8), because the government page is the authority itself.
- Complaint routing for clients who got bad figures elsewhere: CBUAE's consumer page points financial complaints to the Sanadak ombudsman (VERIFIED https://www.centralbank.ae/en/consumer/), and DLD publishes support numbers on every page (VERIFIED https://dubailand.gov.ae/en/).

### Autopilot rules for client extras

- Autopilot may send only neutral, number-free items: the official verification links (row 8), the Rental Index how-to without figures (row 6), and general renting steps (row 10).
- Anything with a fee, yield, payment, rate or visa-eligibility figure goes to the Approve queue. This is our product rule, not a rule from a fetched source (UNVERIFIED).
- Price-bearing drafts in Dubai also stay subject to the existing advertising guardrails (Trakheesi permit and ORN checks) described in our compliance note (VERIFIED https://dubailand.gov.ae/en/ for the verify services, per research/r18-uae-compliance.md).

### Data model notes

- New small tables: fee_rules (name, amount, unit, source_url, as_of, valid_until), area_facts (area, topic, text, source_url, as_of), rate_facts (benchmark, value, as_of), and payment_plan_milestones (listing_id, due_date, percent_or_amount, label) (UNVERIFIED design).
- All sit next to the existing facts pattern in Postgres with pgvector retrieval; no new infrastructure (VERIFIED plan/BUILD-PLAN-v4.md for the existing pattern).
- One-pager PDFs, if we add them later, render server-side and stream from S3 like other media (VERIFIED plan/BUILD-PLAN-v4.md for S3 streaming).

### Worked examples of approved drafts

- Buyer asks "what does a AED 1.5m apartment really cost me?": the draft lists each fee row from fee_rules with its amount, the total cash needed, the as-of date and a DLD link, then the professional-check line; the agent edits and taps send (UNVERIFIED wording example).
- Overseas buyer asks "will a AED 2.1m villa give me residency?": the draft confirms the published real-estate category threshold, links the u.ae page and the ICP eligibility checker, and closes with "immigration consultants confirm the final position" (VERIFIED threshold https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa; wording ours).
- Investor asks "what yield on this studio?": the draft shows annual rent, purchase price, gross yield, then net yield after the building's known service charge and a stated vacancy assumption; missing inputs are shown as "needs your figure" instead of guessed (UNVERIFIED example).
- Tenant asks "can my landlord raise the rent 20%?": the draft links the DLD Rental Index, lists the inputs the client can enter there, and adds the Rental Disputes Center referral (VERIFIED DLD Rental Index https://dubailand.gov.ae/en/eservices/rental-index-overview/rental-index/).
- Client asks "is this project safe to buy off-plan?": the draft links the DLD Project Status Enquiry, states the completion percentage the agent saw, and adds the lawyer line for the contract itself (VERIFIED service existence https://dubailand.gov.ae/en/).
- Client asks "are you a bot?": handled by the existing approved disclosure line; client extras never automate around it (VERIFIED plan/BUILD-PLAN-v4.md).

### Rollout order and gates

- Gate 0 before any launch: fill fee_rules with figures sourced and dated by a human, and have a UAE reviewer confirm the mortgage caps that our fetch could not (UNVERIFIED plan).
- Gate 1 (weeks 1-2): rows 1, 3, 5, 8 and 10 ship; they need no external feed (UNVERIFIED plan).
- Gate 2 (weeks 3-6): rows 2, 11 and 12 ship after the caps are confirmed; rows 4, 6 and 7 ship with the per-building data entry flow (UNVERIFIED plan).
- Gate 3 (months 2-3): row 9 area guides, once school and transport sources are added and reviewed (UNVERIFIED plan).
- Each tool gets an in-app review date; when a fact passes valid_until, the draft flow blocks that figure until the agent or a job refreshes it (VERIFIED facts pattern plan/BUILD-PLAN-v4.md).
- Telemetry: count how often each extra is drafted, approved, edited or discarded, so we learn which calculators actually close deals (UNVERIFIED plan).

## Limitations

- DubaiPulse was unreachable: https://www.dubaipulse.gov.ae/, https://dubaipulse.gov.ae/ and https://www.dubaipulse.gov.ae/search all failed repeatedly, so open data on transactions or rental contracts is UNVERIFIED and unexploited this round.
- The brief's URL https://dubailand.gov.ae/en/eservices/service-charges-index/ returns HTTP 404; the working page is https://dubailand.gov.ae/en/eservices/service-charge-index-overview/service-charge-index/ (VERIFIED).
- The CBUAE rulebook page for real-estate financing (https://rulebook.centralbank.ae/en/issues/standard-regulation-providing-loans-and-other-services-real-estate-financing) returned HTTP 403, so maximum LTV, borrower age limits and debt-burden caps are UNVERIFIED; this blocks any mortgage calculator that prints cap numbers until a human confirms them from the rulebook or a licensed broker.
- The GDRFA golden-residency page (https://gdrfad.gov.ae/en/golden-residency) returned HTTP 404 in our fetch; the visa details above rest on u.ae alone.
- DLD forms are captcha-protected and owner services need UAE Pass (VERIFIED DLD pages), so no automated lookups are possible or appropriate; official numbers arrive agent-entered or via deep links.
- The fee figures the calculators need (transfer fee, mortgage registration, trustee office, agency commission, Ejari fees) were not verifiable on the fetched pages (UNVERIFIED); they must be loaded into fee_rules with sources and as_of dates before anything ships.
- Regulatory boundary: quoting published caps and rules is information; recommending a specific loan, visa route or legal step drifts into regulated advice (UNVERIFIED); keep to published rules, official links and referrals.
- WhatsApp risk: every extra goes out as an approved draft; automated mass sending of calculators would be spam and raises the number-ban risk the build plan already treats as central (VERIFIED plan/BUILD-PLAN-v4.md, section on not getting the number banned).
- Numbers go stale: every figure carries as_of and valid_until, the pattern the plan already uses for facts (VERIFIED plan/BUILD-PLAN-v4.md).
- Arabic: Gulf Arabic wording for legal terms (Ejari, Oqood, Golden Visa categories) needs a native-review pass before launch (UNVERIFIED).
- The AI never computes: all arithmetic lives in TypeScript; the model only formats words. This is our design decision to keep accuracy auditable (UNVERIFIED).
- No official API keys exist for DLD or CBUAE today, so all official data is manual, link-based or a polite nightly fetch of a public page (UNVERIFIED design).

## Recommendations for Mr. Agent

Top 3 for the first 6 months after launch:

1. Total-cost-of-purchase sheet (row 1, effort S). It answers the question every buyer asks at the closing stage, it is the cheapest to build, and it uses only the draft pipeline and the listings library. Ship it once the fee_rules table is filled from DLD's published schedule and reviewed.
2. Golden Visa eligibility answer (row 3, effort S). Highest pull for overseas buyers, and the rule is already verified on u.ae. Always send with the ICP eligibility-checker link and the "check with a professional" line.
3. Mortgage affordability and payment calculator (row 2, effort M). The biggest time saver for qualifying buyers, but gated on verifying the CBUAE caps, because the rulebook blocked us with HTTP 403. If verification stalls inside the window, ship rows 11 and 12 (rate card and document checklist) first; they need no caps.

Do NOT build, and why:

- Do not build a bank-rate comparison or loan-brokerage referral engine. We are not a licensed financial promoter, and the CBUAE consumer channel shows how seriously financial complaints are treated (VERIFIED https://www.centralbank.ae/en/consumer/); the referral judgment is ours (UNVERIFIED).
- Do not scrape DLD or DubaiPulse. Captcha and UAE Pass walls make scraping fragile and unwelcome, and DubaiPulse is unreachable anyway; deep links and agent-entered numbers achieve the same trust (VERIFIED DLD pages).
- Do not let autopilot send any money or visa figure. The existing autopilot gate stays; these tools are Approve-only by design (UNVERIFIED).
- Do not generate area guides from model memory. Only curated, sourced facts; a wrong school or commute claim destroys trust with Gulf families (UNVERIFIED judgment).
- Do not build a full mortgage-application or KYC pipeline this year. Regulated onboarding belongs to banks and adds compliance scope we do not need (UNVERIFIED judgment).

## Sources

https://dubailand.gov.ae/en/
https://dubailand.gov.ae/en/eservices/service-charge-index-overview/service-charge-index/
https://dubailand.gov.ae/en/eservices/rental-index-overview/rental-index/
https://dubailand.gov.ae/en/eservices/
https://u.ae/en/information-and-services/visa-and-emirates-id/residence-visas/golden-visa
https://www.centralbank.ae/
https://www.centralbank.ae/en/
https://www.centralbank.ae/en/consumer/
https://www.dubaipulse.gov.ae/
https://dubailand.gov.ae/en/eservices/service-charges-index/
