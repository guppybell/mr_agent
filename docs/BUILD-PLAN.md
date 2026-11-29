# Mr. Agent: Build Plan v4.3

**Launch channel: WhatsApp Web (linked device). Meta Cloud API added later. Plain black-and-white screens. Backend first.**

Written 2026-11-28; v4.1 (2026-11-29) applied the corrections and gap fixes from [PLAN-REVIEW.md](PLAN-REVIEW.md). That review was written from eight reviewer viewpoints and backed by 6 worker jobs that re-checked load-bearing facts against original sources. Strategic choices the review raised are listed as decisions in section 17. v4.2 (2026-11-29) records two owner decisions: Mr. Agent sends replies itself (D7), and agents choose Approve mode or Autopilot per chat (D8). v4.3 (2026-11-29) records that autopilot is allowed in groups from launch (D9), with stricter group rules (4.6). This file replaces plan v3; v1-v3 are in git history (`bf344cd`, `f965c2d`, `a903b38`). Every factual claim in this plan comes from one of 20 research notes in [`docs/research/`](research/). Cline workers (DeepSeek and GLM through the cline-worker kit) wrote those notes and checked them for sources. Each claim in the notes is marked **VERIFIED** (read in a named source) or **UNVERIFIED** (inference, memory, or a number nobody publishes). This plan keeps the same honesty: where we are guessing, it says so. Four worker fact-checkers then checked this plan against the notes. They confirmed 238 claims and raised about 70 issues, and the high and medium ones are fixed in this version. Their reports are in [`docs/research/reviews/`](research/reviews/).

Nothing in this plan is built yet, except the items listed in section 2.

---

## How to read this document

- **Sections 1-3** are the short version: what we are building, what is decided, and the big picture.
- **Section 4** is the heart: how the WhatsApp Web connection works and how we make it reliable and safe.
- **Sections 5-7** cover the Meta Cloud API, the agent's phone, and the plain screens.
- **Sections 8-11** cover the backend, the AI "brain", chat-export import, and security.
- **Sections 12-13** cover law and testing.
- **Section 14** is the build order, and how Cline workers do the building.
- **Sections 15-16** list every limitation and risk, and every strength.
- **Sections 17-18** are open questions and the next steps.
- **Appendix A** is a glossary of every technical term. **Appendix B** maps each section to its research note.

A few terms used everywhere (full glossary in Appendix A):
- **Linked device:** a second screen logged into the same WhatsApp account, the way WhatsApp Web on a laptop works. Mr. Agent is one of these.
- **Baileys:** the open-source library we use to act as a linked device. Version 7.0.0-rc14 is installed in this project.
- **Session:** one live linked-device login for one agent's number.
- **Inbox adapter:** one doorway in our code that turns every WhatsApp event, from any channel, into the same internal message shape.

---

## 1. What we are building (one page)

Mr. Agent is a personal AI sales assistant for Dubai real-estate agents. It sits invisibly on top of the agent's own WhatsApp number:

1. The agent links Mr. Agent to their WhatsApp once, by typing an 8-digit code on their phone (or scanning a QR code).
2. From then on, every message (one-to-one chats and the groups the agent chooses) should reach our system within seconds. A watchdog raises an alarm if a connected session goes quiet, because a known Baileys fault can stop delivery silently (section 4.12).
3. Our AI drafts a reply in the agent's own voice, using the agent's listings library and the chat so far.
4. **Two modes, chosen by the agent per chat (decided, D8):**
   - **Approve mode:** the agent sees the draft on our screen (laptop or phone) and taps **Approve**, **Edit** or **Discard**.
   - **Autopilot:** the AI sends the reply on its own, at a human pace. Anything about money, discounts, payments, contracts or commitments, or anything the AI cannot back with a fact, is not decided by the AI. It sends a holding reply ("let me check and get back to you shortly") and alerts the agent.
5. **Mr. Agent sends the reply itself** from the agent's own number (decided, D7). The client sees a normal WhatsApp message from the agent.
6. WhatsApp keeps working on the agent's phone exactly as before. Messages the agent types on the phone also appear in Mr. Agent.

**Why WhatsApp Web, not the official Meta API, at launch:** groups. Dubai agents live in property-sharing groups of hundreds of people. Meta's official API cannot read or post in the agent's existing groups. Its Groups API only creates new invite-only groups of at most 8 people, and it is not available at all for numbers that keep the WhatsApp Business app (VERIFIED, r02, r09). That it cannot read existing groups is inferred from the API offering only business-created groups (re-checked in the review). A linked device sees everything the agent's WhatsApp sees, groups included (VERIFIED, r02).

**The price of that choice:** WhatsApp's terms forbid unofficial clients and automated messaging (VERIFIED, r08, r18). WhatsApp's own help centre says an account may be temporarily or permanently banned if it is linked to an unofficial WhatsApp app or website (VERIFIED, r07). No setting removes this risk; good practice only lowers it. The risk falls first on the agent's own number. The agent's signed acknowledgement does not make this allowed; it only proves the agent was told. This plan treats ban prevention as a core feature (section 4.13), not an afterthought.

**Who it is for at launch:** individual agents and small brokerages in Dubai, English and Gulf Arabic.

**The agent chooses how much is automated (D8).** Approve mode keeps a human check on every message. Autopilot removes it for routine replies, which raises three risks, each with its own guard:
- **Bans:** WhatsApp's terms forbid automated messaging, and spam reports get numbers banned (r08). Autopilot is therefore paced like a person, limited to replies, held to the number's normal volume, and paused when WhatsApp's warning signals appear (4.13).
- **A wrong answer reaching a client unchecked:** "facts or silence" and the money rules (9) apply before anything is sent, and anything uncertain goes to the agent.
- **AI disclosure:** when the AI talks to clients directly, Anthropic's usage policy requires telling them they are chatting with an AI (r16). Autopilot therefore discloses itself (9).

That this satisfies UAE law is our reading, not confirmed; it is a lawyer question (UNVERIFIED, r18).

---

## 2. Where we are today

| Item | State | Evidence |
|---|---|---|
| Local services: Postgres 17 + pgvector, Redis, S3 storage (SeaweedFS) in Docker | **Working.** All checks pass. | `pnpm services:check`, 2026-11-27 |
| Postgres port moved to 55432, S3 health check fixed | **Done**, committed | commit `b5cefd2` |
| WhatsApp Web prototype (`apps/wa-connector`) | **Prototype.** Reaches WhatsApp and shows a QR code. Linking a phone is not tested yet. | r19 |
| Prototype security | **Unsafe.** Its control panel has no password, so a web page could make it send messages. It also logs message text in plain files. Do not link a real number to it. | r19 |
| Research for this plan | **Done.** 20 notes, 49 worker runs including backups and repairs, $1.04 of model cost (from the cline-worker kit's own usage log, 2026-11-28), plus 4 worker fact-check reviews of this plan | `docs/research/`, `docs/research/reviews/` |
| Plan review | **Done.** Eight reviewer viewpoints; 6 worker jobs re-checked the plan's key facts against original sources (Baileys source and issues, WhatsApp and Meta docs, WAHA, AWS, Postgres, legal sources); Claude facts checked against Anthropic's reference | [PLAN-REVIEW.md](PLAN-REVIEW.md), `docs/research/verify/` |
| Everything else in this plan | **Not built** | |

The prototype covers about 5 of the roughly 22 capabilities a production connector needs. A production connector for 100-300 agents is about 10-14 developer-weeks of work for one person, which is larger than plan v3 assumed (our guess, UNVERIFIED, r19). It is a proof that linking works, not a starting point.

---

## 3. Decisions

### 3.1 Decided by you

| # | Decision | Date |
|---|---|---|
| D1 | Launch on WhatsApp Web (linked device) only, because only it reaches groups | 2026-11-28 |
| D2 | Meta Cloud API comes later, as a second channel behind the same inbox adapter | 2026-11-28 |
| D3 | Backend first. Screens are plain black-and-white for now; design comes later | 2026-11-28 |
| D4 | Product name is **Mr. Agent** | 2026-11-28 |
| D5 | Cline workers do research and building; Claude plans, writes contracts and tests, and verifies | 2026-11-28 |
| D6 | Agents upload WhatsApp "Export chat" files to bring in older history | 2026-11-27 |
| D7 | **Mr. Agent sends replies itself, from launch. Sending is automated; there is no "send from your phone" step.** The review's proposal to keep the beta read-only (send from the phone) was rejected. | 2026-11-29 |
| D8 | **Two reply modes; the agent chooses, per chat and as a default.** **Approve mode:** the AI drafts, the agent taps Approve once, and Mr. Agent sends. **Autopilot:** the AI replies on its own. Both modes keep the same protections: no commitments on money or contracts (those get a "let me confirm" reply and go to the agent), no figure the AI can't back with a fact, the number's sending limits, and AI disclosure (4.10, 9). | 2026-11-29 |
| D9 | **Autopilot is allowed in groups from launch.** Each group is switched on separately, and group autopilot follows the stricter group rules in 4.6. The plan had recommended waiting until after the beta; that was not taken. | 2026-11-29 |

### 3.2 Recommended (this plan assumes them unless you say otherwise)

| # | Recommendation | Why | Source |
|---|---|---|---|
| R1 | **New agents start in Approve mode for their first two weeks,** then switch to Autopilot per chat when ready. Mr. Agent suggests switching for a chat once at least 90% of its drafts have been sent unedited over a meaningful number of replies (D8 lets the agent switch at any time) | Builds the style guide and the agent's trust first; catches bad drafts before they reach clients | r08, r16, review |
| R2 | **Reply-only**: we only send in chats where the client wrote in the last 30 days. Cold outreach is refused in code. | Cold messages are the main ban trigger | r08 |
| R3 | **Baileys in our own TypeScript service** as the engine, with a seam so we can switch to WAHA (GOWS engine) or whatsmeow | Typed, in-process, no extra network hop; fallback exists | r05, r06 |
| R4 | **Linking by 8-digit pairing code** by default, QR as fallback | Easier on a phone | r01, r06 |
| R5 | **Groups on, but per-group opt-in.** The agent ticks which groups Mr. Agent watches. Autopilot in a group is a second, separate switch (D9), off until the agent turns it on, and follows the group rules in 4.6 | Groups are the reason for Web mode; a group message is seen by many people at once, so it is the riskiest place for an unchecked reply; group members never agreed to our product (legal) | r02, r18 |
| R6 | **Postgres is the system of record** for messages, with a per-chat sequence number. Redis is only for speed. | Never lose, duplicate or reorder a message | r03, r11 |
| R7 | **Fastify 5 + Socket.IO 4** for the API and live updates | Fast, simple, reconnection built in | r17 |
| R8 | **Claude Sonnet 5.5 for drafts**, Haiku 5.5 for quick classification, Opus 5.5 for hard Arabic drafts | Speed, Arabic quality, cost | r16 |
| R9 | **Phone app = installable web app (PWA) at launch**; native Expo app later | No app-store wait; iOS push works from iOS 16.4 | r14 |
| R10 | **Everything hosted in AWS UAE (me-central-1)** | Stored data stays in the country; lower latency. AI drafting stays in the UAE only through Bedrock's in-region mode (9, Q15) | r13, r18, review v5 |
| R11 | **One send channel per number.** A number is in Web mode or official mode, never both sending | Coexistence unlinks our device; double-send risk | r10 |
| R12 | **Private-by-default history quarantine**: history from linking is held, unprocessed, until the agent marks private chats | WhatsApp sends history the moment we link | r04, r18 |

### 3.3 Open (yours to decide; section 17 has the full list)

- Send limits per number: within the agent's own normal sending pattern, under a hard ceiling. Our default ceiling of 25 per hour and 200 per day is our own caution; WAHA does not publish those numbers.
- How much history to keep (we propose 12 months for one-to-one chats, 3 months for groups).
- Whether to mark messages as read automatically (we propose: only when the agent opens the chat or replies).
- Who in a brokerage can see which chats.
- Pricing, measured against the cost model in section 8.6.

---

## 4. The WhatsApp Web connection (the heart of the product)

### 4.1 How it works, in plain words

**Main point:** Mr. Agent logs into the agent's WhatsApp the same way WhatsApp Web does on a laptop, keeps that login open on our servers 24 hours a day, and copies every message into our database.

**Everyday comparison:** a trusted assistant with a duplicate key to the agent's office mailbox. The assistant can read every letter as it arrives, file it, and post replies the agent has signed. The agent still has their own key and can use the mailbox as normal. The building manager (WhatsApp) does not officially allow duplicate keys, and can change the locks.

**What really happens:**
- WhatsApp supports up to **4 linked devices** per account besides the phone (VERIFIED, r07). Each linked device has its own encryption keys, and every message is encrypted separately for each device, so our session receives its own copy (VERIFIED, r07).
- Baileys speaks the WhatsApp Web protocol over a WebSocket, with no browser (VERIFIED, r01). It hands us events: new messages, delivery and read receipts, group changes, contact changes, label changes, history batches and connection changes (VERIFIED, r01: 30+ event types).
- To send, we call one function, `sendMessage`, with the chat and the content. The message goes out from the agent's number and appears on all the agent's devices (VERIFIED, r01).
- Baileys stores nothing itself. We must store the login keys, the messages and the group details (VERIFIED, r01, r03).

**Where the comparison breaks:** a duplicate key is passive. Our session is an active login that WhatsApp can detect, throttle or ban. It also needs the agent's phone to come online at least every 14 days (VERIFIED, r07).

### 4.2 Linking an agent (onboarding)

Step by step, as the agent experiences it:

1. **Before linking, we explain three things on screen** (r07):
   - a new linked device will appear in their WhatsApp under Settings > Linked devices. It is named **"Desktop"**, not "Mr. Agent": Baileys' source shows that only the exact name "Desktop" registers as a desktop device, which receives the larger history, while a custom name registers as a Chrome browser (VERIFIED in Baileys rc14 source, review F1). We show a picture of how it looks;
   - it uses one of their 4 device slots. We cannot read the slot list ourselves, so the agent counts by hand, and if they already have 4 devices they log one out first. We believe WhatsApp Web and the desktop apps use these slots (UNVERIFIED, r07);
   - the risk: WhatsApp calls this an unofficial client and can restrict or ban numbers that use one. The official channel (section 5) is the safe path, but it cannot see groups. The agent ticks an informed-consent box (r08).
   - Before linking, the agent completes their WhatsApp profile (photo, name, about), as part of the warm-up (r08).
   - We ask the agent to check Linked devices for any device they don't recognise and log it out. A fake "Baileys" package has been caught linking an attacker's own device to victims' accounts (VERIFIED, review F7). We repeat this prompt monthly.
2. **The agent enters their number.** We strip spaces, `+` and dashes. Baileys needs digits with the country code, such as `9715XXXXXXXX` (VERIFIED, r01).
3. **We show an 8-digit pairing code.** The agent opens WhatsApp > Linked devices > Link a device > "Link with phone number instead" and types the code (VERIFIED, r01). A QR code is the fallback for agents at a laptop. We request the code only after the socket's first `connection.update` (it may not be ready before that), and only once per linking attempt, never again on each reconnect (VERIFIED, r01; r19).
4. **WhatsApp asks the agent to confirm** (notification, fingerprint or PIN), then forces one reconnect. This is normal: Baileys reports code 515, "restart required", and we reconnect immediately and reset nothing (VERIFIED, r01, r03).
   - **If WhatsApp refuses the link:** some WhatsApp Business-app accounts currently fail to link for reasons on WhatsApp's side; it also affects other libraries (issue #2935, VERIFIED, review F6). We show a calm "WhatsApp didn't accept the link; try again later or use the QR code", log the case, and never retry in a tight loop.
5. **History arrives in batches** over the next minutes. It goes into a **quarantine** area, encrypted and not shown to the AI (section 4.5).
6. **Live messages also go to quarantine until the privacy picker is finished.** Messages start arriving the moment the phone is linked, and the privacy gate cannot yet know which chats are private. Until the picker is done, every incoming message is held in quarantine and no drafts are made. Only chat names and contact names (no message text) are pulled out at once, so the picker can show them (review P6).
7. **The privacy picker:** the agent sees their chat list (searchable, most recent first) and marks chats as **Private** (never stored, AI never sees them) or **AI Off** (stored for the inbox, AI never drafts). They also tick which **groups** Mr. Agent should watch. Then quarantine is released: private chats are deleted from quarantine, and everything else is filed in time order. The agent can change a chat to Private at any time later; that deletes what we already stored for it.
7. **Warm-up week** (section 4.13): for the first 7 days Mr. Agent drafts but sends nothing automatically, and the agent keeps chatting normally.

**Design details:**
- **Device name:** every agent's linked device uses `Browsers.macOS('Desktop')`. Only the exact name "Desktop" registers as a desktop device, which receives more history; a custom name such as "Mr. Agent" registers as a Chrome browser and gets less (VERIFIED in Baileys rc14 source, review F1). Support recognises our device as the "Desktop" entry linked on the onboarding date. Exactly how the phone displays it is a Stage 0 test.
- **Two WhatsApp inactivity rules** (both VERIFIED, r07): (a) the agent's **phone** must open WhatsApp at least once every 14 days, or linked devices get disconnected; (b) a **linked device** that is inactive for 30 days is disconnected. What WhatsApp counts as "inactive" is UNVERIFIED. We hope staying connected keeps us inside rule (b), but that is also UNVERIFIED.
- **Reminders:** we cannot see when the phone opens WhatsApp. So the day-10 and day-13 reminders count from the last time we saw the phone act. Signs of that are a message sent from the agent's side that is **not** in our own outbox (message ids cannot tell phone and Mr. Agent apart, so we compare against the ids we sent; VERIFIED, review F4), or the agent's own presence where visible. They are a backup only. The real signal is the disconnect itself (code 401, section 4.11), which triggers an immediate "Reconnect WhatsApp" alert.
- **Re-check quarterly:** device limits and the 14- and 30-day rules are WhatsApp product decisions that can change; we re-read the help-centre pages every quarter (r07).

### 4.3 The connector service: how sessions run on our servers

**Main point:** each agent's WhatsApp login runs inside a small, supervised worker on our servers. A lock guarantees that exactly one worker owns each login at any moment.

**Everyday comparison:** a switchboard room. Each agent's line has one operator chair. A sign-in sheet at the door (the lock) means only one operator can sit in a chair. If an operator faints, the supervisor notices and puts a new operator in that chair.

**What really happens:**
- **Session host processes.** A Node.js process hosts one or more sessions. For beta we run **one session per process**, which is the simplest crash isolation: a bug in one agent's session cannot take down another (r01, r19). Once we have measured real memory use, we may pack about 10-20 sessions per process (r13). Memory per session is not published anywhere. The only figure is a planning guess of 50-150 MB per session (UNVERIFIED, r06). We measure it in Stage 0 by logging memory per session for 24 hours.
- **Supervisor.** A separate small service keeps the list of sessions, starts and stops hosts, and exposes health. Session hosts have **no public port**. They only talk to Postgres, Redis, S3 and WhatsApp (r19), and this is **enforced with an outbound allow-list**: a session host's network rules let it reach only WhatsApp's servers and our own services. A compromised library therefore cannot send the stored logins anywhere else (review P10).
- **Session hosts send, too.** Each host claims the outbox rows (8.2) for the sessions it holds and is the only place a message is actually sent.
- **Single-owner lock.** Before opening a session, the host takes a Redis lease: key `wa:lock:<session_id>`, set only if absent, expiring after 60 seconds, renewed every 10-30 seconds. If a renewal fails, the host closes the socket. Two hosts holding one session makes WhatsApp kick one off with code 440 ("connection replaced") (VERIFIED, r03, r13). Seeing two owners in the log is treated as a severe bug.
- **Clean replacement.** Before reconnecting, the old socket is closed with `sock.end()` and its listeners removed. The prototype forgets this, which leaks memory on every reconnect (VERIFIED, r03).
- **Daily recycle.** Each socket is rebuilt once a day at a quiet hour, keeping the same login. This bounds the known per-socket memory leak in Baileys rc14 (issue #2806, VERIFIED, r03) and the in-memory caches that grow on long-lived sockets (r03, r19). Recycle times are spread randomly across the night, so sessions never all reconnect at once.
- **Deploys hand sessions over one at a time.** A new version of the session host takes over sessions one by one (release the lease, the new host takes it), never all at once. A mass reconnect is both a reliability risk and an unusual pattern for WhatsApp to see.
- **Expect a routine reconnect about every 50 minutes on rc14.** Baileys does not acknowledge one kind of server message, so WhatsApp ends the stream roughly every 50 minutes (issues #2858 and #2899, VERIFIED, review F2). This is harmless if handled as a normal reconnect (4.11); we watch upstream for the fix.
- **Version pinning and a trusted source.** We pin Baileys to an exact version and the WhatsApp Web version it ships with. We do not fetch the latest WhatsApp version on every connect, because newer versions can break the bundled message formats (VERIFIED, r01, r03).
  - **The npm name `baileys` is published by an individual account,** not the WhiskeySockets organisation. Version rc14 carries a signed provenance record (VERIFIED, review F7). We check that the record points to the WhiskeySockets/Baileys repository, or build from the tagged GitHub source ourselves.
  - The lockfile's integrity hashes are enforced, the diff of every upgrade is read, and nothing auto-updates.
  - Upgrades are deliberate and re-run the 24-hour soak test (section 13).
  - Baileys' bundled helper `whatsapp-rust-bridge` is WebAssembly, not a native binary, so it runs on any server that runs Node 20+, ARM included (VERIFIED, review F13).

**Socket settings we use** (all option names VERIFIED in Baileys' type files, r01, r03):

| Setting | Value | Why |
|---|---|---|
| `auth` | Our encrypted Postgres store (4.4) | The file store is not for production |
| `getMessage` | Looks up the original message in Postgres | Without it, WhatsApp's resend system fails and clients see "this message can take a while" |
| `msgRetryCounterCache` | Redis | Retry counts survive restarts |
| `maxMsgRetryCount` | 5 | Stops retry storms |
| `retryRequestDelayMs` | 250 | Documented default |
| `cachedGroupMetadata` | Redis cache, 5-minute expiry, refreshed on group events | Avoids re-fetching the member list on every group send, which the Baileys docs name as a cause of rate limiting and bans. Cost: up to 5 minutes stale, so a just-removed member may still receive a message and a just-added one may miss the first (UNVERIFIED, r02) |
| `userDevicesCache` | Redis | Fewer device-list lookups per group send |
| `markOnlineOnConnect` | `false`, plus an `unavailable` presence sent periodically | Showing "online" stops the agent's phone getting notifications; presence expires after about 10 seconds (VERIFIED, r01) |
| `syncFullHistory` | `true` at first link only (4.5); also Baileys' default (VERIFIED in rc14 source) | Asks the phone for full history: groups and voice learning need it, and it only comes once |
| `shouldSyncHistoryMessage` | Override to **accept** full-history chunks (and decide which other chunk types to keep) | Required: by default Baileys **skips** full-history chunks even when `syncFullHistory` is `true` (VERIFIED, r04, and in rc14 source) |
| `shouldIgnoreJid` | Status broadcast and newsletters only. **Never** used for the agent's Private chats | Ignored chats are never decrypted and can never be recovered; the Private filter runs in our own code before any insert (r04) |
| `emitOwnEvents` | `true` | Our own sends are stored through the same path |
| `enableAutoSessionRecreation` | `true` | Repairs broken encryption sessions automatically |
| `keepAliveIntervalMs` / `connectTimeoutMs` / `defaultQueryTimeoutMs` | 30,000 / 20,000 / 60,000 | Documented defaults, set explicitly |
| `browser` | `Browsers.macOS('Desktop')` | Only the exact name `'Desktop'` registers as a desktop device, which gets the larger history; a custom name such as "Mr. Agent" registers as Chrome (VERIFIED in rc14 source, review F1). The cost is that the agent sees "Desktop", not "Mr. Agent", in Linked devices |
| `agent` and `fetchAgent` | This session's own proxy (4.14); refuse to connect if the proxy cannot be built | Stable address per number; a silent direct connection would leak the datacenter address (r13) |
| `version` | Pinned | Avoid surprise breakage |

**Event handling.** All storage writes go through `sock.ev.process(...)`, which delivers every event from one "tick" together. A history batch and its chat updates then land in one database transaction (VERIFIED, r01, r03).

**Two readiness states.** "Connected" (socket open) is not "caught up". WhatsApp replays missed messages first, then sets `receivedPendingNotifications`. We only raise "new message" alerts and drafts after catch-up. Anything before that is treated as backfill (VERIFIED, r03).

### 4.4 Storing the WhatsApp login (auth state) safely

**Main point:** the stored login is the most sensitive thing we hold. Anyone with it can read and send as the agent, so it is encrypted, locked to one tenant, and never logged.

**What it contains:** account credentials plus a store of encryption keys: pre-keys, sessions with each contact, group sender keys, app-state keys, and three key types that Baileys 7 needs, named exactly `lid-mapping`, `device-list` and `tctoken` (VERIFIED, r01, r12). A store missing those three breaks group decryption (VERIFIED, r02). Keys change on almost every message. A dropped key write makes later messages undecryptable after a restart (VERIFIED, r01, r12). The credentials row also grows as history is processed, because it records processed history batches (VERIFIED, r12).

**Design** (r12):
1. **Our own key store** implementing Baileys' `SignalKeyStore` interface (`get`, `set`, `clear`), backed by two Postgres tables: `wa_auth_creds` (one row per session) and `wa_signal_keys` (session, key type, key id, encrypted value). `set` must finish writing before it returns. Serialisation uses Baileys' `BufferJSON` helpers; plain JSON corrupts binary keys (VERIFIED, r01, r12).
2. **Speed layer:** wrapped with Baileys' `makeCacheableSignalKeyStore`, with an in-process memory cache per session only, never shared between processes.
3. **Encryption, as two locks:** every value is locked with its own agent's key (AES-256-GCM), and that agent key is itself locked by one master key held in AWS KMS in the UAE region. The agent's id is bound to each ciphertext, so rows cannot be swapped between agents. A separate KMS key per agent would add a per-key monthly charge for every agent (VERIFIED, r12); the saving is not yet measured. Rotating the KMS master key does **not** re-encrypt old rows or fix a leaked agent key. For that, we re-encrypt with a new agent key, tracked by a `dek_version` column (VERIFIED, r12).
4. **Row-level security** on both tables, filtered by the session's tenant. The app's database role cannot bypass it (VERIFIED, r12, r17; already set up in `infra/postgres/init.sql`).
5. **Never log it:** a logger filter strips auth objects. CloudTrail alerts on unusual KMS decrypt volume.
6. **Backups:** restoring an old backup restores stale keys and can break a session. After any restore we flush caches and, if errors persist, ask the agent to re-link (r12).
7. **Logged out = delete:** when the agent logs us out (code 401), the old login's keys are **deleted immediately**; only an audit record (session id, time, reason) is kept. Nothing is archived, because a dead login has no use and is still a risk. A re-link always creates a fresh device identity (r07).
8. **Who can decrypt:** session hosts may ask KMS to unlock agent keys only with the agent's id bound as KMS "encryption context", and every unlock is logged in CloudTrail. An alert fires if a host unlocks keys for sessions it does not hold a lease on (review P10).

### 4.5 History: what arrives when we link, and what we keep

**What WhatsApp sends.** When a new linked device connects, the phone pushes history in typed chunks: initial bootstrap, recent, full, on-demand, push names and so on. Each arrives as a `messaging-history.set` event with chats, contacts, messages, progress and a "latest" flag (VERIFIED, r04). Desktop identities with `syncFullHistory: true` receive "significantly more" history (VERIFIED, r01). How many months or messages is **not published** (UNVERIFIED, r04, r19). We measure it on a spare number in Stage 0.

**Important facts:**
- **History is one-shot.** It cannot be requested again wholesale after linking. Only app-state (labels, archive and so on) can be re-synced (VERIFIED, r04).
- **Older messages can be pulled later**, 50 per request, with `fetchMessageHistory`, starting from the oldest message we hold (VERIFIED, r04).
- **Media is never included** in history. Each photo or voice note must be downloaded separately, and old media may already be deleted from WhatsApp's servers (VERIFIED, r04).
- **History comes newest-first** and must be re-sorted before we number the messages (VERIFIED, r11).

**Our policy:**
1. **First link: full history on.** This is our one chance to get group history and the agent's writing style. It needs **two** settings: `syncFullHistory: true` asks the phone for full history, and an overridden `shouldSyncHistoryMessage` makes Baileys actually keep the full-history chunks. By default Baileys skips them, so `true` alone would change nothing (VERIFIED, r04). The research notes disagree here: r04 and r12 prefer leaving full history off to keep storage and login-row size small, while r07 and r19 prefer it on. We choose on, because groups and voice learning depend on it, and we control size on our side (next points). Stage 0 measures what it really costs.
2. **Quarantine first.** History batches, and live messages that arrive before the privacy picker is finished (4.2, step 6), are written **encrypted to S3**, with only a small index in Postgres. They are not written as database rows, because a full history can run to gigabytes (review P6). Nothing in quarantine reaches the inbox or the AI until the agent finishes the picker. If the agent does not finish within 72 hours, an S3 lifecycle rule deletes the quarantine and only messages after that point are kept.
3. **Retention window** (proposed; your decision): keep one-to-one history for 12 months and group history for 3 months; drop older rows at release.
4. **Media from history is not downloaded upfront.** It is downloaded when the agent opens the chat, or when the AI needs it, which avoids gigabytes of downloads per agent.
5. **History is backfill, never work.** History rows are filed by their WhatsApp time, get no processing number, and never trigger drafts or alerts (8.2).
6. **History also gives each number's normal sending pattern** (messages per hour and per day the agent sent from the phone). The send limits in 4.13 use it.
7. **Track sync health.** `messaging-history.status` reports progress. A pause longer than 120 seconds (Baileys' own constant) shows "history still loading" on the health screen (VERIFIED, r04).
8. **Exports fill the gaps** (section 10).

### 4.6 Groups

Groups are the reason we launch on WhatsApp Web, so they get first-class treatment (r02).

**What we can do through Baileys** (all VERIFIED, r02):
- **List every group** the agent is in with one call, `groupFetchAllParticipating()`. The result includes name, description, owner, settings (admins-only posting, admins-only editing, join approval), size, participants with admin roles, disappearing-message timer, invite code, and parent community.
- **Follow changes** with four events: groups added, group settings changed, participants added/removed/promoted/demoted, and join requests.
- **Read every group message with its sender.** In a group, the chat id is the group and the sender is a separate `participant` field. In Baileys 7 the participant is usually a **LID**, an anonymous WhatsApp id, with the phone-number form in `participantAlt` when known.
- **Send, reply (quote), and mention** members.
- **Admin actions** (only when the agent is an admin): add or remove people, change the name or description, admins-only mode, invite links, approve join requests.
- **Communities:** a community is a parent group with sub-groups. Its sub-groups are normal groups for messages.

**Design:**
1. **Tables** `groups` and `group_members`, keyed by the group id and the member's LID, with the phone form stored when known (schema in 8.3).
2. **Bootstrap once, then follow events:** after catch-up, call `groupFetchAllParticipating()` once and store everything, then update from events. Never call it in a loop. A **daily reconciliation** repeats the call and compares, because there is no reliable event for "the agent was removed from a group" (UNVERIFIED, r02).
3. **Group cache:** the `cachedGroupMetadata` setting points to a Redis cache with 5-minute expiry, refreshed on every group event, on new groups and after the bootstrap call. Without it, every group send re-fetches the member list, which the Baileys docs name as a cause of rate limits and bans (VERIFIED, r01, r02, r03). The cost is up to 5 minutes of staleness (UNVERIFIED, r02).
4. **Per-group opt-in:** the agent ticks which groups Mr. Agent watches. Unticked groups are mirrored for the inbox only if the agent wants, and the AI never reads them.
5. **AI in groups:** the AI **drafts only when the agent is mentioned or a message clearly asks the agent something**. Each group starts in Approve mode. **Autopilot is allowed in groups from launch (D9)**, switched on per group, under stricter rules than one-to-one chats, because a group reply is seen by many people at once:
   - **Only answers, never starts:** autopilot replies only to a message that mentions the agent or asks them something directly, always as a quoted reply to that message. It never posts first, never mentions everyone, and never answers a general post nobody addressed to the agent.
   - **No private details in public:** it never repeats anything from the agent's one-to-one chats, another group, or a client's personal details. Prices and availability come only from the agent's listing facts.
   - **Tighter limits:** at most one autopilot reply per group every 30 minutes and 5 per group per day (our caution, UNVERIFIED); anything beyond that waits for the agent's approval.
   - **Disclosure on every group reply:** members come and go, so every autopilot message in a group carries the AI line, not only the first one.
   - **No AI-to-AI loops:** autopilot never answers a message that carries another assistant's AI line, or a sender it has already answered twice in the last hour. Two agents using Mr. Agent in the same group could otherwise keep replying to each other.
   - **Large groups need a second confirmation:** switching autopilot on in a group of more than 100 members asks the agent to confirm, showing the member count.
   - **Switch-off signals:** if a member complains about a bot or asks it to stop, or an admin deletes the agent's message, autopilot turns off in that group and tells the agent.
6. **Announcement-only groups:** if only admins can post and the agent is not an admin, the screen shows the group as read-only (VERIFIED field `announce`, r02).
7. **Group send pacing:** at most one send per group every 3-5 seconds, and a cap on AI-assisted group replies per hour (numbers UNVERIFIED; WhatsApp publishes none, r02). All group sending pauses when WhatsApp's restriction signals appear (the reach-out time-lock or message capping, section 4.13) (r02).
8. **Invite codes are secrets:** stored encrypted and never logged (VERIFIED field `inviteCode`, r02).
9. **Group media is downloaded only when opened.** Dubai listing groups carry a lot of photos and video. Downloading all of it would multiply storage and bandwidth costs, and any per-gigabyte proxy charges (review W5). One-to-one media is still downloaded at once (4.8).

**Group limitations:**
- Group members' phone numbers may never be known. The anonymous LID can only be turned into a phone number if WhatsApp has already shown us the pair (VERIFIED, r02). Member names come from whatever each member set as their own name, so they may be blank or odd (VERIFIED, r02). Identity handling is in 4.7.
- After the agent re-links, **group messages may fail to decrypt** in Baileys rc14, because the group encryption keys ("sender keys") cannot be recovered. This is open issue #2884 with no fix yet (VERIFIED, r03). A related rc13/rc14 fault (issue #2901) can break group decryption after ordinary sends too (VERIFIED, r03). Rules: avoid re-linking, keep sessions alive, and **never loop retries on a group decryption failure**, because there is no known repair path (r03). We also watch the upstream fix and test each Baileys upgrade on a group-heavy spare number.
- Group size and group rate limits are not published (UNVERIFIED, r02).
- Group members never agreed to Mr. Agent processing their messages. This is a legal question for the UAE lawyer (section 12; r18).

### 4.7 Contacts and identity: phone numbers vs LIDs

**Main point:** the same person can appear under two different ids, so we store one "person" with both ids attached. That way a contact's history is never split in two.

- A **PN id** is built from the phone number (`9715...@s.whatsapp.net`). A **LID** is an anonymous id WhatsApp uses to hide numbers, mostly in groups (`...@lid`) (VERIFIED, r01).
- New encryption sessions in Baileys 7 use LIDs by default. Phone number to LID can be looked up through WhatsApp. LID to phone number only works for pairs we have already seen, and often fails for people we have not (VERIFIED, r01, r02).
- Message keys carry both forms when known (`remoteJidAlt`, `participantAlt`) (VERIFIED, r01).
- **Design:** a `persons` table with LID, phone id, username and display name, plus an identity table filled from every message key, `contacts.upsert`, history mappings and `lid-mapping.update`. That last event is "not always emitted yet", so it cannot be the only source (VERIFIED, r01). We never compare ids as plain text or split them at `@`; we use Baileys' helpers (VERIFIED, r01).

### 4.8 Media: photos, voice notes, documents

- **Live media in one-to-one chats:** downloaded as soon as it arrives with `downloadMediaMessage`, streamed into S3, and stored as a pointer. If WhatsApp has already deleted the file, Baileys asks the agent's phone to re-upload it, via the `reuploadRequest` setting (VERIFIED, r01). **Group media** is downloaded only when opened (4.6).
- **View-once media is never stored**, and media in chats with disappearing messages expires on the chat's timer (4.16).
- **History media:** downloaded on demand only (4.5). History never includes media, and WhatsApp deletes old media, so some old photos or voice notes cannot be recovered even with a re-upload request (VERIFIED, r04).
- **Sending media:** from S3 as a stream, so large files never sit fully in memory (VERIFIED, r01).
- **Thumbnails:** need `sharp` (images) and `ffmpeg` (video) on the server (VERIFIED, r01).
- **Storage keys:** content-addressed (by the file's fingerprint), so a crash between the S3 upload and the database commit leaves at most an orphan file. A nightly job cleans orphans (r11).

### 4.9 Labels and chat organisation

- **Labels exist only on the WhatsApp Business app** (VERIFIED, r04). Agents on personal WhatsApp have none. We show our own tags for everyone, and sync them both ways with WhatsApp labels only once we have seen a label event from that account. **The phone wins:** our label copy is a cache that changes made on the phone overwrite (r04, r06).
- **Calls:** `addChatLabel` and `removeChatLabel`, and the events `labels.edit` and `labels.association`. We never hand-build label changes through `chatModify`. Label colours are limited to 20 fixed slots (VERIFIED, r04).
- **Archive, mark read, clear, delete** go through `chatModify`. A malformed call **can log the agent out of all devices** (VERIFIED, r01, r04). So these four actions are wrapped in a validator that requires the chat's real, current last message from our store; it refuses to run with an empty or stale one. Pin and mute are safe to call; our screen shows them only after WhatsApp confirms them with a `chats.update` event (r04).
- **App-state sync errors (labels, archive, pin, mute):** Baileys retries a failing collection only twice, then gives up, and that state goes stale **silently** (VERIFIED, r04). So we must build our own recovery: retry the failing collection with `resyncAppState([collection], false)`, treat "missing key" errors as wait-and-retry, and alert when a collection stays unsynced after Baileys' two attempts (r04).

### 4.10 Sending: the full path of one reply

There are two ways a reply starts (D8), and both end in the same send path below.

**Approve mode:** the agent taps **Approve** (or edits, then approves). That starts step 1.

**Autopilot:** no tap. When the AI has a draft for a chat set to autopilot, the brain runs an **autopilot gate** (9) before anything is queued.
- **Passes**, when all of these hold: routine content; every figure backed by a fact ("facts or silence"); nothing about money, discounts, payments, contracts or commitments; the client hasn't asked for the agent personally; the chat is one-to-one, or a group with autopilot switched on that also passes the group rules (4.6); language and tone checks pass. The reply is queued exactly as if the agent had approved it, marked "sent by autopilot".
- **Fails:** nothing is sent automatically. If the client is waiting on something the AI must not decide, autopilot sends a short holding reply ("let me check and get back to you shortly"), records a promise, and alerts the agent with the draft ready to approve. Holding replies are capped at one per chat per hour, so a client never gets a string of them.
- **Human pace:** autopilot replies wait a random 1-4 minutes before going out, never instantly (our heuristic, UNVERIFIED). Outside 08:00-22:00 Dubai time they wait for the morning, unless the agent turns on night replies.
- **Human wins:** if the agent writes in a chat themselves (in Mr. Agent or on the phone), autopilot pauses in that chat for 2 hours (the agent can change this), so the AI never talks over the agent.
- **Everything autopilot sends is listed** in an activity log. The agent can delete any autopilot message for everyone within WhatsApp's delete window, and switch a chat back to Approve mode in one tap.
- **AI disclosure:** autopilot's first reply in each conversation, and any reply when a client asks whether they are talking to a bot, includes an agent-approved line such as "(Sent by my AI assistant)" (9, r16).

**The send path (both modes):**

1. The reply is submitted: the agent's Approve tap, or the autopilot gate passing. Our app (or the brain, for autopilot) sends `POST /v1/chats/:id/messages` with an idempotency key, so a double tap or a retried autopilot decision never sends twice (r17).
2. The API writes the message as `queued` plus an outbox row in **one transaction** (r11, r17). It runs the send guard once, only to give the agent instant feedback ("can't send: over today's limit").
3. **The session host that holds this number claims the outbox row** and re-runs the send guard at the moment of sending. Its check is the one that counts, because a restriction may have started since the agent tapped Send. Checks: the session is healthy; the number is not restricted (4.13); the chat had an inbound message in the last 30 days (reply-only; for a group, someone in it wrote in the last 30 days); we are within the number's limits (4.13); it is not a group with admins-only posting; the kill switch is off.
   - **Human wins:** if the agent sends a message in the same chat from the phone while ours is still waiting, ours is cancelled and the agent is told.
   - While pacing delays a send, the screen shows "sending in 40 s" with a cancel button.
4. **Human-like cadence:** mark the client's last message read; wait; then send. If the agent has switched on "show typing" (off by default; r01 advises typing presence only with the agent's opt-in), show "typing…" for about 1-3 seconds per 100 characters (minimum 2, maximum 20 seconds) first. That formula is our own heuristic (UNVERIFIED); WAHA's community guidance only says to show typing before sending (r08). Presence expires after about 10 seconds, so long typing is refreshed (VERIFIED, r01).
5. The session host calls `sendMessage`, stores the WhatsApp message id, and updates the row to `sent`.
6. Receipts update the state: sent, delivered, read, played. States only ever move forward, so a late receipt cannot downgrade "read" to "delivered" (r17).
7. Our own copy also arrives back as an event (`emitOwnEvents`, r01). The idempotent insert recognises it by its key (section 8.2) and does not create a duplicate (r03). We keep the ids of everything we send: own-side messages with other ids were sent from the phone or another device (review F4).
8. **Failures:** we keep our own attempt counter and do not rely only on Baileys' retry counter, because of open bug #2802 (VERIFIED, r03). After 3 failed attempts the message is marked `failed`, and the agent sees "not sent, tap to retry".

**Read receipts:** we never mark everything as read. We only mark read when the agent opens the chat in Mr. Agent or replies (VERIFIED: read receipts are per message, r01; the policy is ours). We only ever use Baileys' `readMessages`. It already respects the agent's own privacy setting: if the agent has read receipts off, it sends a private "read-self" receipt, so the client sees no blue ticks (VERIFIED in rc14 source, review F5). We never call the lower-level receipt function directly.

### 4.11 Disconnects: what we do for each code

Baileys does not reconnect by itself (VERIFIED, r01). Every disconnect code gets its own rule (codes VERIFIED in Baileys rc14, r01, r03):

| Code | Name | What it means | What we do |
|---|---|---|---|
| 515 | restartRequired | Normal right after linking | Reconnect immediately, no delay, reset nothing |
| 428 | connectionClosed | Server or network closed it | Reconnect with backoff |
| 408 | connectionLost / timedOut | Dropped or slow (two causes share one number) | Reconnect with backoff |
| 503 | unavailableService | WhatsApp servers busy | Reconnect with longer backoff |
| 440 | connectionReplaced | Another copy of this login connected | Check the Redis lease from 4.3 first; reconnect slowly; alert, as it is probably our bug |
| 401 | loggedOut | The agent removed the device, or WhatsApp revoked it | **Stop.** Mark the session `needs_relink`, delete the login's keys (4.4), push "Reconnect WhatsApp" to the agent, pause drafts. Never exit the process. |
| 403 | forbidden | Account banned or blocked | **Stop.** Mark the session `restricted`, alert us, show the ban guide (4.13) |
| 500 | badSession | Usually **not** a broken login: Baileys reports routine stream errors as 500, including one that recurs about every 50 minutes (issues #2899, #2858, VERIFIED, review F2) | Reconnect with backoff, like 428. **Never** wipe the login on a 500. A wipe forces a re-link, and re-links can break group decryption (#2884). Treat the session as broken only if decryption failures persist after reconnecting, and then alert a human rather than auto-wiping. |
| 411 | multideviceMismatch | Device pairing mismatch | Retry twice with backoff; if it persists, alert a human, who decides whether to ask the agent to re-link. Never auto-wipe the login (re-links can break group decryption, #2884) |

**Backoff:** exponential with full jitter (random spread). Starts at 1 second, doubles, caps at 60 seconds, then 5 minutes after 5 straight failures. The failure counter resets only after the connection has stayed up for 60 seconds, so a flapping session cannot reset itself (r03; numbers are our design, UNVERIFIED).

### 4.12 Watchdogs and health

**The silent session problem:** a session can show "connected" and answer queries while receiving no messages at all. The phone still gets them. This is open issue #2908 (VERIFIED, r03). Related open issues: stuck in "connecting" forever (#2913), and deaf after a dropped download during sync (#2917) (VERIFIED, r03).

**Watchdogs:**
1. **Inbound silence:** track the last inbound event per session. If the session is connected and caught up, but has been silent longer than its normal pattern (3 times its usual daytime gap, minimum 15 minutes), run an active check, then rebuild the socket while keeping the login. If it is still silent after 30 minutes, mark it "suspected deaf" and alert us (r03, r20).
2. **Stuck connecting:** "connecting" for more than 2 minutes means rebuild.
3. **Stuck history sync:** a pause longer than 120 seconds shows on the health screen (r04).
4. **Lease loss:** if a lease renewal fails, close immediately (4.3).
5. **Health signals per session:** state, last inbound time, last outbound time, reconnect count, current egress IP, restriction state, history progress. Shown on the agent's health screen and in our ops dashboard.
6. **Who gets told:** one agent's problem (disconnect, needs re-link, silent session) goes to **that agent** as a push notification and to our morning work list. A person on our side is woken only for **system-wide** problems (section 13, alert routing).

### 4.13 Not getting the agent's number banned

**Honest framing:** using Baileys at all breaks WhatsApp's terms, which forbid unofficial clients, reverse engineering, automated or bulk messaging, and disguising location through proxies (VERIFIED, r08). Nothing here makes it compliant. It only lowers the chance of a restriction. WhatsApp's rules for when it bans are secret. The numbers below are either WAHA's published community guidance (marked "WAHA") or our own caution (marked "ours"). None of them come from WhatsApp. A source check found that three numbers the earlier draft credited to WAHA (25 per hour, 200 per day, a 1-2 week warm-up) are **not** on WAHA's page; they are now marked as ours (review F3).

**The main rule: don't change how the number behaves.** History sync shows how many messages this number normally sends per hour and per day from the phone (4.5). Mr. Agent keeps the number inside that normal pattern, under the hard ceilings below. An agent who usually sends 40 messages a day should not suddenly send 150 through us (review W2; the reasoning is ours, UNVERIFIED).

**What WhatsApp itself tells us.** Three separate things:
- **The time-lock field** we read from Baileys: `reachoutTimeLock` on the connection state. While it is active, WhatsApp blocks outgoing messages for a period (VERIFIED, r01).
- **The capping event** from Baileys: `message-capping.update`. It reports a quota on messages to new chats, with statuses NONE, FIRST_WARNING, SECOND_WARNING and CAPPED (VERIFIED, r01).
- **Error codes on failed sends**, as reported by WAHA's documentation: 463 for the time-lock and 475 for capping (VERIFIED as WAHA's reporting, r08). Baileys' own types also name `463` (account restriction) and `479` (stale device session); we treat both as incidents, not routine log lines (r03, r19).

The session can still look "working" while these are active (VERIFIED, r08), so we poll them. **While time-locked, even replies to existing chats have been reported failing with 463** (issue #2698, VERIFIED, r08). So "reply-only" is not fully safe during a time-lock.

**Mr. Agent anti-ban policy** (proposed, for your approval):

| Rule | Value | Source |
|---|---|---|
| Who we can message | Only chats where the client wrote in the last 30 days. Cold outreach refused in code. Autopilot only ever replies to a client's new message; it never starts or revives a conversation | r08, WAHA |
| Autopilot pacing | A random 1-4 minute wait before each autopilot reply; at most one autopilot reply per client message burst; holding replies at most one per chat per hour; no autopilot at night unless the agent turns it on | **ours** (UNVERIFIED) |
| Autopilot and WhatsApp's warning signals | On any time-lock, capping warning, error 463/475, or a ban or restriction anywhere in our fleet, autopilot switches to Approve mode for the affected numbers at once (for a fleet-wide surge, for all numbers) | **ours** |
| Informed consent | Web mode is opt-in and clearly labelled; the agent ticks that linking can get their number banned and that the official channel is the safe path | r08 |
| Send volume through Mr. Agent | Within the number's own normal pattern (above); hard ceiling 25 per hour and 200 per day | **ours** (not WAHA's; review F3) |
| Per contact | At most 4 messages per hour to a contact who has replied | WAHA (VERIFIED, review F3) |
| Quiet gap after a burst | After a burst ("package") of sends, stop for an hour | WAHA (VERIFIED, review F3) |
| Gap between messages to the same person | 30-60 seconds, random | WAHA (VERIFIED, review F3) |
| Gap between any two sends | At least 20 seconds | r08 |
| Typing indicator before each send | Only if the agent opts in; 1-3 seconds per 100 characters, min 2, max 20 (our heuristic, UNVERIFIED) | r01, r08 |
| Sending hours for AI-assisted sends | 08:00-22:00 Dubai time; later approvals wait for morning unless the agent overrides | r08 (our choice) |
| Broadcasts and identical blasts | Never through Web mode | r08 |
| Status / Stories | Never through Web mode (permanent bans reported, issue #2309) | r08 |
| Warm-up for a newly linked number | Complete profile (photo, name, about) before linking; week 1: no sends through Mr. Agent while the session settles (the agent replies from the phone as usual); week 2: max 20 per day; then normal | **ours** (WAHA gives no warm-up length; review F3) |
| Spam reports | Being reported as spam 5-10 times can get a number banned, so nothing we send may read like marketing | WAHA (VERIFIED, review F3) |
| On FIRST_WARNING or error 463 | Freeze new-contact sends and halve volume (r08's suggestion, UNVERIFIED as sufficient: 463 can hit existing chats too) | r08 |
| On SECOND_WARNING or error 475, or the agent sees an in-app warning that the account may be restricted | Stop all sends from Mr. Agent until the state clears; switch the number to draft-only for 7 days | r08 (the in-app warning: issue #2658, a past report closed without a fix) |
| On restriction | **Never** restart, log out or re-link to "fix" it; that adds suspicious device events | r08 |
| Linked devices | Exactly one Mr. Agent session per number, never re-linked on a schedule | r07, r08 |
| IP address | One stable UAE address per number (4.14) | r08, r13 |
| Kill switch | Per number and global; two levels: "Approve mode only" (stops autopilot) and "view and draft only" (stops all sending) | r08 |
| Marketing language | Never advertise "auto-reply on your WhatsApp" or "WhatsApp automation". Describe Mr. Agent as an assistant that helps the agent reply, with the agent in control of how much it does alone | r08 |

**Ban playbook** (ready before beta): detect it (code 403, or a logout plus a ban notice); stop everything for that number; give the agent a step-by-step guide to WhatsApp's in-app "Request a review"; record what happened. Once the official channel exists, offer to move the number to it (section 5). Appeals often fail (UNVERIFIED, r08).

### 4.14 Network addresses (proxies) and hosting placement

- **Main point:** each agent's number always connects from the same UAE internet address, like a person who always uses the same home Wi-Fi.
- Baileys takes a proxy through two settings: `agent` for the connection and `fetchAgent` for media (VERIFIED, r13). We use `https-proxy-agent`, which supports WebSockets (VERIFIED, r13).
- **Plan:**
  1. A `session_egress` table: one row per session with proxy type, host, port, a credentials reference stored in AWS Secrets Manager, country, and assigned date.
  2. **Start with dedicated static UAE datacenter IPs, one per number.** Move a number to a residential or mobile proxy only if it shows connection symptoms (instant logouts, repeated QR requests) within 7 days (r13).
  3. **Check the exit IP at every connect** through an IP-echo call, and alert if it changes without a deliberate re-pin.
  4. **Fail closed:** if a session has a proxy record but the proxy cannot be built, refuse to connect. A silent direct connection would leak the datacenter address (r13).
  5. **Never rotate an IP mid-session.** When WhatsApp sees a session move to a new network, it can demand a new QR code or put the session in a failed state that needs re-linking (VERIFIED, r13).
  6. **Never share one proxy IP between two numbers.**
- **Honest limits:** no source proves that WhatsApp scores datacenter IPs worse, or that residential proxies reduce bans (UNVERIFIED, r13). Proxies also sit against WhatsApp's no-proxying clause (VERIFIED, r08). A shared proxy provider sees our traffic metadata (r13).

### 4.15 Engine fallback: if Baileys breaks

Baileys 7.0.0-rc14 is a not-yet-final version (a "release candidate"). Version 8 is already documented upstream as the next migration, with a class-based design, whatsmeow integration and **a new auth system** (VERIFIED, r01, r06). Upgrading will therefore force changes to our login store, so the store and the engine must stay swappable. WhatsApp can also break Baileys overnight.

- **Engine seam:** our session host talks to an `Engine` interface, never to Baileys directly. The interface covers connect, send text, send media, group metadata, labels, the message, history and connection events, and the restriction state (r06). Baileys is the first implementation.
- **Fallback 1: WAHA with the GOWS engine** (Go, no browser). Apache-2.0 licence; all former paid features have been free since version 2026.6.1. It has full group support, but label events only on some engines (VERIFIED, r05; re-checked, review F12). Caveats: its responses and webhook payloads differ a lot between engines, so our parser must be tested per engine; it is maintained mainly by two people and has about 475 open issues; and its browser engines use far more memory (VERIFIED, r05, review F12). We stand up a WAHA sidecar in staging during Stage 4 and run two spare numbers through it, so the fallback is proven before we need it.
- **Fallback 2: whatsmeow** (Go; the engine behind the mautrix bridges, MPL-2.0 licence) as a small Go sidecar (r06).
- **Not used:** whatsapp-web.js (one Chrome browser per session; communities not supported); Evolution API (extra licence conditions, and it collects telemetry; whether that is on by default is not shown in its README) (VERIFIED, r06, review F12).
- **Per-agent engine column** (`wa_engine = 'baileys'`) from day one, so switching needs no data migration (r06).

### 4.16 Deletions, edits, disappearing messages and view-once

**Main point:** what a client or the agent removes in WhatsApp is removed in Mr. Agent too (review P8).

- **Delete for everyone:** when a client or the agent deletes a message for everyone, WhatsApp sends a "revoke". We delete our copy of the text and media, and any draft built on it.
- **Edits:** when a message is edited, we replace the stored text and keep a marker that it was edited. A draft based on the old text is marked out of date.
- **Disappearing messages:** in a chat with a disappearing-message timer (24 hours, 7 days or 90 days, VERIFIED, r01), our copy expires on the same timer.
- **View-once media:** never stored.
- **Why:** this keeps the promise the client was given in WhatsApp itself. It also matches the data-minimisation questions the lawyer will ask (section 12).

---

## 5. The Meta Cloud API (channel two, after launch)

### 5.1 What it is and what it gives

The Cloud API is Meta's official, hosted WhatsApp API. We send with a web request and receive messages as signed webhooks (automatic messages from Meta to our server). It has no unofficial-client ban risk (VERIFIED, r09). An agent's existing number joins through **Embedded Signup with Coexistence**: the WhatsApp Business app keeps working on the phone while our system is connected to the same number (VERIFIED, r09).

**Gains:** official status, reliable webhooks, delivery receipts, templates for messaging outside the 24-hour window, and up to 20 messages per second (a vendor-stated ceiling for coexistence numbers, not a guarantee; review F11). It removes the **unofficial-client** ban risk because Meta runs the connection, but not spam enforcement: complaints, missing opt-in and template misuse can still get a number restricted (VERIFIED, r09).

**Cost** (VERIFIED, r09):
- Messages from clients are free.
- The first 1,000 delivered service messages per number per month are free; after that, each delivered message is billed at the rate in Meta's downloadable rate cards.
- Messages the agent sends from the phone app stay free.
- Billing can be in AED (available since 1 April 2026), and the currency is fixed when the account is created.
- Meta changed pricing again on 1 October 2026: there are now 5 message categories, including a token-priced "Meta Business Agent" category, plus volume tiers for some categories (VERIFIED, review F11). Re-read the rate card before setting prices.

**Who can use it** (VERIFIED, r09, r10):
- Only numbers on the **WhatsApp Business app**: never personal WhatsApp, and never a number already on the API. It is app first, API second.
- Vendor-observed extra gates (not Meta's own text): the Business app account must be active for at least 7 days (30 recommended), with no marketing messages enabled, and not connected to Business Suite or Business AI. A linked Instagram account or Facebook Page can block onboarding.
- No blue badge (Official Business Account) on coexistence numbers ("Meta Verified for Business" instead), no Calling API, and the display name is not automatically reviewed (VERIFIED, review F11).

**The 24-hour window** (VERIFIED, r09): the window opens when the client writes or calls, and resets to 24 hours each time. Outside it, the API can only send approved templates. A client message that arrived just before onboarding opens no window. Messages the agent sends from the app neither use nor extend the window.

**Opt-in duty** (VERIFIED, r09): explicit opt-in for every contact we message; anything that mentions an offer uses approved Utility templates.

**Losses on the agent's phone when they switch** (VERIFIED, r09, r10):
- **Groups are not supported and not synced.** Group work stays on the phone only.
- Disappearing messages and view-once are turned off for one-to-one chats; live location is off; broadcast lists become read-only.
- Labels, quick replies, catalog and stories stay in the app but are invisible to the API.
- **All linked devices are unlinked**, including Mr. Agent's Web session.
- History sync covers about the last 6 months of one-to-one chats (approximate; no exact cap is published), runs once, and must happen within 24 hours. If the agent does not tap **Confirm** to share history, one webhook arrives with error `2593109`, and history is lost unless they fully re-onboard.
- WhatsApp for Windows and WearOS can never be re-linked, and messages from "unsupported" companion devices never reach our webhooks. We must assume our Baileys device counts as unsupported until tested.
- The Business app must be opened at least once every 13 days (vendor-observed Coexistence rule), and **never uninstalled**, because uninstalling disconnects the account. The separate 14-day linked-device rule (4.2) also applies.
- Media in official mode: media ids expire after 7 days and download links after 5 minutes, so we download immediately. Size caps: images 5 MB, video and audio 16 MB, documents 100 MB (VERIFIED, r09).

**Requirements:** Business app (not personal WhatsApp) version 2.24.17 or later; Meta business verification; becoming a Meta **Tech Provider**; App Review with two demo videos and advanced access to two permissions (VERIFIED, r09). Embedded Signup v2/v3 were deprecated on 15 October 2026, so we target v4 or v5 (VERIFIED, r09). **Coexistence availability in the UAE is unverified**: no Meta page lists supported countries (r09, r10).

### 5.2 How it plugs in "seamlessly"

**Main point:** the rest of Mr. Agent never knows which channel a message came through. One adapter turns both into the same shape.

- **Inbox adapter interface:** `normalizeInbound(event)`, `normalizeEcho(event)`, `send(channel, draft)` and `capabilities()`. Capabilities include groups yes/no, labels, templates, typing indicator and the 24-hour window. The screens hide or show features from capabilities (r09, r10).
- **One message table** with a `source` field (`baileys`, `cloud_api`, `echo`, `export`) and a unique `(tenant, wa_message_id)`. The same message arriving through two channels is stored once (r10).
- **Phone-sent messages** arrive as Baileys events in Web mode, and as `smb_message_echoes` webhooks in official mode (VERIFIED, r09).
- **Contacts:** in official mode Meta may hide phone numbers behind business-scoped user ids (BSUIDs), so contacts must be keyable by those as well (VERIFIED, r09).
- **Account health webhooks:** we subscribe to `account_update` and show banners for its events: primary phone inactive (~14 days), companion inactive (~30 days), disconnected, partner removed, offboarded, reconnected, number changed, re-registered. We also subscribe to the "unsupported message" field (code `131060`); that code also fires on a brand-new lead's very first message, which is expected and not an error. After onboarding we check that the number reports `is_on_biz_app: true` and platform `CLOUD_API` (VERIFIED, r09, r10).

### 5.3 Moving an agent from Web mode to official mode

A planned switch, with a way back, run by a state machine (r10): `web_linked → unlink_pending → coexist_onboarded → api_active`, plus an optional `observer_relinked` state for a later read-only pilot.

1. Show a "before you switch" checklist:
   - groups will no longer be in Mr. Agent;
   - broadcast lists go read-only and disappearing messages go off;
   - keep the Business app installed and updated;
   - tap **Confirm** when asked to share history.
2. The agent runs Embedded Signup inside Mr. Agent. They type the Business app number, receive a code from Facebook's official business account, then tap Connect, Connect to the Business Platform, and Confirm. They skip phone registration (VERIFIED, r09, r10).
3. Meta unlinks our Web session. The socket closes; the exact close code is a guess (401 or 403) until test T1 confirms it, so any close during this step is expected and raises no alarm (r10).
4. Within 24 hours we call `POST /<PHONE_NUMBER_ID>/smb_app_data` twice: first with `sync_type: "smb_app_state_sync"` (contacts), then with `sync_type: "history"`. Each can run **once only**, and we keep each `request_id` for support. Webhooks are answered with "OK" instantly and processed from a queue, because a slow answer loses data for good (VERIFIED, r09).
5. Merge by message id with what we already hold from Web mode.
6. The send channel switches to the Cloud API. The first reply to a client who wrote just before onboarding must be a template (5.1).

**The way back** (VERIFIED, r09, r10): Meta's "deregister" API cannot be used on coexistence numbers, so the agent disconnects on the phone (Settings > Account > Business Platform > Disconnect). We see `account_update` `PARTNER_REMOVED`, set the send channel back to Web mode, and re-link with a **fresh** login, never reusing credentials from a logged-out session.

**Running both at once on one number** (Web session plus Cloud API): technically possible after re-linking. But Meta designs only for "supported" companions, and messages sent from unsupported companions do not reach webhooks (VERIFIED, r10). Whether this harms our Tech Provider status is UNVERIFIED. **Rule: never both sending.** Gates from r10:
- **Any live dual mode:** tests T1-T6 must pass, plus sign-off from a lawyer **and** a Meta partner manager.
- **Any agent's production number:** tests T1-T8 must pass first.
- **UAE availability:** test T9, using one Etisalat and one du spare number and recording any error codes.

### 5.4 When to build it

The Meta paperwork starts **now**, in parallel: business verification, the Tech Provider app and app review take days to weeks (r09). The engineering is Stage 6 (section 14), after the Web-mode beta. Groups-heavy agents may stay on Web mode for good.

---

## 6. How it works on the agent's phone

**Main point:** WhatsApp stays on the phone and keeps working. Mr. Agent adds a second app icon (our web app installed on the home screen) for approving drafts.

What the agent experiences:
- **Client messages still arrive in WhatsApp** as usual, with WhatsApp's own notification, because we keep the session "offline" (`markOnlineOnConnect: false`) (VERIFIED, r01, r14).
- **Mr. Agent sends its own push notification:** "Ahmed: new draft ready", plus the first ~60 characters. Tapping it opens the chat with the draft. A second notification for the same chat replaces the first (r14).
- **Replies sent from Mr. Agent go out from the agent's own number**, because our session is one of the account's devices (VERIFIED, r14). That they show in the phone's chat as normal sent messages is expected but not confirmed (UNVERIFIED, r14); it is a Stage 0 test.
- **Replies typed on the phone appear in Mr. Agent** within seconds, and any pending draft for that chat is dropped. The human always wins (r14).
- **Two notifications:** the agent gets WhatsApp's notification and ours, and we cannot suppress WhatsApp's (r14). We send ours only when a draft is ready, not for every message.
- **WhatsApp's unread badge clears** for a chat once Mr. Agent replies or marks it read. So the agent cannot use WhatsApp's unread count as a to-do list; Mr. Agent's inbox is the to-do list (r14).

**Launch phone app = PWA** (an installable website) (r14):
- **iPhone:** push works only if the web app is added to the home screen, and only on iOS 16.4 or newer. Deleting the home-screen icon ends the subscription (VERIFIED, r14). We show a 3-step "Add to Home Screen, then turn on alerts" card.
- **Android:** push works in Chrome normally (VERIFIED, r14).
- **All phones:** permission is asked only from a button tap, never on page load. If the agent taps "Don't allow", they must re-enable it in their phone settings (VERIFIED, r14). Web push is best effort: Focus modes, Low Power Mode and Android battery savers can delay it (VERIFIED, r14).
- **Push details:** we store each device's endpoint and keys, refresh them when they change, and drop endpoints that return HTTP 404 or 410. Pushes use a 10-30 minute expiry and high urgency for a waiting client, and one "topic" per chat so a newer push replaces the older one (r14).
- **Offline:** the app shell is cached; the inbox list, the last ~50 messages of open chats and the drafts are stored on the phone; approvals made offline are queued and sent when the signal returns.
- **Sharing an export file into the app:** works on Android through the web share target; **not on iPhone** in a web app (VERIFIED, r14). iPhone agents upload from the Files app, or from a laptop.

**Later: native Expo app** (Stage 7; r14 suggested earlier, but backend-first moved it): iOS share extension for exports, more reliable push through Apple and Google directly, and background refresh. Expo's push service is hosted in the US. If UAE data rules forbid that, we send to Apple and Google directly (VERIFIED, r14).

---

## 7. Our own screens (black and white, functional only)

Decided: no design work now. Plain HTML styling in black, white and grey, system font, no icons beyond text labels. Readable in Arabic, with right-to-left text per message (`dir="auto"`). Built with Next.js, server-rendered, plus a live connection for updates.

| Screen | What it does | Stage |
|---|---|---|
| Sign in | Email plus a passkey or an authenticator-app code. A magic link alone is not enough, because this login is a remote control for the agent's WhatsApp (review P10). New-device alerts, and a list of signed-in devices the agent can revoke | 2 |
| Connect WhatsApp | Risk acknowledgement, number entry, pairing code or QR, live link status, device slots check (max 4 linked devices; the agent counts by hand, r07) | 1 |
| Privacy picker | Chat list from quarantine (names only, searchable, most recent first); mark Private / AI Off; tick groups to watch; release quarantine. Can be reopened later; marking a chat Private later deletes what we stored for it | 1 |
| Inbox | Chat list: name, last message, unread count, source badge, group marker, "draft ready" marker, mode marker (Approve / Autopilot / paused), "waiting for you" marker for holds | 2 |
| Autopilot activity | Everything autopilot sent or held, newest first; one tap to delete a sent message for everyone (within WhatsApp's window), to switch a chat to Approve mode, or to answer a held question | 3 |
| Chat | Messages in order, with sender in groups, delivery ticks and media; mode switch (Approve / Autopilot) for this chat; "sent by autopilot" marker on autopilot messages; draft box with Approve / Edit / Discard; "why" link showing which facts the draft used; delete-for-everyone on our own sent messages. In official mode (later), when the 24-hour window is closed, the draft box only offers approved templates (r09) | 2 (messages), 3 (drafts) |
| Contacts and leads | Person, tags (our own; synced with WhatsApp labels when available), Hot / Warm / Cold | 3 |
| Library | Upload listings, price lists and PDFs; see each fact with its "as of" date | 3 |
| Import | Upload an export ZIP; pick the matching chat; preview "new / duplicate / gap"; confirm | 3 |
| Settings | Default reply mode for new chats, autopilot for tagged contacts (for example "Autopilot for all Hot leads"), night replies on or off, the AI disclosure line, how long autopilot pauses after the agent writes, send limits, kill switch (two levels), groups opt-in, read-receipt policy | 2 |
| Health | Session state, last message time, history progress, restriction warnings, phone reminder | 1 |
| Admin (ours only) | All sessions, leases, egress IPs, alerts, re-link queue. Company sign-in with MFA; **no message text by default**: seeing any requires a logged "break-glass" step (review P10) | 1 |

---

## 8. The backend

### 8.1 Services

| Service | Job | Notes |
|---|---|---|
| `apps/wa-session-host` | Runs WhatsApp sessions (Baileys), writes events to Postgres, and sends the outbox rows of the sessions it holds | No public port; outbound traffic only to WhatsApp and our services; one session per process at beta |
| `apps/wa-supervisor` | Session registry, leases, starting and stopping hosts, health API (internal) | Small; also runs the daily reconciliation |
| `apps/api` | Fastify 5 REST API plus Socket.IO 4 live updates | The only public backend entry point |
| `apps/workers` | Pipeline workers: claim inbox rows, download media, request drafts, notify, import exports | Node.js; BullMQ for side jobs |
| `apps/brain` | Builds the AI prompt, retrieves facts, calls Claude, checks figures | Separate so its timeouts never block the pipeline |
| `apps/doc-parser` | Turns uploaded PDFs and price lists into text for the library | Small Python service, because Docling is a Python library; or a different parser if we want one language only (9) |
| `apps/web` | Next.js black-and-white screens plus PWA | |
| `packages/db` | Database migrations and typed queries | |
| `packages/shared` | Message shapes, inbox adapter interface, action registry | |
| `apps/wa-connector` | Old prototype: diagnostics only, never deployed | Safety fixes still needed (section 14, Stage 0) |

### 8.2 The message pipeline (never miss, never duplicate, keep order)

**Main point:** every message is written to Postgres exactly once, given a number within its chat, and processed in that order. Redis and queues only make things faster; they never hold the only copy.

**Everyday comparison:** a numbered ticket roll per chat at a deli counter. Each message takes the next ticket number. Staff serve tickets strictly in order. If the same customer is announced twice, the ticket machine refuses a second ticket for the same name.

**What really happens** (r03, r11):
1. **Privacy gate before anything else.** In the event handler, before the message text is read, parsed, logged or inserted, the chat is checked against the agent's Private list (cached in Redis, backed by Postgres). Private chats are dropped right there, so they are never stored or logged (r04).
2. **Resolve the chat once.** The same person can arrive under a LID or a phone-number id (4.7), so the chat is first resolved to our one canonical chat id. Otherwise the same message could be stored twice under two ids.
3. **Insert once.** The duplicate check is **one** key, `(session_id, wa_message_id)`, held in a small, never-partitioned table, `message_keys` (the partitioning rule below is VERIFIED in the Postgres 17 docs, review v5). The session host inserts into `message_keys` with `INSERT ... ON CONFLICT DO NOTHING`, and only if that row is new does it write the message itself, in the same transaction (review P7). Repeats from live delivery, offline replay, history, resends and our own echoes become no-ops (VERIFIED as the documented pattern, r03, r11). The key lives in its own table because Postgres requires a unique key on a partitioned table to include the partition column, so a month-partitioned `messages` table could not enforce it across months.
4. **Number it.** For live messages, the same transaction raises the chat's `next_seq` and stores it on the row. **`seq` is processing order only.** The screen shows messages sorted by WhatsApp's timestamp, then `seq` (WhatsApp's timestamps have only whole seconds, r11). History rows are backfill: they get no `seq`, are never claimed by workers, and never trigger drafts.
5. **Claim in order.** Workers claim rows with `FOR UPDATE SKIP LOCKED` ("take the next unlocked row and skip rows another worker holds"), taking only the lowest unprocessed `seq` per chat. Many chats run in parallel; one chat is always processed in order (VERIFIED Postgres features, r11).
6. **Wake-up.** Workers are woken by Postgres `LISTEN/NOTIFY`, with a 1-2 second polling fallback (r11). The notification only carries a tiny "row N is new" ping, well under Postgres's 8,000-byte limit; the data is always read from the table (VERIFIED, r17). Each listener keeps **one direct, unpooled database connection**, because a connection pooler in transaction mode (PgBouncer) does not support `LISTEN`. Sending `NOTIFY` through the pooler is fine (VERIFIED, review v5). All other queries may go through the pooler.
7. **Side jobs** (download media, draft a reply, push a notification) go to BullMQ only after the commit, with ids such as `draft-<uuid>`, 5 attempts and exponential backoff. The BullMQ connection uses `enableOfflineQueue: false`, so a Redis outage fails fast and the outbox sweeper retries later, instead of hanging. A provider's "too many requests" reply does not use up an attempt (r11).
8. **Dead letters.** After bounded attempts, a row moves to `inbox_dead_letters`. The chat continues, the agent sees a count, and we can replay it. One broken message never blocks a chat forever (r11).
9. **Back-pressure.** If one agent's backlog passes 500 rows, or the oldest unprocessed row is older than 10 seconds, drafting pauses for that agent ("catching up") while messages are still stored (r11; thresholds ours). An alert fires when the oldest unprocessed row is older than 5 seconds.
10. **Not BullMQ Pro.** Its paid "groups" feature gives per-chat ordering, but Postgres already does this for free (VERIFIED, r11).
11. **Sends go the other way through the same database.** The API writes an `outbox` row; the session host holding that number claims it (with the same `SKIP LOCKED` pattern, filtered to the sessions it leases), re-checks the send guard, sends, and records the WhatsApp message id (4.10).
12. **Deletions and edits** arriving from WhatsApp (revokes, edits, disappearing-message timers) update or remove stored rows and their media (4.16).

**Honest limits:** no queue gives true "exactly once". This design is at-least-once delivery plus idempotent processing, which behaves as exactly once as long as the unique key is never bypassed (r11).

### 8.3 Database tables (first version)

Every tenant table carries `account_id` and has row-level security. `FORCE ROW LEVEL SECURITY` applies the rules even to the table owner, and policies `WITH CHECK` make a write with the wrong `account_id` fail loudly instead of disappearing. The app role cannot bypass it. Tenant context is set with `SET LOCAL` inside each transaction, never session-wide, because pooled connections are reused by other tenants (VERIFIED, r17).

| Table | Key columns | Purpose |
|---|---|---|
| `accounts`, `users`, `memberships` | ids, roles | Tenants and logins. **Who in a brokerage sees what** is an open decision (section 17, Q12) and must be settled before these tables are built, because the row-security rules depend on it |
| `user_devices`, `user_mfa` | user_id, passkey or authenticator secret (encrypted), device name, last seen | Strong sign-in and device revocation (7, 11) |
| `wa_sessions` | id, account_id, phone, state, engine, linked_at, last_inbound_at, restriction_state | One per linked number |
| `session_leases` | session_id, owner, expires_at (mirrors Redis for audit) | Ownership log |
| `session_egress` | session_id, proxy type/host/port, secret_ref, country, pinned_ip | Stable address (4.14) |
| `wa_auth_creds`, `wa_signal_keys` | session_id, type, key_id, ciphertext, dek_version | Encrypted login (4.4) |
| `tenant_keys` | account_id, wrapped_dek, version | Per-agent data keys |
| `persons`, `person_identities` | lid, pn, username, name; identity type | One person, many ids (4.7) |
| `chats` | id, session_id, jid, kind (dm/group), privacy (normal/private/ai_off), watched, reply_mode (approve/autopilot), autopilot_paused_until, disclosure_sent, next_seq, last_inbound_at | Per-chat state |
| `promises` | chat_id, what the client is waiting for, holding reply message id, due_at, resolved_at | "Let me check and get back to you": every holding reply becomes a task for the agent, with a reminder before it goes stale |
| `groups`, `group_members` | group jid, settings, size, invite_code_enc; member lid/pn, admin flags, joined/left | Groups (4.6) |
| `message_keys` | session_id, wa_message_id (primary key), message_id | The single duplicate check; never partitioned (8.2) |
| `messages` | session_id, chat_id, wa_message_id, seq (live only), sender_person_id, from_me, sent_by_us, source, type, text, media_key, status, edited, expires_at, raw_proto (encrypted), wa_ts, arrival_seq | The inbox and `getMessage`. Message text is protected by row security and disk encryption. The raw message is also app-encrypted, because it contains the keys that unlock the message's media on WhatsApp's servers |
| `message_receipts` | message_id, person_id, status, at | Per-person receipts (groups) |
| `quarantine_batches` | session_id, batch, S3 key of the encrypted batch, chat ids and names only, received_at, delete_after | Index of the holding area until the privacy picker; the payloads themselves sit encrypted in S3 (4.5) |
| `inbox_work`, `inbox_dead_letters` | message_id, status, attempts, next_attempt_at | Pipeline claims (8.2) |
| `outbox` | message_id, idempotency_key, attempts, guard_result | Sends (4.10) |
| `drafts` | chat_id, message_id, text, facts_used, model, latency, gate_result (passed / held, with reasons), verdict (approved / edited / discarded / auto_sent / held / unsent_by_agent) | AI drafts, autopilot decisions and feedback; also the legal record of what was reviewed by a person and what was sent automatically |
| `labels`, `chat_labels` | our tags; WhatsApp label id when synced | Tags (4.9) |
| `library_docs`, `listing_facts` | doc, chunk, `embedding vector(1024)`, tsvector, as_of, valid_until, privacy_level | Facts for drafts (9) |
| `style_samples` | account_id, language, text (masked) | Voice learning (9, 10) |
| `exports`, `export_rows` | file hash, parse report; fingerprint, masked text | Chat-export import (10) |
| `ui_events` | session_id, seq, type, payload_ref | Live-update cursor, one counter per agent number (8.4) |
| `push_devices` | user_id, endpoint/keys or Expo token, platform | Notifications (6) |
| `audit_log` | who, what, when | Security and law |

`messages` may be partitioned by month once it grows past a few million rows (r11). The duplicate check lives in `message_keys` precisely so that partitioning stays possible.

### 8.4 API and live updates

- **Fastify 5** with TypeScript and request schemas. It is fast, and its plugin isolation keeps public routes (login, health) apart from signed-in routes (VERIFIED, r17).
- **Socket.IO 4** for live updates: automatic reconnection, rooms per account, and fan-out across servers through Redis, using the Redis Streams adapter (VERIFIED, r17, review v5).
- **Catch-up cursor:** every change also writes a `ui_events` row with a `seq` in the same transaction. On reconnect, the app sends its last seen `seq` and receives everything since. Socket.IO's default delivery is at-most-once, and its own recovery does not work with the classic Redis adapter (VERIFIED, r17), so our own cursor is required.
  - **Use Socket.IO's Redis Streams adapter** instead of the classic Redis adapter. It supports Socket.IO's built-in connection-state recovery and resumes after a Redis disconnect (VERIFIED, review v5). It covers short drops; our cursor still covers long ones.
  - **One counter per agent number,** not per account. A per-account counter would make every agent in a brokerage wait on one row.
  - **Never one global counter.** With a global counter, a screen can skip an event whose transaction commits after a later one (review P7).
- **Auth:** short-lived access token, checked in Socket.IO middleware. The account id always comes from the token, never from the client (r17).
- **Rate limits:** per IP at the load balancer, and per account in the app (for example 30 sends per minute, answered with HTTP 429 and a "retry after" time). Socket events are throttled too: more than 20 events in 10 seconds disconnects the client. These numbers are suggestions (UNVERIFIED, r17).
- **The event row is written in the same transaction as the change,** never published from outside it (r17).
- **Main endpoints:** `POST /v1/sessions` (start linking), `GET /v1/sessions/:id` (status), `POST /v1/sessions/:id/privacy` (privacy picker), `GET /v1/chats`, `GET /v1/chats/:id/messages?before=`, `POST /v1/chats/:id/messages` (send, idempotent), `POST /v1/drafts/:id/{send|discard}`, `POST /v1/library/docs`, `POST /v1/exports`, `GET /v1/events?since=`, `POST /v1/push/subscribe`.

### 8.5 Hosting (AWS me-central-1, UAE)

- Session hosts and supervisor on EC2, in an Auto Scaling group with a supervisor. This is simpler than Kubernetes at first, but that is r13's preference, not a measured fact (UNVERIFIED). Each session has its own egress IP or proxy. Leases use Redis `SET NX PX` with a 60-second expiry and 10-second heartbeats; a reaper reassigns a session only after 3 missed heartbeats (r13).
- RDS Postgres 17, ElastiCache Redis (private, password, TLS: anyone who can publish to Redis could inject fake events into agents' screens, r17), S3, KMS and Secrets Manager. All are confirmed available in me-central-1 (VERIFIED, r13). **pgvector on RDS in me-central-1 is unverified** and checked in Stage 0 (r13).
- **One dedicated address per number, concretely:** each session gets its own Elastic IP (a fixed public IP address we rent from AWS). The host carries one extra private address per session, the Elastic IP is attached to that address, and the session's connection is bound to it with Node's `localAddress` option. When a session moves to another host, its Elastic IP moves with it, so WhatsApp never sees the number's address change (review W1). AWS allows several private addresses per network card, each with its own Elastic IP. Node's connection options include `localAddress`. Every public IPv4 address costs $0.005 an hour. The default limit is **5 Elastic IPs per region**, so we request a quota increase in Stage 0 (all VERIFIED, review v5). Proxies are used only for numbers that keep having connection problems (4.14).
- **Surviving a data-centre zone failure:** the database has a standby in a second zone (RDS Multi-AZ) and Redis has a replica. Session hosts run in two zones, and a session moving zones keeps its Elastic IP (review O4).
- Costs per 100 agents could not be read from AWS's pricing pages (UNVERIFIED, r13); section 8.6 has our first estimate.

### 8.6 What one agent costs us (first estimate)

**Main point:** at our current assumptions an agent costs roughly $20-40 a month to serve. Most of that is AI. Against the earlier founding price of AED 149-199 (about $40-54) that leaves a thin margin for busy agents, so cost control is part of the design (review P3).

Everything below is our estimate from verified prices. Real figures come from measuring the beta.

| Item | Assumption | Per agent per month |
|---|---|---|
| AI drafts (Claude Sonnet 5.5) | About $0.01 per draft: about 3,000 cached input tokens (rules and style) at $0.10 per million, about 3,500 fresh input tokens (chat and facts) at $2 per million, and about 400 output tokens including some thinking at low effort at $10 per million (prices VERIFIED in Anthropic's reference). 50-100 drafts a day | about $15-30 |
| AI quick steps (Claude Haiku 5.5) | Deciding whether a draft is needed, language, tags: about 1,000 input tokens at $0.10 per million per message | under $1 |
| Elastic IP | One per number, at AWS's public-address rate (about $0.005 per hour) | about $3.60 |
| Session host | One small process per number (50-150 MB, UNVERIFIED) | about $1-3 |
| Database, Redis, storage, monitoring | Mostly fixed. Large per agent while the beta is small, small at a few hundred agents | $25+ at 15 agents; about $2 at 300 agents |
| Proxies (only if needed) | Residential or mobile proxies are usually billed per gigabyte or per IP | $0 to several dollars |

**Cost controls built in:**
1. **A cheap first step decides whether to draft at all.** Claude Haiku 5.5 is about 20 times cheaper per input token than Sonnet. It decides whether a reply is needed ("ok, thanks" needs none) and whether the simple model can write it; only then is Sonnet called.
2. **Wait for the client to finish typing before drafting** (9), so a burst of 3 messages produces 1 draft, not 3.
3. **Night jobs at half price:** the style-guide rebuild and eval runs use Anthropic's Message Batches API, which costs 50% less.
4. **Effort set to `low` for drafts** unless the eval shows a quality gain (9).
5. **A fair-use draft cap per price plan.**
6. **Measure from day 1 of beta:** cost per agent per day, per draft, and per sent draft.

---

## 9. The brain: fluent, correct drafts

**Main point:** the AI writes like the agent, uses only facts it can see, and says "let me confirm" instead of guessing a price.

**Models** (VERIFIED, r16; prices as read on 2026-11-28):
- **Drafts:** `claude-sonnet-5-5`, "fast", $2 / $10 per million input / output tokens.
- **Quick tasks** (language, intent, lead tags): `claude-haiku-5-5`, "fastest", $0.10 / $0.50 for prompts under 100,000 tokens ($0.50 / $2.50 above that).
- **Hard Arabic drafts:** `claude-opus-5-5`, $4 / $20.
- **Arabic understanding**, relative to each model's own English score: Opus 99.3%, Sonnet 98.3%, Haiku 96.6% (VERIFIED, r16). Anthropic warns that differences under about 1 point are measurement noise, and that the table compares languages within one model, not models against each other. No Gulf-dialect benchmark exists, so we test Khaleeji ourselves.
- **Cost caveats:** Arabic text may use more tokens than English, and nobody publishes by how much, so we measure our real prompts with Anthropic's token-counting endpoint. (The earlier note that "newer models produce about 30% more tokens" compares models from Opus 4.7 onwards with older ones. It is not an extra cost on top of today's prices; review P9.) Anthropic's rate limits per account tier were not checked (UNVERIFIED, r16), so we check them before beta.
- Model ids live in config, not code. A capability check at start-up confirms each model's limits. Sonnet 5.5 and Haiku 5.5 are not retired before late 2027 (r16; not re-checked in the review).

**Model settings** (VERIFIED against Anthropic's reference, review P9):
- **Thinking and effort.** Sonnet 5.5 thinks before answering by default ("adaptive thinking"), at effort `high`. Thinking cannot be switched off with `disabled`, which returns an error. The options are a lower effort level, or a mode that skips thinking (`between_tools`). Thinking tokens are billed as output. We start drafts at effort **`low`**, the level Anthropic's guidance suggests for chat, and raise it only where the eval set shows a quality gain. Haiku 5.5 defaults to effort `medium`; we set `low` for classification. Opus 5.5 cannot turn thinking off at all and defaults to `medium`.
- **Refusals.** Sonnet 5.5 can decline a request (`stop_reason: "refusal"`). The brain shows "couldn't draft this one" instead of failing silently, and never retries in a loop. Anthropic recommends turning on its server-side fallback setting (a beta feature) for this model; we decide after testing.
- **Structured outputs.** Lead extraction, tags and the "draft needed?" decision use `output_config.format`, which returns JSON that matches a schema. The older tricks of pre-filling the answer or forcing a tool are rejected by these models.
- **The draft call uses no tools,** which keeps the prompt shorter and its cached start stable.
- **A cheap first step:** Haiku 5.5 decides whether a reply is needed at all, and whether a simple reply is enough, before Sonnet is called (8.6).

**The autopilot gate** (D8). Every autopilot draft passes through a gate before it can be sent. The gate is code plus a structured classification, never the drafting model judging its own work alone:
1. **Classify** the client's message and the draft with structured outputs. The categories are routine (greeting, availability, listing details, viewing times), money (price change, discount, payment, commission), commitment (holding a unit, a deadline, contract terms), complaint, legal or other sensitive topic, "wants the agent personally", and unclear.
2. **Rules in code:**
   - only "routine" may auto-send;
   - every figure must pass "facts or silence";
   - facts used must be in date (`valid_until` not passed);
   - no new promises;
   - the chat must not be paused by the agent;
   - the client must not have asked for the agent.
3. **If any rule fails:** hold the draft for the agent, send at most one holding reply, record a promise, and alert the agent.
4. **The gate is tested like the drafts** (13): its main measure is that it **never** auto-sends a money or commitment message in the test set.

**AI disclosure** (r16; exact wording for the lawyer and for Anthropic's usage policy):
- In Approve mode the agent is the sender, so a disclosure line is offered when a client asks whether they are talking to a bot.
- In Autopilot the AI talks to the client directly, so autopilot's first reply in each conversation carries a short agent-approved line such as "(Sent by my AI assistant)". It is repeated whenever a client asks. Agents cannot turn this off.
- **When to draft:** clients send bursts. The brain waits about 20-45 seconds after the client's last message. A new message arriving before the draft is used marks the old draft "out of date" and a fresh draft is made (review W3).

**How a draft is built** (r16):
1. **Prompt layout, with caching:** fixed rules plus the agent's style guide first (cached for 1 hour), then the recent chat, then the retrieved facts, the new message and the current time (never cached). The recent chat is cached for 5 minutes only where the same chat is drafted again within minutes. Otherwise it changes every time, and writing it to the cache costs more than it saves. Caching cuts cost and latency. A timestamp inside a cached block is a known mistake that defeats caching. Prompts shorter than 512 tokens are not cached at all on these models, there are at most 4 cache points, and 1-hour caching costs 2x to write (VERIFIED in Anthropic's reference). We alert if the share of cached input falls below about 80% (r16).
2. **Facts:** hybrid search inside Postgres. pgvector finds matches by meaning, full-text search finds them by keyword, and the two rankings are merged. Every fact carries `as_of` and `valid_until` (VERIFIED approach, r16).
   - **The embedding model is not chosen yet.** Anthropic offers none. Candidates: a self-hosted multilingual model such as BAAI `bge-m3`, which produces the 1024-number embeddings our table expects, handles Arabic and can run inside the UAE; or a hosted embedding API. We test both on 100 real Arabic and English listing questions in Stage 3 and pick by recall and data location (review P9).
   - **Reading PDFs and price lists:** Docling is a Python library, so it runs as a small Python service (`apps/doc-parser`) beside our TypeScript code. A one-language alternative is evaluated at the same time.
3. **"Facts or silence" check in code:** every number in the draft must appear in the retrieved facts or in the chat itself. If not, the brain re-drafts once, then falls back to "let me confirm and get back to you". This is our own design (UNVERIFIED, r16), and the main defence against a wrong price.
4. **Voice:** 10-30 real lines from the agent (from history or exports, masked), in the script they actually use. The style guide is rebuilt nightly from the agent's edits. Style is learned only from the agent's own messages, never from clients' messages, and never pooled across agents (r15, r16).
5. **Client text is data, not instructions:** a client writing "ignore previous instructions" cannot steer the AI. This is red-teamed in the test set (r16).
6. **Money rules:** never promise discounts, payments or availability; never make mortgage, application or tenancy decisions. Housing, finance and credit are high-risk areas under Anthropic's usage policy, and those go to the human (VERIFIED, r16).
7. **AI disclosure:** see "AI disclosure" above. In Approve mode, if a client asks "are you a bot?", the draft offers an agent-approved line ("I use an AI assistant to help reply faster"); autopilot discloses itself. Drafts are marked "AI-drafted" in our screens (VERIFIED requirement, Anthropic usage policy, r16).

**Speed target:** draft ready in 4 seconds typically, under 8 seconds for 95% of drafts, 12-second timeout (r16; our targets).

**Voice notes** (Stage 5): Amazon Transcribe supports Gulf Arabic (`ar-AE`) but offers no custom vocabulary and no automatic redaction for it (VERIFIED, r16). We benchmark 50 real voice notes against one alternative first.

**Data location (corrected):** the Claude API lets us pin where the model runs only to `"us"` or `"global"`; **there is no UAE option** (VERIFIED in Anthropic's reference, review F10). So today, **client messages sent for drafting are processed outside the UAE.**
- On Amazon Bedrock the models use ids such as `anthropic.claude-sonnet-5-5`.
- **Amazon Bedrock lists the current Claude models (Sonnet 5.5, Opus 5.5, Haiku 5.5) in the UAE region, me-central-1** (VERIFIED, review v5). This is the route to keeping drafting inside the UAE. Bedrock offers in-region, geographic and global "cross-region" modes. Only **in-region** inference keeps data in the UAE, so we confirm in the AWS console, before relying on it, that in-region inference is offered for the models we use. On Bedrock: prices are AWS's own; Anthropic's server-side refusal fallback is not available, so its client-side equivalent is used; and only explicit cache points are used. **Recommended:** build the brain against both the Claude API and Bedrock (the same message format), and choose per environment once the lawyer has answered (decision Q15).
- We confirm zero data retention with Anthropic before beta.
- The lawyer must accept processing outside the UAE (section 12), or we change the design (for example by masking more before sending, or using a model hosted in the UAE).

**Quality gates** (r16, r20): a test set of 200-500 scripted chats; we plan 300+, and r20 proposes 480. It covers English, Gulf Arabic, mixed and Arabizi; buyers, sellers and tenants; price questions; and injection attempts. It runs with promptfoo, with scores mirrored in Langfuse:
- **When it runs:** the full set nightly and on every prompt, model or retrieval change; a 40-chat smoke subset on every pull request.
- **Gates:** **zero wrong figures** on the fact subset; at least 98% fact-correct on price and availability questions; at least 95% in the correct language; zero safety failures on the injection subset.
- **Autopilot gate tests:** a separate set of at least 200 client messages, labelled by hand as routine or not, including tricky ones (a discount request phrased politely, a deadline in Arabic, an angry complaint; group cases such as a message meant for another broker, another assistant's AI-marked reply, and a public post asking for a price). Merging is blocked unless the gate auto-sends **zero** money, commitment, complaint or "wants the agent" messages. We accept that it will hold some routine ones; a held routine message costs a tap, a wrongly sent one costs trust.

**Where the test chats come from:** they don't exist yet. We plan about a week: Claude generates candidate conversations from real listing data, 2-3 agents correct them, and consented beta chats are added later (review P9).

In production, the share of drafts sent unedited is the real fluency score.

---

## 10. Chat-export import

**Main point:** an "Export chat" file is a cold-start and style tool, not a sync mechanism. It fills history the linked device did not receive.

**What an export is** (VERIFIED, r15): a ZIP with a text transcript (plus recent media if chosen) on iPhone and Android, or a ZIP without media from WhatsApp Web and desktop. It cannot be imported back into WhatsApp. It has **no message ids, no phone numbers, often no seconds, no receipts and no labels**. Line formats depend on the phone's language and region. Disappearing and view-once messages are never included.

**When we still need it** (r15): when the linked device's history sync was cut short, for older chats the sync did not return, and for style samples older than the sync window. Once Stage 0 shows how much history Web mode really delivers, we decide whether exports are an onboarding step or an optional extra.

**Pipeline** (r15):
1. **Upload:** drag and drop on a laptop, or the share sheet on Android. ZIP or TXT, up to 200 MB (our cap; WhatsApp publishes no size limit, r15), unzipped in a sandbox with a size cap.
2. **Clean:** remove invisible characters (bidi marks, narrow no-break spaces). Convert Arabic digits **only in the timestamp at the start of each line, never in the message text**, so prices are never altered. Always convert times to Dubai time (a server running on UTC would otherwise be 4 hours off).
3. **Parse:** with `whatsapp-chat-parser` 4.0.2 (MIT licence), wrapped by our cleaning step and pinned to that version, because it is a small single-maintainer project (r15). If the day/month order is ambiguous, we show 3 sample lines and ask the agent. Known trap: the parser **silently** merges any line it does not recognise into the previous message. A line whose date uses Arabic-Indic digits would vanish that way, so our cleaning step converts them first, and golden test files cover it. Our "timestamp only" digit rule is stricter than r15's suggestion of converting digits everywhere for parsing; we chose it to protect prices in message text.
4. **Match:** the agent picks which live chat the file belongs to (pre-filled from the file name), and confirms which side is "me".
5. **Deduplicate:** a fingerprint of chat, minute, side and the cleaned text's hash. The live copy always wins. Re-uploading the same file changes nothing. Gaps (messages in the export but missing live) are shown for the agent to accept, never dropped silently.
6. **Mask before anything else sees it:** phone numbers (UAE and international), Emirates ID (`784-YYYY-NNNNNNN-D`), UAE IBAN (`AE` + 21 digits), emails and passport numbers. The reversible mask map is stored under a separate KMS key. Every masking pattern is a guess until it is tested on real, messy samples, and a miss leaks personal data (UNVERIFIED, r15).
7. **Delete the raw file** once the agent confirms, and at most 72 hours after upload. The 72 hours is our choice; r15 asks only that the period be stated in the privacy notice and enforced by an S3 lifecycle rule. Keep only masked rows, fingerprints and a parse report.
8. **Respect Advanced Chat Privacy:** if either person turned it on, export and AI use of that chat are blocked by WhatsApp's own setting (VERIFIED, r15). We do not work around it. Whether Baileys can detect the setting is UNVERIFIED.

---

## 11. Security and privacy

| Area | Measure | Source |
|---|---|---|
| WhatsApp logins | Encrypted per agent with a KMS-wrapped key; RLS; never logged; deleted on logout | r12 |
| Tenant isolation | Postgres row-level security, `SET LOCAL` per transaction, non-owner app role, `WITH CHECK` policies; automated test running two tenants on a two-connection pool | r17 |
| Session hosts | No public port; private network only; outbound traffic allowed only to WhatsApp's servers and our own services, so a compromised library cannot send logins elsewhere | r19, review P10 |
| The Baileys library itself | Fake Baileys packages that steal sessions are real ("lotusbail", 2025). We use an exact version, check its signed provenance points to the WhiskeySockets/Baileys repository (or build from the tagged source), enforce lockfile hashes, read every upgrade's diff, never auto-update | review F7 |
| Agent sign-in | Passkey or authenticator-app code; new-device alerts; revocable device list. This login can send WhatsApp messages as the agent | review P10 |
| Our admin access | Company sign-in with MFA; no message text without a logged break-glass step | review P10 |
| KMS unlocks | Agent id bound as encryption context; every unlock logged; alert when a host unlocks keys for a session it does not hold | review P10 |
| Unknown linked devices | Agents asked at onboarding and monthly to check Linked devices for anything unknown | review F7 |
| Old prototype | Token, origin check, JSON-only content type, body cap, no message text in logs (Stage 0) | r19 |
| Redis | Private, password, TLS | r17 |
| Logs, traces, errors | No message text, no ids in metric labels; hashed ids; a CI test that searches log fixtures for chat ids and text | r20 |
| Privacy gate | Private chats never stored, logged or queued; checked in the event handler before the text is read | r04 |
| Advanced Chat Privacy | If either person turned it on: no import, no style learning, no AI use for that chat | r15 |
| Group invite codes | Encrypted | r02 |
| Exports | Masked at ingest (mask map under its own KMS key); raw file deleted within 72 hours (our choice) | r15 |
| AI data | Zero data retention confirmed with Anthropic; no training on clients' chats; style kept per agent | r16, r18 |
| Webhooks (Cloud API, later) | Signature checked over the raw body with a timing-safe comparison | r09 |
| Kill switch | Per number and global | r08 |
| Lost or stolen phone | Incident: remove the linked device, delete the session rows | r12 |

---

## 12. Law and compliance (UAE)

Not legal advice. The official UAE legal texts could not be fetched (they returned an error), so everything here comes from law-firm summaries and must be confirmed by a UAE lawyer before beta (r18).

- **Personal Data Protection Law** (Federal Decree-Law 45 of 2021): consent is the default lawful basis, and there is **no "legitimate interests" basis** to fall back on. Enforcement starts 6 months after its executive regulations are published. Whether they have been issued is still **unclear**: sources disagree, so we make no public claim either way (r18, review F9).
  - **A possibly stronger basis for one-to-one chats:** the law also allows processing that is needed to perform a contract, or to take steps a person asked for before entering one (VERIFIED via CMS, review F9). Answering a client's own property enquiry may fit this. **Question for the lawyer** (review L1).
  - **Free zones:** the law does not apply in free zones with their own data laws (DIFC, ADGM, Dubai Healthcare City). Data moving between the mainland and those zones counts as a cross-border transfer (VERIFIED, review F9). **Where Mr. Agent is registered, and where each brokerage sits, changes which law applies; decide with the lawyer** (review L2).
  - **Breach notice:** under federal law, a breach must be reported to the UAE Data Office **immediately**. The "72 hours" often quoted is the ADGM rule (VERIFIED, review F9). The DPA and the breach runbook (13) say "immediately".
  - **Roles (our proposed reading, UNVERIFIED, r18):** the agent or brokerage is the controller; Mr. Agent is the processor, under a data processing agreement, and an independent controller only for its own marketing and aggregate analytics. The DPA covers documented instructions, processing records, help with data-subject requests, immediate breach notice, deletion at termination, audit rights and a data-protection officer clause.
  - **DPO and impact assessment:** decide who is our data-protection officer, and run an impact assessment for automated drafting and lead scoring before paid launch (r18).
  - **Decision log:** the `drafts` table records, for every message, whether a person approved it or autopilot sent it, and why the gate allowed it. We treat it as the legal record of what was reviewed by a person and what was automated (r18).
  - **Autopilot and the law (lawyer questions):**
    - Does replying to clients automatically count as automated processing that clients may object to under the PDPL?
    - Is the disclosure line enough, or is a fuller notice needed?
    - Do the telemarketing rules reach automated WhatsApp replies? Autopilot only ever replies, never starts a conversation, which keeps it far from telemarketing, but that is our reading (UNVERIFIED).
  - **Group members never agreed** to their messages being processed; the lawful basis is unknown (UNVERIFIED, r18). This is the biggest open legal question for Web mode, and why groups are per-group opt-in and group autopilot is a separate per-group switch with stricter rules (4.6, D9). New lawyer question: does replying automatically in a group, to people who never agreed to Mr. Agent, need anything beyond the disclosure line?
  - **Client deletion:** a flow to delete a person and every transcript they appear in, group transcripts included.
  - **Retention:** r18 suggests 90 days of raw chat, then anonymised samples only (its suggestion, not law; UNVERIFIED). This conflicts with the 12-month history proposal in 4.5, and the lawyer decides.
- **Telemarketing rules** (Cabinet Resolutions 56 and 57 of 2024): marketing calls only 09:00-18:00, a Do Not Call registry, and fines of AED 50,000 / 75,000 / 150,000. Whether they cover WhatsApp messages is unverified. We apply the same hours and stop-after-rejection rule to any future outbound feature anyway. Cold outbound is off at launch (r18).
- **Real-estate advertising:** standard Dubai practice is that property ads carry a DLD Trakheesi permit, the agent's BRN and the property's ORN. That a WhatsApp message legally needs them is UNVERIFIED (r18). Our own product rule: an ad-like draft without them is blocked, or stripped down to a neutral conversation opener.
- **WhatsApp's terms, for the agent:** our terms tell the agent plainly that linking can get the number banned, that the agent bears that risk, and that we are not liable (r18).
- **WhatsApp's terms, for the company (review L3, F8):** besides automation and reverse engineering, WhatsApp's terms also forbid selling, renting or charging for its services without permission (VERIFIED). Charging agents for a product built on an unofficial WhatsApp connection sits close to that line. WhatsApp states a policy of taking legal action against abuse; no named lawsuit against a WhatsApp-automation vendor was found. **Question for the lawyer:** what is the company's own exposure? It shapes the company structure, insurance, and how we describe the product (never "WhatsApp automation").
- **Data location:**
  - Primary data stays in me-central-1.
  - **AI drafting is processed outside the UAE on the Claude API,** whose location choices are only "us" or "global". **It can stay inside the UAE only through Amazon Bedrock's in-region mode,** which must be confirmed (9).
  - Every sub-processor outside the UAE is listed and covered on Article 23 grounds plus contract terms (r18). That covers the AI model if not on Bedrock in-region, monitoring, and Expo's push service, which is US-based per Expo's privacy policy (review v5).
  - Backups, disaster recovery and support access may still cross borders, so "stored in the UAE" is not a complete answer (UNVERIFIED, r18).

---

## 13. Proving it works: testing and monitoring

**Reliability is proven with real phones; no simulator can reproduce bans, replacement, capping or group history** (r20).

1. **7-day soak test, the launch gate:** three spare numbers (quiet, busy, group-heavy). Each must finish 7 days with 0 missed messages, 0 duplicates, 95% of messages from phone to database in under 5 seconds, and no unplanned outage longer than 2 minutes (our targets, UNVERIFIED, r20). "Caught up" is proven by `receivedPendingNotifications` and by the history-status flag, not by "connected". The inbound watchdog (4.12) must exist before day 1. "Missed" is checked against a second account on the other side of each test conversation. The test is repeated for 24 hours on every Baileys upgrade (r20).
2. **Chaos drills,** nightly in staging: kill a session host, drop Redis for 60 seconds, restart Postgres, deliver the same message twice, deliver history out of order, and start two hosts on one number. Each must end with exactly one row per message, in order (r11, r20). Monthly, with a willing pilot agent: unlink from the phone and prove that the "needs relink" alert fires within 60 seconds (r20).
3. **Pipeline load test:** 100 simulated sessions and a 1,000-message spike for the queue, brain and screens. The report states plainly that WhatsApp itself was tested only by the real soak (r20).
4. **End-to-end "journey" test:** with a real phone on every release candidate, and with a fake socket on every code change (r20).
5. **AI tests:** section 9 gates, including the autopilot gate set. The full set runs nightly and on every prompt, model or retrieval change; the 40-chat smoke subset runs on every pull request (r20).
5a. **Autopilot in production:** a daily sample of autopilot-sent messages is reviewed by hand during beta. Any wrong figure or wrongly auto-sent commitment switches autopilot to Approve mode for all agents until the cause is fixed (Q13).
6. **Expected noise:** on Baileys rc14 every session reconnects about every 50 minutes (4.3). Soak-test reports count these separately from real outages.

**Monitoring** (r20):
- **Tracing:** OpenTelemetry traces each message from session host to queue to brain to screen, with the trace context carried inside every queued job.
- **Metrics:** prefixed `mr_`, in base units, with no chat or phone ids as labels. Examples: `mr_session_last_inbound_age_seconds`, `mr_inbox_oldest_age_seconds`, `mr_draft_latency_seconds`, `mr_ai_draft_feedback_total{verdict}`, `mr_wa_capping_status`.
- **Detect a disconnected session within 60 seconds:** 15-second scrape, 45-second rule window, 10-second alert grouping. Tested monthly with a deliberate kill.
- **Alert routing for a one-person team (review O1):**
  - one agent's problem (disconnect, needs re-link, silent session) goes to **that agent** as a push notification, plus our morning work list;
  - a person on our side is **woken** only for system-wide problems: more than 10% of sessions down, the pipeline stalled (oldest unprocessed message older than 5 minutes), data errors, or a surge of restrictions or bans.
- **Errors:** Sentry, with message text removed before sending. Sentry's trace sampling defaults to 0, so an unconfigured setup silently sends no traces; we set it to 10% (VERIFIED, r20).
- **AI tracing:** Langfuse, self-hosted in the UAE (it stores prompts and outputs). Self-hosting Langfuse needs its own ClickHouse database as well as Postgres, Redis and S3 (VERIFIED, review v5), which is a lot to run alone. Whether beta starts with a lighter setup is open decision Q14.
- **WhatsApp's own warning signals** (capping and time-lock) as first-class metrics.
- **Alerts:** few and symptom-based, so hundreds of sessions do not page all night.

**Runbooks** (written before beta; review O5): step-by-step guides for
1. Baileys broken by a WhatsApp update: kill switch to "view and draft only", then the WAHA fallback.
2. A wave of restrictions or bans: stop all sends, assess, tell agents.
3. A leak of stored logins: log every session out, rotate keys, tell the agents, notify the UAE Data Office immediately if personal data is involved.
4. A Redis or Postgres outage.
5. A personal-data breach.
6. An agent leaving (offboarding):
   - log the session out (`sock.logout()`);
   - delete the login keys at once;
   - delete or export their data per the retention policy;
   - confirm to the agent in writing.

---

## 14. Build order, and how the workers build it

### 14.1 Who does what

| Role | Does | Does not |
|---|---|---|
| **Claude (lead)** | Architecture, contracts (file layout, exact function names and data shapes), tests written first, security-sensitive code (login encryption, row-level security policies, send guard, privacy gate), prompts, reviewing every diff, running the full test suite, the soak test analysis | Bulk typing |
| **Cline workers** (DeepSeek, GLM) | Build modules against the lead's contracts and tests, in parallel, each in its own private copy of the project; research with given web pages | Architecture or security judgement; anything without a test that proves it |
| **You** | Spare numbers and phones for testing, Meta business verification, lawyer, proxy and AWS accounts, decisions in section 17 | |

How a build stage runs: the lead writes the contracts and tests → splits the stage into jobs of a module or a few files each → runs them in parallel through the kit's planning command, as many as the machine allows (about 20 workers at once, each using about 300 MB of memory) → the kit checks each job's tests, safety rules and a deliberate-break probe before merging → the lead runs the whole test suite and reads the diffs. The kit's own documentation and benchmarks put a small job at about $0.001-0.01 (cline-worker kit docs, not a research note). The real limits are the quality of the lead's tests and real-phone testing, which no worker can do.

**Lessons from this research run, applied to building:**
- When many jobs merge into the same project at once, the kit sometimes wrongly blocks a finished job, saying it edited files that other jobs had merged meanwhile. The lead checks those jobs and lands them by hand.
- Backup workers for slow jobs use up slots, so large batches should leave headroom.

### 14.2 Stages

Time estimates assume one lead plus workers. They are our estimates, not measurements, and they exclude waiting on Meta. The research suggests the connector alone is 10-14 developer-weeks of work by one person (r19). Parallel workers shorten the typing, not the testing on real phones.

**Stage 0: Unblock and prove (weeks 1-2)**
- Prototype safety fixes (token, origin check, no text in logs) so it can be used on a spare number.
- **Agent interviews (review P2):** show 10-15 Dubai agents the real consent wording (4.2) and how automated sending works, and ask:
  - would you link your main number?
  - how many client messages do you send a day?
  - how do you use groups?
  - what would you pay?
  
  This is the biggest open risk in the plan. If most agents refuse, the plan changes before any code is written. About one week.
- **Cost sheet (review P3):** the per-agent model in 8.6, checked against the AWS calculator and a real Claude token count of our prompts.
- **Spike A:** link a spare number with `Browsers.macOS('Desktop')`. Measure how much history arrives and how long it takes, memory per session over 24 hours, how the device shows in Linked devices, the restart-after-link step, group listing, and how often the session reconnects (the expected 50-minute pattern, 4.3).
- **Spike B:** the 7-day soak harness started early on one spare number with the prototype plus fixes, to learn failure patterns.
- **Spike C:** parse 20 real exports from UAE phones (English and Arabic, iPhone and Android); kept encrypted, outside git, deleted at the end of the stage. Includes lines dated in Arabic-Indic digits (the parser's silent-merge trap) and the masking patterns.
- Price check: AWS calculator for 100 agents; two proxy quotes; pgvector on RDS in me-central-1.
- AWS setup checks:
  - request an Elastic IP quota increase (the default is 5 per region);
  - prove on one host that two sessions each go out from their own Elastic IP using `localAddress`;
  - confirm in the console whether Claude is offered **in-region** on Bedrock in me-central-1 (9).
- Spare numbers: aged numbers, not brand-new SIMs (new numbers carry more ban risk and would skew the results), registered to an owner we can name, since UAE SIMs are tied to an Emirates ID (review W8).
- Start the Meta paperwork (business verification, Tech Provider) and find the UAE lawyer, in parallel. Send the lawyer the questions in sections 12 and 17.
- Settle the decisions in section 17 that change the design: brokerage visibility (Q12) and autopilot (Q17).
- *Done when:* the interviews are written up; we know the history depth, memory per session and costs; and a spare number has run 7 days on the prototype with its failures written down.

**Stage 1: Connector core (weeks 3-7)**
- Database migrations for sessions, logins, egress, persons, chats, groups and messages.
- Encrypted login store (lead-written) and the KMS wrapper.
- Session host with the engine seam, all socket settings from 4.3, `getMessage`, the disconnect state machine, lease lock, watchdogs and daily recycle.
- Supervisor with leases, health and the re-link queue.
- History quarantine (encrypted in S3, including live messages before the picker) and the privacy picker backend.
- Deletions, edits, disappearing-message timers and view-once handling (4.16).
- Outbound allow-list for session hosts; provenance check of the Baileys package.
- Groups bootstrap, group cache and reconciliation; the identity table.
- Media to S3.
- Health screen and Connect screen (black and white).
- *Done when:* chaos drills pass; a spare number survives restarts with no missed, duplicated or out-of-order messages; logout leads to `needs_relink` without exiting the process; group sends use the cache.

**Stage 2: Pipeline, API and inbox (weeks 6-10, overlaps Stage 1)**
- Inbox claim workers, dead letters, back-pressure; BullMQ side jobs.
- Fastify API, Socket.IO (Redis Streams adapter) with the per-number event cursor, strong sign-in (passkey or authenticator code), row-level security helper and its two-tenant leak test.
- Send path: the outbox consumed by the session host, with the send guard re-checked at send time, the "human wins" cancel, limits based on the number's own pattern, idempotency and states (D7: Mr. Agent sends itself from launch).
- Black-and-white Inbox, Chat and Settings screens; PWA install and push.
- *Done when:* an agent can run their WhatsApp from Mr. Agent all day, no AI, on a spare number; phone replies appear within 5 seconds; a double tap never double-sends.

**Stage 3: Brain v1, drafts only (weeks 10-14)**
- Library upload and parsing (Docling, as a small Python service), facts with dates, hybrid search; choose the embedding model (9).
- Prompt with caching, explicit effort and thinking settings, refusal handling, structured outputs for tags, the Haiku "draft needed?" step, draft timing (wait for the client to finish), "facts or silence" check, money rules, disclosure line.
- **Autopilot (D8):** the autopilot gate, holding replies and the `promises` task list, human-pace timing, "human wins" pauses, the activity log with delete-for-everyone, the two-level kill switch, the group autopilot rules (4.6, D9: quoted replies only, group limits, AI-to-AI loop guard, switch-off signals), and the autopilot gate test set. This is roughly 1-2 extra weeks (our guess), because the "let me confirm" protocol moves from Stage 5 into the beta.
- The brain works against both the Claude API and Bedrock (9).
- About one week to build the first test chats with 2-3 agents.
- Style guide from history and exports; the export importer with masking.
- Test set (200-500 chats; we plan 300+) with automatic gates; Langfuse self-hosted.
- *Done when:* drafts pass the gates and are ready within 8 seconds for 95% of messages.

**Stage 4: Hardening and beta (weeks 14-18)**
- Full 7-day soak on three spare numbers: the **launch gate**.
- WAHA (GOWS) fallback proven in staging with two spare numbers.
- AWS me-central-1 production setup across two zones, backups, alert routing (13), 60-second detection test.
- Ban playbook, runbooks (13), terms of service, data processing agreement and lawyer review.
- Beta success and stop rules agreed and written down before the first agent joins (decision Q13).
- Private beta with 10-15 agents from about 5-10 friendly brokerages (r18 counts brokerages, this plan counts agents), each signing the risk acknowledgement and going through the warm-up week. Agents start in Approve mode, and autopilot can be switched on per chat after two weeks (R1).
- *Done when:* the soak passes, 60-70% of drafts are sent with little editing, there are no wrong figures (sent by a person or by autopilot), the autopilot gate has sent no money or commitment message, and there are no bans.
- Rough timing with autopilot in the beta: Stage 3 runs to about week 15-16, and the beta setup to about weeks 16-20 (our guess; it was 14-18).

**Stage 5: More automation (after beta)**: calendar booking (autopilot can offer and book viewing slots), lead stages, Today view, voice-note transcription, portal-lead emails, billing. Let-me-confirm and promise tracking moved into the beta with autopilot.

**Stage 6: Meta Cloud API channel**: Cloud adapter, Embedded Signup v4/v5, webhook pipeline with signature check, the switch state machine (5.3), dual-channel tests T1-T8.

**Stage 7: Native app and teams**: Expo app with iOS share extension, team views, Instagram and Facebook.

---

## 15. Every limitation and risk

Grouped by area. Each line gives the limitation, how bad it is, and what we do about it.

### WhatsApp Web / Baileys
1. **Against WhatsApp's terms**: unofficial client, reverse engineering, automation, proxies (VERIFIED, r08). *Severe; cannot be removed.* → Approve mode by default for new agents, reply-only, limits based on each number's own pattern, warm-up, kill switch, honest terms, Cloud API option later.
1a. **Autopilot raises the ban risk** (D8): WhatsApp's terms forbid automated messaging, and 5-10 spam reports can get a number banned (VERIFIED, review F3). *High.* → Autopilot only replies, never starts conversations; human pace; the number's normal volume; per-chat opt-in after two weeks; it switches off on any warning signal (4.13).
1b. **A wrong or overstepping answer can reach a client with no one checking** (autopilot). *High.* → The autopilot gate (9): only routine messages, "facts or silence", never money or commitments; the gate test must show zero wrongly auto-sent messages; daily hand review during beta; switch-off rule (Q13).
1c. **AI disclosure in autopilot** (Anthropic usage policy, r16). *Medium.* → A built-in disclosure line agents cannot turn off; exact wording checked with the lawyer.
1d. **Autopilot in groups** (D9): a wrong or awkward reply is seen by many people at once, and two agents' assistants could answer each other. *High.* → Separate per-group switch, replies only when addressed, group limits, disclosure on every group reply, AI-to-AI loop guard, switch-off on complaints (4.6); group cases in the gate test set.
2. **Bans are opaque and may be permanent**; appeals are reported to fail often, though no success rate is published (r08). *Severe.* → Ban playbook; never market "automation".
3. **Silent restrictions** (time-lock 463, capping 475) while the session looks healthy; a time-lock can block replies in existing chats too (VERIFIED, r08). *High.* → Poll both, act automatically.
4. **Not-yet-final library** (Baileys 7.0.0-rc14); version 8 is documented as the next migration, with a new auth system (VERIFIED, r01). *High.* → Pin versions, engine seam, swappable login store, WAHA fallback, soak test on every upgrade.
5. **"Connected but deaf" sessions** (open issue #2908) and related hangs (#2913, #2917) (VERIFIED, r03). *High.* → Watchdogs (4.12).
6. **Group messages may not decrypt after a re-link** (open issue #2884, no fix), and possibly after ordinary sends too (issue #2901) (VERIFIED, r03). *High for group-heavy agents.* → Avoid re-links; keep sessions alive; never loop retries on group decryption failures; warn in the re-link flow; test every upgrade on a group-heavy number.
7. **Memory leaks** in rc14 (#2806) (VERIFIED, r03). *Medium.* → Daily recycle.
8. **Retry-counter bug** (#2802) (VERIFIED, r03). *Medium.* → Our own attempt counter.
9. **Phone must open WhatsApp every 14 days** (VERIFIED, r07). *Medium.* → Reminders on day 10 and 13.
10. **Max 4 linked devices**; we take one slot (VERIFIED, r07). *Low-medium.* → Onboarding check.
11. **History depth unknown and one-shot** (r04). *Medium.* → Measure in Stage 0; exports; on-demand paging of 50 at a time.
12. **Media disappears from WhatsApp's servers over time** (VERIFIED, r01). *Medium.* → Download live media at once; re-upload requests.
13. **Phone numbers of group members may never be known** (LIDs) (VERIFIED, r02). *Medium.* → Show names; the person table links ids when seen.
14. **Labels only on the WhatsApp Business app** (VERIFIED, r04). *Low.* → Our own tags for everyone.
15. **A bad `chatModify` can log out all devices** (VERIFIED, r01). *High if triggered.* → Validator; no destructive bulk actions.
16. **Two notifications per message** on the phone (r14). *Low-medium.* → We notify only for ready drafts.
17. **Live location, broadcast lists and WhatsApp Flows** do not work on linked devices (VERIFIED, r07). *Low.*
18. **No published rate or group-size limits** (r02). *Medium.* → Conservative caps; learn from the soak test.
19. **Proxy benefits unproven**; proxies are a privacy exposure (r13). *Medium.* → Datacenter static IPs first; measure.

19a. **App-state (labels, archive, pin, mute) can go stale silently** after Baileys gives up its two retries (VERIFIED, r04). *Medium.* → Our own resync and alert (4.9).
19b. **Send errors 463 and 479** (account restriction; stale device session) appear in message acknowledgements (r03, r19). *High when seen.* → Treat each as an incident.
19c. **Full history needs the device to be named "Desktop"**; a custom name gets less history (VERIFIED, review F1). *Medium.* → Use "Desktop" and explain it to the agent.
19d. **Code 500 is often a mislabelled routine error, recurring about every 50 minutes on rc14** (VERIFIED, review F2). *High if mishandled* (wiping the login forces re-links). → Treat as a normal reconnect (4.11).
19e. **Fake Baileys packages that steal sessions exist**, and the npm name is published by an individual account (VERIFIED, review F7). *Severe if hit.* → Provenance check or build from source, pinned versions, outbound allow-list, linked-device checks.
19f. **Some WhatsApp Business-app accounts cannot link at the moment**, for reasons on WhatsApp's side (issue #2935, VERIFIED, review F6). *Medium.* → A calm failure message, QR fallback, logging.

### Meta Cloud API (later)
20. **No groups**, and the Groups API cannot reach existing groups (VERIFIED, r02, r09). *Severe for our use case.* → Web mode stays for groups.
21. **Phone feature losses** and the unlink at onboarding (VERIFIED, r09). *Medium.* → Checklist; the switch is optional.
22. **UAE Coexistence availability unverified** (r09, r10). *Medium.* → Test on a spare number in Stage 6.
23. **App review and Tech Provider take time** (r09). *Medium.* → Start now.
24. **One-shot 24-hour history sync** (VERIFIED, r09). *Medium.* → Instant-OK webhooks and a queue.
25. **Running both channels on one number is not designed for by Meta** (r10). *High.* → Never both sending.

### Product and operations
26. **The agent's number is their business**: a ban hurts them, and our reputation (r08). *Severe.* → Informed consent, conservative defaults.
27. **Memory per session and cost per agent not yet measured** (r06, r13). First estimate: about $20-40 per agent per month, mostly AI (8.6). *Medium; margins are thin for busy agents.* → Cost controls in 8.6; measured in Stage 0 and beta.
27a. **We have not asked agents whether they accept the ban risk** (review P2). *Severe for the plan as a whole.* → Agent interviews in Stage 0.
27b. **Competitors not reviewed:** other WhatsApp sales and CRM tools in the UAE have not been studied. *Medium.* → A short competitor scan alongside the interviews.
28. **Solo lead bottleneck**: workers type fast, but tests, reviews and real-phone checks are serial. *Medium.* → Front-load tests; automate the soak.
29. **Web push on iPhone needs home-screen install and iOS 16.4+** (VERIFIED, r14). *Low-medium.* → Install guide; native app later.
30. **iPhone web app cannot receive shared files** (VERIFIED, r14). *Low.* → Upload from Files or a laptop.

### AI
31. **No Gulf-dialect benchmark**; Arabic fluency must be proven on our own test set (r16). *Medium.*
32. **AI runs outside the UAE on the Claude API**, whose location choices are only "us" or "global" (VERIFIED, review F10). *Medium (legal).* → Bedrock lists the models in the UAE region; confirm in-region inference (9); zero retention; lawyer.
32a. **Anthropic rate limits per account tier not checked** (r16). *Medium at scale.* → Check before beta; per-agent limiter.
32b. **Masking patterns are untested guesses** until run on real samples; a miss leaks personal data (r15). *Medium.* → Golden test files in Stage 0 Spike C.
32c. **Export de-duplication is approximate** (minute precision, no ids): it can miss true duplicates or merge near-duplicates (r15). *Low-medium.* → The agent confirms gaps; the live copy wins.
33. **Voice-note accuracy for Emirati dialect unknown**; no redaction for `ar-AE` (r16). *Medium.* → Benchmark first.
34. **A model judging fluency can be fooled** by long, fluent text (r20). *Low-medium.* → Human calibration; sent-unedited rate.

### Law
35. **Official UAE law texts not read**; summaries only (r18). *High until the lawyer review.*
36. **Group members did not consent** (r18). *High.* → Per-group opt-in; lawyer.
37. **No legitimate-interests basis** under UAE law (r18). *Medium.* → Consent records; controller/processor split.
38. **Telemarketing rules may cover WhatsApp** (unverified) (r18). *Medium.* → No cold outbound at launch.
38a. **The company's own exposure:** WhatsApp's terms also forbid charging for its services without permission, and WhatsApp states a policy of legal action (VERIFIED, review F8). *High until the lawyer answers.* → Lawyer question; company structure; never market "automation".
38b. **Which data law applies depends on where we and each brokerage are registered** (mainland PDPL vs DIFC/ADGM; VERIFIED, review F9). *Medium.* → Lawyer question before incorporation.

### Research quality
39. Several WhatsApp help-centre pages render empty to automated readers, so some WhatsApp-side numbers (label limits, appeal steps) remain UNVERIFIED (r04, r07, r08).
40. All prices (Claude, AWS, proxies) are snapshots and change (r13, r16).

---

## 16. Strengths of this plan

1. **It does what agents actually need:** groups, their own number, their own voice. No official channel can do this today (r02, r09).
2. **No app-store dependency at launch:** a linked device plus a web app, live as soon as the backend works (r14).
3. **Nothing is lost:** Postgres as the single source of truth, idempotent inserts, per-chat order, dead letters and a catch-up cursor (r03, r11, r17).
4. **Automation the agent controls, with safety built in:** each agent chooses Approve mode or Autopilot per chat; an autopilot gate keeps money and commitments with the agent; reply-only, limits, warm-up, WhatsApp's own warning signals acted on automatically, and a two-level kill switch (r08, D8).
5. **Switchable underneath:** the engine seam (Baileys / WAHA / whatsmeow) and the inbox adapter (Web / Cloud API) mean no single library or channel can kill the product (r05, r06, r10).
6. **Primary chat data is stored in the UAE**, with each agent's data encrypted under their own key. The AI can also be kept in the UAE through Bedrock's in-region mode, if confirmed; otherwise it and some tools run outside the UAE and are covered by contract (r12, r13, r18, review v5).
7. **Accuracy checked in code:** "facts or silence" blocks figures the AI cannot point to (our design, r16).
8. **Cheap to build in volume:** the worker kit's own figures put a small job at about $0.001-0.01, and this plan's research cost $1.04 by the kit's usage log.
9. **Measured, not assumed:** every risky **connector** assumption has a Stage 0 measurement or a soak-test gate, and the pipeline assumptions have chaos drills (13). Its key facts were re-checked against original sources by a separate review (PLAN-REVIEW.md).
10. **Mostly open-source building blocks**, with licences checked (Baileys MIT, WAHA Apache-2.0, chat parser MIT; AGPL avoided) (r05, r06, r15).

---

## 17. Open questions and decisions for you

1. **Send limits:** stay within each number's own normal sending pattern, under a hard ceiling of 25 per hour and 200 per day (our caution, not WAHA's), plus WAHA's 4 per hour per contact (4.13)? Or change them?
2. **Sending hours** for AI-assisted sends: 08:00-22:00 Dubai, with the agent able to override?
3. **History kept:** 12 months for one-to-one and 3 months for groups (4.5)? The lawyer may require less (12).
4. **Read receipts:** mark read only when the agent opens the chat or replies (4.10)?
5. **Groups at launch:** per-group opt-in (recommended), or all groups by default?
6. **Spare numbers:** we need at least 3 spare UAE numbers and phones for the soak, plus 2 for the WAHA fallback test. Who provides them?
7. **Proxies:** start with static UAE datacenter IPs (recommended), or residential from day one?
8. **AI data location:** see Q15.
9. **Beta size and price:** 10-15 agents free; when do we charge? (Check against the cost model in 8.6.)
10. **Who signs the risk acknowledgement:** each agent, the brokerage, or both?

**Added by the review** (strategic choices; not applied until you decide):

11. **How the first beta sends replies. DECIDED 2026-11-29 (D7): Mr. Agent sends itself, automated, from launch.** The review's "send from your phone" proposal was rejected. Sending therefore runs through the full send guard, pacing and limits (4.10, 4.13) from the first beta, and those protections are on the beta's critical path.
12. **Who in a brokerage sees what.** Recommended: each agent's chats are visible only to that agent by default. The brokerage sees leads and statistics, but not message text unless the agent shares a chat. Also decide what happens to chats and leads when an agent leaves. **Must be settled before Stage 1**, because the database security rules depend on it.
13. **Beta success and stop rules, written before beta.** Suggested:
    - **stop Web-mode sending** for everyone if there is any permanent ban in the first 4 weeks, or more than 1 in 15 numbers restricted;
    - **switch all agents to Approve mode** (autopilot off) after any wrong figure or wrongly auto-sent commitment by autopilot, until the cause is fixed;
    - **continue** if at least 40% of drafts are sent with little or no editing by week 4, at least 60% of beta agents still use it weekly, and there are zero wrong prices;
    - the soak-test gates also hold in production for 2 weeks.
14. **Monitoring for beta.** Recommended: start light, because one person runs it. That means CloudWatch in the UAE region, structured logs, Sentry with message text removed, and our own `drafts` table for AI quality and cost. Add Prometheus, Grafana and self-hosted Langfuse (which needs ClickHouse) when there is a team. The alternative is the full set in section 13 from day 1.
15. **Where drafting runs.** Recommended: build for both the Claude API and Amazon Bedrock. Use **Bedrock in-region in the UAE** if the console confirms it for our models and the lawyer prefers UAE processing; otherwise use the Claude API with zero retention, processed in the US or globally.
16. **Beta scope.** With D7 (Mr. Agent sends itself) and D8 (autopilot), the full send path, the autopilot gate and the "let me confirm" protocol are all in the beta, so the beta moves to about weeks 16-20 (our guess). Still open: whether the WAHA fallback proof, self-hosted Langfuse (see Q14) and iPhone share-import move after beta. Moving them would save roughly 1-2 weeks. The soak test stays the launch gate either way.
17. **Autopilot. DECIDED 2026-11-29 (D8):** both modes are offered, Approve mode and Autopilot, chosen by the agent per chat and as a default. Recommended defaults (R1): new agents start in Approve mode for two weeks, then switch chats to autopilot; Mr. Agent suggests switching where drafts are almost always sent unedited.
18. **Autopilot in groups. DECIDED 2026-11-29 (D9): allowed from launch**, switched on per group, with the stricter group rules in 4.6 (replies only when addressed, quoted replies, group limits, disclosure on every reply, AI-to-AI loop guard, switch-off on complaints). The plan had recommended waiting until after the beta.

**Things only a real phone can answer** (Stage 0): history depth with the "Desktop" identity; how the device shows in Linked devices; whether pairing by code works for the WhatsApp Business app (some accounts currently fail, 4.2); memory per session; how often sessions reconnect; how fast a reply on the phone reaches us; whether time-lock and capping ever appear at our volumes.

**Questions for the lawyer** (sections 12 and 15):
1. Can one-to-one chats rely on the "steps before a contract" basis instead of consent?
2. What is the lawful basis for group members' messages?
3. Is processing drafts outside the UAE acceptable, or must it be Bedrock in-region?
4. Where should the company be registered (mainland or a free zone)?
5. What is the company's own exposure under WhatsApp's terms, including the clause against charging for its services and the fact that autopilot sends automatically?
6. Autopilot: does replying automatically count as automated processing clients may object to? Is the disclosure line enough?
7. Retention periods.
8. The DPA, the DPO and breach handling.

---

## 18. Next steps

1. **You:** decide the open questions in section 17, starting with Q12 (brokerage visibility) and Q13 (stop rules).
2. **You:** arrange 10-15 agent conversations (Stage 0 interviews). This is the most important step in the plan.
3. **You:** get 3-5 spare, aged UAE numbers with phones (about one day).
4. **You:** start Meta business verification (Meta Business Settings > Security Centre > Start verification). It runs in the background for later.
5. **You:** find a UAE data-protection lawyer and send them the questions in section 17, with sections 4.13, 12 and 15.
6. **Me (lead) plus workers:** Stage 0. First the prototype safety fixes, then the cost sheet, the AWS checks, the spare-number measurements and the soak harness.

---

## Appendix A: Glossary

| Term | Plain meaning |
|---|---|
| Linked device / companion device | A second screen logged into one WhatsApp account, like WhatsApp Web |
| Baileys | Open-source TypeScript library that acts as a WhatsApp Web linked device |
| WAHA | An open-source server that wraps WhatsApp Web libraries behind a web API; our fallback |
| whatsmeow | A Go library for WhatsApp Web; deep fallback |
| Session | One live linked-device login for one number |
| Auth state | The saved login and encryption keys of a session |
| JID | WhatsApp's address for a chat or person, such as `9715…@s.whatsapp.net` or `…@g.us` for a group |
| LID | An anonymous WhatsApp id that hides a phone number, mostly in groups |
| Pairing code | 8-digit code typed on the phone to link a device, instead of scanning a QR |
| Coexistence | Meta feature letting the WhatsApp Business app and the official API share one number |
| Cloud API | Meta's official hosted WhatsApp API |
| Embedded Signup | Meta's flow for connecting a business number to a provider's app |
| Tech Provider | Meta's status for software companies that onboard other businesses' numbers |
| Webhook | An automatic message one server sends to another when something happens |
| Idempotent | Doing it twice has the same effect as doing it once |
| Row-level security (RLS) | Database rule that each tenant only ever sees its own rows |
| KMS | Amazon's key-management service, which guards the master encryption key |
| Lease / lock | A short-lived "this is mine" marker so only one worker runs a session |
| Backoff with jitter | Waiting longer after each failure, with random spread so retries do not stampede |
| Dead letter | A message parked after repeated failures, so it does not block others |
| PWA | A website you can install on your phone's home screen, with push notifications |
| pgvector | Postgres add-on for searching by meaning |
| Prompt caching | Reusing the unchanged start of an AI prompt to cut cost and time |
| Hybrid search | Searching by meaning and by keywords at once, then merging the two rankings ("reciprocal rank fusion") |
| `SKIP LOCKED` | Database option: "take the next free row, skip rows another worker is holding" |
| `WITH CHECK` | Row-security rule that also blocks writing a row for the wrong tenant |
| Release candidate (rc) | A version that is nearly final but not declared stable |
| 401 / 403 / 440 / 515 | WhatsApp disconnect codes: logged out / banned / replaced by another copy / restart needed (4.11) |
| Time-lock / capping | WhatsApp's temporary limits on sending (4.13) |
| Sender key | The encryption key a person uses for one group |
| Elastic IP | A fixed public internet address rented from AWS; it can be moved between servers |
| Encryption context | Extra data (here, the agent's id) that KMS requires when unlocking a key, so a key can't be unlocked for the wrong agent |
| Provenance | A signed record of which source code and build produced a published package |
| Outbound allow-list | Network rule listing the only places a server may connect to |
| Effort / adaptive thinking | Claude settings for how much the model thinks before answering; more thinking is slower and costs more |
| Structured outputs | A Claude setting that makes the answer follow a fixed JSON shape |
| Refusal | Claude declining to answer a request (`stop_reason: "refusal"`) |
| In-region inference | On Amazon Bedrock, running the model only inside the chosen region (here the UAE) |
| Embedding | A list of numbers that captures a text's meaning, used for search by meaning |
| Click-to-chat | WhatsApp's own link (`wa.me/<number>?text=...`) that opens a chat with a message already typed |
| Revoke | WhatsApp's "delete for everyone" signal |
| Soak test | Leaving the real system running for days to catch rare failures |
| Proxy / egress IP | The internet address our server appears to come from |

## Appendix B: Research notes behind each section

| Note | Topic | Used in |
|---|---|---|
| [r01](research/r01-baileys-core.md) | Baileys capability map | 4.1-4.3, 4.7, 4.8, 4.10, 4.11 |
| [r02](research/r02-baileys-groups.md) | Groups and communities | 1, 4.6, 5.1 |
| [r03](research/r03-baileys-reliability.md) | Reliability, retries, disconnects | 4.3, 4.11, 4.12, 8.2 |
| [r04](research/r04-baileys-history-labels.md) | History sync and labels | 4.5, 4.9 |
| [r05](research/r05-waha.md) | WAHA | 4.15 |
| [r06](research/r06-alternatives.md) | Alternative engines | 4.15 |
| [r07](research/r07-linked-devices.md) | Linked-device rules | 4.1, 4.2 |
| [r08](research/r08-ban-risk.md) | Ban risk and anti-ban policy | 1, 4.13 |
| [r09](research/r09-meta-cloud-api.md) | Meta Cloud API | 5 |
| [r10](research/r10-dual-channel.md) | Web plus Cloud API on one number | 5.2, 5.3 |
| [r11](research/r11-queue-ordering.md) | Pipeline, ordering, queues | 8.2, 8.3 |
| [r12](research/r12-session-storage-security.md) | Login storage and security | 4.4, 11 |
| [r13](research/r13-proxies-hosting.md) | Proxies and hosting | 4.3, 4.14, 8.5 |
| [r14](research/r14-phone-and-notifications.md) | Phone, PWA, push | 6 |
| [r15](research/r15-chat-export.md) | Chat-export import | 10 |
| [r16](research/r16-ai-drafting.md) | AI drafting | 9 |
| [r17](research/r17-realtime-api.md) | API and live updates | 8.3, 8.4, 11 |
| [r18](research/r18-uae-compliance.md) | UAE law | 12 |
| [r19](research/r19-spike-gap-analysis.md) | Prototype gap analysis | 2, 4.3, 14 |
| [r20](research/r20-observability-testing.md) | Testing and monitoring | 13 |
| [PLAN-REVIEW.md](PLAN-REVIEW.md) | Eight-viewpoint review; the source of all v4.1 changes | throughout |
| [v1-v6](research/verify/) | Worker source checks of the plan's key facts (Baileys source and issues, WhatsApp/Meta, WAHA, infrastructure, security and law) | throughout ("review F1-F14", "review v5") |
