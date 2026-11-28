# R19 spike gap analysis: `context/wa-connector-spike.ts` vs a production connector

## Summary

Our prototype connector `context/wa-connector-spike.ts` links one WhatsApp number with Baileys 7.0.0-rc14, writes every event it sees to `data/events.jsonl`, and exposes `/status`, `/labels`, `/send` and `/label` on `127.0.0.1:3001`. It is a good demo and a bad production base. Counting only what the code does (not what it would need), it covers 5 of the ~22 capabilities a connector for hundreds of agents needs, and even those 5 are partially wrong.

The five things it gets right: shortcut backoff reconnect capped at 60 s (`connect()` in the spike), a logged-out branch that does exist (but exits the process), `markOnlineOnConnect: false` so the agent's phone keeps getting notifications, labels decoding (`labels.edit`, `labels.association`), and a QR plus pairing-code link flow. Everything else — authentication of the control plane, encrypted auth storage, a message store for retries, media to S3, history, chats/contacts/groups mirror, LID mapping, receipts, presence, a watchdog, rate limiting, per-session proxies, metrics, idempotency, and multi-session isolation — is missing. My estimate for a production-grade connector for 100–300 agents is **10–14 developer-weeks** (our guess, UNVERIFIED), which is larger than the 6–10 weeks the build plan currently assumes (`context/BUILD-PLAN-v3.md` line 83).

The most dangerous gap is not technical. A single status-1 web page open in the agent's browser can make this process (a) send a WhatsApp message from the agent's number and (b) write it into our logs, because the control API has no token, no origin check, and no `content-type` check. `context/BUILD-PLAN-v3.md` line 65 lists this as an open problem, so the plan knows about it but has not priced the fix.

## Findings

Method: I read `context/wa-connector-spike.ts` line by line (259 lines), then `context/docker-compose.yml`, `context/init.sql`, `context/BUILD-PLAN-v3.md`, the vendored Baileys type declarations under `vendor/baileys/lib`, the vendored README, the online README, and the Baileys documentation site. Every gap below has the same four fields: what is missing or wrong, why it matters, the exact Baileys API/option/event/type with its `.d.ts` path, and the effort (small / medium / large).

### 0. Ground truth used throughout

- The vendored library is `baileys` version `7.0.0-rc14` (`vendor/baileys/package.json` read with `node -p`, output `baileys 7.0.0-rc14`). VERIFIED (vendor/baileys/package.json)
- `makeWASocket` takes `UserFacingSocketConfig`, i.e. `Partial<SocketConfig> & { auth: AuthenticationState }`. So every option discussed here is optional and undefined means "use the default". VERIFIED (vendor/baileys/lib/Types/index.d.ts)
- The full option list I cite from is the `SocketConfig` type in `vendor/baileys/lib/Types/Socket.d.ts` (lines 33–135). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- The full event list is `BaileysEventMap` in `vendor/baileys/lib/Types/Events.d.ts` (lines 12–188). VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- Baileys never reconnects on its own; the app must handle `connection.update`. VERIFIED (https://baileys.wiki/advanced/troubleshooting.md)
- `useMultiFileAuthState` is explicitly "not recommended for deployment in production" by its own type comment and by the docs. VERIFIED (vendor/baileys/lib/Utils/use-multi-file-auth-state.d.ts) and VERIFIED (https://baileys.wiki/authentication/session-management.md)
- `DisconnectReason` numeric codes: `connectionClosed 428`, `connectionLost 408`, `connectionReplaced 440`, `timedOut 408`, `loggedOut 401`, `badSession 500`, `restartRequired 515`, `multideviceMismatch 411`, `forbidden 403`, `unavailableService 503`. Note `connectionLost` and `timedOut` are the same number. VERIFIED (vendor/baileys/lib/Types/index.d.ts lines 26–37)
- Defaults that matter: `connectTimeoutMs` 20 000, `defaultQueryTimeoutMs` 60 000, `keepAliveIntervalMs` 30 000, `retryRequestDelayMs` 250, `generateHighQualityLinkPreview` false. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- History stall detection constant `HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120000`, `UPLOAD_TIMEOUT = 30000`, `INITIAL_PREKEY_COUNT = 812`, `MIN_PREKEY_COUNT = 5`. VERIFIED (vendor/baileys/lib/Defaults/index.d.ts lines 64–68)

### 1. Control API has no auth and accepts any content type (critical, cross-site)

**What is wrong.** `createServer(async (req, res) => ...)` in the spike (line 215) binds `127.0.0.1` but does no authentication of any kind. `body(req)` (line 209) reads the raw request stream and calls `JSON.parse`, so it accepts `text/plain`, `application/x-www-form-urlencoded` and anything else. `POST /send` (line 232) takes `{to, text}` and calls `sock.sendMessage`. There is no `Origin` check, no `Host` check, no CSRF token, no per-agent identity, and no size limit on the body.

**Why it matters.** `127.0.0.1` is not a security boundary. Any web page the agent visits can `fetch('http://127.0.0.1:3001/send', {method:'POST', mode:'no-cors', body: '{"to":"9715…","text":"…"}'})`. In `no-cors` mode the browser sends a request with content type `text/plain`; a server that accepts any type and ignores `Origin` will execute it. Result: a malicious web page sends WhatsApp messages from an agent's real number — instant ban risk and a real reputational incident. It also lets any local process (or another agent's browser on a shared laptop) operate any session. The build plan lists this at `context/BUILD-PLAN-v3.md` line 65 and proposes a token plus an `Origin` reject at line 70, which is the right direction but is not in the code.

**Exact fix.** Keep the request-scoped API internal: `POST /v1/sessions/:sessionId/messages` called only by our backend, not by the browser. Require header `Authorization: Bearer <session-scoped token>` minted by the backend, compare with `crypto.timingSafeEqual`, check `Content-Type: application/json` exactly, reject any request that has an `Origin` header at all, cap body at e.g. 64 KiB, and bound the listener to a private network interface or a Unix socket/unix-domain proxy rather than a port on the agent's laptop. There is no Baileys API for this part; the relevant Baileys detail is only that `sendMessage` (vendor/baileys/lib/Socket/messages-send.d.ts line 36) takes the JID the caller supplies, so validate the JID with `isPnUser`/`isLidUser`/`isJidGroup` from `vendor/baileys/lib/WABinary/jid-utils.d.ts` before sending.

**Effort.** Small (1–2 days) for token + origin + content type + size limit; medium overall because the connector should stop hosting an HTTP server per agent and instead be a worker driven by Redis.

### 2. `data/events.jsonl` stores plaintext, including group chats, in one unbounded file

**What is wrong.** `record()` (line 54) does `JSON.stringify(...)` of the event and `appendFileSync` to `data/events.jsonl`. `messages.upsert` writes `text: textOf(m)` (line 173), plus the raw `chat`, `sender`, and `pushName`. Groups are included (line 177 prints " (group)"). `sent_by_api`, `label_*`, `pairing_code` (line 116) and `disconnected` lines follow. There is no rotation, no retention delete, no per-agent separation, no encryption, and no privacy gate. Personal chats and group chats are all written forever, next to the auth folder on the same disk.

**Why it matters.** This is client personal data (phone numbers, names, prices, locations) written unencrypted to a developer machine, outside Postgres and outside the row-level security model we built (`context/init.sql`). It bypasses the privacy gate the build plan promises (`BUILD-PLAN-v3.md` lines 160, 173, 301). It also leaks `pairing_code` and `me` (the agent's own number) which are sensitive. And the plan's goal of "data stored in the UAE" (`BUILD-PLAN-v3.md` line 302) is not met on a laptop with a plain file.

**Exact fix.** Remove the JSONL sink entirely. Each event should be turned into a prototype message and published to Redis Streams (one stream per session) for the backend to consume and write to Postgres. Correlate events with `m.key.id` (WAMessageKey.id, vendor/baileys/lib/Types/Message.d.ts lines 18–26), `m.messageTimestamp`, and `m.key.remoteJid`. Use `BufferJSON` when serialising any proto object (docs warning for v7 protobufs at https://baileys.wiki/migration/v7.md). Logs should carry counts and IDs, never `textOf(m)`.

**Effort.** Small to remove, medium to replace with a durable outbox.

### 3. Single session only: one global `sock`, one `state` object, one auth folder

**What is wrong.** Module-level `let sock: WASocket | null`, a single `state` object, `const AUTH_DIR = '.wa-auth'`, and one `PORT` (`PORT=3001`). `connect()` overwrites the global `sock`; on reconnect the old socket is never `end()`ed (see item 15).

**Why it matters.** "Hundreds of agents" means hundreds of linked devices, each with its own `AuthenticationState`, its own Signal sessions, its own TCP/WebSocket and its own IP. A single process with module globals cannot host more than one number without sharing credentials and event listeners. Baileys itself is fine with this: each `makeWASocket()` call is independent and takes its own `auth` (vendor/baileys/lib/Types/index.d.ts line 15). VERIFIED (vendor/baileys/lib/Types/index.d.ts)

**Exact fix.** One connector process per session (or a pool with a hard cap of e.g. 25–50 sockets per process), each with `sessionId`, keyed auth state, keyed event handlers, and a supervisor. Because a single socket has a single `getMessage`, `cachedGroupMetadata`, `shouldIgnoreJid` and `logger`, all of these must be closures over the session ID; they cannot be shared globals. `shouldIgnoreJid: (jid: string) => boolean | undefined` (vendor/baileys/lib/Types/Socket.d.ts line 114) is the per-session privacy switch.

**Effort.** Large (2–3 weeks: process model, supervision, session registry, deployment).

### 4. File-based auth state instead of a database-backed store

**What is wrong.** `useMultiFileAuthState(AUTH_DIR)` (line 84) writes `creds.json` plus per-key JSON files into `.wa-auth/` on the local disk, unencrypted. `sock.ev.on('creds.update', saveCreds)` (line 105) is correct, but the storage is local and plaintext.

**Why it matters.** These files are the full identity of the agent's WhatsApp account: `AuthenticationCreds` includes `noiseKey`, `signedIdentityKey`, `signedPreKey`, `advSecretKey`, `registrationId`, `me`, and `SignalDataTypeMap` keys of type `prekey`, `session`, `sender-key`, `lid-mapping`, `device-list`, `tctoken` (vendor/baileys/lib/Types/Auth.d.ts lines 46–85). Anyone who copies the folder can act as that linked device. The docs say it is not for production and does heavy disk I/O, and the FAQ repeats it. VERIFIED (https://baileys.wiki/faq.md) Multiple sessions on one server also cannot share a folder.

**Exact fix.** Implement `AuthenticationState` (vendor/baileys/lib/Types/Auth.d.ts lines 112–115) over Postgres or Redis plus KMS-encrypted S3: `creds` in a per-session row, `keys.get(type, ids)` and `keys.set(data)` in a key table keyed by `(session_id, key_type, key_id)`, wrapped in `makeCacheableSignalKeyStore(state.keys, logger)` (vendor/baileys/lib/Utils/auth-utils.d.ts line 9) and `sock.authState.keys.transaction` semantics. Persist `keys.set` before returning, as the README warns (vendor/baileys/README.md lines 303–307). The v7 migration note adds: the store must support `lid-mapping`, `device-list`, `tctoken` keys. VERIFIED (https://baileys.wiki/migration/v7.md)

**Effort.** Medium (1 week including encryption and rotation).

### 5. No message store → no `getMessage`, so retries and poll decryption fail

**What is wrong.** `makeWASocket({...})` (line 93) passes no `getMessage`. The spike stores a text string in the JSONL file, not a retrievable `proto.IMessage`.

**Why it matters.** When a recipient's device cannot decrypt our message, WhatsApp sends a retry receipt and Baileys must re-send the original ciphertext, which it can only do by calling `getMessage(key)`. Without it the sender sees "this message can take a while" and the message can be lost. The same callback is needed to decrypt poll votes (`messages.update` with `pollUpdates`) and to answer `requestPlaceholderResend`. VERIFIED (https://baileys.wiki/faq.md) VERIFIED (https://baileys.wiki/advanced/troubleshooting.md)

**Exact fix.** Add `getMessage: async (key: WAMessageKey) => Promise<proto.IMessage | undefined>` to `SocketConfig` (vendor/baileys/lib/Types/Socket.d.ts lines 126–131) backed by Postgres `messages(session_id, chat_jid, msg_id, from_me, content bytea)`, storing the normalized inner message (e.g. through `normalizeMessageContent`/`extractMessageContent`, vendor/baileys/lib/Utils/messages.d.ts lines 34–39). Also set `msgRetryCounterCache: CacheStore` (Socket.d.ts lines 84–87; Redis-backed) and `maxMsgRetryCount` (default 5), and optionally `enableRecentMessageCache` and `enableAutoSessionRecreation` (Socket.d.ts lines 105–108). Track retry statistics from `sock.messageRetryManager` (`RetryStatistics`, vendor/baileys/lib/Utils/message-retry-manager.d.ts lines 18–25).

**Effort.** Medium (3–5 days plus schema and backfill).

### 6. No media download to S3, and media messages become useless text

**What is wrong.** `textOf()` (lines 59–73) turns an image into its caption, a document into its filename, audio into `[voice/audio]`, stickers into `[sticker]`, and any unhandled type into its proto key name. Nothing is downloaded. There is no S3 client, although `docker-compose.yml` already runs SeaweedFS on port 9000 (`context/docker-compose.yml` lines 32–44).

**Why it matters.** Dubai real estate runs on photos, floor plans, PDFs and voice notes. A lead who sends a voice note gets `[voice/audio]`; a listing brochure becomes a filename. The AI cannot draft a reply about something it cannot see, and the agent cannot view it in our app. Worse, WhatsApp expires media on its servers after a period, so "download later" may return HTTP 404 and only a `reuploadRequest` to another linked device recovers it. VERIFIED (https://baileys.wiki/advanced/troubleshooting.md)

**Exact fix.** On `messages.upsert`, if `getContentType(m.message)` is a media type, call `downloadMediaMessage(msg, 'buffer' | 'stream', {}, { logger, reuploadRequest: sock.updateMediaMessage })` (vendor/baileys/lib/Utils/messages.d.ts lines 80–87) — this is exactly the shape the README shows (vendor/baileys/README.md lines 736–756) — and stream to S3 with `@aws-sdk/lib-storage` `Upload` (no Baileys API for S3). Use `extensionForMediaMessage(message)` (vendor/baileys/lib/Utils/messages-media.d.ts line 98) for the file extension and `mediaMessageSHA256B64` (line 33) as the content hash for dedupe. Handle `messages.media-update` (vendor/baileys/lib/Types/Events.d.ts lines 65–72) for late arriving media. Persist the message row first, media second, so a failed download can be retried from a queue.

**Effort.** Medium (1 week including S3 layout, signed URLs, virus scanning for documents).

### 7. No history sync handling at all

**What is wrong.** The spike sets `syncFullHistory: false` (line 99) and never listens for `messaging-history.set`. As a result the first 180 days of the agent's existing chats are not mirrored.

**Why it matters.** On first link, the agent's chat list in our app would be empty except for new traffic. The build plan wants live mode to mirror chats (`BUILD-PLAN-v3.md` line 243), and "no missed messages" is a Stage-0 success criterion. History also seeds the AI's context. The event arrives asynchronously and can be large, so ignoring it means memory/backpressure problems are never discovered in the spike.

**Exact fix.** Decide deliberately: `syncFullHistory: true` with `browser: Browsers.macOS('Desktop')` for extended history (child socket doc at https://baileys.wiki/advanced/history-sync.md), or `shouldSyncHistoryMessage: (msg: proto.Message.IHistorySyncNotification) => boolean` (Socket.d.ts lines 74–75) to select types via `PROCESSABLE_HISTORY_TYPES` (vendor/baileys/lib/Defaults/index.d.ts line 30). Handle `messaging-history.set` (`{chats, contacts, messages, lidPnMappings, isLatest, progress, syncType, pastParticipants, chunkOrder}` — Events.d.ts lines 18–29), `messaging-history.status` (`complete` or `paused`, and `explicit` when progress 100 was seen — lines 31–41), and the per-chunk buffer with `ev.process(handler)` or `ev.buffer()/flush()` (vendor/baileys/lib/Utils/event-buffer.d.ts lines 11–29). For older messages on demand use `sock.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp)` with count max 50 (vendor/baileys/lib/Socket/messages-recv.d.ts line 11; README lines 935–946).

**Effort.** Medium (4–6 days, mostly backpressure and idempotent upserts).

### 8. No chats, contacts or groups mirror

**What is wrong.** The spike ignores `chats.upsert`, `chats.update`, `chats.delete`, `contacts.upsert`, `contacts.update`, `groups.upsert`, `groups.update`, `group-participants.update`, `blocklist.set`, `blocklist.update`, `settings.update`, `chats.lock`. `state.labels` keeps labels in a `Map` only. Group names, participants, and mute/archive state never reach our system.

**Why it matters.** Our app needs a chat list with names and avatars, group names, and the agent's archive/mute choices to avoid resurfacing chats the agent deliberately muted. It also needs group participant lists to resolve `m.key.participant`. And sending in a group without cached metadata hits the rate limit, per the FAQ. VERIFIED (https://baileys.wiki/faq.md)

**Exact fix.** Mirror these events into Postgres: `chats.upsert`, `chats.update`, `chats.delete`, `contacts.upsert`, `contacts.update` (Events.d.ts lines 42–57), `groups.upsert`, `groups.update`, `group-participants.update` (lines 89–99), `blocklist.set`/`blocklist.update` (117–123). Use `Contact` (`id`, `lid`, `phoneNumber`, `name`, `notify`, `username`, `verifiedName`, `imgUrl`, `status` — vendor/baileys/lib/Types/Contact.d.ts lines 1–25) and `GroupMetadata` (vendor/baileys/lib/Types/GroupMetadata.d.ts). Seed with `sock.groupFetchAllParticipating()` (vendor/baileys/lib/Socket/groups.d.ts lines 44–46) and `sock.groupMetadata(jid)` (line 6). Provide `cachedGroupMetadata: async (jid) => GroupMetadata | undefined` (Socket.d.ts lines 132–133) from Redis with a 5-minute TTL as the README demonstrates (vendor/baileys/README.md lines 249–268).

**Effort.** Medium (1 week), plus the cache.

### 9. No LID mapping: group participants and senders stay as opaque `@lid`

**What is wrong.** The spike's `sender` field is `m.key.participant ?? jid` (line 170). In Baileys 7, group participant fields are typically LIDs and the phone number lives in `participantAlt` (`MessageKey.participantAlt`, vendor/baileys/lib/Types/Message.d.ts lines 18–26). VERIFIED (https://baileys.wiki/concepts/jids.md) The spike never reads `participantAlt` or `remoteJidAlt`, never listens for `lid-mapping.update` (Events.d.ts line 46), and never uses `sock.signalRepository.lidMapping`.

**Why it matters.** The same client would appear twice — once as `…@lid` in a group and once as `…@s.whatsapp.net` in a direct chat — so the AI would not recognise an existing lead across a group and the direct thread. Sending to an un-resolved LID can create a second Signal session and increase ban risk. `getPNForLID` only works for pairs Baileys already cached, so missing the `lid-mapping.update` event loses data permanently. VERIFIED (https://baileys.wiki/migration/v7.md)

**Exact fix.** Persist `lid-mapping.update` (`LIDMapping {pn, lid}` — vendor/baileys/lib/Types/Auth.d.ts lines 22–25) and the `lidPnMappings` field of `messaging-history.set` into a `contact_identities(session_id, pn, lid)` table. Resolve with `sock.signalRepository.lidMapping.getLIDForPN(pn)`, `getLIDsForPNs(pns)` and `getPNForLID(lid)` (vendor/baileys/lib/Signal/lid-mapping.d.ts lines 11–17). Store both `key.remoteJid` and `key.remoteJidAlt` on every message, plus `addressingMode` (`WAMessageAddressingMode.PN | LID`, vendor/baileys/lib/Types/Message.d.ts lines 43–46).

**Effort.** Small to medium (2–3 days).

### 10. No read receipts or presence control

**What is wrong.** The spike never calls `readMessages`, `sendReceipt`, `sendPresenceUpdate` or `presenceSubscribe`. The agent's phone therefore shows every mirrored chat as unread on the linked device's behalf, and our app has no typing indicator.

**Why it matters.** If we mark chats read while the agent is asleep, the client sees blue ticks at 3 a.m. — a sales disaster. If we never mark read, the agent's phone shows hundreds of unread. Both behaviours must be an explicit per-agent setting. Presence matters for "Mr. Agent is drafting", and `composing` needs repeating every ~10 s. VERIFIED (https://baileys.wiki/features/presence.md)

**Exact fix.** Mark read only on explicit agent action: `sock.readMessages([key])` or `sock.sendReceipts(keys, 'read')` (vendor/baileys/lib/Socket/messages-recv.d.ts lines 21–23). For typing, `sock.sendPresenceUpdate('composing', jid)` then `'paused'` (vendor/baileys/lib/Socket/chats.d.ts line 39; `WAPresence = 'unavailable' | 'available' | 'composing' | 'recording' | 'paused'`, vendor/baileys/lib/Types/Chat.d.ts line 17). Subscribe to contact presence with `presenceSubscribe(jid)` (chats.d.ts line 40) and read `presence.update` (Events.d.ts lines 50–55). Expose `updateReadReceiptsPrivacy(value: WAReadReceiptsValue)` and `fetchPrivacySettings()` (chats.d.ts lines 34, 60) so the agent's WhatsApp privacy setting is honoured, not changed silently.

**Effort.** Small (2–4 days).

### 11. Logged-out handling deletes credentials and kills the process

**What is wrong.** On `DisconnectReason.loggedOut` the spike does `rmSync(AUTH_DIR, {recursive: true, force: true})` then `process.exit(1)` (lines 142–146). The comment says "restart to link again", i.e. recovery is manual.

**Why it matters.** For hundreds of agents, one logged-out number would kill the process hosting every other number in it. It also destroys evidence before support can see what happened, and it removes the ability to show the agent a "re-link your WhatsApp" screen — the build plan explicitly wants a health light of "connected, reconnecting or unlinked" (`BUILD-PLAN-v3.md` line 212) and a re-link flow (line 244).

**Exact fix.** In `connection.update` on `close` with `(lastDisconnect?.error as Boom)?.output?.statusCode === DisconnectReason.loggedOut` (401), set session state to `unlinked`, keep credentials in a `revoked` state for audit, emit a `session.unlinked` backend event that pushes a re-link prompt to the agent's phone app, and do not exit. Re-link is a fresh `makeWASocket` with a fresh auth state plus `requestPairingCode(phoneNumber, customPairingCode?)` (vendor/baileys/lib/Socket/chats.d.ts line 111). The docs explain 401 explicitly as "user actively logged out, reconnecting will not help". VERIFIED (https://baileys.wiki/advanced/troubleshooting.md solution)

**Effort.** Small (1–2 days) but only meaningful once item 3 (multi-session) exists.

### 12. No watchdog for a "zombie" session

**What is wrong.** The only liveness signal is the WS `connection.update`. If the socket stays `open` but WhatsApp silently stops delivering (stalled stream, expired media hosts, stalled history), the spike never notices. There is no `sock.ws.isOpen`, no keep-alive deadline, no `connectionLost` handling beyond the generic backoff, and no restart if `connection === 'open'` but `receivedPendingNotifications` never becomes true (the field exists in `ConnectionState`, vendor/baileys/lib/Types/State.d.ts line 27).

**Why it matters.** A silent session is worse than a disconnected one: webhooks stop, the agent's app shows "connected", and leads go unanswered. `DisconnectReason.connectionReplaced` (440) and `forbidden` (403) also warrant stopping retries rather than looping.

**Exact fix.** A supervisor with per-session state machine: `starting → connecting → syncing → online → degraded → reconnecting → unlinked`. Check every 30 s: `sock.ws.isOpen`, time since last `messages.upsert`/`creds.update`/ping, and `receivedPendingNotifications`. Handle every code from `DisconnectReason` (vendor/baileys/lib/Types/index.d.ts lines 26–37) with a table: 401 stop and unlink; 515 reconnect immediately (the spike already does this at line 148); 440 stop other retries and alert (another device took over); 500 badSession recount and restart the auth store; 403 forbidden stop; 428/408/503 exponential backoff with jitter. Also `sock.end(undefined)` the old socket on every reconnect. The library does not reconnect by itself. VERIFIED (https://baileys.wiki/advanced/troubleshooting.md)

**Effort.** Medium (3–5 days plus the ops runbook).

### 13. No rate limiting and no human-like send delays

**What is wrong.** `POST /send` calls `sock.sendMessage` immediately, with whatever text, at whatever rate the caller chooses. There is no per-chat debounce, no per-minute cap, no jitter, no typing-before-send, and no "don't send at 03:00 Dubai time" rule.

**Why it matters.** WhatsApp bans accounts for automated-looking behaviour, and the plan commits to human pacing and the UAE telemarketing window of 09:00–18:00 (`BUILD-PLAN-v3.md` lines 274–275). Group sends are especially expensive because each send fetches the participant list. VERIFIED (https://baileys.wiki/faq.md) A burst from our approval screen — the agent approving several drafts quickly — would look exactly like a bot.

**Exact fix.** Put a Redis token bucket per session and per chat in front of `sendMessage`; add `sendPresenceUpdate('composing', jid)`, wait proportional to text length (e.g. 40 ms/char, 2–6 s, with jitter), then `('paused', jid)`, then `sendMessage`. Enforce the 09:00–18:00 Dubai window and UAE public holidays in code. Pass `cachedGroupMetadata` before any group send (see item 8). For quoted replies use `{ quoted: WAMessage }` in `MiscMessageGenerationOptions` (vendor/baileys/lib/Types/Message.d.ts lines 242–259) so an AI reply never looks like an unthreaded cold message. Also respect server-side throttles: watch `fetchNewChatMessageCap()` (`NewChatMessageCapInfo`, vendor/baileys/lib/Types/State.d.ts lines 87–96) and `fetchAccountReachoutTimelock()` plus `ConnectionState.reachoutTimeLock` (State.d.ts lines 38–47) and pause when either is active.

**Effort.** Medium (1 week including the cap/timelock handling).

### 14. No per-session proxy

**What is wrong.** `WA_PROXY` is read once at module load (line 37) and shared by the single socket, with `agent` and `fetchAgent` both set to it (lines 100–101). With many sessions in one process, all share that one proxy, or, if unset, all share the server's IP.

**Why it matters.** Hundreds of linked devices on one datacentre IP in AWS me-central-1 is a pattern WhatsApp's abuse system detects. Also, every agent's traffic shares an IP, so a block on one takes down all. The plan promises "one UAE IP per number" (`BUILD-PLAN-v3.md` line 242).

**Exact fix.** Per-session proxy from a pool (sticky), passed as `agent: Agent` for the WebSocket and `fetchAgent: Agent` for media upload/download (both in vendor/baileys/lib/Types/Socket.d.ts lines 46–57). Also pass the proxy to `downloadMediaMessage` via `MediaDownloadOptions.options` and to `fetchLatestBaileysVersion` fetches: `options: RequestInit` (Socket.d.ts line 125). Do not call `fetchLatestBaileysVersion()` on every start (the docs recommend staying one or two versions behind; https://baileys.wiki/faq.md) — cache it and update weekly.

**Effort.** Small (2–3 days) once the process-per-session model exists.

### 15. No metrics or health endpoint worth the name

**What is wrong.** `/status` returns the global `state` object, including all labels converted to a count. There are no counters in a metrics format, no latency histograms, no per-event queue depth, no readiness/liveness split, and no auth on the endpoint. `counts` (line 50) lives only in memory and is lost on restart.

**Why it matters.** For hundreds of sessions the questions that matter are per session: is it connected, how long since the last inbound event, how big is the backlog, how many retries, how many 401s today, how often does WhatsApp send `stream:error`. None are answerable. The build plan's 7-day test (`BUILD-PLAN-v3.md` line 221) needs these numbers.

**Exact fix.** `GET /healthz` (liveness, always 200) and `GET /readyz` (only when all assigned sessions are at least `syncing`), both token-protected or on a private port. Expose Prometheus text on `:9464` with counters `wa_events_total{event,type}`, `wa_messages_in_total`, `wa_messages_out_total`, histograms `wa_event_lag_seconds`, `wa_send_latency_seconds`, gauges `wa_sessions{state}`, and `wa_retries_total`. Read `sock.ws.readyState` and `ConnectionState.receivedPendingNotifications` for state. Feed Baileys' own `logger: pino` at `debug` only when a session is in "diagnose" mode, since debug logs every binary node (https://baileys.wiki/advanced/troubleshooting.md).

**Effort.** Small (2–3 days).

### 16. No idempotency at any layer

**What is wrong.** Every `messages.upsert` writes another JSONL line even if the same `m.key.id` already arrived (which happens on reconnect, history replay, `'append'` vs `'notify'` type (`MessageUpsertType`, vendor/baileys/lib/Types/Message.d.ts line 299), and `requestId` flows). `POST /send` has no idempotency key, so a retried HTTP request sends the message twice.

**Why it matters.** Duplicates break the AI context, inflate "sent" analytics, and can double-charge clients. The plan's "no duplicated messages" goal (`BUILD-PLAN-v3.md` line 20) cannot be met by a log file. For outbound, our own "agent approved draft #123" retry must not send twice.

**Exact fix.** Inbound: upsert on `(session_id, remote_jid, msg_id)` unique index in Postgres; the writer must be an `INSERT ... ON CONFLICT DO NOTHING` consumer of a Redis Stream with consumer groups (at-least-once, so dedupe is required). Outbound: require `Idempotency-Key` from our backend, store `(session_id, idempotency_key) → wa_message_id` before calling `sendMessage`, and if a retry arrives after a crash, first look the key up then call `getMessage` (item 5) / check `messages.update` status. Baileys `key.id` (WAMessageKey.id) is the only stable message identifier; there is no Baileys-level idempotency option.

**Effort.** Medium (3–4 days across connector and backend).

### 17. Smaller defects found line by line in the spike

- `textOf()` returns `Object.keys(msg)[0]` for unknown content. For a `reactionMessage` or `protocolMessage` (revoke, ephemeral change) this writes a fake "message" into the log. Fix: use `getContentType(msg)` (vendor/baileys/lib/Utils/messages.d.ts line 27) and `extractMessageContent`/`normalizeMessageContent` (lines 34–39), and ignore protocol messages. Effort: small. VERIFIED (vendor/baileys/lib/Utils/messages.d.ts)
- `toJid()` (line 75) builds `${digits}@s.whatsapp.net` from unvalidated input; `"abc"` becomes `@s.whatsapp.net`. There is no UAE country-code check and no `onWhatsApp` verification. Fix: `sock.onWhatsApp(...numbers)` (vendor/baileys/lib/Socket/chats.d.ts lines 118–121) and send to the returned `result.jid`. Effort: small.
- `messages.upsert` handler ignores `type === 'append'` other than logging, and ignores `requestId`. Append events are history, so they should go to the history pipeline, not the live pipeline. Effort: small. VERIFIED (vendor/baileys/lib/Types/Events.d.ts lines 73–82)
- The `messages.update` handler writes the entire `u.update` object, which can include raw poll ciphertext; it should map only `WAMessageUpdate.update.status` and `pollUpdates` (vendor/baileys/lib/Types/Message.d.ts lines 301–304). Effort: small.
- `pairingRequested` (line 107) is per-`connect()` call, so a reconnect loop can spam `requestPairingCode`. Also the phone number is recorded in plaintext (line 116). Effort: small.
- No `makeCacheableSignalKeyStore` around the file store (vendor/baileys/lib/Utils/auth-utils.d.ts line 9), so every message does disk reads. Effort: small. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- `version` comes from `fetchLatestBaileysVersion()` on every connect (line 88). The FAQ advises against always using the latest. Effort: small. VERIFIED (https://baileys.wiki/faq.md)
- The QR PNG is written to `data/qr.png` (line 118) — fine for a spike, wrong for hundreds of agents (the QR is a credential; it must be delivered only to the owning agent over an authenticated socket, never to disk).
- No handling of `call` (WACallEvent) or `call` rejection (`sock.rejectCall`), so incoming calls to the agent's number while a linked device is "available" can ring forever. Effort: small. VERIFIED (vendor/baileys/lib/Types/Events.d.ts line 125). VERIFIED (vendor/baileys/README.md lines 766–772)
- Not an ESM check: Baileys 7 is ESM-only, so the connector package must set `"type": "module"`. VERIFIED (https://baileys.wiki/migration/v7.md)

### 18. Review of `context/docker-compose.yml`

- Postgres uses `pgvector/pgvector:pg17` and maps host port 55432 → container 5432 (`docker-compose.yml` lines 5–11). That matches "Postgres 17 + pgvector" and the plan's note that 5432 is taken (line 62). Correct. VERIFIED (context/docker-compose.yml)
- The init script is mounted from `./infra/postgres/init.sql` (line 14), which does not exist in this repo (which has `context/init.sql`). Docker will create a directory at that path if the file is missing and Postgres will then fail or skip the script depending on version. The connector will then have no `app_user`, no `vector` extension, no `pg_trgm`/`citext`. This is a wrong plan assumption worth flagging: the compose file and the SQL file live in different places. VERIFIED (context/docker-compose.yml line 14) vs VERIFIED (context/init.sql)
- S3 is SeaweedFS 4.55 with credentials in `infra/s3/s3.json` (lines 33–44) — a file not in this repo either. In AWS the connector must target real S3 in me-central-1 with IRSA, not static keys.
- Redis runs `--appendonly yes` on port 6379 (lines 21–30). AOF is fine for a dev box but is not a queue guarantee; production should use separate Redis instances for cache (auth keys, group metadata) and Streams (the message outbox), so an `FLUSHALL` for cache does not wipe the outbox.
- No `session_id` / tenancy columns anywhere in the plan's DB; `context/init.sql` grants `app_user` `SELECT, INSERT, UPDATE, DELETE` on all tables by default privileges (line 15) and expects RLS keyed on `app.account_id` (lines 6–7). The connector, when it becomes a producer, will need its own role that can only `INSERT` into the outbox table for the sessions it owns, otherwise a bug in one session's process can read another agent's messages. This is a plan gap, not just a code gap. VERIFIED (context/init.sql)
- No object-store bucket naming, lifecycle rule (for retention of media), or encryption configuration is stated; the connector plan at `BUILD-PLAN-v3.md` line 243 says "media to S3" without retention. UAE PDPL retention for client media is the open question.

### 19. Review of `context/init.sql`

- `CREATE EXTENSION vector, pg_trgm, citext` (lines 2–4) is right for semantic search and fuzzy name matching, but `pgcrypto` is missing, which the connector will need for `gen_random_uuid()` and for `pgp_sym_encrypt`-style column encryption of auth blobs if done in SQL. VERIFIED (context/init.sql)
- `app_user` is `LOGIN PASSWORD 'app_user_dev' NOBYPASSRLS` (line 10) with a hard-coded password in a file that will be committed. Fine for local only; must never reach AWS. Also the password is in `init.sql` but Postgres only runs init scripts on a fresh volume (line 1), so a rotated password never applies.
- Default privileges grant the full CRUD set to `app_user` on every future table (line 15). Connector tables (`wa_auth_creds`, `wa_auth_keys`, `wa_messages`, `wa_outbox`) would be readable by the general app role. Recommend a dedicated `wa_connector` role with only `INSERT` on `wa_outbox` and `SELECT/INSERT/UPDATE` on its own tables, and RLS on `session_id`.
- `GRANT USAGE, SELECT ON SEQUENCES` (line 16) but no `CREATE` on the schema for any migration role; fine if migrations run as superuser, worth documenting.

### 20. Review of `context/BUILD-PLAN-v3.md`

- Line 24 (connector fixes: "control password, skip groups and personal chats by default") is too weak. A password is not enough: the API must also reject browser origins and content types (item 1), and "skip groups" contradicts the launch decision that groups are the whole point of Web mode (line 10, line 288).
- Line 25 ("message store, media to S3, reconnect watchdog, re-link instead of quitting") is the right list but leaves out history sync, contacts/chats/groups mirror, LID mapping, receipts/presence, rate limiting and the multi-session model — all of which the connector cannot ship without.
- Line 83 estimates 6–10 developer-weeks for the whole connector. My line-by-line estimate is 10–14 weeks (UNVERIFIED, our own guess), plus 2–3 weeks for the multi-session platform and the S3/Postgres auth stores.
- Line 99 in the spike sets `syncFullHistory: false`, but the plan (line 44) keeps Meta's one-time sync as a bonus and does not say what Web mode does on first link. This is a decision the connector must encode: I recommend `syncFullHistory: true` with `Browsers.macOS('Desktop')` and honouring the privacy gate before persisting, or `false` plus `fetchMessageHistory` on demand.
- Line 211 says WhatsApp labels sync both ways in Web mode. `labels.edit` and `labels.association` are read-only events; writing labels requires `addLabel`, `addChatLabel`, `removeChatLabel`, `addMessageLabel`, `removeMessageLabel` (vendor/baileys/lib/Socket/chats.d.ts lines 70–74), which all go through `chatModify`/app-state patches. The docs warn that a malformed `chatModify` can force a full re-authentication on all linked devices (https://baileys.wiki/advanced/troubleshooting.md), so two-way label sync is a riskier task than the plan implies (medium, not small).
- Line 242 ("Many sessions at once, encrypted login files, one UAE IP per number") is right, but the spike has none of the four. Add "one process per N sessions" and "session registry in Postgres".
- Line 246 sets the done bar at 14 days with no missed messages. Good, but it cannot be measured with the current `/status`; item 15 is a prerequisite.
- The plan says nothing about WhatsApp's own abuse signals that Baileys exposes: `fetchNewChatMessageCap()` and `fetchAccountReachoutTimelock()`, and `messages` server error codes such as `"463"` (MessageAccountRestriction, missing privacy token, usually means the account is restricted) and `"479"` (SmaxInvalid, stale device session) — vendor/baileys/lib/Utils/decode-wa-message.d.ts lines 36–45. The connector must surface these to our ops dashboard; today nothing reads them.
- Line 306 correctly says Web mode breaks WhatsApp's terms; nothing in the connector plan implements a per-agent kill switch, which line 244 promises. It should be a control-plane flag that stops all sends for a session and optionally `sock.logout()`.

## Limitations

- This is a static code review, not a run. I did not link a phone, so I have no observed behaviour for any event; all claims about what Baileys emits are from the vendored `.d.ts` and the docs.
- The `context/wa-connector-spike.ts` file was read partly through a paged read; lines 100–170 were read separately, so a few lines in the 100–167 range were seen twice. No code was skipped except that I did not execute it.
- The vendored `vendor/baileys/README.md` and the online README may differ in small ways; both were read and agree on the points I cite.
- `https://baileys.wiki/docs/intro` returned HTTP 404 when fetched. The site's working navigation root is `https://baileys.wiki/` and its Markdown/`llms.txt` entry points (`.../llms.txt`, `.../faq.md`, `.../concepts/socket-config.md`) load. So the brief's exact URL does not exist; I used the site root and its documented pages instead.
- Effort estimates (developer-days and weeks) are my own guesses. UNVERIFIED throughout.
- Ban risk cannot be quantified from this material. No source gives a numeric ban threshold for message rate, per-IP concentration, or group sends. UNVERIFIED
- Whether WhatsApp will, in practice, deliver full history to a Baileys desktop identity after linking (how many months, which chats) is not stated with a number in the docs I read. The docs only say desktop identities get "significantly more". VERIFIED (https://baileys.wiki/concepts/socket-config.md), but the length is UNVERIFIED
- Whether `lid-mapping.update` is reliably emitted: the v7 migration page itself notes it "is not always emitted yet". VERIFIED (https://baileys.wiki/migration/v7.md) — that is a limitation of the library we depend on.
- Baileys is 7.0.0-rc14, a release candidate. Breaking changes between rc versions are possible; the README flags major breaking changes at 7.0.0 and the wiki has a v8 migration page already. VERIFIED (vendor/baileys/README.md) VERIFIED (https://baileys.wiki/llms.txt)
- Multi-session scaling limits (memory and file-descriptor counts per socket, per WS) are not documented in the material I read. My 25–50 per process figure is a guess. UNVERIFIED
- Baileys carries no warranty and its maintainers disclaim bulk or automated messaging; using it for hundreds of agents' numbers is squarely a business risk we must own, not a defect we can fix. VERIFIED (vendor/baileys/README.md Disclaimer)
- The docs warn that wrong `chatModify` calls can log the account out of all devices; the spike already calls `addChatLabel`/`removeChatLabel` from an unauthenticated API, so this risk is live today. VERIFIED (https://baileys.wiki/advanced/troubleshooting.md)
- I did not verify the cost or availability of UAE residential proxies in me-central-1; that is a procurement question outside this review. UNVERIFIED

## Recommendations for Mr. Agent

1. **Freeze the spike.** Mark `context/wa-connector-spike.ts` as spikes-only and never deploy it. It is the correct proof that a linked device works; it is not a starting point for hundreds of numbers.
2. **Do the two one-day security fixes now, even on the spike.** Add a bearer token, reject any request with an `Origin` header, require `Content-Type: application/json`, cap the body, and stop writing message text to `events.jsonl`. This buys time while the real connector is built and removes the cross-site send risk.
3. **Adopt a process-per-session worker model.** A `wa-connector` binary takes `SESSION_ID` from the environment, reads its encrypted `AuthenticationState` from Postgres+KMS, opens one `makeWASocket`, writes events to a Redis Stream, and exposes no HTTP port. A separate supervisor does the session registry and the health API.
4. **Store auth in the database from day one.** Implement the `AuthenticationState` interface (vendor/baileys/lib/Types/Auth.d.ts lines 112–115), wrap keys in `makeCacheableSignalKeyStore`, persist `keys.set` before returning, and include `lid-mapping`, `device-list` and `tctoken` in the key types. Do not migrate off `useMultiFileAuthState` later; the migration is the bug-prone step.
5. **Add `getMessage` and media-to-S3 in the same sprint.** They share the message row. Persist the inner proto, a sha256, and the S3 key in one transaction, then hand media to a worker that can call `downloadMediaMessage(..., { reuploadRequest: sock.updateMediaMessage })` and retry on 404.
6. **Choose the history policy explicitly.** I recommend `syncFullHistory: true` with `Browsers.macOS('Desktop')` for onboarding and `shouldSyncHistoryMessage` returning false for types we cannot handle, with the privacy gate applied before persistence. Handle `messaging-history.status` so a stalled sync shows up as "history incomplete" on the agent's health screen.
7. **Mirror LIDs, not phone numbers, as the primary key.** Store `remoteJid` and `remoteJidAlt` on every message, keep a `contact_identities` table fed by `lid-mapping.update` and `history.lidPnMappings`, and resolve with `sock.signalRepository.lidMapping` helpers. Never split JIDs with string operations (device suffix `:2` breaks equality).
8. **Make read receipts opt-in per agent, default off.** Mirror everything, mark read only when the agent opens the thread in our app. Send `composing` only while the agent's draft is being typed in our UI, refreshed every ~10 s.
9. **Build the supervisor before the features.** A state machine over all `DisconnectReason` values, immediate restart on 515, no restart on 401/403/440, backoff with jitter on 408/428/503, `sock.end()` before reconnect, and a watchdog on `receivedPendingNotifications` and inbound-event lag. Logged-out becomes an `unlinked` state with a push to the agent, never `process.exit`.
10. **Pace every send.** Redis token bucket per session and per chat, typing indicator, length-based jitter, a 09:00–18:00 Dubai window, and a pause when `fetchAccountReachoutTimelock()` or `fetchNewChatMessageCap()` says WhatsApp is throttling. Treat `463` and `479` in acks as incidents, not logs.
11. **Instrument from the first release.** Per-session Prometheus metrics plus `/readyz`, and a per-session "last event" timestamp. Wire the 7-day Stage 0 test to these numbers, not to console output.
12. **Make idempotency a contract with the backend.** Inbound: unique `(session_id, remote_jid, msg_id)`. Outbound: `Idempotency-Key` from our inbox, stored before send. Consumers must be at-least-once safe.
13. **Fix the compose/init mismatch and add the missing pieces.** Point the Postgres volume at the real `context/init.sql` (or move it to `infra/postgres/init.sql`), add `pgcrypto`, create a `wa_connector` role with minimal grants, split Redis into a cache instance and a Streams instance, and document S3 bucket policies and lifecycle rules for media retention.
14. **Re-price the plan.** Change `BUILD-PLAN-v3.md` line 25's list to include history, mirroring, LIDs, receipts, rate limits, multi-session and metrics, and change line 83 from 6–10 weeks to roughly 10–14 weeks. Budget one extra week purely for the login-every-day-to-`syncFullHistory` iteration loop, which always takes longer than expected.
15. **Keep a per-agent kill switch** in the control plane that stops sends instantly and can `sock.logout()` a session, and make our terms say plainly that Web mode can get the number banned, as line 306 already promises.

## Sources

- https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
- https://baileys.wiki/
- https://baileys.wiki/llms.txt
- https://baileys.wiki/faq.md
- https://baileys.wiki/concepts/socket-config.md
- https://baileys.wiki/concepts/jids.md
- https://baileys.wiki/authentication/session-management.md
- https://baileys.wiki/advanced/history-sync.md
- https://baileys.wiki/advanced/troubleshooting.md
- https://baileys.wiki/features/presence.md
- https://baileys.wiki/migration/v7.md
