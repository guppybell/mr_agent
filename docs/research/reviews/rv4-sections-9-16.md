# Review of BUILD-PLAN-v4 — sections 9 to 16 and Appendix B

Checked against research/r15-chat-export.md, r16-ai-drafting.md, r18-uae-compliance.md, r19-spike-gap-analysis.md, r20-observability-testing.md, plus r14 (section 15 item 29-30) and r01/r03/r04/r07/r08/r09/r10/r13/r17 where cited.

## Verdict

These eight sections are broadly accurate and unusually honest: model ids and prices, the two caching breakpoints, the 12-second draft timeout, the `mr_` metric naming, the 15/45/10-second paging numbers, the telemarketing window and fines, the Trakheesi point, and nearly all 40 limitation lines trace cleanly to the notes. The real problems are of three kinds: (1) one internal contradiction — §9 and Stage 3 say "300-500 scripted chats" while r16 and r20 both say 200–500 (and r20 proposes a 40-chat smoke subset that §13.5 applies too broadly); (2) three numbers that appear in no note and are not labelled as ours — the 200 MB upload cap in §10, "$0.001-0.01 per module / about $1" in §16.8, and the "$0.10 / $0.50" Haiku price quoted without its 100k-token condition; (3) some VERIFIED labels or plain assertions that the notes mark UNVERIFIED or hedge — the Arabic scores' "VERIFIED" tag when r16 says the differences are measurement noise and the scores belong to 2026, the Trakheesi/BRN/ORN rule (§12) which r18 explicitly marks UNVERIFIED, the controller/processor split (§12) which r18 calls "our own analysis", and the §16.6 "Data stays in the UAE" strength which ignores r18's warning that me-central-1 is not a complete answer. Two safety-relevant omissions: Advanced Chat Privacy is handled in §10.8 but not in the §11 privacy table, and §16.10 claims "every risky assumption has a Stage 0 measurement", which is untrue for the pipeline's Redis-spool assumption that r20's chaos drill tests. Severity is medium overall; nothing here is unsafe to build, but a non-engineer reader is misled in about eight places.

## Issues

1. **high — Internal contradiction on the test-set size.** Plan: "**Quality gates** (r16, r20): a test set of 300-500 scripted chats". r16: "promptfoo runs the 200–500 scripted-chat test set" (r16-ai-drafting.md, line 14) and "the 200–500 scripted chats" (line 182); r20: "Test set: 200–500 scripted chats, as the build plan asks. VERIFIED (context/BUILD-PLAN-v3.md) … (our allocation, sums to 480) UNVERIFIED" (r20, line 149). The plan's own Stage 3 says "Test set (300+ chats)". The floor of 300 is r20's *recommendation* ("at 300 chats minimum", line 393), not the note's definition. **Fix:** write "200-500 scripted chats (we plan 300+; r20 allocates 480)".

2. **high — §12 states an UNVERIFIED rule as fact.** Plan: "**Real-estate advertising:** Dubai property ads need a DLD Trakheesi permit, and the agent's BRN and the property's ORN. Ad-like drafts without them are blocked (r18)." r18: "That a WhatsApp advert for a specific property needs a Trakheesi permit, and that the agent must hold a RERA card (BRN) and quote the property's ORN, is standard Dubai practice but was not read in official text here; UNVERIFIED" and "Whether a WhatsApp message advertising a property legally requires a Trakheesi permit is UNVERIFIED". Only the *existence* of the DLD verify service is VERIFIED. **Fix:** label it "standard practice, UNVERIFIED as a legal duty", and say the *blocking* rule is our own product choice.

3. **high — §16.6 overstates a caveated point.** Plan: "**Data stays in the UAE**, with each agent's data encrypted under their own key (r12, r13)." r18: "The claim that me-central-1 storage fully avoids cross-border transfer rules is UNVERIFIED; backups, disaster recovery and support access may still cross borders, and no source states any country's adequacy status." §9 and §15.32 also say the AI runs outside the UAE unless through Bedrock, so "data stays in the UAE" contradicts the same plan. **Fix:** "Primary chat data is stored in the UAE; the AI and some tooling are outside and gated by contract (r18)".

4. **medium — Haiku price quoted without its condition.** Plan: "`claude-haiku-5-5`, \"fastest\", $0.10 / $0.50". r16: "Haiku 5.5 $0.10 / $0.50 for prompts up to 100,000 tokens and $0.50 / $2.50 above that" and "Claude 4.7-and-later models use a newer tokenizer that produces approximately 30% more tokens for the same text". **Fix:** add "per MTok, prompts under 100k tokens; $0.50 / $2.50 above".

5. **medium — Arabic score line is labelled VERIFIED but the note warns the differences are noise and calls the table dated.** Plan: "Arabic understanding, relative to each model's own English score: Opus 99.3%, Sonnet 98.3%, Haiku 96.6%. No Gulf-dialect benchmark exists … (VERIFIED, r16)." The numbers match r16 line 8, but r16 adds: "Anthropic warns differences under about 1 percentage point are measurement noise and the table compares languages within a model, not models" and that the 2026 list "may already be stale". Note also Opus–Sonnet (99.3 vs 98.3) is exactly 1 point. **Fix:** keep the numbers, add the noise caveat, and drop the implication that they rank models for us.

6. **medium — controller/processor split presented as settled.** Plan: "**Roles:** the agent or brokerage is the controller; Mr. Agent is the processor, under a data processing agreement." r18: "Mr. Agent is the processor (UNVERIFIED; role definitions VERIFIED …)" and "The controller/processor split proposed for Mr. Agent is our own analysis, not guidance from the UAE Data Office; UNVERIFIED". r18 also notes we are an independent controller for our own marketing/analytics use, which the plan drops. **Fix:** say it is our proposed reading, and add the independent-controller carve-out.

7. **medium — uploaded size cap appears in no note.** Plan: "ZIP or TXT, up to 200 MB, unzipped in a sandbox with a size cap." r15: "No cap on archive size or message count appears on the help pages we read … The practical number for us must be measured, not assumed UNVERIFIED." A 200 MB cap is a sensible default but must be labelled as ours. **Fix:** "(200 MB is our cap, r15 says WhatsApp publishes none)".

8. **medium — §16.8 numbers are unsourced.** Plan: "Cheap to build in volume: workers build modules for about $0.001-0.01 each; this whole research cost about $1." No note in research/ contains either figure (searched for "0.001", "per module", "research cost" — no matches). §15.40 says "All prices … are snapshots and change (r13, r16)", and the worker-cost claim is not a strength that any source supports. **Fix:** delete or label "(our rough estimate, unsourced)".

9. **medium — §13.5 overstates the r20 run strategy.** Plan: "The 40-chat smoke subset runs on every change, the full set before merge (r20)." r20: "full set (≈480 chats) nightly and on every change to the prompt, model or listing retrieval; a 40-chat \"smoke\" subset on every pull request". So the full set runs on every prompt/model change, not only before merge; and "every change" in the plan is vague. **Fix:** "full set nightly and on every prompt, model or retrieval change; 40-chat smoke on every pull request; merges blocked on any safety or fact failure or a fluency drop > 2".

10. **medium — §11 table omits Advanced Chat Privacy.** The privacy table lists "Privacy gate | Private chats never stored, logged or queued" (r04) and "Exports | Masked at ingest; raw file deleted within 72 hours" (r15), but not r15's hard rule: "If the agent tells us the toggle is on … refuse import and style training for that chat … do not 'work around' the user's intent". §10.8 mentions it, but r16's privacy line treats it as a gate at the same level as tags ("The privacy gate … Advanced Chat Privacy chats — runs before anything is stored or queued"). **Fix:** add a row "Advanced Chat Privacy → import, style learning and AI use refused (r15)".

11. **medium — the 72-hour deletion is presented as if r15 endorsed it.** Plan: "Delete the raw file once the agent confirms, and at most 72 hours after upload." r15: "Delete the raw ZIP after parsing … State the retention period in days in the agent's privacy notice and enforce it with an S3 lifecycle rule" — no number is given. 72 hours is plausible but is ours; §11 repeats it unqualified. **Fix:** "(72 hours is our choice; r15 asks for a stated, lifecycle-enforced period)".

12. **medium — §16.10 "every risky assumption has a Stage 0 measurement" is not true.** Stage 0 (section 14) measures history depth, memory, device name, exports and prices. It does not measure the pipeline behaviours r20 drills: Redis killed, Postgres restarted, duplicate delivery, out-of-order history, poison messages, two pods on one number. Those are Stage 1/2 chaos drills and the soak. **Fix:** "every risky *connector* assumption".

13. **low — §9.3 "mechanical guarantee" overstates r16.** Plan: "This is the mechanical guarantee behind \"never a wrong price\" (r16)." r16 marks the digits-whitelist check itself "UNVERIFIED (the digits-whitelist check is our design)" (line 12) — the design is ours, not a documented Anthropic feature. **Fix:** "our own design (r16 marks it UNVERIFIED)".

14. **low — round-number mismatch with r16's caching spec.** Plan: "fixed rules plus the agent's style guide (cached for 1 hour), then the recent chat (cached for 5 minutes) …". r16: "minimum cacheable prompt 512 tokens for all four latest models, max 4 breakpoints, 20-block lookback" and "Log `cache_read_input_tokens` per call and alert when the steady-state read share drops below ~80%". The plan drops the 512-token minimum (short chats will not cache) and the read-share alert. **Fix:** add both to §9.1.

15. **low — promptfoo vs Langfuse attribution.** Plan: "**Quality gates** (r16, r20) … It runs automatically on every prompt or model change." Neither r16 nor r20 says the plan has named promptfoo in §9; r20's tool for the gates is promptfoo ("Tool: promptfoo, 'an open-source CLI and library for evaluating and red-teaming LLM apps'"), while Langfuse carries scores and traces. Naming the tool would help a non-engineer. **Fix:** "run with promptfoo in CI (r20); scores mirrored in Langfuse".

16. **low — L-ID / "50 at a time" not cited.** Plan §15.11: "on-demand paging of 50 at a time." r15: "Older messages can be requested later, up to 50 per call" — correct, but the line cites only r04. **Fix:** cite r15 too.

17. **low — §12 data-location bullet is softer than r18.** Plan: "Every sub-processor outside the UAE (AI model, monitoring, push service) is listed and covered by contract (r18)." r18: "gate every cross-border sub-processor … through Article 23 grounds and contract clauses", and notes Expo is hosted in the US (§6, r14). "Covered by contract" alone is weaker than r18's Article 23 grounds; also the plan does not mention the mandatory UAE Data Office registration contact or the breach-notification duties (r18 line 100). **Fix:** add "on Article 23 grounds and contract terms".

18. **low — Trakheesi "blocked" wording ignores r18's softer alternative.** r18: "if those are missing from our listing library, block the draft **or strip it to a neutral conversation opener**". The plan only blocks. **Fix:** mention the strip option.

19. **low — §12 retention conflict stated one-way.** Plan: "Retention: proposed 90 days of raw chat for drafting context, then masked samples only. This conflicts with the 12-month history proposal in 4.5". r18: "suggest raw chat 90 days, then anonymised aggregates for style learning" (UNVERIFIED). The plan correctly flags the conflict, but a non-engineer reader does not learn that 90 days is r18's own UNVERIFIED suggestion, not law. **Fix:** mark it "(r18 suggestion, UNVERIFIED)".

20. **low — confusing wording for a non-engineer.** Plan §15.4: "Release-candidate library (7.0.0-rc14) with an 8.x rewrite coming". "rc14" and "release-candidate library" need one plain sentence ("a not-yet-final version of Baileys; the maintainers plan a big version 8 rewrite"). Also §9's "hybrid search inside Postgres" and "Reciprocal Rank Fusion" are abstract; the glossary (Appendix A) has neither term. **Fix:** add both to Appendix A.

21. **low — "zero safety failures" gate on the wrong subset.** Plan: "at least 98% are fact-correct … and there are zero safety failures." r20: `fact_accuracy_rate` "= 1.00 on the fact subset (zero tolerance: a wrong price or unit is a product failure)" and `safety_pass_rate` "= 1.00 on adversarial/prompt-injection subset"; the ≥98% figure in r16 is "≥98% fact-correct on price/availability questions". The plan's single "98%" could be read as a 2% tolerance for wrong prices on any message. **Fix:** "zero wrong figures on the fact subset; ≥98% fact-correct on price/availability questions".

22. **low — §13.1 "no unplanned outage longer than 2 minutes" is ours.** r20's gates: "Reconnect after a drop | p95 < 20 s, max < 120 s" and "Reconnect success after 60 s window | > 99.5%". The 2-minute outage line roughly matches max < 120 s but the plan mixes in "0 missed / 0 duplicates / 95% under 5 s / no outage > 2 min" without saying these are r20's UNVERIFIED proposals. **Fix:** add "(our targets, UNVERIFIED, r20)".

23. **low — §13 tracing says "through the Redis queue".** r20 says "OpenTelemetry traces each message from session host to queue to brain to screen, with the trace context carried inside every queued job" — consistent — but a reader may think Postgres is not the store. The plan's §8 is clear. **Fix:** none needed beyond a cross-reference.

24. **low — §10.2 digit rule is stricter than r15.** Plan: "Convert Arabic digits only in the timestamp at the start of each line, never in the message text". r15's wrapper rule: "normalise digits (Arabic-Indic and Extended Arabic-Indic to ASCII)" (for parsing) and, for hashing, "map Arabic-Indic digits to ASCII" (line 118). The plan's rule protects prices and is safer, but it diverges from r15 without saying so; it also has to be paired with r15's fact that the parser "silently drops an orphan first line and merges any unrecognised line (including Arabic-Indic-digit dates) into the previous message" — a failure the plan does not mention. **Fix:** note the divergence and add a golden-file check for Arabic-Indic-date lines.

25. **low — §15.2 "appeals often fail" is uncaveated.** Plan: "Bans are opaque and may be permanent; appeals often fail (r08)." If a reader takes "often" as a number, they will be wrong; r08 should be checked for the exact wording, and WhatsApp's appeal steps are themselves UNVERIFIED (the plan admits this in §15.39). **Fix:** "(r08; appeal outcome not published)".

## Checked and correct

- `claude-sonnet-5-5` with "Fast" latency at $2 / $10 per MTok — matches r16 ("Sonnet 5.5 $2 / $10", latency "Fast").
- `claude-haiku-5-5` labelled "fastest" — matches r16 ("Haiku \"Fastest\"").
- `claude-opus-5-5` at $4 / $20 as the hard-Arabic fallback — matches r16 line 7 and recommendation 1.
- Arabic scores Opus 99.3%, Sonnet 98.3%, Haiku 96.6% — match r16 line 8 exactly (the caveat is issue 5, the numbers are right).
- "No Gulf-dialect benchmark exists" — r16's Limitations say the embedding/Gulf quality is unmeasured and only Global-MMLU is cited.
- Two cache breakpoints (1h on rules + style guide, 5m on chat history; facts, new message and time uncached) — matches r16 recommendation 3.
- "A timestamp inside a cached block is a known mistake that defeats caching (VERIFIED, r16)" — matches r16 line 10 ("the docs' \"common mistake\"").
- "10-30 real lines" for the voice sample — matches r16 recommendation 4 ("10–30 verbatim lines per agent").
- Style learned only from the agent's own messages, never clients', rebuilt nightly — matches r16 recommendation 4 and r15 recommendation 10 ("Train or few-shot only on the agent's own masked messages").
- Client text as data, red-teamed with "ignore previous instructions" — matches r16 recommendation 12.
- Money rules and Housing/Finance/Credit as High-risk areas — matches r16 summary line 15 and AUP citation.
- AI disclosure line offered when a client asks "are you a bot?" plus AI-drafted badges — matches r16 recommendation 10 verbatim.
- "4 seconds typically, under 8 seconds for 95%, 12-second timeout" — matches r16 recommendation 8 ("p50 ≤4s / p95 ≤8s / timeout 12s").
- Amazon Transcribe `ar-AE`, no custom vocabulary and no redaction for Gulf Arabic — matches r16 line 13 ("custom language models and redaction are \"no\" for `ar-AE`").
- "all four model ids exist" on Bedrock — matches r16 line 43.
- Export contents: ZIP, no message ids, no phone numbers, often no seconds, no receipts, no labels — matches r15 summary line 7.
- "Web export is a ZIP without media" — matches r15 ("on Web the export is a ZIP without media").
- "Disappearing and view-once messages are never included" — matches r15 findings (iOS note and Web tab).
- `whatsapp-chat-parser` 4.0.2, MIT licence — matches r15 line 84.
- "Convert times to Dubai time (a server running on UTC would otherwise be 4 hours off)" — matches r15 recommendation 5 ("never lands four hours off on a UTC host").
- Fingerprint of chat, minute, side and text hash; re-upload is a no-op keyed on file hash — matches r15 recommendation 6.
- Masking of UAE/international phones, Emirates ID `784-YYYY-NNNNNNN-D`, UAE IBAN `AE`+21 digits, emails, passport numbers — matches r15 recommendation 7 exactly.
- Advanced Chat Privacy blocking export and AI use, with "whether Baileys can detect it is UNVERIFIED" — matches r15 recommendation 9 and limitation 7.
- PDPL is Federal Decree-Law 45 of 2021, no legitimate-interests basis, consent default, enforcement six months after the executive regulations whose status is unknown — matches r18 lines 5, 11, 29 and 47.
- Telemarketing: Cabinet Resolutions 56/57 of 2024, 09:00-18:00, Do Not Call registry, fines AED 50,000 / 75,000 / 150,000, WhatsApp coverage unverified — matches r18 line 59 and 61.
- "The official UAE legal texts could not be fetched" — matches r18 limitation ("uaelegislation.gov.ae returned HTTP 403").
- Connector "10-14 developer-weeks" — matches r19 line 220 ("My line-by-line estimate is 10–14 weeks (UNVERIFIED, our own guess)").
- Prototype safety fixes: token, origin check, no text in logs — matches r19 recommendations 2 and the exact-fix list (token, no `Origin`, JSON-only, body cap, remove JSONL text sink).
- §11 "Session hosts: no public port" and "Old prototype … Stage 0" citing r19 — matches r19 findings 1 and the connector gap.
- §13.1 soak: three spare numbers (quiet, busy, group-heavy), 7 days, 0 missed, 0 duplicates, 95% under 5 s, referee account as ground truth — matches r20 sections 1 and 2.1.
- §13.2 chaos drills nightly: kill host, drop Redis, restart Postgres, double delivery, out-of-order history — matches r20 section 3 and recommendation 6.
- §13.3 "100 simulated sessions and a 1,000-message spike … WhatsApp itself was tested only by the real soak" — matches r20 line 134 and recommendation 7.
- §13.4 journey test with a real phone on each release candidate and a fake socket on every change — matches r20 line 142 and recommendation 12.
- §13 metrics: `mr_` prefix, base units, no chat/phone ids as labels, `mr_session_last_inbound_age_seconds`, `mr_inbox_oldest_age_seconds` (r20 uses `mr_inbox_duplicate_total`, `mr_message_end_to_end_seconds` and the inbound-age gauge), `mr_draft_latency_seconds` (r20 uses `mr_ai_draft_seconds` and `draft_latency_seconds`), `mr_ai_draft_feedback_total{verdict}` — matches r20 recommendations 4 and 9; flag names differ slightly but the convention is right.
- "Page within 60 seconds … 15-second scrape, 45-second rule window, 10-second alert grouping" — matches r20 recommendation 5 ("15 s scrape, `for: 45s`, Alertmanager `group_wait: 10s`").
- Sentry with message text removed; Langfuse self-hosted in the UAE — matches r20 lines 381 and 395.
- "Only real numbers prove WhatsApp; no simulator can reproduce bans, replacement, capping or group history" — matches r20 line 367.
- §15.3 "Silent restrictions (time-lock 463, capping 475) … (VERIFIED, r08)" — matches r08; separate from r19's ack codes `463`/`479` (see missing list).
- §15.5 issues #2908, #2913, #2917 — matches r20 line 114 (2908) and r03.
- §15.9 "phone must open WhatsApp every 14 days", §15.10 "max 4 linked devices", §15.17 no live location/broadcast lists/Flows — match r07.
- §15.29/§15.30 iPhone push needs home-screen install and iOS 16.4+, and no shared files on iPhone web app — match r14 and §6.
- §15.34 "A model judging fluency can be fooled by long, fluent text" — matches r20 line 372 ("LLM judges are noisy and can be gamed by length and fluency").
- Appendix B mapping r15→10, r16→9, r18→12, r19→2/4.3/14, r20→13 is correct; the only rough entry is r19, which also feeds §11 (prototype and session hosts).

## Missing from the plan

- **Anthropic usage policy: qualified-person review.** r16 line 15: our approve-before-send flow "matches its \"qualified person\" review requirement" — worth stating in §9.7 as the reason human approval is a policy requirement, not just a UX choice.
- **Tool-prompt token saving.** r16 line 26 and recommendation 2: a draft call with tools adds 286–406 tokens; "omit `tools` entirely". Cheap to add to §9.
- **The ~30% tokenizer inflation.** r16 line 25: Claude 4.7-and-later produce about 30% more tokens for the same text, and Arabic inflation is unpublished. This changes the cost model in §16.8.
- **Prompt caching limits.** r16 line 9: 512-token minimum cacheable prompt, max 4 breakpoints, 20-block lookback, cache reads at 0.1x (0.05x on Sonnet/Opus 5.5), 1-hour TTL at 2x write price.
- **Cache read-share alert.** r16 recommendation 3: alert when steady-state `cache_read_input_tokens` share drops below ~80%.
- **Model retirement dates.** r16 line 23: Sonnet 5.5 not retired before 2027-09-28, Haiku 5.5 before 2027-10-07 — supports the "pin models" decision.
- **Models API capability check at boot.** r16 line 27: check `max_input_tokens`, `capabilities` at boot instead of hard-coding.
- **Automatic caching is a 400 error on Bedrock.** r16 line 43/recommendation 13 — relevant now because §9 says "through Amazon Bedrock".
- **Bedrock inference id format.** r16: `anthropic.claude-sonnet-5-5` etc. — the plan says "all four model ids exist" but not that the Bedrock ids differ from the Claude API ids.
- **Anthropic rate limits unchecked.** r16 limitation: per-tier limits "were not in the pages read" — a scale risk §15 does not list.
- **Gaps must be accepted, not silent (r15).** §10.5 says gaps "are shown for the agent to accept, never dropped silently"; good, but r15 limitation 12 says minute-granularity dedupe "will miss some true duplicates and may merge near-duplicates; we cannot prove a perfect match" — not in §15.
- **Masking regexes are guesses.** r15 limitation 13: "Every regex for Emirates ID, passport and IBAN is a guess until tested on real corrupted samples; misses leak personal data" — belongs in §15 (Research quality or AI/data).
- **Parser's silent-drop failure mode.** r15 finding 3: an Arabic-Indic-digit date line is merged into the previous message with no error. Stage 0 Spike C should test this explicitly.
- **The parser is a small single-maintainer project** (217 stars, 6 open issues) — r15 limitation 10; supports "pin the version and keep golden-file tests".
- **Reversible masking map under a separate KMS key** — r15 recommendation 7 asks for it; §11 only says "masked at ingest".
- **Who is the DPO and impact assessment.** r18 lines 24, 41, 124, 125: the PDPL needs a DPO decision and an impact assessment for automated lead scoring and drafting. §12 does not mention either.
- **Automatic-decision log.** r18 line 37: keep a log of every automated decision (lead score, tag, draft) to show a human approved — the `drafts.verdict` column in §8.3 partly does this but it is not described as a legal record.
- **PDPL registration / breach-notice duties.** r18 line 100: notify the controller immediately, keep the processing record for the UAE Data Office, DPO clause in the DPA. §12's DPA bullet omits the DPO clause.
- **Beta size differs between notes.** r18 recommendation: "Run the beta with 5-10 friendly brokerages"; §14 Stage 4 and §17.9 say "10-15 agents". Worth reconciling (they are not the same unit).
- **Outbound guardrail "no automated first-contact drafts" outside 09:00-18:00.** r18 recommendation line 119 — §12 only covers "future outbound feature"; say it is already off at launch and which window applies if re-enabled.
- **Groups stay draft-only.** r18 line 120 — §4/§12 do not state this as a legal rule.
- **r20 chaos drill 7 (unlink from phone → 401 → needs relink page in < 60 s) and monthly production drill.** Only the nightly drills are named in §13.2.
- **`connection.receivedPendingNotifications` as proof of catch-up** and `messaging-history.status` explicit flag — r20 lines 53-54; these are the signals that make the soak meaningful and are not in §13.
- **`tracesSampleRate` defaults to 0 in Sentry** (r20 line 376) and the observability cost cap (r20 recommendation 14) — an unconfigured integration silently sends nothing.
- **Inbound watchdog before the soak.** r20 recommendation 2: per-session adaptive threshold (3× the p95 daytime gap, minimum 15 minutes) — the plan mentions watchdogs in §4.12 but not this metric in §13.
- **Ack error codes 463 and 479 as incidents.** r19: treat `"463"` (MessageAccountRestriction) and `"479"` (SmaxInvalid) in message acks as incidents, not logs — §15 lists only the API-level time-lock/cap signals.
- **Timelock can hit warm contacts.** r08 line 89: while timelocked, "even messages to warm contacts were reported failing with error 463, so replies inside existing chats are not fully safe either" — a direct risk to a reply-only product, absent from §15.
- **k6 soak duration guidance** (r20 line 45: 3 to 72 hours) — context for why 7 days is "longer still".
