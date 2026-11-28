# Mr. Agent: Build Plan v3

Source: `AI-Sales-Assistant-Detailed.xmind` (sheets 01-16). v1 is in git history (commit `bf344cd`). v2 was the Chatwoot plan, and this file replaces it.

**v3 in one line:** our own app becomes the screen the agent works in. WhatsApp keeps running underneath, on the agent's own phone and number. Old chats come in when the agent uploads WhatsApp's "Export chat" file. Chatwoot is dropped.

**The honest catch:**
- No option gives us a full copy of the agent's WhatsApp, personal chats and groups included, while also staying inside WhatsApp's rules.
- The default option stays inside the rules. It means **group chats will not appear live in our app**. Exports can bring in read-only group history.
- The risky option, a WhatsApp Web session, **ships at launch as an opt-in mode** (decision 1, decided 2026-11-27). It shows groups and labels live, but it breaks WhatsApp's terms and can get the agent's number banned.
- All of this depends on Coexistence working on UAE numbers. Stage 0 tests that first.

Nothing new is built yet. This is a plan. Time estimates are our own guesses.

## 0. Current priority: backend first (decided 2026-11-28)

**Backend only. The screen stays plain and unstyled** (a bare list, thread and draft box, just enough to test). No design work until the engine is solid. Section 7 (Our own UI) is on hold except that bare test screen.

"Done" for the engine means two things, each measured by tests:
1. **It works reliably.** No missed, duplicated or out-of-order messages. Survives restarts and disconnects. A message reaches our system in under 5 seconds. Measured by a 7-day test on a spare number, plus restart and disconnect tests.
2. **It replies fluently.** Drafts read naturally in English and Gulf Arabic, in the agent's own voice, with no wrong prices or facts, within seconds. Measured by the test set of 200-500 scripted chats (Stage 3), scored on fluency, correct language, correct facts and speed.

Build order for the backend:
1. Connector safety fixes (control password, skip groups and personal chats by default).
2. Make the WhatsApp Web connection solid on a spare number: message store, media to S3, reconnect watchdog, re-link instead of quitting. This is the fastest way to a working loop while Meta approvals are pending.
3. Message pipeline: intake, privacy gate, database tables, per-chat queue, duplicate checks.
4. Brain, first version: drafts from chat history and the listings library, in the agent's style, with the test set from day one.
5. Chat-export import (style learning).
6. Official mode (Cloud API + Coexistence) once Meta approves, behind the same inbox adapter.

## 1. What we are building (unchanged)
A personal AI sales assistant on a sales agent's own WhatsApp number.
- It replies in seconds using the agent's library.
- It qualifies and tags leads, books viewings and remembers every contact.
- Decisions about money and commitments go back to the human.

Launch segment: real estate agents in Dubai.

## 2. What changed since v2, and why

| # | v2 | v3 | Why |
|---|---|---|---|
| 1 | Chatwoot's inbox, web screens and mobile app | **Our own UI** (web app first, phone app later) on our own database | You want "a layer above WhatsApp" with our own look. Chatwoot's main value was its screens. |
| 2 | Meta's one-time history sync (up to about 6 months, within 24 hours of signup) | **Chat-export upload is the main history source.** Meta's sync is kept as a bonus. | The sync is easy to miss and skips groups and older chats. Exports cover both. |
| 3 | Cloud API + Coexistence through Chatwoot | **Cloud API + Coexistence straight into our backend** | Same official channel, minus the middleman. "Coexistence" means the agent keeps using the WhatsApp Business app while our system is connected to the same number. |
| 4 | WhatsApp Web connector (Baileys) for research only | **Opt-in mode at launch** under strict conditions (section 4). Decision 1 answered yes. | Some agents use personal WhatsApp or rely on labels. It breaks WhatsApp's terms. |
| 5 | Evolution API as the fallback tool, "Apache-2.0" | Evolution has **extra licence conditions** (keep their logo, notify them of use). Newer versions reportedly need activation against their server. Prefer **WAHA** or our own Baileys code. | Found in this research round. |
| 6 | Labels came from Chatwoot | **Our own tags** | Meta's API cannot read or write WhatsApp Business labels. |
| 7 | Inbox and mobile app came "for free" | Building our own inbox and phone app adds several weeks (our guess: 6-10) | Our own screens are the price of our own look. |

## 3. Test results (2026-11-27)

| What | Result | Notes |
|---|---|---|
| Packages install | Pass | `pnpm install` worked. Install scripts for baileys, esbuild and protobufjs were skipped, and the connector still ran. |
| Connector code check (TypeScript) | Pass | `tsc --noEmit` found no errors. |
| Connector start, reach WhatsApp, show QR | Pass | The QR code printed. `/status` answers. `/send` refuses while no phone is linked. |
| Link a phone, receive/send, labels, reconnect | **Not tested** | Needs a phone to scan the QR. |
| Docker services (Postgres, Redis, S3) | Pass | Docker Desktop 4.100.1, engine 29.9.3. `scripts/check-services.mjs` passes: pgvector 0.8.7, pg_trgm, citext, `app_user` logs in and does not bypass row-level security, Redis read/write, S3 buckets and put/get. |
| S3 health check | Fixed | The check calls `localhost`, which inside the container means IPv6 `::1`, but SeaweedFS listens only on IPv4. Storage works; Docker just reports it "unhealthy". The check now uses `127.0.0.1`. |
| Docker images exist | Pass | `pgvector/pgvector:pg17`, `redis:7.4-alpine`, `chrislusf/seaweedfs:4.55` |
| Port 5432 free | Fixed | Another local Postgres already uses 5432, so ours now runs on 55432. |

**Connector problems (found by reading the code):**
1. The control API has no password and no origin check, so any web page open in the browser could make it send a message.
2. `data/events.jsonl` stores every message in plain text.

**Fixes:**
- Done: Postgres moved to port 55432; S3 health check uses `127.0.0.1`.
- Add a random token to the control API, and reject any request that carries an `Origin` header.
- Skip groups and personal chats by default.
- Allow-list the three install scripts.

**Also missing before the spike could become the WhatsApp Web mode:**
- No history sync, chat list or contacts.
- No message store, which Baileys needs to retry messages.
- No media download.
- No read receipts.
- No watchdog for a session that looks connected but has stopped receiving messages.
- Logging out quits the program instead of offering to re-link.
- Only one session, with auth files stored unencrypted.

Our guess: 6-10 developer-weeks, or much less with WAHA.

## 4. Channel strategy

**Primary: Meta Cloud API + Coexistence, shown only in our UI.** Meta sends events to our backend as "webhooks", automatic messages to our server:
- client messages
- echoes of what the agent typed on the phone
- history
- contact updates

We check Meta's signature on every webhook and ignore any that fail. The agent can reply from the phone or from our app, and both appear in one thread.

**What we accept.** Sources: Meta's Coexistence doc and vendor docs, unless noted.
- The agent must use the **WhatsApp Business app**, version 2.24.17 or later. Onboarding checks the app type and guides a switch.
- **No groups and no labels through the API.** Disappearing messages, view-once messages, live location and broadcast lists are switched off.
- Signup **unlinks the agent's other linked devices once**. WhatsApp for Windows is not supported, so messages typed there will not reach us.
- The agent's phone must come online regularly. After about 14 days offline the link stops. Our app warns the agent at 10 days.
- Messages sent from the phone app are free. From our app, a reply is free inside the **24-hour window**, which opens when the client writes (source: Meta's send-messages doc). Outside the window, only paid, pre-approved templates can be sent. A countdown chip shows on each chat.
- 20 messages per second per number.
- **UAE eligibility: UNVERIFIED.** No source lists the UAE as unsupported, and vendors claim global rollout in 2026. Stage 0 must prove it on a real UAE number.

Ban risk: low, as long as we follow Meta's policy and quality rules.

**Second mode, at launch (decision 1): opt-in WhatsApp Web "linked device".** Our software logs in the way WhatsApp Web does, using WAHA or our Baileys spike. It works with personal WhatsApp and the Business app. It gives live groups (read-only for the AI) and two-way label sync. Conditions:
1. Written acknowledgment of ban risk from the agent, shown again before linking.
2. Replies only, never cold outreach.
3. One stable UAE internet address (IP) per number.
4. Volume caps, plus human-like timing on every send.
5. Never the default; the agent picks it on purpose.
6. Never used to read or answer chats where the client switched on Advanced Chat Privacy, or that the agent marked as off-limits.
7. **One mode per number.** A number is either official (Coexistence) or WhatsApp Web, never both, so a ban or unlink in one cannot break the other.
8. **Kill switch.** We can switch Web mode off for one number or for everyone at once, and drop back to "view and draft only".
9. Kept apart from our official Meta app: its own service and servers, and no shared Meta credentials. This may lower the risk to our Tech Provider standing (UNVERIFIED).

Risk: high. It breaks WhatsApp's terms ("automated means", reverse engineering, auto-messaging). WhatsApp says it bans accounts using automated detection, and it is the agent's own number that gets banned. It might also put our Meta Tech Provider standing at risk (UNVERIFIED). Stage 0 asks a lawyer about this before any agent uses Web mode.

**History, either way:** chat-export uploads. Both channels plug into one "inbox adapter", a single boundary in our code, so the rest of the product never needs to know where a message came from.

## 5. Architecture v3

```
Agent's phone (WhatsApp Business app)          Agent's exported chats (.zip/.txt)
        │ Coexistence                                   │ share sheet / drag-drop
        ▼                                               ▼
Meta Cloud API ──signed webhooks──┐            Import service
WA Web session (opt-in mode) ─────┤ inbox      parse · clean · match · flag gaps · mask
  (WAHA/Baileys, separate servers)│ adapter            │
Email (portal leads) ─────────────┘                    │
        ▼                                               ▼
           Our Postgres (messages with a `source`, contacts, tags, drafts)
           + Redis + S3, AWS me-central-1 (UAE); tokens encrypted
        ▲            │                         │
        │            ▼                         ▼
   send API     Brain service (TypeScript)   Live gateway (WebSocket on Redis;
                privacy gate · queue ·        "catch up since X" on reconnect)
                drafts · library · voice ·              │
                lead scoring · booking ·                ▼
                action registry · evals       Our web app (Next.js, with login) · phone app (Expo, later)
```

Kept from v2:
- **Privacy gate first.** An "AI Off" or "Private" tag is checked before a message is stored, logged or queued. Chats marked "Advanced Chat Privacy" count as AI Off.
- **Human always wins.** When the agent replies from anywhere, the AI drops its draft for that chat.
- **Action registry.** Each action is defined once and reused by buttons, commands and mobile.

**Repo layout:** `apps/brain`, `apps/dashboard` (now the main web app), `apps/mobile` (new, Expo), `apps/import` (new), `apps/wa-connector` (Web mode), `packages/shared`, `packages/db`, `docs/`. `infra/chatwoot` is removed.

## 6. Chat-export import

**What an export is:** a ZIP containing a text file. It is not a backup, and WhatsApp cannot re-import it. Mobile can include recent media. The desktop/web export has no media.

**Limits:**
- **It is a snapshot, not a sync.** The agent uploads again to add more.
- No message IDs, reply links, read receipts, labels or time zone. Times are often to the minute only.
- Names are what the agent's phone showed. The client's number is usually missing (UNVERIFIED).
- Only recent media is included. View-once and disappearing messages are left out.
- Line formats vary with phone language and region (partly UNVERIFIED).
- **Advanced Chat Privacy** lets either person block exports **and AI use** of the chat. Such chats will not export, and the AI must leave them alone.

**Pipeline:**
1. **Upload.** Use the share sheet (once the phone app exists) or drag-and-drop in the web app. Accept `.zip` or `.txt` up to about 200 MB. Unzip in a sandbox with a size cap, so a crafted file cannot fill our disk.
2. **Clean.** Strip hidden characters. Convert Arabic digits **only in the date/time at the start of each line, never in the message text**. Detect the format. If the date order is ambiguous, show three sample lines and ask the agent.
3. **Parse.** Use `whatsapp-chat-parser` (MIT, v4.0.2) behind our cleaning step. Join multi-line messages. Tag system, deleted, edited and media lines.
4. **Match.** The agent picks the contact from our live chat list, pre-filled from the file name. The agent confirms who is "me" and who is the client. We never trust names alone. If the contact is Private or AI Off, stop here and store nothing.
5. **Preview and check for duplicates.**
   - The overlap with live messages is matched like this: same chat, same side, same cleaned text, within ±90 seconds. Times are converted using the agent's time zone (default Dubai, UTC+4, no daylight saving).
   - The live copy wins. Imported rows are marked `source=export, precision=minute`.
   - If messages are in the export but missing from the live record, **show them as a gap for the agent to accept**. Never drop them silently.
   - The agent sees "X new, Y duplicates, Z gaps" and confirms.
6. **Mask, then learn.**
   - Hide phone numbers, emails, Emirates ID, passport and IBAN before anything reaches the AI.
   - Learn style **only from the agent's own messages**, for **this agent** only. The client's messages are used as context, never as style.
   - Transcribe voice notes only if they were included and the agent opted in.
7. **Clean up.**
   - Delete the raw file once the agent confirms, and at most 72 hours after upload.
   - Keep a parse report without message text.
   - Write an audit-log entry. Allow re-upload and deletion per contact.

**Build the style-learning part first.** It does not need live data, so it runs in parallel while we wait on Meta (Stage 1b). Matching against live messages comes after Stage 1.

## 7. Our own UI

**Web (Next.js):**
- shadcn/ui chat components (MIT, June 2026). The code is copied into our repo, so we own it.
- TanStack Virtual for long threads. It only draws the messages on screen, so threads stay fast. Its MIT licence is still to be checked.
- Tailwind start/end classes plus `dir="auto"` on each bubble, so Arabic displays correctly.
- assistant-ui only for an "Ask Mr Agent" side panel.
- Login for agents, and every page shows only that agent's data.

**Phone (Expo, later):**
- FlashList v2 or gifted-chat for the message list.
- expo-sqlite + Drizzle as an offline copy on the phone.
- Expo push notifications.

**Avoid:**
- Chatwoot.
- Twenty CRM (AGPL licence).
- `@virtuoso.dev/message-list` (paid licence).
- Stream or Sendbird (they keep messages on their own servers).
- chatscope (little recent activity).

**Live updates:** our own WebSocket gateway on the Redis we already run. A WebSocket is a connection that stays open, so new messages appear instantly. When a device reconnects, it asks "what changed since X", so nothing is lost.

**Product cues:**
- The AI draft is a dashed "ghost" bubble above the message box. It has Send / Edit / Discard buttons and a "why" tip showing which library facts it used.
- Each message has a source badge: Imported, Live, Sent from phone, AI-drafted.
- The 24-hour chip shows on Cloud API chats only.
- Group history from exports is read-only, labelled "History only". In Web mode, groups are live but the AI never drafts in them.
- Our own tags replace WhatsApp labels in official mode. In Web mode, tags and WhatsApp labels sync both ways.
- Each chat shows its mode (Official or Web). Web-mode numbers show a health light: connected, reconnecting or unlinked.

## 8. Stages (one developer with AI coding tools; all numbers are our guesses, plus 2-4 weeks of buffer for Meta)

**Stage 0: Unblock and spikes (weeks 1-2)**
- Connector fixes. (Docker, the port move and the S3 health-check fix are done.)
- **Meta approvals start on day 1:** business verification, Tech Provider, app review, test number.
- Spike A: a real UAE number goes through Coexistence signup and sends webhooks into a small backend.
- Spike B: parse 20 real exports from UAE phones (iPhone and Android, English and Arabic). Keep the files in an encrypted folder outside git, and delete them when Stage 0 ends.
- Spike C: link a **spare** number through the connector and leave it running for 7 days. Count disconnects, missed messages and any warnings from WhatsApp.
- Lawyer question: can offering Web mode cost us Meta Tech Provider status, and what must our terms say about ban risk?
- *Go/no-go:* if Spike A fails on UAE numbers, Web mode becomes the main mode for beta, and everything else waits for a fresh decision. Do not start Stage 1 until this is settled.
- *Done when:* messages and phone echoes reach our backend in under 5 seconds, and the parser reads at least 95% of test messages correctly.

**Stage 1: Data core and web inbox v1 (weeks 3-7)**
- Database tables, signed webhook intake, duplicate checks, per-chat queue, privacy gate, login, encrypted tokens.
- WebSocket gateway.
- Chat list, thread, send box, source badges, 24-hour chip, tags.
- *Done when:* an agent can read and reply to live chats in our web app, and phone replies appear there within seconds.

**Stage 1b (in parallel, can start in week 2): Export import for style**
- Upload, clean, parse, mask, preview, raw-file deletion, audit log.
- A per-agent style guide built from the agent's own lines.

**Stage 2: Export matched to live chats (weeks 8-9)**
- Overlap check, gap flags, per-contact deletion.
- *Done when:* an export imports with no duplicates, gaps are shown rather than dropped, and the raw file is deleted after confirmation.

**Stage 2b: WhatsApp Web mode (weeks 10-12)**
- WAHA or our Baileys code behind the same inbox adapter, on its own servers.
- Many sessions at once, encrypted login files, one UAE IP per number.
- Chat list, contacts, media to S3, read receipts, live groups, two-way label sync.
- Watchdog for silent sessions, a re-link flow instead of quitting, health lights, caps, kill switch.
- Risk acknowledgment screen in onboarding.
- *Done when:* a test number runs 14 days with no missed messages, recovers on its own from restarts, and the kill switch works.

**Stage 3: Brain v1, suggest-only (weeks 13-16)**
- Library upload, using Docling (a tool that turns PDFs and documents into text).
- Search that combines meaning-based search (pgvector) with keyword search. Facts carry dates.
- Ghost-bubble drafts, lead extraction, Hot/Warm/Cold tags.
- A test set of 200-500 scripted chats, run with promptfoo (a tool that scores AI answers).
- Langfuse (a tool that records each AI step) for tracing.
- *Done when:* drafts pass the test set, appear within seconds and contain no wrong figures.

**Stage 4: Beta (weeks 17-19 setup, then run)**
- AWS me-central-1 hosting, backups, alerts.
- Onboarding: mode choice (Official or Web), app-type check, privacy picker, Embedded Signup or QR link, export upload, library upload, phone-offline warning.
- The web app installs on the phone as a home-screen app (a "PWA").
- Private beta with 10-15 agents. Web mode only for agents who signed the risk acknowledgment.
- *Done when:* 60-70% of drafts are sent with little editing, with no wrong figures, and no bans. Any ban in Web mode pauses Web mode for everyone until we know why.

**Stage 5: Automation (weeks 20-25)**
- Autopilot per contact or tag, human-like timing, handover.
- "Let me confirm" replies and promise tracking.
- Calendar booking, lead stages, Today view.
- Portal-lead email parsing, voice-note transcription, Stripe billing.

**Stage 6: Phone app and outbound (weeks 26-33)**
- Expo app: one-tap approval, push notifications, share-sheet import.
- Lead imports.
- **Outbound is locked until a UAE lawyer signs off.** It needs:
  - a recorded opt-in from each client, as Meta requires
  - checks against the Do Not Call registry
  - a 9am-6pm limit enforced in code
  - caps, and an automatic pause when number health drops
  - approved templates only

  Resolution 56 of 2024 may bar individuals from marketing on personal numbers (UNVERIFIED).

**Stage 7: Expansion**
- Team views, Instagram and Facebook, Saudi deployment.

## 9. Decisions for you
1. **Offer the WhatsApp Web mode?** **Decided 2026-11-27: yes, at launch**, as an opt-in mode under the section 4 conditions. Stage 0 still checks the Meta and legal risk before any agent uses it.
2. **Require the WhatsApp Business app?** Recommend: yes for official mode. Agents on personal WhatsApp can use only Web mode.
3. **Phone in beta: home-screen web app or native app?** Recommend: the home-screen web app, which saves about 6 weeks (our guess). Native app in Stage 6.
4. **Groups:** the AI never replies in groups. Official mode: history from exports only, read-only. Web mode: live, read-only for the AI.
5. **Upload by email address?** Recommend: no. The file would pass through mail servers.
6. **Pricing:** add WhatsApp template costs to the price model before setting the Team price. Recent UAE rates come from vendors only.
7. **Keep this narrow:** sales, viewings and listings only. Meta bans general-purpose AI assistants (from press reports; Meta's text not yet checked).

## 10. Compliance gates
- **UAE telemarketing (Resolutions 56 and 57 of 2024):**
  - 9am-6pm and the Do Not Call registry, enforced in code.
  - Whether the rules cover WhatsApp messages, and whether they bar marketing from personal numbers, is UNVERIFIED. A lawyer must answer this before Stage 6.
- **Real estate ads:** Trakheesi permit, BRN/ORN, no guaranteed-return claims.
- **UAE data protection law (PDPL), for exports:**
  - The agent is the "controller", the one responsible for the clients' data. We are the "processor" under a data processing agreement.
  - The agent confirms a lawful basis for each chat and chooses chats by allow-list.
  - Private chats, AI Off chats and Advanced Chat Privacy chats are never imported or used by the AI.
  - Masking, raw-file deletion and per-contact deletion are in place. Data is stored in the UAE.
  - The executive regulations are still not issued, per secondary sources.
- **Meta's AI rules:** each agent's data is used only for that agent. No pooled training.
- **Security:** signed webhooks, encrypted tokens, agent login, audit log.
- **WhatsApp Web mode:** it breaks WhatsApp's terms. Our terms must say so plainly, the agent signs the risk acknowledgment, and a lawyer reviews our liability and the Meta Tech Provider risk before beta.
- **Licences:** avoid AGPL. Check the Evolution and WAHA Plus terms before using either.
- **Before paid launch:** AI disclosure, privacy policy, terms, data processing agreement, and a UAE lawyer's review.

## 11. Open items to verify
- Coexistence on a real UAE number (Stage 0 go/no-go), and Meta's official list of unsupported countries.
- History length: 180 days vs "6 months".
- Real export formats from UAE phones, in English and Arabic.
- Whether the desktop export works in the UAE.
- The export size limit.
- Whether the API can detect Advanced Chat Privacy.
- Read receipts and typing indicators under Coexistence.
- UAE template prices.
- Meta review times.
- PDPL executive regulations, and whether consent is the only lawful basis that fits.
- Whether the telemarketing rules cover WhatsApp and personal numbers.
- Meta's own AI-provider terms text.
- The TanStack Virtual licence.
- WAHA Plus pricing.
- Gulf Arabic transcription quality.
- Portal email formats.

## 12. Next steps
1. Done 2026-11-27: Docker works and all local services pass their checks.
2. **You:** start Meta business verification (Meta Business Settings > Security Centre > Start verification).
3. **You:** collect 20 real exported chats from friendly agents, with their clients' permission (iPhone and Android, English and Arabic). Send them to us through an encrypted share, not by email.
4. **You:** answer decisions 2-7 (decision 1 is settled: Web mode at launch).
5. **You:** find a UAE lawyer for the Web-mode and Meta Tech Provider question (Stage 0).
6. Then we build Stage 0, starting with the connector fixes, the UAE Coexistence test and the 7-day Web-mode test on a spare number.

## Sources
Checked in this research round:
- https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
- https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_app_state_sync
- https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages
- https://www.infobip.com/docs/whatsapp/manage-integration/coexistence
- https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence
- https://chakrahq.com/article/whatsapp-coexistence-live-eu-uk-europe-whatsapp-business-for-api-live/ (vendor)
- https://faq.whatsapp.com/en/android/23756533
- https://faq.whatsapp.com/378279804439436
- https://faq.whatsapp.com/5957850900902049
- https://blog.whatsapp.com/introducing-advanced-chat-privacy
- https://eff.org/deeplinks/2025/09/what-whatsapps-advanced-chat-privacy-really-does
- https://www.whatsapp.com/legal/terms-of-service
- https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform
- https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
- https://waha.devlike.pro/docs/engines
- https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/
- https://github.com/evolution-foundation/evolution-api/releases
- https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md
- https://github.com/Pustur/whatsapp-chat-parser
- https://unpkg.com/whatsapp-chat-parser@4.0.2/README.md
- https://ui.shadcn.com/docs/changelog/2026-06-chat-components
- https://tanstack.com/virtual/latest/docs/chat
- https://shopify.github.io/flash-list/docs/v2-changes
- https://github.com/FaridSafi/react-native-gifted-chat
- https://docs.expo.dev/guides/local-first/
- https://supabase.com/docs/guides/realtime/migrate-from-postgres-changes
- https://tailwindcss.com/blog/tailwindcss-v3-3
- https://isitreallyfoss.com/projects/twenty
- https://www.npmjs.com/package/@virtuoso.dev/message-list

Secondary sources (law-firm summaries, not official text):
- https://cms.law/en/are/legal-updates/uae-legal-reforms-new-uae-data-protection-law
- https://resourcehub.bakermckenzie.com/en/resources/global-data-and-cyber-handbook/emea/uae/topics/legal-bases-for-processing-of-personal-data
- https://dataguidance.com/jurisdictions/united-arab-emirates-federal
- https://www.clydeco.com/en/insights/2024/07/uae-tightens-telemarketing-regulations-what-you-ne

Not yet checked:
- https://uaelegislation.gov.ae/en/legislations/1972/download (official PDPL text)
- https://www.whatsapp.com/legal/business-solution-terms
- https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers
- https://uaelegislation.gov.ae/en/legislations/2519/download (official text of a 2024 telemarketing resolution)
