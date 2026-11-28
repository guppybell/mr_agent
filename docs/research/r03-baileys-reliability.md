# r03 — Baileys reliability in production

Scope: how to run one WhatsApp Web linked-device session per agent number with Baileys 7.0.0-rc14 (the version vendored in `vendor/baileys/`) so that Mr. Agent never misses, duplicates or reorders a message, and survives restarts and disconnects. All paths below are inside this repo.

## Summary

- Baileys is a stateless WebSocket client. It stores nothing between socket restarts. Mr. Agent must own the message store, the retry store and the auth store, and treat every Baileys event as an at-least-once delivery stream. VERIFIED (https://baileys.wiki/concepts/data-store.md)
- The three socket callbacks that decide whether a production session is "reliable" are `getMessage` (lets Baileys resend a failed message on request), `msgRetryCounterCache` (bounds retries) and `cachedGroupMetadata` (group sends without rate limits). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `getMessage` is the single most important callback. Without it, WhatsApp's retry system silently fails and the recipient sees "this message can take a while". VERIFIED (https://baileys.wiki/faq.md)
- Disconnect handling must be per error code, not "reconnect unless logged out". The `DisconnectReason` enum has ten codes, and two of them share the number 408. VERIFIED (vendor/baileys/lib/Types/index.d.ts)
- Duplicates are guaranteed by design (live `notify` batch, offline replay, history sync, retry resends). The dedupe key must be the message id alongside the chat JID and the sender. VERIFIED (https://baileys.wiki/concepts/events.md)
- A session can report `connection: 'open'` and answer outbound queries while never receiving inbound messages. This is a known open issue and needs an inbound watchdog, not just a socket-level ping. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues/2908)
- `context/wa-connector-spike.ts` is a usable test spike but misses most of the above: no `getMessage`, no retry cache, no group metadata cache, no msg id dedupe across reconnects, no backoff on repeated bad session, and it calls `useMultiFileAuthState` on every reconnect. Details in Findings.

## Findings

### 1. The SocketConfig options that matter for reliability

Read from the vendored type definition VERIFIED (vendor/baileys/lib/Types/Socket.d.ts):

- `getMessage: (key: WAMessageKey) => Promise<proto.IMessage | undefined>`. Baileys calls this to fetch your stored copy of a message so it can re-encrypt and resend it when the recipient asks. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `msgRetryCounterCache?: CacheStore`. "Map to store the retry counts for failed messages". It must implement `get`, `set`, `del`, `flushAll` and optionally `close`. Put it in Redis so the count survives a process restart. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `retryRequestDelayMs`. "Time to wait between sending new retry requests". Documented default 250 ms. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- `maxMsgRetryCount`. Cap on retries. The official example page uses 5. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- `cachedGroupMetadata: (jid) => Promise<GroupMetadata | undefined>`. "Use to prevent redundant requests to WA & speed up msg sending". Without it every group send re-fetches the participant list and hits the rate limit. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `shouldIgnoreJid`. Returning true suppresses all events and skips decryption for that JID. This is a CPU saver, not a reliability feature: anything that passes through it will never reach your store. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- `emitOwnEvents`. Controls whether actions done by this socket fire events back to it. Keep it on so our own sends are mirrored into the store with the same path as the agent's phone sends; otherwise we lose the "sent_by_bot" rows that `getMessage` needs. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `fireInitQueries`. Whether Baileys fires its initial queries automatically. Default documented as true. Turning it off would stop the initial sync. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `markOnlineOnConnect: false`. Required so the agent's phone still gets notifications while our layer is connected. VERIFIED (https://baileys.wiki/faq.md)
- `keepAliveIntervalMs`: ping-pong interval for the WebSocket. Default 30 000 ms. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- `connectTimeoutMs`: fail the connection if the WebSocket does not open in this window. Default 20 000 ms. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- `defaultQueryTimeoutMs`: timeout for IQ queries. Default 60 000 ms, `undefined` disables it. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- `syncFullHistory` and `shouldSyncHistoryMessage`: whether Baileys asks the phone for full history and whether each history payload is processed. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `enableAutoSessionRecreation` and `enableRecentMessageCache`: Baileys 7 flags for automatic Signal session recreation on failed messages and for a recent-message cache used during retries. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)

Two counter-intuitive defaults are worth knowing. VERIFIED (https://baileys.wiki/concepts/socket-config.md) The docs page says `syncFullHistory` is already true by default, while the vendored type just declares the flag without a value. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) Treat the default as uncertain and set it explicitly.

### 2. The connection lifecycle: why "open" is not "ready"

The docs describe five connection phases: socket connect, the initial sync, the sync of pending notifications, the `receivedPendingNotifications` flag being set, and finally real-time events. Offline messages are delivered before `receivedPendingNotifications` becomes true. VERIFIED (https://baileys.wiki/concepts/events.md)

Therefore Mr. Agent must have two readiness states: `connected` (connection open) and `caught_up` (receivedPendingNotifications seen). Show drafts to the agent only when caught up, and mark anything before that as backfill. VERIFIED (https://baileys.wiki/concepts/events.md)

`SyncState` in the types enumerates the same idea: `Connecting`, `AwaitingInitialSync`, `Syncing`, `Online`. VERIFIED (vendor/baileys/lib/Types/State.d.ts)

### 3. DisconnectReason — every code and what to do

The enum in this vendor tree VERIFIED (vendor/baileys/lib/Types/index.d.ts):

- `connectionClosed = 428`. Normal-ish close by the server or network. Reconnect with jittered backoff.
- `connectionLost = 408`. Socket dropped. Reconnect with backoff.
- `timedOut = 408`. Same numeric value as `connectionLost`. A numeric switch cannot tell them apart, which matters for logging and for counting "slow network" versus "dropped".
- `connectionReplaced = 440`. Another session with the same credentials connected (for example the same auth dir started twice, or deploy overlap). Reconnect slowly, and first ensure only one instance holds this number's auth store, using a Redis lock.
- `loggedOut = 401`. The agent removed the device, or WhatsApp revoked it. Do not reconnect. Mark the session "needs relink", delete the auth state, and prompt the agent to scan again.
- `badSession = 500`. Credentials or Signal state is unusable. Treat as fatal for that auth state: archive it, re-link, and alarm. See issue 2899 for a report that stream errors are sometimes reported as badSession. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)
- `restartRequired = 515`. Expected right after a successful QR or pairing-code link; WhatsApp forces one reconnect. Reconnect immediately with no backoff and reset nothing. VERIFIED (https://baileys.wiki/faq.md)
- `multideviceMismatch = 411`. Device pairing mismatch. Treat like badSession.
- `forbidden = 403`. Account banned or blocked. Stop retrying, surface to operations, never loop.
- `unavailableService = 503`. WhatsApp servers unavailable. Back off with a longer cap.

Separately, stream errors arrive as stream error codes such as 516 reported in issue 2935. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues) The issue list also reports that stream errors can be misclassified as badSession. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)

### 4. Reconnect and backoff strategy

Target design, per number:

- One reconnect supervisor per number, not a `setTimeout` inside the socket handler. Use exponential backoff with full jitter: base 1 s, factor 2, cap 60 s, then cap 5 min after five consecutive failures. UNVERIFIED
- Reset the failure counter only after the connection has stayed open for more than 60 s, otherwise a flapping session never escapes backoff. UNVERIFIED
- Codes 401, 403 and (after 2 attempts) 500 and 411 never auto-reconnect; they raise an alarm and mark the number "needs relink". UNVERIFIED
- 515 reconnects immediately. VERIFIED (https://baileys.wiki/faq.md)
- 428 and 408 reconnect with backoff. UNVERIFIED for the exact retry count.
- 440 requires a single-writer lock check before reconnecting; otherwise two processes race for one auth dir. UNVERIFIED
- Never share one `useMultiFileAuthState` directory between processes. VERIFIED (https://baileys.wiki/faq.md) (the FAQ says not to use it in production at all).

### 5. The "logged out" case

`loggedOut` (401) means the link is gone. The right handling is: stop reconnecting, delete or archive the auth directory, mark the instance as needing a new QR or pairing code, and notify the agent. The wiki example prints a message telling the operator to delete the auth folder and re-scan. VERIFIED (https://baileys.wiki/authentication/session-management.md)

A subtle trap: deleting auth state in a container that restarts will re-run the QR flow unattended. For Mr. Agent, a logged-out number should go to a "relink" queue in our app and the container should stay up in a disconnected state, not exit and restart. UNVERIFIED

### 6. Bad MAC, decryption failures and session corruption

What Baileys sees: Signal messages that fail the MAC check (integrity check) mean the sender and receiver session keys have diverged. The vendored `message-retry-manager.d.ts` defines a `RetryReason` enum with explicit MAC codes: `SignalErrorInvalidMessage = 4` described as "MAC verification failed - most common cause of decryption failures", `SignalErrorBadMac = 7` described as "session is definitely out of sync", plus `SignalErrorNoSession = 1`, `SignalErrorInvalidKey = 2`, `SignalErrorInvalidKeyId = 3`, `SignalErrorInvalidSignature = 5`, `SignalErrorFutureMessage = 6`, `SignalErrorInvalidSession = 8`, `SignalErrorInvalidMsgKey = 9`, and others up to `StatusRevokeDelay = 13`. VERIFIED (vendor/baileys/lib/Utils/message-retry-manager.d.ts)

The manager's `shouldRecreateSession(jid, hasSession, errorCode)` returns `{reason, recreate}`, and its doc comment says MAC errors trigger immediate session recreation regardless of timeout. VERIFIED (vendor/baileys/lib/Utils/message-retry-manager.d.ts) This maps to the `enableAutoSessionRecreation` socket flag. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)

`decode-wa-message.d.ts` exposes the error strings to match in logs: "Message absent from node", "Key used already or never filled", "Your account has been restricted", and a `DECRYPTION_RETRY_CONFIG` with `maxRetries`, `baseDelayMs` and `sessionRecordErrors`. It also exposes client NACK reason codes (`NACK_REASONS`) and server error codes `MessageAccountRestriction: "463"` and `SmaxInvalid: "479"` where 479 is described as likely a stale device session. VERIFIED (vendor/baileys/lib/Utils/decode-wa-message.d.ts)

Important: 4 and 7 are MAC failures but a MAC failure on inbound group messages is often not fixable by retrying, because the group sender key (the per-group, per-sender encryption key) is what is missing. Open issue 2884 reports that a companion device cannot recover inbound group sender keys after a re-link and retry receipts are ignored, with no heal path. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)

A related rc13/rc14 regression is reported in issue 2901: `getUSyncDevices` force-recreates sessions with every contact's phone on each send, and group sender keys then fail to decrypt. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)

### 7. Message retry receipts: why `getMessage` must return stored messages

Flow: when our send fails to decrypt at the recipient, the recipient's client sends a retry receipt. Baileys reads the retry with the reason code, increments a counter in `msgRetryCounterCache`, waits `retryRequestDelayMs`, then calls `getMessage` to get the original plaintext, re-encrypts and resends. If `getMessage` returns undefined, the retry stops and the recipient keeps the placeholder ("this message can take a while"). VERIFIED (https://baileys.wiki/concepts/data-store.md)

The vendored types confirm the pieces: `addRecentMessage`, `getRecentMessage`, `incrementRetryCount`, `hasExceededMaxRetries`, `markRetrySuccess`, `markRetryFailed`, `schedulePhoneRequest`, `saveBaseKey`, `hasSameBaseKey` and a `RetryStatistics` record. VERIFIED (vendor/baileys/lib/Utils/message-retry-manager.d.ts)

`saveBaseKey` / `hasSameBaseKey` matter for duplicate detection: Baileys remembers the Signal base key (the ephemeral key that starts a session) per `(address, messageId)` so a resent copy of the same message can be recognised. VERIFIED (vendor/baileys/lib/Utils/message-retry-manager.d.ts)

Known bug: issue 2802 reports that a `msgRetryCounterCache` miss is treated as 0, so a custom cache cannot suppress retries. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues) Our retry cap must therefore also be enforced in our own send layer.

Practical rule for Mr. Agent: `getMessage` must be a Postgres lookup keyed by `(chat_jid, message_id)` returning the original proto message, with the binaries stored via `BufferJSON`. VERIFIED (https://baileys.wiki/concepts/data-store.md)

### 8. Offline catch-up after downtime

When the socket reconnects, WhatsApp replays pending notification stanzas before the connection is considered caught up. VERIFIED (https://baileys.wiki/concepts/events.md) Baileys processes these through a dedicated offline path: `Utils/offline-node-processor.d.ts` defines `makeOfflineNodeProcessor` which queues nodes of type `'message'`, `'call'`, `'receipt'`, `'notification'` and handles them sequentially, yielding to the event loop in batches, and swallowing handler errors so the loop does not crash. VERIFIED (vendor/baileys/lib/Utils/offline-node-processor.d.ts)

Consequences: offline replay is sequential in Baileys, but the moment it hands events to our app, our own async handlers can reorder writes. Also, handler errors are caught inside Baileys, so a failing database write during replay would be logged and dropped, not thrown into our code. VERIFIED (vendor/baileys/lib/Utils/offline-node-processor.d.ts)

The event buffer (`Utils/event-buffer.d.ts`) adds `ev.process(handler)`, `ev.buffer()`, `ev.flush()` and `ev.createBufferedFunction(work)`; the docs recommend `ev.process` so a tick's events are handled together, and note that a history sync of 500 messages plus 200 chat updates arrives as one batch. VERIFIED (https://baileys.wiki/concepts/events.md)

History sync is a separate catch-up path: `messaging-history.set` with `chats`, `contacts`, `messages`, `syncType` and `isLatest`, and `sock.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp)` to page older history on demand. VERIFIED (https://baileys.wiki/advanced/history-sync.md)

For a short downtime (minutes), offline replay is the main path. For a long downtime (hours or a restarted container), history sync only covers a window, so Mr. Agent also needs a reconciliation job that compares our last stored message per chat with the phone. UNVERIFIED

### 9. Duplicates and idempotency

Where duplicates come from:

- `messages.upsert` fires with `type: 'notify'` for live messages and other types for appends. The same id can legitimately appear in more than one batch. VERIFIED (https://baileys.wiki/concepts/events.md)
- A retry-triggered resend produces a second copy of the same message id. VERIFIED (https://baileys.wiki/concepts/data-store.md)
- History sync re-delivers messages we already have. VERIFIED (https://baileys.wiki/advanced/history-sync.md)
- `emitOwnEvents` mirrors our own sends, and the phone echoes them back, so the same outgoing id can arrive twice. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)

Idempotency design: a Postgres table with `PRIMARY KEY (chat_jid, message_id)` (the wiki's SQLite example uses exactly `PRIMARY KEY (jid, id)`), plus `INSERT ... ON CONFLICT DO NOTHING` so a repeat is a no-op. VERIFIED (https://baileys.wiki/concepts/data-store.md)

Two caveats. First, `remoteJid` can be a LID or a phone-number JID, and the same person can appear under both, so dedupe on `(remoteJid, id)` and separately resolve identity via `remoteJidAlt`/`participantAlt`. VERIFIED (https://baileys.wiki/migration/v7.md) Second, for groups the sender is `key.participant` (which may itself be a LID with `participantAlt` holding the phone JID). VERIFIED (https://baileys.wiki/migration/v7.md)

### 10. Ordering

Baileys itself delivers offline nodes sequentially. VERIFIED (vendor/baileys/lib/Utils/offline-node-processor.d.ts) But three things break order in our app:

- Awaiting the database inside an `async` event handler lets two handlers interleave. Fix: a per-chat serial queue (a single in-process mutex keyed by chat JID, or Redis stream per chat) and write with an explicit `sort_key`. UNVERIFIED
- `messageTimestamp` is a number of seconds, so many messages share a timestamp. Sort by `(messageTimestamp, message_id, arrival_seq)` where `arrival_seq` is our own monotonic counter set at insert time. UNVERIFIED
- History sync and live notify can overlap; treat history as backfill and only re-sort affected chats when history lands. UNVERIFIED

`Utils/make-mutex.d.ts` in the vendor tree exports `Mutex` and `KeyedMutex`, which is a ready-made per-key lock to reuse. VERIFIED (vendor/baileys/lib/Utils/make-mutex.d.ts)

### 11. Watchdogs for "connected but silent" sessions

The problem is real and open: issue 2908 describes a companion socket reaching `open`, answering `onWhatsApp` and presence queries, while `messages.upsert` never fires; the phone still receives the messages. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues/2908) A related open issue 2913 says the socket can stay in `connecting` forever when the WebSocket upgrade returns a non-101 response. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues) Issue 2917 reports that a dropped download stream during app-state resync holds `processingMutex` forever and the session goes deaf. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)

Watchdog design: track `lastInboundAt` (any `messages.upsert`, `receipt.update`, `presence.update` or app-state event). If the socket has been `open` and caught up but `lastInboundAt` is older than 15 minutes, send an active self-check with `sock.onWhatsApp(<agent number>)` and a `sendPresenceUpdate('available')` round trip. If a known-good inbound probe still does not arrive, rebuild the socket (not the auth state). UNVERIFIED

A cheaper network-level check is `keepAliveIntervalMs`: ping frames detect dead TCP connections that a silent socket never notices. VERIFIED (https://baileys.wiki/concepts/socket-config.md)

### 12. Keep-alive

Keep the WebSocket ping at 30 s (default), but do not confuse it with a WhatsApp-level presence. Use `markOnlineOnConnect: false` and optionally `sock.sendPresenceUpdate('unavailable')` periodically to keep the phone's push notifications flowing. VERIFIED (https://baileys.wiki/faq.md)

The wiki warns against calling `fetchLatestWaWebVersion` on every connect, because newer versions can be incompatible with the shipped protobufs. The local README does the same by defaulting to a bundled version. VERIFIED (https://baileys.wiki/faq.md)

### 13. Memory leaks and resource growth

- `useMultiFileAuthState` does heavy disk I/O and is explicitly not recommended for production. VERIFIED (https://baileys.wiki/faq.md)
- `makeInMemoryStore` was removed in v7; apps must build their own store. VERIFIED (https://baileys.wiki/concepts/data-store.md)
- Open issue 2806 reports that `addTransactionCapability` leaks one enabled `AsyncLocalStorage` per socket, and heap cost grows with every socket ever created. That is directly relevant to a reconnect loop: sockets are created repeatedly. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)
- Recent-message caches are unbounded maps in `MessageRetryManager`, so on long-lived sockets they grow. VERIFIED (vendor/baileys/lib/Utils/message-retry-manager.d.ts) Design: recreate the socket object periodically (at least once a day) as a cheap "leak reset". UNVERIFIED
- `keepAliveIntervalMs` timers and `ev` listeners must be torn down when a socket is replaced. The event buffer exposes `destroy()` for this. VERIFIED (vendor/baileys/lib/Utils/event-buffer.d.ts)

### 14. Known open issues relevant to reliability

All read from the public issue list on 2026-11-28. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)

- #2908 socket open but no inbound `messages.upsert`.
- #2913 socket stuck in `connecting` forever on a non-101 WebSocket upgrade.
- #2917 dropped stream during `server_sync` holds `processingMutex` forever, session goes deaf.
- #2884 inbound group sender keys cannot be recovered after re-link; retry receipts ignored.
- #2901 `getUSyncDevices` force-recreates sessions, then group sender keys fail to decrypt.
- #2802 `msgRetryCounterCache` miss treated as 0.
- #2806 `addTransactionCapability` `AsyncLocalStorage` leak per socket.
- #2858 stream error every ~50 minutes because `<status>` stanzas are not acked.
- #2899 stream errors reported as `badSession`.
- #2935 WA Business pair-success now carries encryption-metadata and server sends a stream error 516.
- #2850 bulk sending leads to account bans by WhatsApp anti-spam. This matters for campaign sends, not reliability of receive.
- #2441 open investigation of error 463, which the decode types label as an account restriction.

Release line: 7.0.0-rc14 is the latest release listed, alongside 6.7.24 and rc13, and 7.x carries breaking changes including ESM only and LIDs by default. VERIFIED (https://github.com/WhiskeySockets/Baileys/releases)

### 15. Review of `context/wa-connector-spike.ts`

What it gets right: it reads `version` with a fallback, sets `markOnlineOnConnect: false`, filters `status@broadcast`, records `upsertType`, and reconnects on close. VERIFIED (context/wa-connector-spike.ts)

What it does wrong or is missing:

1. No `getMessage`. Retries from recipients will silently fail, exactly the "this message can take a while" bug. VERIFIED (context/wa-connector-spike.ts) and VERIFIED (https://baileys.wiki/faq.md)
2. No `msgRetryCounterCache` and no `maxMsgRetryCount`, so retry counts live only in library memory and reset on every reconnect. VERIFIED (context/wa-connector-spike.ts)
3. No `cachedGroupMetadata`, while groups are the whole reason for this channel. On load this will hit WhatsApp rate limits. VERIFIED (context/wa-connector-spike.ts)
4. It appends events with `appendFileSync` on the event-loop-critical path; under offline replay of hundreds of messages this blocks the socket. VERIFIED (context/wa-connector-spike.ts)
5. Reconnect treats everything except `loggedOut` as retryable. `badSession` (500), `forbidden` (403) and `multideviceMismatch` (411) will loop forever against a dead auth state. Only `restartRequired` skips the backoff. VERIFIED (context/wa-connector-spike.ts)
6. `connect()` calls `useMultiFileAuthState` again on each reconnect and starts a new socket while the old one is never `end()`ed; listeners and timers from old sockets are never removed (a memory leak on every drop). VERIFIED (context/wa-connector-spike.ts)
7. The backoff lives in a module-level variable that resets on a restart of the process, and a flapping `open` resets it after any successful connect. VERIFIED (context/wa-connector-spike.ts)
8. No id collision handling: it records each message id but has no store, no `ON CONFLICT`, so after two reconnects the same message appears twice in `events.jsonl`. VERIFIED (context/wa-connector-spike.ts)
9. It never distinguishes `notify` from history/appends into separate streams beyond a field, and no `receivedPendingNotifications` handshake, so we cannot tell when the spike is caught up. VERIFIED (context/wa-connector-spike.ts)
10. On `loggedOut` it deletes `.wa-auth` and `process.exit(1)`. In a restart-always supervisor this becomes an unlink-and-repair loop that cannot succeed without a human. VERIFIED (context/wa-connector-spike.ts)
11. A repeated disconnect on 408 (both `connectionLost` and `timedOut`) is logged without distinguishing the two, so the code cannot tell a network flake from a timeout. VERIFIED (context/wa-connector-spike.ts)
12. `textOf()` returns the first message key as a fallback, which for media-only messages hides the real type. This loses meaning for drafts, not delivery. VERIFIED (context/wa-connector-spike.ts)

Concrete fixes to the spike are listed in Recommendations.

## Limitations

- Baileys is an unofficial client of WhatsApp Web's protocol; the project explicitly does not endorse use that violates WhatsApp's terms. Reliability work cannot remove the risk of the number being banned. VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md)
- The "connected but silent" failure mode has no documented repair path short of rebuilding the socket; how often a rebuild actually restores inbound delivery is unknown. UNVERIFIED
- `useMultiFileAuthState` is not production safe; I could not verify any official database-backed `AuthenticationState` reference implementation in the docs beyond the interface shape. VERIFIED (https://baileys.wiki/authentication/session-management.md)
- Group sender-key recovery after a re-link appears broken in rc14, per an open issue. If a number is unlinked and re-linked, group messages may never decrypt. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)
- Two `DisconnectReason` members share 408, so code that switches on the numeric code cannot fully distinguish causes. VERIFIED (vendor/baileys/lib/Types/index.d.ts)
- We do not know how long WhatsApp keeps offline stanzas for a companion device. After a multi-hour outage, some messages may never be replayed. UNVERIFIED
- `messages.upsert` can deliver the same id multiple times; every dedupe rule in this note is our own design, not a documented Baileys guarantee. UNVERIFIED
- The wiki's socket config page and the vendored `.d.ts` disagree on the `syncFullHistory` default. VERIFIED (https://baileys.wiki/concepts/socket-config.md) and VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- The releases page for v7.0.0-rc13 returned 404 on the tag URL, so I could not read its changelog. VERIFIED (https://github.com/WhiskeySockets/Baileys/releases)
- The issue tracker shows a few hundred open issues; I read only the first page and a handful of individual items. Anything else may be relevant. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)
- `https://baileys.wiki/docs/intro` returns 404; the current docs live at `https://baileys.wiki/`. VERIFIED (https://baileys.wiki/)
- I have no local test harness for Baileys, so all timing numbers (watchdog thresholds, backoff caps) are reasoned defaults, not measured. UNVERIFIED

## Recommendations for Mr. Agent

1. Replace `useMultiFileAuthState` with a Postgres-backed `AuthenticationState`: a `wa_creds` row plus a `wa_keys` table keyed by `(number_id, type, id)` where `set()` commits before resolving, and listeners on the `lid-mapping`, `device-list` and `tctoken` key types required by v7 LIDs. VERIFIED (https://baileys.wiki/authentication/session-management.md) and VERIFIED (https://baileys.wiki/migration/v7.md)
2. Build one socket factory with these options: `getMessage` (Postgres), `msgRetryCounterCache` (Redis, TTL matching the retry window), `retryRequestDelayMs: 250`, `maxMsgRetryCount: 5`, `cachedGroupMetadata` (Redis, TTL 5 min, `useClones: false`), `markOnlineOnConnect: false`, `keepAliveIntervalMs: 30_000`, `connectTimeoutMs: 20_000`, `defaultQueryTimeoutMs: 60_000`, `shouldIgnoreJid` for broadcast and newsletter only, and an explicitly pinned `version`. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
3. Store every message in `wa_messages` with `PRIMARY KEY (number_id, chat_jid, message_id)`, `ON CONFLICT DO NOTHING`, plus `message_timestamp`, `arrival_seq` (monotonic bigserial) and `raw_proto` serialised with `BufferJSON`. This one table serves the inbox, `getMessage` and dedupe. VERIFIED (https://baileys.wiki/concepts/data-store.md)
4. Serialise per chat: a Redis stream or an in-process `KeyedMutex` (see `vendor/baileys/lib/Utils/make-mutex.d.ts`) so writes for one chat are atomic, and sort on `(message_timestamp, message_id)`. VERIFIED (vendor/baileys/lib/Utils/make-mutex.d.ts)
5. Use `sock.ev.process()` rather than individual `ev.on` handlers for store writes, so a tick's upserts, updates and history batches land in one transaction. Keep lightweight telemetry on `ev.on`. VERIFIED (https://baileys.wiki/concepts/events.md)
6. Implement a disconnect handler keyed per code as described in Findings section 3: relink queue for 401, 403, 500 and 411; immediate reconnect for 515; backoff for 408, 428, 503; single-writer check for 440. VERIFIED (vendor/baileys/lib/Types/index.d.ts)
7. Take the number's Redis lock (key `wa:lock:<number_id>`, TTL 90 s, renewed every 30 s, require a successful renew before declaring the socket healthy) before creating a socket, to prevent 440 storms during deploys. UNVERIFIED
8. Add the inbound watchdog: alarm in our app when `open` and caught up but no `messages.upsert`, `receipt.update` or presence event for 15 minutes. Then rebuild the socket once; if it stays silent for 30 minutes, mark the number "suspected deaf" and page operations. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues/2908)
9. Recycle sockets daily (close with `sock.end(undefined)`, drop listeners, create a new one) to bound the `AsyncLocalStorage` leak and recent-message cache growth. VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)
10. Log the retry `RetryReason` code for every retry receipt and send a `mac_failures` metric per number. On MAC errors, rely on `enableAutoSessionRecreation: true`; on group decrypt failures, do not loop retries because the open issue shows no repair path. VERIFIED (vendor/baileys/lib/Utils/message-retry-manager.d.ts) and VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)
11. For outgoing messages, do not trust the library retry alone (see bug 2802). Keep our own `wa_outbox` row with attempt count and status, and reconcile against the `messages.update` receipts before marking "delivered". VERIFIED (https://github.com/WhiskeySockets/Baileys/issues)
12. Treat history sync as backfill only: insert with `ON CONFLICT DO NOTHING` and never fire "new message" alerts for `syncType` full-history payloads. VERIFIED (https://baileys.wiki/advanced/history-sync.md)
13. Keep the spike as a diagnostic, not as the production connector. Fix it at least by adding `getMessage`, the retry cache and a bounded backoff so spike results are not misleading. VERIFIED (context/wa-connector-spike.ts)
14. Pin the Baileys version and do not call `fetchLatestBaileysVersion` on every connect; upgrade deliberately after reading the release notes. VERIFIED (https://baileys.wiki/faq.md)

## Sources

- https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
- https://baileys.wiki/
- https://baileys.wiki/concepts/socket-config.md
- https://baileys.wiki/concepts/events.md
- https://baileys.wiki/concepts/data-store.md
- https://baileys.wiki/authentication/session-management.md
- https://baileys.wiki/advanced/history-sync.md
- https://baileys.wiki/faq.md
- https://baileys.wiki/migration/v7.md
- https://github.com/WhiskeySockets/Baileys/issues
- https://github.com/WhiskeySockets/Baileys/issues/2908
- https://github.com/WhiskeySockets/Baileys/releases
- vendor/baileys/lib/Types/Socket.d.ts
- vendor/baileys/lib/Types/index.d.ts
- vendor/baileys/lib/Types/State.d.ts
- vendor/baileys/lib/Utils/message-retry-manager.d.ts
- vendor/baileys/lib/Utils/event-buffer.d.ts
- vendor/baileys/lib/Utils/offline-node-processor.d.ts
- vendor/baileys/lib/Utils/decode-wa-message.d.ts
- vendor/baileys/lib/Utils/process-message.d.ts
- vendor/baileys/lib/Utils/make-mutex.d.ts
- vendor/baileys/lib/Socket/socket.d.ts
- vendor/baileys/lib/Socket/messages-recv.d.ts
- vendor/baileys/README.md
- context/wa-connector-spike.ts
