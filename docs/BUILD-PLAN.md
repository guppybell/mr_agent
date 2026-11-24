# AI Sales Assistant: Whole-App Build Plan

Source: `AI-Sales-Assistant-Detailed.xmind` (sheets 01-16). This plan reorders and trims it. Nothing here is built yet except the WhatsApp Web connector spike and local Docker services.

## 1. What we are building

A personal AI sales assistant that runs on a sales agent's own WhatsApp number. It replies in seconds from the agent's library, qualifies and tags leads, books viewings, remembers every contact, and hands money and commitment decisions back to the human. Launch segment: real estate agents in Dubai. Desktop web app is the control center; the phone app is the daily companion.

## 2. Decisions to settle before Stage 1

| # | Decision | Recommendation |
|---|---|---|
| 1 | Default channel | WhatsApp Cloud API with Coexistence. Web connector is a fallback, kept out of the first beta. |
| 2 | Label-only Web session on a Coexistence number | Drop it, or keep it experimental behind a kill switch. It risks the official connection. |
| 3 | "API-only numbers" rule | Applies to agent numbers only. A brokerage marketing number may be API-only. |
| 4 | Conversation model | One Contact, one Conversation **per channel**, joined in the UI. 24-hour window and label sync belong to the channel thread. |
| 5 | Brokerage visibility | Decide who sees a client chat when two agents in a brokerage talk to the same person. Needed in the schema from Stage 0. |
| 6 | Email | Mind map marks it MVP but builds it in Stage 7. Move portal-lead email parsing earlier (it is the main real-estate lead source). Full email inbox stays later. |
| 7 | Mobile in beta | Beta needs at least a basic phone view to approve drafts. Plan a thin Expo app earlier than Stage 5. |
| 8 | AI disclosure | Never deny being an assistant. Human-like delays are fine, impersonation is not. Check the model provider's usage policy before Stage 3. |
| 9 | Hosting | Small UAE cloud setup (AWS me-central-1) from the start, not a home Mac Studio. |
| 10 | Team plan price | Team (299-399/seat) includes Pro but costs less than Pro (399-499). Clarify or fix. |

## 3. Architecture

- **Channels:** Cloud API adapter, Web connector adapter, later email, Instagram, Facebook. One adapter interface: receive, send, media, status, health, rules.
- **Backend (single source of truth):** event queue (Redis + BullMQ, per-chat ordering, retries, dead-letter), AI platform service, CRM data in Postgres with row-level security, search (Postgres full-text + pgvector), booking engine, object storage.
- **Realtime + API:** WebSockets, push notifications (including silent push for widgets), REST API, MCP server later.
- **Clients:** desktop web app (Next.js), mobile app (Expo), native widgets (WidgetKit, Jetpack Glance), desktop app later (Tauri or Electron).
- **Stack:** TypeScript monorepo. NestJS API (Fastify acceptable for the spike), BullMQ workers, Postgres 17 + pgvector, Redis, S3-compatible storage (SeaweedFS in dev), hosted LLM APIs, Langfuse, Grafana/Prometheus/Loki/Sentry.

**Repo layout:** `apps/web`, `apps/api`, `apps/workers`, `apps/wa-connector`, `apps/mobile`, `packages/shared` (types, action registry), `packages/db` (migrations), `infra/`, `docs/`.

**Rule that runs through everything:** one action registry. Every action (send file, book, tag, pause AI) is defined once with an ID, parameters and permission check, then reused by buttons, shortcuts, slash commands, the command bar, mobile and widgets.

## 4. Stages

Each stage ends in staging with tests and monitoring. Timeline is for 3 developers (about double for one).

### Stage 0: Foundation (weeks 1-3)
- Monorepo, Docker Compose (done), dev/staging/prod, CI/CD.
- Migrations with `account_id` and row-level security on every table. Core tables: Account, User, Team, Role, Contact, ChannelIdentity, ChannelConnection, Conversation, Message.
- Auth and roles, secrets, logging, Sentry, tracing.
- BullMQ with retries, dead-letter, per-conversation ordering.
- Brokerage visibility rules (decision 5).
- **Done when:** create account, log in, see an empty inbox in staging; every request is tenant-scoped.

### Stage 1: Channel layer (weeks 3-7)
- Adapter interface, normalized messages, dedupe by message ID, media to object storage, rate-limited send queue.
- Cloud API adapter: Embedded Signup v4+, webhooks (messages, echoes, statuses), history import, templates.
- Web connector service: QR pairing, session manager, encrypted credentials, reconnect and health, per-number proxy. (Spike exists.)
- **Privacy order:** the AI Off / Private picker runs **before** history import. Raw payloads never land in logs, retries or dead-letter queues for Private contacts.
- **Done when:** reliable two-way messaging on both, survives restarts, no duplicates, disconnect alert under 1 minute.

### Stage 2: Inbox core (weeks 6-10)
- Conversation, message and contact API; WebSocket realtime; web push.
- Three-panel web inbox, text and media, delivery ticks, auto-created contacts, basic search.
- Human-always-wins lock; internal admin panel (tenants, session health, reconnect).
- Basic phone view for approving drafts.
- **Done when:** an agent runs WhatsApp from the web inbox all day without AI.

### Stage 3: AI engine v1, suggest-only (weeks 9-14)
- AI platform service: routing, versioned prompts, context builder, safety filter, cost tracking.
- Library ingestion (PDF parsing, chunks, embeddings, hybrid search), privacy levels (Public / After qualification / Agent only), fact types with `as_of` and `valid_until`.
- Suggest-only drafts; extraction and Hot/Warm/Cold; AI Off / Private enforced at ingestion; AI action log.
- Chat import and agent-voice learning (redaction, situation tags, style guide, overlap check). This is what makes drafts get sent unedited.
- Evaluation harness in CI (200-500 scripted conversations), Langfuse.
- **Done when:** drafts pass the eval set and appear within seconds.

**Beta cut line:** Stages 0-3 plus the basic phone view. Beta goal from sheet 15: 60-70% of drafts sent with little edit, no wrong figures, no bans.

### Stage 4: Automation (weeks 14-18)
- Autopilot per contact/tag, timing engine (debounce, adaptive delay, typing indicator), 24-hour window state machine and takeover.
- "Let me confirm" protocol: confirmation requests, holding messages, promise tracking.
- Booking engine with Google/Microsoft calendar sync; lead state machine and scoring; Today screen data.
- Voice note transcription; minimal Stripe billing.
- **Done when:** the AI handles conversations end to end with correct handoffs and bookings.

### Stage 5: Mobile app (weeks 16-22, parallel)
- Expo: login, inbox, chat, approve drafts, push (FCM/APNs), local cache. No business logic in the app.
- **Done when:** a full workday is possible from the phone.

### Stage 6: Leads and outbound (weeks 20-26)
- Import pipeline: CSV/Excel, live Google Sheets, Lead Ads, portal emails, dedupe, consent.
- Outbound router (channel, caps, spacing, **hard UAE sending hours 9am-6pm**, health auto-pause, one-tap queue), AI openers.
- Tags, segments, rules engine; colleague and co-broker detection.
- Action registry surfaced as command bar, shortcuts, slash commands. Web info on unknown numbers (only after a legal check, see section 6).
- **Done when:** leads arrive, are tagged, and are opened safely within limits.

### Stage 7: Email and native extras (weeks 26-34)
- Email adapter (Microsoft Graph and IMAP first, Gmail later), unified timeline.
- Native widgets and shortcuts, translation, Arabic right-to-left, triage queue.

### Stage 8: Teams and scaling (weeks 34-40)
- Full roles, team views, lead assignment, usage metering and plan limits, audit logs.
- UAE region deployment, load tests, database standby, restore tests.
- Label sync, desktop app, sequences, bulk email.

### Stage 9: Expansion
Instagram and Facebook adapters, voice phases 2-4, MCP server, Saudi deployment.

## 5. Web UI plan

**Desktop sidebar (final):** Today, Inbox, People, Deals, Calendar, Library, Campaigns, Reports, AI Studio, Settings.

| Screen | First appears | Notes |
|---|---|---|
| Connect / Settings > Channels | Stage 1 | Live status, QR or pairing code, unlink, health, reconnect |
| Inbox (3 panels) | Stage 2 | List, chat, contact profile; message source badges; AI draft bar; 24-hour countdown |
| Debug log | Stage 1 | Raw event stream for connector reliability |
| Labels | Stage 1 | List, add/remove on chat (Web connector only) |
| Library | Stage 3 | Listings, files, price lists, FAQs, privacy levels |
| AI Studio | Stage 3 | Persona, style guide, rules, test chat, activity log |
| People | Stage 3 to 6 | Contacts Library, search, segments |
| Today | Stage 4 | Priorities, follow-ups, hot leads |
| Calendar, Deals | Stage 4 | Booking, pipeline |
| Campaigns, Reports | Stage 6 | Sources, imports, openers, results |

**Mobile tabs:** Today, Inbox, Assistant (centre), People, More.

**Cross-cutting UI rules:** color only for meaning (red urgent, amber warning, green done), light and dark, layout ready for right-to-left, 5-minute setup, AI starts in suggest-only, test chat before going live.

## 6. Compliance gates

- UAE telemarketing rules (9am-6pm, Do Not Call registry, fines up to AED 150k): block outside hours in code.
- Real estate ads: Trakheesi permit, BRN/ORN, no guaranteed-ROI claims.
- UAE and Saudi data protection: consent per channel, deletion, export, Private contacts never stored.
- Web lookups on phone numbers: needs legal review first; not needed for beta.
- AI disclosure and model provider policy.
- Privacy policy, terms, DPA, sub-processor list, UAE lawyer review before paid launch.

## 7. Testing

- Code tests in CI from Stage 0.
- AI evaluation set per industry template, run on every prompt or model change; every real failure added.
- Connector soak tests: restarts, duplicates, disconnects, hundreds of simulated sessions before scale.

## 8. Launch (sheet 15)

Phase 0 prep (test Coexistence with a UAE number, recruit 10-15 agents, collect consented real chats) → Phase 1 free private beta, suggest-only → Phase 2 autopilot, paid soft launch (founding price AED 149-199, 30-50 agents) → Phase 3 public Dubai launch.

## 9. Open items to verify

Coexistence in UAE and each GCC country; Coexistence webhook payloads; WhatsApp Web library label reliability; label limit; App Store and Play policies; model provider policy; Trakheesi/REGA rules; PDPL and Saudi localization; search and lookup providers; Gulf Arabic speech quality; portal lead email formats; Tauri vs Electron; Gmail verification vs Nylas/Unipile; SES region and consent; WhatsApp export formats; pricing inputs.

## 10. Next step

Settle the ten decisions in section 2, then start Stage 0.
