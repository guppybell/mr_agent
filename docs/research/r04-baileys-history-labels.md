# r04 — History sync and app-state (labels, archive, pin, mute, read) through Baileys

Scope: what a newly linked device receives, history sync types, on-demand history, storage, privacy filtering before storing, labels, chat modifications (archive/pin/mute/read), and app-state sync errors. Local sources are the Baileys 7.0.0-rc14 types in `vendor/baileys/`, our own plan and spike in `context/`. Baileys is the WhatsApp Web linked-device library we launch on (decision 1, 2026-11-27) VERIFIED (context/BUILD-PLAN-v3.md).

## Summary

A new linked device gets an initial history sync pushed from the phone, split into typed chunks (initial bootstrap, recent, full, on-demand, plus push-name, status and non-blocking data) VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts). Each chunk arrives already processed as a `messaging-history.set` event with `chats`, `contacts`, `messages`, `syncType`, `progress` and `isLatest` VERIFIED (vendor/baileys/lib/Utils/history.d.ts, vendor/baileys/lib/Types/Events.d.ts). Older messages can be pulled later, 50 per call, with `sock.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp)`, and they also arrive via `messaging-history.set` VERIFIED (vendor/baileys/README.md, vendor/baileys/lib/Socket/messages-recv.d.ts). Baileys stores nothing; we must persist chats, contacts and messages ourselves and implement `getMessage` VERIFIED (https://baileys.wiki/concepts/data-store). Labels are a WhatsApp Business app feature that syncs over encrypted app-state; Baileys exposes them through `labels.edit` and `labels.association` events and `addChatLabel` / `removeChatLabel` / `addMessageLabel` / `removeMessageLabel` calls VERIFIED (https://business.whatsapp.com/products/business-app-features, vendor/baileys/lib/Types/Label.d.ts, vendor/baileys/lib/Socket/chats.d.ts). Archive, pin, mute and mark-read go through `sock.chatModify(mod, jid)`, which writes an encrypted app-state patch, and a malformed patch can log the account out of all devices VERIFIED (vendor/baileys/README.md, vendor/baileys/lib/Types/Chat.d.ts).

## Findings

### 1. What a newly linked device receives

- Baileys decodes history chunks into a `HistorySync` proto whose `syncType` is one of `INITIAL_BOOTSTRAP`, `PUSH_NAME`, `RECENT`, `FULL`, `ON_DEMAND`, `NON_BLOCKING_DATA`, `INITIAL_STATUS_V3` VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts).
- The same file defines `PROCESSABLE_HISTORY_TYPES` as exactly those seven types, meaning Baileys will download and process history notifications of these kinds and ignore unknown ones VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts).
- `processHistoryMessage(item, logger)` turns one history payload into `{ chats, contacts, messages, lidPnMappings, pastParticipants, syncType, progress }`; `downloadHistory` and `downloadAndProcessHistorySyncNotification` fetch the blob over HTTP first VERIFIED (vendor/baileys/lib/Utils/history.d.ts).
- The `messaging-history.set` event payload is `{ chats: Chat[], contacts: Contact[], messages: WAMessage[], lidPnMappings?, isLatest?, progress?, syncType?, pastParticipants?, chunkOrder?, peerDataRequestSessionId? }` VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
- `progress` is a 0-100 percentage reported by the server during multi-chunk syncs; `chunkOrder` orders concurrent chunks; `isLatest` marks the final chunk of a pass VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
- Baileys 7 adds a companion event `messaging-history.status` with `{ syncType, status: 'complete' | 'paused', explicit }`; `explicit: true` means the server sent progress 100, otherwise completion was inferred after a stall timeout VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
- The stall timeout is 120 seconds, defined as `HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000`, described as matching WhatsApp Web's chunk-progress restart timer VERIFIED (vendor/baileys/lib/Defaults/index.d.ts).
- How much history a new device gets is not documented as a day or message count anywhere in the vendored code or the wiki; WhatsApp decides per device type and account. Any specific number (for example "recent 3 days" or "N messages") is UNVERIFIED.
- The browser identity we present changes the amount: the wiki states desktop presets (macOS or Windows) receive significantly more history than mobile ones, and the default Chrome profile limits the initial sync VERIFIED (https://baileys.wiki/concepts/socket-config, https://baileys.wiki/advanced/history-sync).
- `syncFullHistory: true` asks the phone for full history; it is the default in `DEFAULT_CONNECTION_CONFIG`, and `shouldSyncHistoryMessage` defaults to returning `syncType !== FULL`, so full-history chunks are skipped unless the caller opts in by overriding that hook VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts).
- Our spike currently runs with `syncFullHistory: false` and `browser: Browsers.macOS('Desktop')`, so it takes the default recent sync and never requests full history VERIFIED (context/wa-connector-spike.ts).
- To disable history entirely you return `false` from `shouldSyncHistoryMessage` VERIFIED (https://baileys.wiki/advanced/history-sync).
- Media is not part of the history payload: history delivers `WAMessage` envelopes, and audio/video/images must be downloaded afterwards with `downloadMediaMessage`; media that WhatsApp has already removed needs a re-upload request via `sock.updateMediaMessage(msg)` VERIFIED (vendor/baileys/README.md, https://baileys.wiki/messaging/media-messages). The one media-ish path in the defaults is `md-msg-hist` mapped to `/mms/md-app-state`, which is how history bundles themselves are fetched VERIFIED (vendor/baileys/lib/Defaults/index.d.ts).
- Full history noticeably increases startup time and memory on large accounts VERIFIED (https://baileys.wiki/advanced/history-sync, https://baileys.wiki/faq).
- The initial pass is one-shot per link: WhatsApp pushes it once after pairing; Baileys exposes no "replay my history" call, only `resyncAppState` for app-state collections. This is an UNVERIFIED inference from the API surface (no history re-request function exists in `Socket/chats.d.ts` or `Socket/messages-recv.d.ts`).

### 2. On-demand history: fetchMessageHistory

- Signature: `fetchMessageHistory(count: number, oldestMsgKey: WAMessageKey, oldestMsgTimestamp: number | Long): Promise<string>`; it returns the request id and delivers results asynchronously VERIFIED (vendor/baileys/lib/Socket/messages-recv.d.ts, vendor/baileys/lib/Socket/index.d.ts).
- You must pass the oldest message you already have in that chat; it paginates backwards from there, groups included VERIFIED (vendor/baileys/README.md, section "Query Chat History (groups too)").
- The documented maximum is 50 messages per query VERIFIED (vendor/baileys/README.md).
- Results arrive in the `messaging-history.set` event, not as the return value; the wiki spells the event name correctly, while one line of the README writes it as `messaging.history-set`, which is a typo in that document VERIFIED (vendor/baileys/README.md, https://baileys.wiki/messaging/chat-management).
- On-demand pulls are of sync type `ON_DEMAND` VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts).

### 3. How to store it

- Baileys is stateless: it emits events and keeps no database; `makeInMemoryStore` was removed in v7, so the app owns all persistence VERIFIED (https://baileys.wiki/concepts/data-store).
- At minimum you must store messages so your `getMessage` callback can return them; `getMessage` powers message retries and poll-vote decryption, and without it senders see the "message took a while" placeholder VERIFIED (https://baileys.wiki/concepts/data-store, vendor/baileys/lib/Types/Socket.d.ts).
- `getMessage` has type `(key: WAMessageKey) => Promise<proto.IMessage | undefined>` in `SocketConfig` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts).
- Store the full `WAMessage` (the `proto.IWebMessageInfo` plus key), not just text; history batches can be thousands of messages, so use batch inserts VERIFIED (https://baileys.wiki/concepts/data-store).
- Live messages come via `messages.upsert` with `type: 'notify'` (just received) or `'append'` (backfill/history), and updates via `messages.update`, `messages.delete`, `messages.reaction`, `message-receipt.update` VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/Message.d.ts).
- Chat and contact state must be maintained from `chats.upsert`, `chats.update`, `chats.delete`, `contacts.upsert`, `contacts.update`, and `lid-mapping.update` VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
- `Chat` is `proto.IConversation` plus `lastMessageRecvTimestamp`; messages inside history are reverse-chronologically sorted, newest first VERIFIED (vendor/baileys/lib/Types/Chat.d.ts, vendor/baileys/lib/Types/Events.d.ts).
- Our stack already plans Postgres 17 + pgvector, Redis and S3, and the spike appends every event to `data/events.jsonl` before any database exists VERIFIED (context/BUILD-PLAN-v3.md, context/wa-connector-spike.ts).
- Auth state is separate from the message store and must never live in the same table; it contains long-lived Signal keys VERIFIED (https://baileys.wiki/concepts/data-store).
- `useMultiFileAuthState` is fine for dev only; production should back the auth store with a database because of its heavy disk I/O VERIFIED (https://baileys.wiki/faq).

### 4. Privacy filtering BEFORE storing (drop Private chats)

- `shouldIgnoreJid: (jid) => boolean | undefined` in `SocketConfig` suppresses all events for a JID and also stops decrypting its messages, so content of ignored chats never reaches our process VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://baileys.wiki/concepts/socket-config).
- The wiki's example uses `isJidBroadcast` / `isJidNewsletter` to skip broadcast lists and channels VERIFIED (https://baileys.wiki/concepts/socket-config).
- There is no built-in per-chat "private" flag in Baileys; filtering by our own Private list is our code. The events keep flowing for chats the agent marks Private unless we either ignore the JID at socket level or drop rows in the event pipeline before any INSERT. Marking this design gap: UNVERIFIED (no such hook exists in the vendored types).
- History sync does not go through `shouldIgnoreJid`; the `messaging-history.set` handler is the last line of defence. Filter inside that handler, before writing chats, contacts or messages to Postgres. This is an UNVERIFIED inference from the event flow described in https://baileys.wiki/concepts/events and https://baileys.wiki/advanced/history-sync.
- Because messages are decrypted in our process, the only safe order is: check the JID against the Private set (Redis) first, then persist; never write-then-delete VERIFIED as a requirement from our own plan: "Connector safety fixes (control password, skip groups and personal chats by default)" VERIFIED (context/BUILD-PLAN-v3.md).
- WhatsApp itself offers "Advanced chat privacy" for chats (a WhatsApp feature noted in our plan's sources), which limits exporting and sharing, but it does not stop a linked device from reading the chat VERIFIED (context/BUILD-PLAN-v3.md, listed source https://blog.whatsapp.com/introducing-advanced-chat-privacy).
- The honest catch in our plan: a WhatsApp Web session mirrors everything the agent can see, including groups and personal chats, and is against WhatsApp's terms VERIFIED (context/BUILD-PLAN-v3.md).

### 5. Labels through Baileys

- The `Label` type is `{ id, name, color, deleted, predefinedId? }`; the type comment says WhatsApp ships 5 predefined labels such as New customer and New order VERIFIED (vendor/baileys/lib/Types/Label.d.ts).
- `LabelColor` is an enum of 20 predefined colours, `Color1 = 0` through `Color20 = 19` VERIFIED (vendor/baileys/lib/Types/Label.d.ts).
- Labels are listed as a WhatsApp Business app feature ("Organize and filter important customer conversations") on the official product page VERIFIED (https://business.whatsapp.com/products/business-app-features).
- Therefore label data is only present on Business app accounts; a personal (non-Business) account has no labels to sync. That the app hides the feature is business documentation; whether WhatsApp servers would accept a label patch from a non-Business account is not documented, so treat label availability as Business-only and UNVERIFIED for personal accounts.
- Events: `labels.edit` carries a `Label` (create, rename, colour change, delete via `deleted`), and `labels.association` carries `{ association: LabelAssociation, type: 'add' | 'remove' }` VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
- `LabelAssociationType` is `Chat = 'label_jid'` or `Message = 'label_message'`; `ChatLabelAssociation` is `{ chatId, labelId }` and `MessageLabelAssociation` is `{ chatId, messageId, labelId }` VERIFIED (vendor/baileys/lib/Types/LabelAssociation.d.ts).
- Socket methods: `addLabel(jid, labels: LabelActionBody)`, `addChatLabel(jid, labelId)`, `removeChatLabel(jid, labelId)`, `addMessageLabel(jid, messageId, labelId)`, `removeMessageLabel(jid, messageId, labelId)` VERIFIED (vendor/baileys/lib/Socket/chats.d.ts).
- The same operations exist in the `ChatModification` union as `addLabel`, `addChatLabel`, `removeChatLabel`, `addMessageLabel`, `removeMessageLabel`, so they can also be sent through `chatModify` VERIFIED (vendor/baileys/lib/Types/Chat.d.ts).
- `LabelActionBody` is `{ id, name?, color?, deleted?, predefinedId? }`; the id is required and the rest optional, which means creating a custom label is expressed by a label action with a new id plus name and colour. The exact server semantics of creating a label this way are not documented in the types or wiki: UNVERIFIED.
- Deleting a label is expressed with `deleted: true` in the body; whether the server then deletes the label or just tombstones it for our device is UNVERIFIED.
- Our spike already listens to both events and keeps a label map keyed by label id VERIFIED (context/wa-connector-spike.ts, handlers for `labels.edit` and `labels.association`).
- Maximum number of labels per account: not stated in any source we could read (the FAQ help-centre pages render empty). Commonly reported as 20 but here UNVERIFIED.

### 6. Two-way sync between our tags and WhatsApp labels

- Inbound path: `labels.edit` updates the label dictionary (id, name, colour, deleted); `labels.association` attaches or detaches it on chats and messages; both are emitted from app-state mutations processed by `processSyncAction` VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Utils/chat-utils.d.ts).
- Outbound path: call `addChatLabel` / `removeChatLabel` (chat level) or `addMessageLabel` / `removeMessageLabel` (message level); these go through `appPatch` and `chatModificationToAppPatch`, which encrypt and upload a `WAPatchCreate` to the `regular_high` or `critical_block` collection VERIFIED (vendor/baileys/lib/Socket/chats.d.ts, vendor/baileys/lib/Utils/chat-utils.d.ts).
- Because app-state patches are end-to-end encrypted and shared, a change made by us appears on the agent's phone and vice versa; the README states app updates are sent in an encrypted form of communication VERIFIED (vendor/baileys/README.md, section "Modifying Chats").
- Conflict handling is last-writer-wins at the app-state level; we should treat our tag table as a mirror that reconciles from events, not as the source of truth for label state. UNVERIFIED (inference; no conflict semantics documented).
- Keep a mapping table `label_id <-> internal tag id` plus `name` and `color`; recreate internal tags from `labels.edit`, and when the agent tags a chat in our UI, translate to `addChatLabel` with the mapped label id. If no label exists yet for that tag, create it via `addLabel`. Design recommendation; the primitive calls themselves are VERIFIED (vendor/baileys/lib/Socket/chats.d.ts).

### 7. Archive, pin, mute, mark-read via chatModify

- `chatModify(mod: ChatModification, jid: string): Promise<void>` sends an encrypted app-state patch for one chat VERIFIED (vendor/baileys/lib/Socket/chats.d.ts).
- The full `ChatModification` union: `archive` (+ `lastMessages`), `pushNameSetting`, `pin`, `mute`, `clear` (+ `lastMessages`), `deleteForMe`, `star`, `markRead` (+ `lastMessages`), `delete` (+ `lastMessages`), `contact`, `disableLinkPreviews`, the four label operations, and `quickReply` VERIFIED (vendor/baileys/lib/Types/Chat.d.ts).
- Archive: `{ archive: true, lastMessages: [lastMsg] }`, unarchive with `archive: false`; `lastMessages` is `MinimalMessage[]` (key + messageTimestamp) or a `SyncActionMessageRange` VERIFIED (https://baileys.wiki/messaging/chat-management, vendor/baileys/lib/Types/Chat.d.ts).
- Pin: `{ pin: true }` or `{ pin: false }`, no `lastMessages` needed VERIFIED (https://baileys.wiki/messaging/chat-management).
- Mute: `{ mute: <ms> }`; documented values 8 hours = 28800000 ms and 7 days = 604800000 ms; unmute with `mute: null` VERIFIED (https://baileys.wiki/messaging/chat-management, vendor/baileys/lib/Types/Chat.d.ts).
- Mark read: `{ markRead: true, lastMessages: [lastMsg] }`; `markRead: false` marks the chat unread VERIFIED (https://baileys.wiki/messaging/chat-management, vendor/baileys/lib/Types/Chat.d.ts).
- Read receipts are a separate, message-level call: `readMessages(keys)` sends a `read` receipt for specific keys; the README warns you can no longer mark a whole chat read via the Web protocol, so you must track unread keys yourself VERIFIED (vendor/baileys/README.md, section "Reading Messages"; vendor/baileys/lib/Types/Message.d.ts, `MessageReceiptType` includes `'read'`, `'read-self'`, `'hist_sync'`).
- Delete chat: `{ delete: true, lastMessages: [...] }`; clear messages: `{ clear: true, lastMessages: [...] }`; delete-for-me per message: `{ deleteForMe: { key, timestamp, deleteMedia } }`; star: `{ star: { messages: [{ id, fromMe }], star: true } }` VERIFIED (vendor/baileys/lib/Types/Chat.d.ts, https://baileys.wiki/messaging/chat-management).
- The README warns that a wrong app-state update can log the account out of every device, forcing a re-link VERIFIED (vendor/baileys/README.md, warning in "Modifying Chats").
- Effects also arrive back as events: `chats.update` for archive/mute/pin/read changes, and `settings.update` with `setting: 'unarchiveChats'` for the account-level "unarchive on new message" toggle VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/Auth.d.ts `AccountSettings.unarchiveChats`).
- Chat lock is exposed as the `chats.lock` event `{ id, locked }` (locked chats feature), and `ChatLockSettings` exists in the proto with `hideLockedChats` VERIFIED (vendor/baileys/lib/Types/Events.d.ts, https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/WAProto/WAProto.proto).
- Presence matters for read state: `markOnlineOnConnect: false` stops our device from suppressing phone notifications, and `sendPresenceUpdate('unavailable')` restores them; our spike sets `markOnlineOnConnect: false` VERIFIED (https://baileys.wiki/faq, context/wa-connector-spike.ts).

### 8. App-state sync errors and resync

- App-state lives in five named collections: `critical_block`, `critical_unblock_low`, `regular_high`, `regular_low`, `regular` (`ALL_WA_PATCH_NAMES`) VERIFIED (vendor/baileys/lib/Types/Chat.d.ts).
- Local state per collection is an `LTHashState` `{ version, hash, indexValueMap }`; the hash is a length-tagged hash mixed by `makeLtHashGenerator` VERIFIED (vendor/baileys/lib/Types/Auth.d.ts, vendor/baileys/lib/Utils/chat-utils.d.ts).
- `resyncAppState(collections, isInitialSync)` re-requests patches for the named collections VERIFIED (vendor/baileys/lib/Socket/chats.d.ts).
- `MAX_SYNC_ATTEMPTS = 2`: Baileys gives up on a collection after two failed attempts VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts).
- `isMissingKeyError(error)` detects a missing app-state sync key; the code comment says WhatsApp Web treats that as blocked and waits for the key, while Baileys retries with a snapshot that may use a different key; missing keys are not counted as fatal VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts).
- `isAppStateSyncIrrecoverable(error, attempts)` treats a TypeError as a WASM crash (unrecoverable) and otherwise gives up after `MAX_SYNC_ATTEMPTS` VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts).
- The decode path is `extractSyncdPatches` -> `decodePatches` / `decodeSyncdSnapshot` / `decodeSyncdMutations`, with external blobs fetched by `downloadExternalBlob` / `downloadExternalPatch`; keys come from `FetchAppStateSyncKey` VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts).
- MAC verification is configurable: `appStateMacVerification: { patch: boolean, snapshot: boolean }`, both default false VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts).
- Mutations are turned into events by `processSyncAction(syncAction, ev, me, initialSyncOpts, logger)`; contact actions produce `contacts.upsert` and `lid-mapping.update` through `processContactAction` / `emitSyncActionResults` VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts, vendor/baileys/lib/Utils/sync-action-utils.d.ts).
- Connection-level state is `SyncState`: `Connecting`, `AwaitingInitialSync`, `Syncing`, `Online`; while syncing, the event buffer holds events back VERIFIED (vendor/baileys/lib/Types/State.d.ts, vendor/baileys/lib/Types/Events.d.ts `BufferedEventData`).
- The emitter offers `ev.buffer()`, `ev.createBufferedFunction`, `ev.flush()` and `ev.process(batch)`; batching matters because one history sync tick can deliver hundreds of chats and messages together VERIFIED (vendor/baileys/lib/Socket/chats.d.ts, https://baileys.wiki/concepts/events).
- Dirty account state is cleaned with `cleanDirtyBits('account_sync' | 'groups', fromTimestamp?)` VERIFIED (vendor/baileys/lib/Socket/chats.d.ts).
- Practical symptom: if a collection never syncs, label, archive, pin and mute state stay stale on our side while live messages still flow; the fix is a targeted `resyncAppState([collection], false)` plus our own reconciliation from `labels.edit` / `chats.update` events UNVERIFIED (operational inference).

## Limitations

- No source documents how many days or messages the initial recent history contains; any count is UNVERIFIED.
- Full history has no documented size bound and can be large enough to increase startup time and memory significantly VERIFIED (https://baileys.wiki/faq, https://baileys.wiki/advanced/history-sync).
- Media is never delivered by history sync; we must download each item ourselves, and WhatsApp deletes old media, requiring `updateMediaMessage` re-uploads that can themselves fail VERIFIED (vendor/baileys/README.md).
- On-demand history is capped at 50 messages per request and needs the oldest known message as a cursor VERIFIED (vendor/baileys/README.md).
- History cannot be re-requested wholesale after the initial link; only app-state can be resynced VERIFIED (vendor/baileys/lib/Socket/chats.d.ts). A missed initial sync means chat-export import or `fetchMessageHistory` pagination is the fallback, which matches our plan's "chat-export upload is the main history source" VERIFIED (context/BUILD-PLAN-v3.md).
- Labels are a Business app feature; agents on the normal WhatsApp app will not have label data, and Baileys has no documented way to create labels for them VERIFIED (https://business.whatsapp.com/products/business-app-features) with the personal-account behaviour UNVERIFIED.
- Label creation and deletion semantics through `addLabel` are not documented; ids are caller-chosen strings and server validation rules are unknown UNVERIFIED.
- The maximum number of labels per account is not stated in any readable source UNVERIFIED.
- Label colours are limited to 20 enum slots; our UI must map its palette into those 20 values VERIFIED (vendor/baileys/lib/Types/Label.d.ts).
- A malformed `chatModify` can log the account out of all devices VERIFIED (vendor/baileys/README.md), so server-driven archive/mute calls need validation and should never run with an empty or stale `lastMessages` where the API expects one.
- `shouldIgnoreJid` suppresses decryption entirely; that is the strongest privacy guarantee but it also means the chat can never be un-hidden without re-linking, because skipped messages are not recoverable from the server UNVERIFIED (inference from the option's documented behaviour).
- Privacy filtering is our responsibility at every entry point (`messaging-history.set`, `messages.upsert`, `messages.update`, media download); Baileys offers no per-chat store filter VERIFIED as an absence (https://baileys.wiki/concepts/data-store).
- Baileys is unofficial and WhatsApp-hostile to automation; our own plan records the ban risk for Web mode VERIFIED (vendor/baileys/README.md disclaimer, context/BUILD-PLAN-v3.md).
- App-state sync failures are retried only twice per collection, and missing-key errors are waited on rather than resolved; a stuck collection silently degrades label/archive/pin/mute fidelity VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts).
- The event buffer must be flushed and processed or events are delayed; `ev.process` is the recommended pattern VERIFIED (https://baileys.wiki/concepts/events).
- The README contains a typo'd event name (`messaging.history-set`) in its history section; the real event is `messaging-history.set` VERIFIED (vendor/baileys/README.md, vendor/baileys/lib/Types/Events.d.ts).
- WhatsApp FAQ pages returned empty bodies to our fetcher (client-side rendering), so first-party help-centre details such as label limits could not be checked; this note flags every such gap as UNVERIFIED.

## Recommendations for Mr. Agent

1. Keep `browser: Browsers.macOS('Desktop')` and `syncFullHistory: false` for the production connector, and leave the default `shouldSyncHistoryMessage` (which skips `FULL` chunks). Deep history comes from chat-export upload per the build plan, not from a multi-gigabyte full sync VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts, context/BUILD-PLAN-v3.md).
2. Implement the privacy gate before storage: a Redis set of private JIDs consulted inside the `messaging-history.set` handler and the `messages.upsert` handler, before any INSERT into Postgres; use `shouldIgnoreJid` only for hard-blocked JIDs such as `status@broadcast` and newsletters, since it also blocks decryption VERIFIED (vendor/baileys/lib/Types/Socket.d.ts, https://baileys.wiki/concepts/socket-config).
3. Store history in three Postgres tables (chats, contacts, messages) keyed by JID and message id, keep the raw `WAMessage` JSON column so `getMessage(key)` can return `proto.IMessage` for retries, and batch-insert history chunks in one transaction per event VERIFIED (https://baileys.wiki/concepts/data-store, vendor/baileys/lib/Types/Socket.d.ts).
4. Push media to S3 during history processing, not lazily; each history message that has `mediaKey` can be decrypted and uploaded, and store the S3 key on the message row. Plan for `updateMediaMessage` re-upload failures on old media VERIFIED (vendor/baileys/README.md).
5. Gate labels behind a Business-account check: only enable our labels UI after we have seen at least one `labels.edit` event, and map `labelId <-> tag` in a dedicated table. Render colours by indexing our palette with the `LabelColor` number (0-19) VERIFIED (vendor/baileys/lib/Types/Label.d.ts, https://business.whatsapp.com/products/business-app-features).
6. For two-way tag sync, treat `labels.edit` + `labels.association` as the source of truth and reconcile our tag table from them; when the agent tags in our UI, call `addChatLabel` / `removeChatLabel`, never hand-built `chatModify` label patches VERIFIED (vendor/baileys/lib/Socket/chats.d.ts).
7. Never call `chatModify` with `archive`, `markRead`, `clear` or `delete` without the current last message from our own store; keep a validation wrapper that refuses empty `lastMessages`, because a bad patch can unlink all devices VERIFIED (https://baileys.wiki/messaging/chat-management, vendor/baileys/README.md).
8. Use `pin` and `mute` freely from our UI but reflect the result only after the matching `chats.update` event arrives, so our UI state can never drift from WhatsApp's app-state VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
9. Track sync health with `messaging-history.status`: surface `progress` in the admin screen, and treat a `paused` status that lasts longer than 120 s (the `HISTORY_SYNC_PAUSED_TIMEOUT_MS` constant) as a stall worth alerting on VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Defaults/index.d.ts).
10. On app-state errors, retry the failing collection with `resyncAppState([name], false)`; treat `isMissingKeyError` as wait-and-retry, log `isAppStateSyncIrrecoverable` as a page-worthy bug, and alert when a collection stays unsynced after `MAX_SYNC_ATTEMPTS` = 2 VERIFIED (vendor/baileys/lib/Utils/chat-utils.d.ts, vendor/baileys/lib/Socket/chats.d.ts).
11. For group threads the agent opens in our app, paginate lazily with `fetchMessageHistory(50, key, ts)` from the oldest stored message instead of syncing group history up front VERIFIED (vendor/baileys/README.md).
12. Process all events through `sock.ev.process` so history batches are applied atomically per tick, and persist creds on every `creds.update` VERIFIED (https://baileys.wiki/concepts/events, https://baileys.wiki/concepts/socket-config).
13. In the Stage-0 spike test, verify on a spare number: link, wait for `messaging-history.set` with `isLatest`, assert the private-chat filter drops flagged JIDs from Postgres, create a label, tag a chat, then read it back from the phone VERIFIED as a requirement (context/BUILD-PLAN-v3.md) with the test design itself UNVERIFIED.

## Sources

- https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
- https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts
- https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/WAProto/WAProto.proto
- https://baileys.wiki/
- https://baileys.wiki/advanced/history-sync
- https://baileys.wiki/messaging/chat-management
- https://baileys.wiki/concepts/socket-config
- https://baileys.wiki/concepts/events
- https://baileys.wiki/concepts/data-store
- https://baileys.wiki/faq
- https://business.whatsapp.com/products/business-app-features
- vendor/baileys/lib/Utils/history.d.ts
- vendor/baileys/lib/Utils/chat-utils.d.ts
- vendor/baileys/lib/Utils/sync-action-utils.d.ts
- vendor/baileys/lib/Types/Chat.d.ts
- vendor/baileys/lib/Types/Label.d.ts
- vendor/baileys/lib/Types/LabelAssociation.d.ts
- vendor/baileys/lib/Types/Events.d.ts
- vendor/baileys/lib/Types/Socket.d.ts
- vendor/baileys/lib/Types/Auth.d.ts
- vendor/baileys/lib/Types/State.d.ts
- vendor/baileys/lib/Types/Message.d.ts
- vendor/baileys/lib/Socket/chats.d.ts
- vendor/baileys/lib/Socket/messages-recv.d.ts
- vendor/baileys/lib/Defaults/index.d.ts
- vendor/baileys/README.md
- context/BUILD-PLAN-v3.md
- context/wa-connector-spike.ts
