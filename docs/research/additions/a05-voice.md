# a05 — Voice in a WhatsApp-first market: voice notes, voice replies, call summaries

Scope: what voice features could be ADDED to Mr. Agent (chat mirroring, AI drafts, Approve/Autopilot, holding replies, listings library, chat-export import, PWA push, kill switch and Meta Cloud API channel are already planned and are not re-proposed here). The topic covers transcribing clients' voice notes (Gulf Arabic, English, code-mixed), summarising them, drafting replies to them, optional voice-note replies in the agent's voice, and call summaries, plus a comparison of speech-to-text (STT) options.

## Summary

Dubai buyers send voice notes constantly, and today our pipeline sees them only as `[voice/audio]` (VERIFIED context/wa-connector-spike.ts). Turning those notes into text unlocks nearly every existing feature: drafts, autopilot gating, listing matching, reminders.

The market gives us a good base: Amazon Transcribe supports Gulf Arabic (`ar-AE`) for batch and streaming, and also for post-call Call Analytics (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html). AWSTranscribe is the only option in our sources that names a Gulf-Arabic code explicitly and runs in our AWS hosting (me-central-1, though we did not verify this profile operates there from these pages: UNVERIFIED).

For mixed Arabic/English speech, the strongest documented feature we found is Deepgram's code-switching with `language=multi` and language hints (VERIFIED https://developers.deepgram.com/docs/multilingual-code-switching.md). Deepgram's automatic language detection list, however, does not include Arabic (VERIFIED https://developers.deepgram.com/docs/language-detection.md).

Voice-note replies in the agent's own voice are the riskiest idea. Anthropic's Usage Policy forbids impersonating real people to mislead, and building bots that pose as humans (VERIFIED https://www.anthropic.com/legal/aup). A clone of the agent's voice that is clearly labelled as AI is defensible, but the marketing must never promise "sounds exactly like you".

Real WhatsApp call audio cannot be captured through Baileys link events: call events carry only metadata (VERIFIED vendor/baileys/lib/Types/Call.d.ts). "Call summaries" therefore means either the agent's own business calls (voice AI agents) or meeting notes from files the agent uploads, not native WhatsApp calls.

Bottom line: ship voice-note transcription and summarisation early; treat voice replies as an opt-in, disclosed, clearly-labelled extra; and price-speech carefully because long Arabic voice notes cost more per minute than short English ones on every provider.

## Findings

### How voice notes reach us today

Baileys exposes inbound audio as `audioMessage`, and a voice note is flagged `ptt: true` with an ogg/opus payload and a `seconds` duration (VERIFIED research/r01-baileys-core.md). Our current connector maps it to the string `[voice/audio]` (VERIFIED context/wa-connector-spike.ts).

Downloading the media and storing it in S3, then transcribing asynchronously, fits the existing mirroring pipeline, and the build plan already schedules voice-note transcription in Stage 5 (VERIFIED research/r16-ai-drafting.md).

### Comparison of speech-to-text options

| Option | Gulf Arabic coverage | Latency / mode | Price signal | Data location | Verdict |
|---|---|---|---|---|---|
| AWS Transcribe (`ar-AE`) | Named language "Arabic, Gulf" with code `ar-AE`, batch and streaming, plus post-call Call Analytics (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html) | Batch (file from S3) and streaming; good for async voice notes | Per-second pricing; not verified from these pages: UNVERIFIED | AWS; we host in me-central-1, but a UAE Transcribe endpoint for `ar-AE` was not confirmed from these pages: UNVERIFIED | Best fit for UAE data-residency story and Gulf Arabic |
| Deepgram (Nova-3 / Nova-2) | Nova-3 lists Arabic among its multilingual languages; code-switching via `language=multi` with `language_hint` (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md, VERIFIED https://developers.deepgram.com/docs/multilingual-code-switching.md) | Batch and streaming; Flux STT is aimed at very low latency voice agents (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md) | Not verified: UNVERIFIED | US-hosted API by default; self-hosted deployments are offered (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md) | Best documented mixed-language handling |
| OpenAI transcription | Guide recommends `gpt-transcribe` for recorded speech in the original language (VERIFIED https://platform.openai.com/docs/guides/speech-to-text); Arabic quality not stated: UNVERIFIED | File transcription and live transcription (VERIFIED https://platform.openai.com/docs/guides/speech-to-text) | Not verified: UNVERIFIED | OpenAI cloud; data residency not covered by the guide we read: UNVERIFIED | Simple single-vendor choice if we already send text to Claude/OpenAI |
| ElevenLabs Scribe v3 / v3 Live | 90+ languages including speech-to-text; secondary-language support for mixed-language audio; "Multilingual mode for mid-sentence language switches" (VERIFIED https://elevenlabs.io/docs/overview/intro) | v3 Live is real-time; word-level timestamps (VERIFIED https://elevenlabs.io/docs/overview/intro) | Not verified: UNVERIFIED | Data residency in isolated environments is US by default, with EU, India, Singapore; no UAE option listed (VERIFIED https://elevenlabs.io/docs/overview/administration/data-residency) | Strong mixed-language feature set and one vendor for STT and TTS; no UAE residency |
| Open Whisper (self-hosted) | Multilingual model with language identification and per-language WER published (VERIFIED https://github.com/openai/whisper); Gulf-Arabic accuracy not stated there: UNVERIFIED | Offline sliding-window transcription; no streaming (VERIFIED https://github.com/openai/whisper) | Free weights under MIT licence; you pay only compute (VERIFIED https://github.com/openai/whisper) | Runs inside our own VPC, so data stays in me-central-1 (inference: UNVERIFIED) | Full data control but weak latency and no streaming |

Notes on the comparison: Whisper's own README says accuracy varies widely per language (VERIFIED https://github.com/openai/whisper), so we must measure Gulf Arabic ourselves with a small labelled set. Deepgram offers Whisper-family models behind its API too (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md).

### Voice cloning and text-to-speech (TTS) rules

ElevenLabs offers over 10,000 library voices, cloning from a recording, and voice design from a text description (VERIFIED https://elevenlabs.io/docs/overview/intro). Its multilingual v2 supports 29 languages, and Flash v2.5 supports 32 (VERIFIED https://elevenlabs.io/docs/overview/intro). Arabic TTS quality per model is not stated on that page: UNVERIFIED.

Latency: Eleven v4 Turbo and Flash v2.5 return first audio at a median of about 100ms; Scribe v2 Realtime returns committed transcripts at about 150ms (VERIFIED https://elevenlabs.io/docs/overview/intro). That is plenty fast for a WhatsApp voice note, which is not real-time anyway.

Consent and disclosure: Anthropic's AUP prohibits impersonation of real individuals and bots that claim to be human (VERIFIED https://www.anthropic.com/legal/aup). The agent owns their own voice, so a clone of the agent is consent from the rights holder, but the CLIENT on the other end never agreed to hear a synthetic version. Autopilot voice notes should therefore never be silent about being AI.

### Candidate additions

| Addition | What the agent gets | How we would build it on our stack (APIs, data, which existing part it plugs into) | Effort (S = days, M = 1-3 weeks, L = more) | Risk (ban, legal, privacy, cost, accuracy) | Evidence (who already offers it, or the source) |
|---|---|---|---|---|---|
| 1. Voice-note transcription in the chat view | Reads client voice notes in Arabic or English instead of a placeholder, on phone and web | On inbound `audioMessage` with `ptt`, store ogg/opus in S3, queue a job in Redis, call AWS Transcribe `ar-AE`; save text and confidence in Postgres next to the message; show under the existing chat mirror UI | S | Accuracy on mixed speech; accent; costs per minute | Baileys `ptt` flag (VERIFIED research/r01-baileys-core.md); Transcribe `ar-AE` (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html); Stage 5 plan (VERIFIED research/r16-ai-drafting.md) |
| 2. Auto language routing (Arabic / English / mixed) | No wrong-language gibberish: Arabic notes go to `ar-AE`, mixed notes to a code-switching model | Try `ar-AE` first; if confidence is low, retry with Deepgram Nova-3 `language=multi` and hints `ar`,`en`; log both and pick the higher-confidence transcript | S | Doubles cost on hard notes; two vendors to operate | Deepgram code-switching `language=multi` (VERIFIED https://developers.deepgram.com/docs/multilingual-code-switching.md); language detection lacks Arabic (VERIFIED https://developers.deepgram.com/docs/language-detection.md) |
| 3. Voice-note summary card on the lead | A two-line "what they want" summary with budget, area, timeline and intent, attached to the contact | Feed the transcript into the same Claude draft pipeline as text messages (VERIFIED research/r16-ai-drafting.md); store summary plus extracted fields on the lead | S | Summaries can drop a number (budget, cheque count) — show the raw transcript next to the summary | Existing Brain pipeline (VERIFIED research/r16-ai-drafting.md) |
| 4. Draft reply to a voice note | Approve-mode draft produced from the voice note, not silence | Same as drafting today; the transcript simply replaces the text; tone check uses the agent's style profile | S | None beyond existing draft risk; do not auto-send if transcript confidence is below a threshold | Stage 5 transcription plan (VERIFIED research/r16-ai-drafting.md) |
| 5. "Reply by voice" in the agent's voice, Approve mode only | Agent taps once and sends a voice note in their own voice without recording it | TTS on ElevenLabs with the agent's cloned voice; output ogg/opus to WhatsApp as `ptt` (VERIFIED research/r01-baileys-core.md); always start with a short AI label spoken aloud, e.g. "AI assistant for [name]" | M | Impersonation and consent: client did not agree to a synthetic voice (VERIFIED https://www.anthropic.com/legal/aup); clones need gated enrolment; extra vendor and cost | ElevenLabs cloning and TTS latency (VERIFIED https://elevenlabs.io/docs/overview/intro) |
| 6. Voice-note translation (Arabic to English and back) | Agent who reads English can serve an Arabic-speaking client, and the reverse | Translate transcript with Claude, show side by side with original text; reply drafted in the client's language then translated for the agent to approve | M | Negotiation nuance lost in translation; never let Autopilot send a translated money term without the gate | Whisper also offers translate (VERIFIED https://github.com/openai/whisper); no competitor verified: UNVERIFIED |
| 7. "Voice note too long" digest for noisy groups | Instead of scrolling a 3-minute group voice note, the agent sees 5 bullet points and an action for each | The same transcript job plus a Claude summariser; post into the group summary surface used by existing group mirroring | S | Privacy in groups: other members' voices transcribed; must respect existing privacy picker | Group mirroring planned; transcription Stage 5 (VERIFIED research/r16-ai-drafting.md) |
| 8. UAE-compliant STT routing and redaction | Trust story for brokerages: audio stays in UAE when possible, PII removed before it leaves | Prefer AWS Transcribe in me-central-1; fall back to self-hosted Whisper in a locked VPC for "no third party" accounts; redact phone numbers and names with Transcribe redaction where supported | M | Transcribe redaction is not listed for `ar-AE` (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html); self-hosting needs GPU cost | Whisper MIT weights run in your own VPC (VERIFIED https://github.com/openai/whisper); ElevenLabs has no UAE residency (VERIFIED https://elevenlabs.io/docs/overview/administration/data-residency) |
| 9. Voice-note replies that agents can send manually ("record from script") | The agent records a proper voice note by reading an AI-written script, no TTS needed | Draft text as today, then in-app record with a teleprompter; upload as `ptt` voice note | S | None new; best trust story as the client hears the real human | WhatsApp `ptt` send support (VERIFIED research/r01-baileys-core.md); ElevenLabs TTS as an alternative (VERIFIED https://elevenlabs.io/docs/overview/intro) |
| 10. Call notes and summaries for calls the agent takes elsewhere | After a phone or Zoom call, the agent pastes or uploads the recording and gets a CRM-ready summary | Upload audio to S3, run Transcribe post-call or ElevenLabs Scribe v3, summarise with Claude into the lead timeline; no WhatsApp hooks needed | M | Agents will assume it also covers WhatsApp calls — it does not: Baileys call events have metadata only (VERIFIED vendor/baileys/lib/Types/Call.d.ts) | Transcribe post-call Call Analytics for `ar-AE` (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html); Scribe v3 diarization for recorded audio (VERIFIED https://elevenlabs.io/docs/overview/intro) |
| 11. AI phone receptionist for missed calls (later channel) | Calls that arrive while the agent is in a viewing answered by an AI that captures intent and books a callback | Separate channel using ElevenAgents or Flux STT with Claude; out of the WhatsApp path; strict disclosure | L | Telecom approval in UAE, disclosure law, cost, brand risk | ElevenAgents and Reception.ai exist (VERIFIED https://elevenlabs.io/docs/overview/intro); Flux STT for voice agents (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md) |
| 12. Per-account voice minutes budget and kill switch | Predictable bills, no runaway transcription cost if a customer sends 500 voice notes | Meter seconds transcribed per account in Redis, cap per plan, reuse existing kill switch; show usage in app | S | Cost only; agents hate hard caps mid-negotiation, so flag rather than block early | Cost risk inferred from per-minute billing model: UNVERIFIED |

### Deeper notes on the STT options

**AWS Transcribe (`ar-AE`).** The language table lists "Arabic, Gulf" with code `ar-AE`, supported for batch and streaming transcription, for number transcribing and for post-call Call Analytics (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html). The same table shows no custom-language-model and no redaction support for `ar-AE` (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html). Modern Standard Arabic (`ar-SA`) is a separate code, so playing a Dubai dialect note through `ar-SA` would be the wrong choice (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html).

**Deepgram.** Nova-3 is described as the highest-performing general model, good for noisy or far-field audio, in batch or streaming (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md). Arabic appears in the Nova-3 multilingual language list (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md). For code-switching, the recommendation is `model=nova-3&language=multi` with `language_hint` values (VERIFIED https://developers.deepgram.com/docs/multilingual-code-switching.md). Nova-2 is kept for languages that Nova-3 lacks (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md). Self-hosted deployment is offered, which could later keep audio inside our AWS account (VERIFIED https://developers.deepgram.com/docs/models-languages-overview.md).

**OpenAI.** The guide points to `gpt-transcribe` for recorded speech in the original language (VERIFIED https://platform.openai.com/docs/guides/speech-to-text). It separates "File transcription" from "Live transcription" (VERIFIED https://platform.openai.com/docs/guides/speech-to-text). The guide we read does not publish Arabic word-error rates or a UAE endpoint: UNVERIFIED.

**ElevenLabs.** One vendor covers both directions: Scribe v3 for recorded audio (with speaker diarization up to 32 speakers and secondary-language support for mixed audio) and Scribe v3 Live for real time (VERIFIED https://elevenlabs.io/docs/overview/intro). On the output side, eleven_v4 spans 90+ languages and eleven_v4_turbo targets real time at about 100ms median first audio (VERIFIED https://elevenlabs.io/docs/overview/intro). Note that the isolated data-residency environments differ slightly in features and exclude some speech-to-text extras (VERIFIED https://elevenlabs.io/docs/overview/administration/data-residency).

**Whisper.** MIT-licensed code and weights; accepts language flags and can translate to English; uses a 30-second sliding window (VERIFIED https://github.com/openai/whisper). The turbo model is faster but was not trained for translation (VERIFIED https://github.com/openai/whisper). Self-hosting on our own GPU in me-central-1 would be the cleanest data story, at the cost of ops work (inference: UNVERIFIED).

### Build sketch for addition 1 (transcription)

1. Inbound `audioMessage` handler: check `ptt` and `seconds`, download media via Baileys media helper, upload to S3 under the account prefix (VERIFIED research/r01-baileys-core.md).
2. Enqueue `transcribe` job in Redis with message id and S3 key.
3. Worker calls Transcribe `StartTranscriptionJob` with `ar-AE`, or synchronous streaming for short notes; store transcript, confidence and duration in Postgres next to the message.
4. Publish a realtime event so the app replaces `[voice/audio]` with the text without a refresh; PWA push only if the note arrived while the agent was away.
5. Feed the transcript into the existing draft pipeline when the chat is in Approve or Autopilot mode (VERIFIED research/r16-ai-drafting.md).
6. If confidence is low or the language is unclear, retry once through the code-switching model and keep the better result.

### Rollout and measurement plan

- Collect 150-200 real voice notes from agents who opt in, tagged Arabic, English or mixed.
- Measure word error rate per provider per bucket, plus time to first transcript and cost per minute.
- Pick a default per account plan: Gulf Arabic default `ar-AE`; mixed-heavy accounts default Deepgram `language=multi`.
- Run a shadow week: transcribe but show a "beta" badge; compare how often agents edit the draft produced from a transcript.
- Only then enable voice replies, starting with Approve mode and manual send.

### Open questions to resolve before launch

- Is `ar-AE` batch transcription actually served from AWS me-central-1? Check in the AWS console; the language page does not list regions per language (UNVERIFIED).
- What is the real Gulf-Arabic accuracy of `ar-AE` on Dubai dialect and mixed speech? Needs the 150-200 note benchmark above (UNVERIFIED).
- How often do Deepgram `language=multi` responses split a single code-mixed sentence correctly? Measure on the same set (UNVERIFIED).
- Do agents even want to send voice notes to buyers, or does typing stay preferred in property sales? Ask 10 agents (UNVERIFIED).
- Does WhatsApp or UAE law require any special marking for synthetic voice messages? Not covered by our sources (UNVERIFIED).

## Limitations

- Gulf-Arabic accuracy is not published by any provider we read. AWS Transcribe lists `ar-AE` but gives no word-error figure (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html). Whisper says its accuracy "varies widely" by language (VERIFIED https://github.com/openai/whisper). We must run our own benchmark with 100-200 real Dubai voice notes before choosing a default.
- Code-mixed speech ("two-bedroom in Marina, 1.8 million, and صيانة سعيدة") is the hard case. Deepgram documents `language=multi` (VERIFIED https://developers.deepgram.com/docs/multilingual-code-switching.md) but its automatic language detection feature does not list Arabic at all (VERIFIED https://developers.deepgram.com/docs/language-detection.md), so automatic routing to Arabic cannot rely on detection.
- UAE data location: ElevenLabs data residency is Enterprise-only with US default and EU, India, Singapore options; no UAE (VERIFIED https://elevenlabs.io/docs/overview/administration/data-residency). We did not verify Transcribe `ar-AE` availability in me-central-1 from these pages, so a UAE-only promise is UNVERIFIED until checked against our AWS console.
- Latency: streaming and batch both exist for `ar-AE` (VERIFIED https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html), but our queue plus S3 round-trip will decide the real time to first transcript. Expect seconds, not real time, for Approve mode.
- Cost: per-minute speech pricing is not quoted on any page we read (UNVERIFIED). Long voice notes plus retry-on-low-confidence routing (addition 2) can double spend per note.
- Privacy: voice notes are personal data of the client, a second person who did not install the product. Sending them to a US cloud vendor needs a DPA and a clear notice in our privacy flow. Group voice notes expose more people at once.
- Consent for voice clones: the agent consents for themselves, but the client hears a synthetic voice. Anthropic's AUP bans impersonation and bots posing as human (VERIFIED https://www.anthropic.com/legal/aup). Every Autopilot voice reply must say it is AI.
- WhatsApp ban risk: sending TTS-generated ogg/opus as `ptt` looks identical to a human voice note, so it does not add automation risk by itself (inference: UNVERIFIED), but very fast repeated voice sends to many chats look like broadcast and should stay behind the same rate limits as text.
- No native WhatsApp call audio: Baileys call events carry chat id, status, date and video flag only (VERIFIED vendor/baileys/lib/Types/Call.d.ts). Do not promise call recording of WhatsApp calls.
- ElevenLabs isolated environments lack some speech-to-text extras such as transcript editing (VERIFIED https://elevenlabs.io/docs/overview/administration/data-residency); plan around missing features if we choose residency.
- Whisper self-hosting needs GPU capacity and has no streaming API (VERIFIED https://github.com/openai/whisper), which adds operational load to a small team.
- Compliance: UAE PDPL applies to client audio; retention of raw audio should be short (delete after transcript and agent confirmation), but the exact retention rule is UNVERIFIED from these sources.

## Recommendations for Mr. Agent

1. **Voice-note transcription and summary cards (additions 1, 3, 4), first 6 weeks after launch.** This is the single biggest "saves time" win for almost zero new UX: the chat already exists, we just replace `[voice/audio]` with text plus a short summary. Start with AWS Transcribe `ar-AE` because it names Gulf Arabic and sits in our AWS account; add Deepgram `language=multi` as the fallback for mixed notes. Benchmark both on real Dubai exports before launch.
2. **"Reply by voice" with the agent's real voice via a teleprompter, then optional TTS (additions 9, then 5).** First let agents record from an AI script so the client always hears the human; once trust exists, offer Approve-mode TTS in the agent's cloned voice, always opening with a spoken AI label. Never in Autopilot for money or commitments, keeping the existing autopilot gate.
3. **UAE routing, redaction and a voice-minutes budget (additions 8, 12).** A brokerage signing up will ask "where does my clients' audio go?"; a clear answer (UAE where possible, self-hosted Whisper for strict accounts) plus a visible minutes meter builds trust and protects margin.

Do NOT build: silent Autopilot voice clones of the agent (impersonation risk under the AUP, VERIFIED https://www.anthropic.com/legal/aup), WhatsApp call recording and summaries (impossible with Baileys link events, VERIFIED vendor/baileys/lib/Types/Call.d.ts), and a full AI phone receptionist in the first 6 months (telecom approval, L effort, brand risk, and it distracts from the WhatsApp core). Also skip generic Whisper translation as a headline feature until Gulf-Arabic quality is proven.

## Sources

### Per-source short notes

- AWS Transcribe supported languages: used for the `ar-AE` row (batch, streaming, post-call Call Analytics, no redaction, no custom language model) (VERIFIED).
- Deepgram models and languages: used for Nova-3/Nova-2 coverage, Arabic in the Nova-3 list, Whisper Cloud, self-hosted option (VERIFIED).
- Deepgram language detection: used to show Arabic is absent from automatic detection (VERIFIED).
- Deepgram multilingual code-switching: used for `language=multi` and `language_hint` (VERIFIED).
- OpenAI speech-to-text guide: used for `gpt-transcribe`, file vs live transcription (VERIFIED); Arabic quality UNVERIFIED.
- ElevenLabs overview: used for Scribe v3, voice cloning, TTS models and latency (VERIFIED).
- ElevenLabs data residency: used to show US default, EU/India/Singapore only, Enterprise feature (VERIFIED).
- OpenAI Whisper: used for MIT licence, sliding window, per-language accuracy warning (VERIFIED).
- Anthropic Usage Policy: used for impersonation and bot-pretending-to-be-human restrictions (VERIFIED).
- Local files: Baileys voice-note `ptt` details (research/r01-baileys-core.md), connector placeholder (context/wa-connector-spike.ts), draft pipeline and Stage 5 plan (research/r16-ai-drafting.md), call event shape (vendor/baileys/lib/Types/Call.d.ts) (VERIFIED).

## Sources

https://docs.aws.amazon.com/transcribe/latest/dg/supported-languages.html
https://developers.deepgram.com/docs/models-languages-overview
https://developers.deepgram.com/docs/models-languages-overview.md
https://developers.deepgram.com/docs/language-detection.md
https://developers.deepgram.com/docs/multilingual-code-switching.md
https://platform.openai.com/docs/guides/speech-to-text
https://elevenlabs.io/docs/overview
https://elevenlabs.io/docs/overview/intro
https://elevenlabs.io/docs/overview/administration/data-residency
https://github.com/openai/whisper
https://www.anthropic.com/legal/aup
research/r01-baileys-core.md
research/r16-ai-drafting.md
context/wa-connector-spike.ts
vendor/baileys/lib/Types/Call.d.ts
