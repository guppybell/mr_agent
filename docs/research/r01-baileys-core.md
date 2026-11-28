# r01 — Baileys 7.0.0-rc14: core capability map for a multi-tenant WhatsApp connector

## Summary

This note maps what Baileys 7.0.0-rc14 can do for Mr. Agent, the AI sales assistant that runs on each Dubai agent's own WhatsApp number as a linked device. It covers connecting (QR and pairing code, browser presets), every socket option with its default, every event the socket emits, every message type we can send, media download and upload helpers, read receipts, presence and typing, contacts and profile pictures, and the LID versus phone-number JID problem.

The short version: Baileys gives us full read and write access to the agent's personal WhatsApp, including groups, which is exactly why we chose it. It is also an unofficial reverse-engineered client. It is ESM-only, requires Node.js 20 or newer, has no built-in multi-tenant concept, stores per-account cryptographic state that we must persist perfectly, and lives under a constant risk of being broken or banned by WhatsApp. Everything we build on top must assume a per-account supervisor process, database-backed auth keys, and a real reconnection state machine.

The package version in the vendored copy is 7.0.0-rc14 with `"engines": {"node": ">=20.0.0"}` VERIFIED (vendor/baileys/package.json). The rc14 release page title and date were visible on GitHub VERIFIED (https://github.com/WhiskeySockets/Baileys/releases).

## Findings

### 1. What Baileys is and how we instantiate it

Baileys is a TypeScript library that talks to the WhatsApp Web WebSocket protocol directly, with no browser and no Selenium VERIFIED (vendor/baileys/README.md). The wiki describes it as "No browser, no Selenium — just a WebSocket" VERIFIED (https://baileys.wiki/). The entry point is `makeWASocket(config: UserFacingSocketConfig)`, exported as the default export from the package VERIFIED (vendor/baileys/lib/Socket/index.d.ts, vendor/baileys/lib/index.d.ts).

`UserFacingSocketConfig = Partial<SocketConfig> & { auth: AuthenticationState }`. So `auth` is the only mandatory field; everything else falls back to `DEFAULT_CONNECTION_CONFIG` VERIFIED (vendor/baileys/lib/Types/index.d.ts, vendor/baileys/lib/Defaults/index.d.ts).

`makeWASocket` returns a big object (typed as `WASocket`) that merges several sub-sockets: chats, groups, communities, business, newsletter, privacy, messages-send, messages-recv. It includes `sendMessage`, `sendPresenceUpdate`, `readMessages`, `groupMetadata`, `profilePictureUrl`, `ev` (the event emitter), `authState`, `signalRepository`, `ws`, `user`, `logout`, `end`, `requestPairingCode`, `onWhatsApp`, `fetchMessageHistory`, `chatModify`, `rejectCall` and more VERIFIED (vendor/baileys/lib/Socket/index.d.ts, vendor/baileys/lib/Socket/messages-send.d.ts).

The wiki says Baileys 7.x is ESM-only, requires `"type": "module"` or `await import()` from CommonJS, and that CommonJS support was dropped deliberately VERIFIED (https://baileys.wiki/migration/v7.md).

### 2. Connecting: QR code and pairing code

**QR flow.** You create the socket and wait. When credentials are missing, `connection.update` fires with a `qr` string field. You render that string yourself, for example with `qrcode-terminal` or `qrcode`. The old `printQRInTerminal` option is deprecated and removed in practice VERIFIED (https://baileys.wiki/faq.md, vendor/baileys/lib/Types/Socket.d.ts). After a successful scan WhatsApp forces a reconnect so Baileys can present full credentials; this shows up as `DisconnectReason.restartRequired` (code 515) and the process must reopen the socket VERIFIED (https://baileys.wiki/faq.md). That code is in the enum `DisconnectReason` VERIFIED (vendor/baileys/lib/Types/index.d.ts).

**Pairing-code flow.** Check `sock.authState.creds.registered`. If it is false, call `sock.requestPairingCode(phoneNumber: string, customPairingCode?: string)` and show the returned 8-digit code to the user. The user types it on the phone under Settings → Linked Devices → Link with phone number instead VERIFIED (vendor/baileys/lib/Socket/index.d.ts, https://baileys.wiki/authentication/pairing-code.md). The phone number must be digits only with country code, no `+`, spaces, dashes or parentheses VERIFIED (vendor/baileys/README.md, https://baileys.wiki/authentication/pairing-code.md). Pairing code is only a way to link one device, not Meta's Mobile API VERIFIED (vendor/baileys/README.md, https://baileys.wiki/faq.md). The wiki advises waiting for the `qr` field on `connection.update` before calling `requestPairingCode`, because the socket may not be ready immediately after creation VERIFIED (https://baileys.wiki/authentication/pairing-code.md).

For Mr. Agent, pairing code is the right primary UX: the agent taps "Connect WhatsApp" in our web app, we show the code, and they type it on their phone. QR is the fallback for desktop users.

**Browser presets.** `browser` is a `WABrowserDescription`, a `[platform, browserName, version]` tuple. The `Browsers` constant provides helpers: `ubuntu(name)`, `macOS(name)`, `baileys(name)`, `windows(name)`, `android(name)` and `appropriate(name)` which auto-detects the OS VERIFIED (vendor/baileys/lib/Types/index.d.ts, vendor/baileys/lib/Utils/browser-utils.d.ts). The docs say the browser string is also the name shown in WhatsApp's Linked Devices list VERIFIED (https://baileys.wiki/concepts/socket-config.md). The docs state desktop identities (macOS, Windows) receive significantly more history than mobile ones, and that `Browsers.macOS('Desktop')` plus `syncFullHistory: true` gets extended history VERIFIED (https://baileys.wiki/concepts/socket-config.md). One wiki page says the default browser profile is Chrome, and another says macOS Chrome is the default; I could not read the JS defaults because only `.d.ts` files are vendored, so the exact default browser tuple is UNVERIFIED.

### 3. Every SocketConfig option, default and purpose

All option names and doc comments below come from `SocketConfig` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts). Default values marked "default X" are values I read on the Baileys wiki socket-config page where it states them; values marked otherwise are UNVERIFIED because the compiled `DEFAULT_CONNECTION_CONFIG` object is not in the vendored tree. Named constants in `Defaults/index.d.ts` are VERIFIED (vendor/baileys/lib/Defaults/index.d.ts).

| Option | Default | Purpose |
| --- | --- | --- |
| `auth` | required | Authentication state: `creds` plus the Signal key store. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `waWebSocketUrl` | `https://web.whatsapp.com` | WebSocket endpoint of WhatsApp Web (`DEFAULT_ORIGIN`). VERIFIED (vendor/baileys/lib/Defaults/index.d.ts) |
| `connectTimeoutMs` | default 20000 | Fails the connection if the socket does not open in this window. VERIFIED (https://baileys.wiki/concepts/socket-config.md) |
| `defaultQueryTimeoutMs` | default 60000, `undefined` disables | Default timeout for IQ queries. VERIFIED (https://baileys.wiki/concepts/socket-config.md) |
| `keepAliveIntervalMs` | default 30000 | Ping-pong interval that keeps the WS alive. VERIFIED (https://baileys.wiki/concepts/socket-config.md) |
| `mobile` | — | Deprecated, feature removed. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `agent` | undefined | `https.Agent` used for the WebSocket connection (proxy/TLS). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `logger` | pino-compatible logger | Logs every binary frame at `debug`. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://baileys.wiki/concepts/socket-config.md) |
| `version` | version bundled with the library | WhatsApp Web version `[major, minor, patch]`. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://baileys.wiki/concepts/socket-config.md) |
| `browser` | Chrome-like desktop profile | Browser description shown in Linked Devices. VERIFIED (https://baileys.wiki/concepts/socket-config.md) |
| `pushName` | unset | Initial push name sent in registration. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `fetchAgent` | undefined | Agent used for media upload/download fetches. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `printQRInTerminal` | — | Deprecated, feature removed. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://baileys.wiki/faq.md) |
| `emitOwnEvents` | UNVERIFIED | Emit events for actions done by this socket (e.g. our own sent messages). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `customUploadHosts` | unset | Extra media upload hosts (`MediaConnInfo['hosts']`). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `retryRequestDelayMs` | default 250 | Delay between message retry requests. VERIFIED (https://baileys.wiki/concepts/socket-config.md) |
| `maxMsgRetryCount` | UNVERIFIED (wiki example uses 5) | Maximum retries per failed message; feeds the retry manager. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `qrTimeout` | UNVERIFIED | How long to wait for the next QR generation (ms). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `shouldSyncHistoryMessage` | sync everything | Predicate over `IHistorySyncNotification` to skip history types. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `transactionOpts` | UNVERIFIED | Transaction capability options for the Signal key store. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `markOnlineOnConnect` | true (docs say online by default) | Marks the account online on connect; `false` keeps phone push notifications working. VERIFIED (https://baileys.wiki/faq.md) |
| `countryCode` | UNVERIFIED | Alphanumeric country code of the number (`US`, `AE`). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `mediaCache` | unset | Cache of already uploaded media so it is not re-uploaded. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `msgRetryCounterCache` | in-memory NodeCache | Stores retry counters for failed messages. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `userDevicesCache` | in-memory NodeCache | Stores each user's device list (`PossiblyExtendedCacheStore` with optional `mget`/`mset`/`mdel`). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `callOfferCache` | in-memory NodeCache | Stores call offers. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `placeholderResendCache` | in-memory NodeCache | Tracks placeholder resends. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `linkPreviewImageThumbnailWidth` | UNVERIFIED | Width of generated link-preview thumbnails. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `syncFullHistory` | true | Ask the phone for full history (arrives async as `messaging-history.set`). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://baileys.wiki/concepts/socket-config.md) |
| `fireInitQueries` | true | Fire the initial queries automatically. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `generateHighQualityLinkPreview` | false | Upload preview thumbnails to WA media servers; needs `link-preview-js`. VERIFIED (https://baileys.wiki/concepts/socket-config.md) |
| `enableAutoSessionRecreation` | UNVERIFIED | Recreate Signal sessions for failed messages. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `enableRecentMessageCache` | UNVERIFIED | Keep recent messages in memory for retries. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `shouldIgnoreJid` | none | Return true to suppress all events and skip decryption for that JID. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://baileys.wiki/concepts/socket-config.md) |
| `patchMessageBeforeSending` | identity | Rewrite the outgoing message into one or more `PatchedMessageWithRecipientJID`. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `appStateMacVerification` | `{patch, snapshot}` | Verify MACs on app-state patches and snapshots. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `options` | `{}` | `RequestInit` for HTTP fetches (downloads, uploads, version fetch). VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `getMessage` | none | Fetch a stored message by key so failed sends can be retried. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `cachedGroupMetadata` | none | Return cached `GroupMetadata` to avoid a participant fetch per group send. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |
| `makeSignalRepository` | Baileys default | Factory for the Signal repository; lets us inject a custom LID/PN resolver. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) |

Other defaults worth knowing: `DEFAULT_CACHE_TTLS` covers SIGNAL_STORE, MSG_RETRY, CALL_OFFER and USER_DEVICES (values not readable from `.d.ts`) VERIFIED (vendor/baileys/lib/Defaults/index.d.ts). `INITIAL_PREKEY_COUNT = 812`, `MIN_PREKEY_COUNT = 5`, `UPLOAD_TIMEOUT = 30000`, `HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120000`, `STATUS_EXPIRY_SECONDS` for 24h statuses, `PLACEHOLDER_MAX_AGE_SECONDS` for the 14-day resend limit, and `DEFAULT_ORIGIN = "https://web.whatsapp.com"` VERIFIED (vendor/baileys/lib/Defaults/index.d.ts). `WA_DEFAULT_EPHEMERAL` is also exported there VERIFIED (vendor/baileys/lib/Defaults/index.d.ts).

### 4. Every event in BaileysEventMap

Events are delivered on `sock.ev`, a `BaileysEventEmitter` with `on`, `off`, `removeAllListeners` and `emit` VERIFIED (vendor/baileys/lib/Types/Events.d.ts). The emitter returned by `makeWASocket` also has `process(handler)` (batches all events fired in one tick), `buffer()`, `flush()`, `isBuffering()` and `createBufferedFunction()` VERIFIED (vendor/baileys/lib/Socket/index.d.ts, https://baileys.wiki/concepts/events.md). The wiki recommends `ev.process` over many `ev.on` handlers VERIFIED (https://baileys.wiki/concepts/events.md).

| Event | Payload | When it fires |
| --- | --- | --- |
| `connection.update` | `Partial<ConnectionState>`: `connection: 'open' \| 'connecting' \| 'close'`, `lastDisconnect: {error, date}`, `isNewLogin`, `qr`, `receivedPendingNotifications`, `isOnline`, `reachoutTimeLock`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/State.d.ts) | On every WebSocket state change. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `creds.update` | `Partial<AuthenticationCreds>`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Credentials or metadata changed; must be persisted. VERIFIED (https://baileys.wiki/concepts/events.md) |
| `messaging-history.set` | `chats`, `contacts`, `messages`, `lidPnMappings?`, `isLatest?`, `progress?`, `syncType?`, `pastParticipants?`, `chunkOrder?`, `peerDataRequestSessionId?`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Each history sync chunk after connection, reverse chronological. VERIFIED (vendor/baileys/lib/Types/Events.d.ts, https://baileys.wiki/concepts/events.md) |
| `messaging-history.status` | `{syncType, status: 'complete' \| 'paused', explicit}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | History phase completes (progress 100) or stalls (inferred by timeout). VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `chats.upsert` | `Chat[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | New chats appear (sync or first message). VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `chats.update` | `ChatUpdate[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Chat metadata changes (unread count, timestamp, mute, etc.). VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `chats.delete` | `string[]` of JIDs. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Chat deleted. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `chats.lock` | `{id, locked}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Chat lock toggled. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `lid-mapping.update` | `LIDMapping`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | New PN↔LID pair discovered; docs warn it is not always emitted yet. VERIFIED (https://baileys.wiki/migration/v7.md) |
| `presence.update` | `{id, presences: {[participant]: PresenceData}}`, `PresenceData` has `lastKnownPresence`, `lastSeen?`, `groupOnlineCount?`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/Chat.d.ts) | Presence/typing changes in a chat after `presenceSubscribe(jid)`. VERIFIED (https://baileys.wiki/concepts/events.md) |
| `contacts.upsert` | `Contact[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | New contacts synced. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `contacts.update` | `Partial<Contact>[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Contact name/status changed. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `messages.upsert` | `{messages: WAMessage[], type: 'notify' \| 'append', requestId?}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/Message.d.ts) | New messages: `notify` = live, `append` = backfill/history. VERIFIED (https://baileys.wiki/concepts/events.md) |
| `messages.update` | `WAMessageUpdate[]`: `{key, update}`. VERIFIED (vendor/baileys/lib/Types/Message.d.ts) | Delivery/read status, poll votes, edits, etc. change on an existing message. VERIFIED (https://baileys.wiki/concepts/events.md) |
| `messages.delete` | `{keys: WAMessageKey[]}` or `{jid, all: true}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Message(s) deleted for everyone, or whole-chat clear. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `messages.reaction` | `{key, reaction: IReaction}[]`; empty `reaction.text` means removed. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Someone reacted to or unre­reacted from a message. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `messages.media-update` | `{key, media?: {ciphertext, iv}, error?: Boom}[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Phone re-uploaded or failed to re-upload expired media. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `message-receipt.update` | `MessageUserReceiptUpdate[]` (`key`, `userReceipt`). VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/Message.d.ts) | Per-user receipt update (especially in groups). VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `groups.upsert` | `GroupMetadata[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | New groups joined/discovered. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `groups.update` | `Partial<GroupMetadata>[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Group subject/description/settings change. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `group-participants.update` | `{id, author, authorPn?, authorUsername?, participants, action: ParticipantAction}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Someone added/removed/promoted/demoted. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `group.join-request` | `{id, author, participant, action: RequestJoinAction, method: RequestJoinMethod, ...Pn fields}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Someone requested to join a group we admin. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `group.member-tag.update` | `{groupId, participant, participantAlt?, label, messageTimestamp?}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | A member tag (label) on a group participant changed. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `blocklist.set` / `blocklist.update` | `{blocklist: string[]}` / `{blocklist, type: 'add'\|'remove'}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Block list loaded or changed. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `call` | `WACallEvent[]`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Incoming/outgoing call state (offer, accept, reject, terminate). VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `labels.edit` | `Label`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | WhatsApp Business label created/renamed/deleted. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `labels.association` | `{association: LabelAssociation, type: 'add'\|'remove'}`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Label attached to or removed from a chat/message. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `newsletter.reaction`, `newsletter.view`, `newsletter-participants.update`, `newsletter-settings.update` | channel reaction/view/admin/settings payloads. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | Channel activity on followed newsletters. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `message-capping.update` | `NewChatMessageCapInfo`: `total_quota`, `used_quota`, `cycle_start_timestamp`, `capping_status` (`NONE`, `FIRST_WARNING`, `SECOND_WARNING`, `CAPPED`). VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/State.d.ts) | WhatsApp's new-chat messaging quota changes. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |
| `settings.update` | union on `setting`: `unarchiveChats`, `locale`, `disableLinkPreviews`, `timeFormat`, `privacySettingRelayAllCalls`, `statusPrivacy`, `notificationActivitySetting`, `channelsPersonalisedRecommendation`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) | A synced WhatsApp setting changed. VERIFIED (vendor/baileys/lib/Types/Events.d.ts) |

`ConnectionState.reachoutTimeLock` matters a lot for us: the comment says "When you are in this state, WhatsApp prevents outgoing messages and calls", with enforcement types such as `BIZ_COMMERCE_VIOLATION_*`, `BIZ_QUALITY` and `WEB_COMPANION_ONLY` VERIFIED (vendor/baileys/lib/Types/State.d.ts). This is WhatsApp's own throttle for business messaging.

### 5. Sending messages: every content type

All outbound messages go through one function: `sendMessage(jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions)`, which returns the sent `WAMessage` (or `undefined`) VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts, https://baileys.wiki/messaging/sending-messages.md).

| Need | Content object | Notes |
| --- | --- | --- |
| Text | `{ text }` plus optional `linkPreview: WAUrlInfo \| null` | Preview auto-generated if `link-preview-js` is installed. VERIFIED (vendor/baileys/lib/Types/Message.d.ts, vendor/baileys/README.md) |
| Reply / quote | any content plus `options.quoted: WAMessage` | Works with all types. VERIFIED (vendor/baileys/lib/Types/Message.d.ts, https://baileys.wiki/messaging/sending-messages.md) |
| Mentions | `mentions: string[]` (JIDs) on text/media/poll; `mentionAll: boolean` | Put `@<number>` in the text. VERIFIED (vendor/baileys/lib/Types/Message.d.ts, vendor/baileys/README.md) |
| Image | `{ image: WAMediaUpload, caption?, jpegThumbnail?, width?, height? }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Video / video note | `{ video, caption?, gifPlayback?, ptv?, jpegThumbnail? }` | `ptv: true` sends a round video note; `gifPlayback: true` sends a GIF (mp4). VERIFIED (vendor/baileys/lib/Types/Message.d.ts, vendor/baileys/README.md) |
| Audio / voice note | `{ audio: WAMediaUpload, ptt?: boolean, seconds?: number }` with `mimetype` | `ptt: true` = voice note; send ogg/opus, 1 channel. VERIFIED (vendor/baileys/lib/Types/Message.d.ts, https://baileys.wiki/messaging/media-messages.md) |
| Sticker | `{ sticker, isAnimated?, width?, height? }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Document | `{ document, mimetype, fileName?, caption? }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Location | `{ location: WALocationMessage }` with `degreesLatitude`, `degreesLongitude` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts, vendor/baileys/README.md) |
| Contact (vCard) | `{ contacts: { displayName?, contacts: [{ vcard }] } }` | vCard needs `TEL;...;waid=<number>:<phone>`. VERIFIED (vendor/baileys/lib/Types/Message.d.ts, vendor/baileys/README.md) |
| Reaction | `{ react: { text: '💖', key: WAMessageKey } }` | Empty `text` removes the reaction. VERIFIED (vendor/baileys/lib/Types/Message.d.ts, vendor/baileys/README.md) |
| Delete for everyone | `{ delete: WAMessageKey }` | Admin required for others' messages in groups. VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Edit | any editable content plus `edit: WAMessageKey` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Forward | `{ forward: WAMessage, force?: boolean }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Pin | `{ pin: WAMessageKey, type, time?: 86400 \| 604800 \| 2592000 }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Poll | `{ poll: { name, values, selectableCount?, messageSecret?, toAnnouncementGroup? } }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Event | `{ event: { name, description?, startDate, endDate?, location?, call?: 'audio'\|'video', isCancelled? } }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Album | `{ album: { expectedImageCount?, expectedVideoCount? } }`, children carry `albumParentKey` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |
| Disappearing switch | `{ disappearingMessagesInChat: boolean \| number }` (seconds) | VERIFIED (vendor/baileys/lib/Types/Message.d.ts, vendor/baileys/README.md) |
| Phone-number exchange | `{ requestPhoneNumber: true }` / `{ sharePhoneNumber: true }` | Key for LID-only chats. VERIFIED (vendor/baileys/lib/Types/Message.d.ts, https://baileys.wiki/migration/v7.md) |
| Group invite, product, button/list reply | `{ groupInvite }`, `{ product }`, `{ buttonReply, type }`, `{ listReply }` | VERIFIED (vendor/baileys/lib/Types/Message.d.ts) |

Every message also accepts `viewOnce?: boolean` and `contextInfo?: IContextInfo` VERIFIED (vendor/baileys/lib/Types/Message.d.ts).

`MiscMessageGenerationOptions` (the third argument) supports `quoted`, `messageId` (override ID), `timestamp: Date`, `ephemeralExpiration`, `mediaUploadTimeoutMs`, `statusJidList`, `backgroundColor`, `font`, `broadcast`, `useCachedGroupMetadata`, and `participant` for re-sending to one failed recipient VERIFIED (vendor/baileys/lib/Types/Message.d.ts). Disappearing timers can be 86400, 604800 or 7776000 seconds (24h, 7d, 90d) VERIFIED (vendor/baileys/README.md).

### 6. Media: upload, download, thumbnails

`WAMediaUpload` is a `Buffer`, `{ url }` or `{ stream }`. With a URL or stream Baileys encrypts and streams without loading the whole file into memory VERIFIED (vendor/baileys/lib/Types/Message.d.ts, https://baileys.wiki/messaging/media-messages.md).

Downloading: `downloadMediaMessage(message: WAMessage, 'buffer' | 'stream', options: MediaDownloadOptions, ctx?: { logger, reuploadRequest })`. Pass `reuploadRequest: sock.updateMediaMessage` so vanished media is re-requested from the phone automatically on 404/410 VERIFIED (vendor/baileys/lib/Utils/messages.d.ts, https://baileys.wiki/messaging/media-messages.md). `MediaDownloadOptions` has `startByte`, `endByte`, `options` (RequestInit) and `host` (default `mmg.whatsapp.net`) VERIFIED (vendor/baileys/lib/Utils/messages-media.d.ts).

Lower-level helpers: `downloadContentFromMessage({mediaKey, directPath, url}, type)` returns a `Transform` stream; `getMediaKeys`, `hkdfInfoKey`, `encryptedStream`, `getStream`, `extensionForMediaMessage` and `generateThumbnail` are exported too VERIFIED (vendor/baileys/lib/Utils/messages-media.d.ts). Upload side: `waUploadToServer` (a `WAMediaUploadFunction`), `refreshMediaConn(forceGet?)`, `getMediaHost()` and `updateMediaMessage(message)` on the socket VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts). Media types are the keys of `MEDIA_HKDF_KEY_MAPPING`: `audio`, `document`, `image`, `video`, `ptt`, `sticker`, `gif`, `ptv`, `ppic`, `product`, `thumbnail-*`, `md-msg-hist`, `md-app-state` and others VERIFIED (vendor/baileys/lib/Defaults/index.d.ts). Thumbnails for images/stickers need `jimp` or `sharp`; video thumbnails need `ffmpeg` on the host VERIFIED (vendor/baileys/README.md).

Important: WhatsApp removes media from its servers after a while. Once it is gone, the only recovery is a re-upload request to the phone that still has the file VERIFIED (vendor/baileys/README.md, https://baileys.wiki/advanced/troubleshooting.md).

### 7. Read receipts and presence

Read receipts: `sock.readMessages(keys: WAMessageKey[])`. You cannot mark a whole chat read; you must pass message keys VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts, vendor/baileys/README.md). For finer control there is `sendReceipt(jid, participant, messageIds, type: MessageReceiptType)` and `sendReceipts(keys, type)`, with types `read`, `read-self`, `hist_sync`, `peer_msg`, `sender`, `inactive`, `played` VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts, vendor/baileys/lib/Types/Message.d.ts).

Presence: `sendPresenceUpdate(presence: WAPresence, jid?)` with `available`, `unavailable`, `composing` (typing), `recording` (voice note), `paused` VERIFIED (vendor/baileys/lib/Types/Chat.d.ts, https://baileys.wiki/messaging/message-actions.md). Presence expires after about 10 seconds, so a "typing" indicator must be refreshed VERIFIED (vendor/baileys/README.md, https://baileys.wiki/messaging/message-actions.md). To see the other side's presence you must call `presenceSubscribe(jid)` first and then listen to `presence.update` VERIFIED (vendor/baileys/README.md). If our linked device is online, WhatsApp suppresses push notifications on the agent's phone, which is why `markOnlineOnConnect: false` and periodic `unavailable` are recommended VERIFIED (https://baileys.wiki/faq.md).

### 8. Contacts, profile pictures, querying

`sock.onWhatsApp(...phoneNumbers)` returns `{jid, exists}[]`; it validates numbers and returns the canonical JID VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts, https://baileys.wiki/concepts/jids.md). `sock.profilePictureUrl(jid, 'preview' | 'image')` returns a URL, also for groups VERIFIED (vendor/baileys/lib/Socket/index.d.ts, vendor/baileys/README.md). `sock.fetchStatus(jid)` returns the about text, `getBusinessProfile(jid)` returns description, category, hours and website (`WABusinessProfile`) VERIFIED (vendor/baileys/README.md, vendor/baileys/lib/Types/index.d.ts). Contacts arrive via `contacts.upsert` and `contacts.update`; `Contact` in 7.x uses `id` as the preferred identifier with optional `phoneNumber` and `lid` VERIFIED (vendor/baileys/lib/Types/Contact.d.ts, https://baileys.wiki/migration/v7.md). Group info: `groupMetadata(jid)`, `groupFetchAllParticipating()`, `groupCreate`, `groupParticipantsUpdate`, `groupInviteCode`, `groupRequestParticipantsList`. Communities have a separate `community*` set of methods on the same socket VERIFIED (vendor/baileys/lib/Socket/index.d.ts, vendor/baileys/README.md).

### 9. LID versus phone-number JIDs, and why it matters

Two forms of the same identity exist: a PNJID (`<digits>@s.whatsapp.net`, from the phone number) and a LIDJID (`<digits>@lid`, an opaque per-user identifier WhatsApp uses to hide phone numbers in groups) VERIFIED (https://baileys.wiki/concepts/jids.md). `jid-utils` exposes the constants `S_WHATSAPP_NET`, `OFFICIAL_BIZ_JID`, `SERVER_JID`, `PSA_WID`, `STORIES_JID` and `META_AI_JID`, the `JidServer` union (`c.us`, `g.us`, `broadcast`, `s.whatsapp.net`, `call`, `lid`, `newsletter`, `bot`, `hosted`, `hosted.lid`), the `WAJIDDomains` enum, and helpers `jidEncode`, `jidDecode`, `jidNormalizedUser`, `areJidsSameUser`, `isPnUser`, `isLidUser`, `isJidGroup`, `isJidBroadcast`, `isJidNewsletter`, `isJidStatusBroadcast`, `isJidBot`, `isJidMetaAI`, `isHostedPnUser`, `isHostedLidUser` and `transferDevice` VERIFIED (vendor/baileys/lib/WABinary/jid-utils.d.ts).

Mapping is handled by `LIDMappingStore` (class in Signal/lid-mapping) with `storeLIDPNMappings(pairs)`, `getLIDForPN(pn)`, `getLIDsForPNs(pns)`, `getPNForLID(lid)`, `getPNsForLIDs(lids)` and `close()`. It keeps an in-memory cache plus the Signal key store, and can call an optional `pnToLIDFunc` to resolve unknown pairs over the network VERIFIED (vendor/baileys/lib/Signal/lid-mapping.d.ts). It is reachable as `sock.signalRepository.lidMapping` VERIFIED (https://baileys.wiki/migration/v7.md).

Why it matters for Mr. Agent:
- New Signal sessions are LID-based by default in 7.x, and the docs say not to "restore" PN JIDs but to migrate app logic to LIDs VERIFIED (https://baileys.wiki/migration/v7.md).
- `WAMessageKey` now carries `remoteJidAlt`, `participantAlt`, `remoteJidUsername`, `participantUsername` and `addressingMode`; when `participant` is a LID, `participantAlt` is the PN, and vice versa VERIFIED (vendor/baileys/lib/Types/Message.d.ts, https://baileys.wiki/migration/v7.md).
- Resolution is one-way from the network: PN → LID works via `onWhatsApp`/`getLIDForPN`; LID → PN only works for pairs already seen VERIFIED (https://baileys.wiki/migration/v7.md, https://baileys.wiki/concepts/jids.md).
- `onWhatsApp` no longer returns LIDs VERIFIED (https://baileys.wiki/migration/v7.md). `isJidUser` was removed in favour of `isPnUser`/`isLidUser` VERIFIED (https://baileys.wiki/migration/v7.md).
- Auth state must support the `lid-mapping`, `device-list` and `tctoken` key types VERIFIED (https://baileys.wiki/migration/v7.md). `LIDMapping` is declared in Types/Auth.d.ts VERIFIED (vendor/baileys/lib/Types/Auth.d.ts).
- `areJidsSameUser` compares only the user part and does not cross the PN/LID boundary; split-on-`@` and `===` comparisons are wrong VERIFIED (https://baileys.wiki/concepts/jids.md).
- `GroupMetadata` fields now have PN twins (`owner`/`ownerPn`, `descOwner`/`descOwnerPn`, participant `id`/`phoneNumber`/`lid`) VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts, https://baileys.wiki/migration/v7.md).

### 10. Authentication state and session persistence

`AuthenticationState` holds `creds` plus a Signal key store; wrap the store with `makeCacheableSignalKeyStore` to cut redundant reads VERIFIED (https://baileys.wiki/concepts/socket-config.md). Every send or receive mutates Signal keys; if `authState.keys.set()` updates are not persisted, messages will fail to decrypt after a restart VERIFIED (vendor/baileys/README.md, https://baileys.wiki/concepts/socket-config.md). `useMultiFileAuthState` is a development aid only and is not fit for production VERIFIED (https://baileys.wiki/faq.md). Credentials often contain binary data, so use the `BufferJSON` helpers when serialising to JSON or a database VERIFIED (vendor/baileys/README.md, https://baileys.wiki/migration/v7.md). Proto objects in 7.x only expose `.create()`, `.encode()` and `.decode()`, with a new `decodeAndHydrate()` VERIFIED (https://baileys.wiki/migration/v7.md).

### 11. Reconnection and versioning

Baileys does not reconnect by itself; we must handle `connection.update` with `connection === 'close'`, read the status code from `lastDisconnect.error` (a Boom), and only skip reconnecting when it is `DisconnectReason.loggedOut` (401) VERIFIED (https://baileys.wiki/advanced/troubleshooting.md). The full `DisconnectReason` enum in rc14 is: `connectionClosed 428`, `connectionLost 408`, `timedOut 408`, `connectionReplaced 440`, `loggedOut 401`, `badSession 500`, `restartRequired 515`, `multideviceMismatch 411`, `forbidden 403`, `unavailableService 503` VERIFIED (vendor/baileys/lib/Types/index.d.ts). The docs advise not calling `fetchLatestWaWebVersion` on every connect and staying one or two versions behind the bundled default VERIFIED (https://baileys.wiki/faq.md).

## Limitations

1. **Unofficial and against WhatsApp's terms.** Baileys is not affiliated with WhatsApp, and its own README disclaims responsibility for ToS violations VERIFIED (vendor/baileys/README.md, https://baileys.wiki/faq.md). Any number we connect can be banned without appeal; every tenant is exposed.
2. **Release candidate, not stable.** The version we vendor is 7.0.0-rc14, and an 8.x line with a "class-based architecture, whatsmeow integration, and a new auth system" is already documented as the next migration VERIFIED (vendor/baileys/package.json, https://baileys.wiki/llms.txt). Upgrades will force rewrites of our auth layer.
3. **ESM-only, Node ≥ 20.** No CommonJS `require`; this constrains our build and worker tooling VERIFIED (https://baileys.wiki/migration/v7.md, vendor/baileys/package.json).
4. **No multi-tenant support.** Baileys has no concept of accounts; every WhatsApp number needs its own `AuthenticationState`, socket, caches and process-level memory. Memory per connection, the pino logger and the NodeCaches all add up; no concurrent-connection limit is documented UNVERIFIED.
5. **No automatic reconnection.** We own the reconnect/backoff/restart logic and the 515 restart dance VERIFIED (https://baileys.wiki/advanced/troubleshooting.md, https://baileys.wiki/faq.md).
6. **Auth key persistence is fragile.** Losing key writes makes future messages undecryptable; binary serialisation needs `BufferJSON` VERIFIED (vendor/baileys/README.md). LID support requires handling the `lid-mapping`, `device-list` and `tctoken` key types VERIFIED (https://baileys.wiki/migration/v7.md).
7. **LID/PN duality leaks into every table.** Message keys, group participants and contacts can be LID-based; LID → PN resolution often fails for unseen users VERIFIED (https://baileys.wiki/migration/v7.md). Storing the wrong form fragments a contact's history.
8. **Business reachout timelock and message capping exist.** WhatsApp can block outgoing messages (`reachoutTimeLock`) and cap messages to new chats (`message-capping.update`, `CAPPED`). Numbers can also be limited for outreach outside existing chats VERIFIED (vendor/baileys/lib/Types/State.d.ts, vendor/baileys/lib/Types/Events.d.ts).
9. **Rate limits on group sends.** Each group send fetches participants unless `cachedGroupMetadata` is set; without it we hit the limit fast and risk a ban VERIFIED (https://baileys.wiki/faq.md).
10. **Media expires server-side.** Old media is deleted by WhatsApp; recovery depends on another device still holding the file and answering a re-upload request VERIFIED (vendor/baileys/README.md, https://baileys.wiki/advanced/troubleshooting.md).
11. **Read receipts are per-key.** No chat-level "mark read"; we must track unread keys ourselves VERIFIED (vendor/baileys/README.md).
12. **Presence is short-lived.** Typing/online expires in about 10 seconds and must be refreshed; showing online suppresses phone notifications VERIFIED (vendor/baileys/README.md, https://baileys.wiki/faq.md).
13. **Chat modification is dangerous.** A malformed `chatModify` can log the account out of all devices VERIFIED (vendor/baileys/README.md, https://baileys.wiki/advanced/troubleshooting.md).
14. **Optional dependencies.** Link previews need `link-preview-js`, image thumbnails need `jimp` or `sharp`, video thumbnails need `ffmpeg` VERIFIED (vendor/baileys/README.md).
15. **`lid-mapping.update` is not always emitted**, so it cannot be the only source of PN↔LID pairs VERIFIED (https://baileys.wiki/migration/v7.md).
16. **Event-only push, no webhooks.** Everything arrives through `sock.ev`; if our process is down, we depend on WhatsApp's offline queue plus `fetchMessageHistory` (max 50 per query according to the README) VERIFIED (vendor/baileys/README.md). That cap is a README claim, not enforced in code I could read UNVERIFIED.
17. **Docs drift.** The wiki migration page mentions `v8 migration`, the local README calls itself temporary, and several defaults could not be confirmed from the vendored `.d.ts` files VERIFIED (vendor/baileys/README.md, https://baileys.wiki/llms.txt).
18. **npm page inaccessible.** Both `https://baileys.wiki/docs/intro` and `https://www.npmjs.com/package/baileys` failed to load from this environment (404 and 403), so npm metadata such as weekly downloads is UNVERIFIED.

## Recommendations for Mr. Agent

1. **One supervisor process per WhatsApp account.** Run each tenant's socket in its own Node.js worker (for example one ECS task or one process on a few worker instances) with its own auth state, caches and logger child. Keep the web app and inbox adapter stateless so a crashed connector can be restarted without touching other tenants.
2. **Use pairing code as the default linking flow.** Show the 8-digit code from `requestPairingCode(phoneDigits)` in our web app, fall back to a rendered QR from `connection.update.qr`. Never set `printQRInTerminal`. Always send digits with country code; strip `+`, spaces and dashes in the UI before calling.
3. **Store auth state in Postgres, not on disk.** Implement `AuthenticationState` with `creds` in one table and key-value rows for Signal keys, `lid-mapping`, `device-list` and `tctoken`; wrap the store with `makeCacheableSignalKeyStore`; write through Redis for hot keys; serialise with `BufferJSON`. Follow `useMultiFileAuthState` only as a reference, per the FAQ.
4. **Implement `getMessage` against Postgres now.** It is required for retries ("this message can take a while"), poll decryption and edit context. Key rows by `(remoteJid, id, fromMe)` and also store `participant`/`participantAlt`.
5. **Cache group metadata per tenant in Redis or NodeCache with about a 5-minute TTL and `useClones: false`**, refreshed on `groups.update` and `group-participants.update`, and pass it as `cachedGroupMetadata`. This is the single biggest protection against group-send rate limits.
6. **Model identities as LID-first.** Give every contact a `person` row with `lid`, `pn`, `username` columns and a mapping table updated from `key.remoteJidAlt`, `key.participantAlt`, `contacts.upsert` and `lid-mapping.update`. Resolve PN → LID with `getLIDForPN` and store the result; never split JIDs with `split('@')` or compare with `===`.
7. **Build a per-tenant connection state machine.** Map `DisconnectReason` codes explicitly: 401 → mark tenant "logged out", stop retrying, ask the agent to re-link; 515 → restart immediately; 408/428/503 → exponential backoff with jitter; 440 → alert, likely a duplicate connector process. Watch `reachoutTimeLock` and `message-capping.update` and surface them to the agent as "WhatsApp is limiting this number".
8. **Set `markOnlineOnConnect: false` and send `unavailable` periodically** so the agent still gets phone notifications; use `composing`/`paused` presence only while our draft is being typed on the agent's behalf, and only if the agent opts in.
9. **Persist every event, in order.** On `messaging-history.set` write chats, contacts and messages to Postgres in batches; deduplicate on message key; treat `messages.upsert` with `type === 'notify'` as live and `append` as backfill. Store `messages.update` status codes (1 sent, 2 delivered, 3 read, 4 played) so we can show delivery state in our inbox VERIFIED (https://baileys.wiki/concepts/events.md).
10. **Download media to S3 immediately.** Call `downloadMediaMessage(msg, 'stream', {}, { logger, reuploadRequest: sock.updateMediaMessage })` on receipt, stream into S3, and store only a pointer. Media can disappear from WhatsApp and from the agent's phone at any time.
11. **Keep the quiet hours illusion.** Read receipts are optional; default to marking messages read only when the agent opens the conversation, using `readMessages([key])` per key. Never auto-read everything.
12. **Pin the WhatsApp Web version.** Ship the bundled version and refresh it on our release cadence, not on every connect; log the connected `version` and Baileys version per tenant for incident triage.
13. **Add a kill switch and a canary tenant.** Because Baileys can break overnight (rc releases, WhatsApp protocol changes), run a canary account, alert on repeated 401/440/`stream:error`, and be ready to fall back to the official Cloud API for 1:1 chats while groups stay on Baileys.
14. **Test with a throwaway number per environment** and label it clearly to the agent; never use a real agent's main number for integration tests or load tests.

## Sources

https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://baileys.wiki/
https://baileys.wiki/llms.txt
https://baileys.wiki/faq.md
https://baileys.wiki/concepts/socket-config.md
https://baileys.wiki/concepts/events.md
https://baileys.wiki/concepts/jids.md
https://baileys.wiki/authentication/pairing-code.md
https://baileys.wiki/advanced/troubleshooting.md
https://baileys.wiki/messaging/sending-messages.md
https://baileys.wiki/messaging/media-messages.md
https://baileys.wiki/messaging/message-actions.md
https://baileys.wiki/migration/v7.md
https://github.com/WhiskeySockets/Baileys/releases
vendor/baileys/package.json
vendor/baileys/README.md
vendor/baileys/lib/Types/Socket.d.ts
vendor/baileys/lib/Types/Events.d.ts
vendor/baileys/lib/Types/Message.d.ts
vendor/baileys/lib/Types/State.d.ts
vendor/baileys/lib/Types/Chat.d.ts
vendor/baileys/lib/Types/index.d.ts
vendor/baileys/lib/Defaults/index.d.ts
vendor/baileys/lib/Socket/index.d.ts
vendor/baileys/lib/Socket/messages-send.d.ts
vendor/baileys/lib/Utils/messages-media.d.ts
vendor/baileys/lib/Utils/messages.d.ts
vendor/baileys/lib/Signal/lid-mapping.d.ts
vendor/baileys/lib/WABinary/jid-utils.d.ts
