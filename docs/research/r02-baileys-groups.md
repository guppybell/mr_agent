# r02 — WhatsApp groups and communities through Baileys (launch channel for Mr. Agent)

## Summary

- Mr. Agent launches on a WhatsApp Web linked-device connection built with Baileys 7.x. Groups are the reason we chose this channel, because Baileys gives the agent's own account the full group surface of WhatsApp Web: list all groups, read metadata and participants, receive group messages with the sender, send, mention, quote, and run admin actions. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- Listing all groups is one call, `sock.groupFetchAllParticipating()`, returning a map of group JID to `GroupMetadata`. VERIFIED (https://baileys.wiki/features/groups.md)
- Group changes arrive as four events: `groups.upsert`, `groups.update`, `group-participants.update`, and `group.join-request`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- Sending to a group encrypts once with a sender key, not once per member, but Baileys still needs the member list to distribute that sender key. Re-fetching the list on every send is the documented cause of rate limiting and bans. The fix is a `cachedGroupMetadata` callback in the socket config plus a 5-minute in-memory cache refreshed from group events. VERIFIED (https://baileys.wiki/faq.md)
- In groups the sender of a message is `key.participant`, not `key.remoteJid` (which is the group JID). In Baileys 7 the participant is usually a LID (Linked Identity JID, an opaque per-user id on `@lid`), with the phone-number JID available in `participantAlt`. VERIFIED (https://baileys.wiki/concepts/jids.md)
- Meta's official Cloud API has a Groups API, but it is a different product: invite-only groups the business itself creates, max 8 participants, Official Business Account required, and the business cannot join an existing WhatsApp group. It is not a substitute for reading the agent's existing groups. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)

## Findings

### 1. Group identity and JIDs

- A group JID has the form `[timestamp]-[random]@g.us`, for example `123456789-123345@g.us`. VERIFIED (https://baileys.wiki/concepts/jids.md)
- User JIDs come in two forms that refer to the same person: PNJID on `@s.whatsapp.net` (built from the phone number) and LIDJID on `@lid` (an opaque per-user id WhatsApp added to hide phone numbers in shared surfaces such as groups and communities). VERIFIED (https://baileys.wiki/concepts/jids.md)
- Baileys 7.x creates new Signal sessions in LID form by default and uses LIDs as the preferred identifier. The wiki says not to try to restore PN JIDs, and to migrate application logic to LIDs. VERIFIED (https://baileys.wiki/migration/v7.md)
- `GroupMetadata.addressingMode` tells you which form the group uses to send messages; the type is `WAMessageAddressingMode` with values `'pn'` and `'lid'`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Group participant fields are typically LIDs, and `participantAlt` carries the matching PN. VERIFIED (https://baileys.wiki/concepts/jids.md)
- Never split a JID with `split('@')` or compare JIDs with `===`; use `jidDecode` and `areJidsSameUser`. `areJidsSameUser` does not cross the PN/LID boundary; resolve to one form first with `sock.signalRepository.lidMapping.getLIDForPN(pnJid)`. VERIFIED (https://baileys.wiki/concepts/jids.md)
- Network resolution is one-way: PN to LID is possible with `onWhatsApp()` or `getLIDForPN`; LID to PN only works for mappings Baileys already cached from inbound traffic via `getPNForLID`. VERIFIED (https://baileys.wiki/migration/v7.md)
- `linkedParent` on `GroupMetadata` links a group to its community and holds the parent community JID. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)

### 2. Listing every group the agent is in

- `sock.groupFetchAllParticipating()` returns `Promise<{ [groupJid: string]: GroupMetadata }>`, i.e. every group the linked account participates in, keyed by group JID. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- The wiki notes that this call also emits a `groups.update` event internally. VERIFIED (https://baileys.wiki/features/groups.md)
- A second, single-group call exists: `sock.groupMetadata(jid)` returns one `GroupMetadata` and costs one IQ query to the server. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- On a fresh link, the initial history sync also delivers chats (including group chats) through `messaging-history.set`, whose payload has `chats`, `contacts`, `messages`, `syncType`, `isLatest` and `pastParticipants`. That payload is not the same shape as `GroupMetadata`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- Use `isJidGroup(jid)` to tell group chats from one-to-one chats when routing `messages.upsert`. VERIFIED (https://baileys.wiki/concepts/jids.md)

### 3. GroupMetadata fields

`GroupMetadata` (from `vendor/baileys/lib/Types/GroupMetadata.d.ts`) contains:

- `id` (group JID), `subject` (name), `notify` (optional), `addressingMode`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Creator: `owner`, `ownerPn`, `ownerUsername`, `owner_country_code`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Name author: `subjectOwner`, `subjectOwnerPn`, `subjectOwnerUsername`, `subjectTime`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- `creation` (unix time of creation), `desc` (description), `descOwner`, `descOwnerPn`, `descOwnerUsername`, `descId`, `descTime`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Settings flags: `restrict` (true when only admins can change settings), `announce` (true when only admins can post), `memberAddMode` (true when all members may add), `joinApprovalMode` (true when join requests need approval). VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- `linkedParent` (parent community JID), `isCommunity`, `isCommunityAnnounce`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- `size` (number of participants), `participants` (`GroupParticipant[]`), `ephemeralDuration` (disappearing-message timer in seconds), `inviteCode`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Change author: `author`, `authorPn`, `authorUsername`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- `GroupParticipant` is `Contact & { isAdmin?, isSuperAdmin?, admin?: 'admin' | 'superadmin' | null }`. Use `isSuperAdmin` for the creator role and `isAdmin` for either admin role. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- `size` can be larger than `participants.length` for very large groups where WhatsApp truncates the member list of non-admins; treat `size` as the authoritative count. UNVERIFIED

### 4. Group events

All group events are declared on `BaileysEventMap` and delivered through `sock.ev` (`on`, `off`, `process`). VERIFIED (vendor/baileys/lib/Types/Events.d.ts)

- `'groups.upsert'`: `GroupMetadata[]`. Fired when you are added to new groups or a batch of unknown groups is discovered. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- `'groups.update'`: `Partial<GroupMetadata>[]`. Fired when a group's subject, description or settings change. Each element carries `id` plus only the changed fields. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- `'group-participants.update'`: `{ id, author, authorPn?, authorUsername?, participants: GroupParticipant[], action }` where `action` is `ParticipantAction = 'add' | 'remove' | 'promote' | 'demote' | 'modify'`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- `'group.join-request'`: `{ id, author, authorPn?, authorUsername?, participant, participantPn?, action, method }` where `action` is `RequestJoinAction = 'created' | 'revoked' | 'rejected'` and `method` is `RequestJoinMethod = 'invite_link' | 'linked_group_join' | 'non_admin_add' | undefined`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- `'group.member-tag.update'`: `{ groupId, participant, participantAlt?, label, messageTimestamp? }` — WhatsApp member labels in a group. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- `'groups.update'` is also buffered in `BufferedEventData.groupUpdates` when using the event buffer. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- `sock.ev.process` batches everything that fired in one async tick into a single handler with a map keyed by event name. Use it so a `group-participants.update` and the matching message arrive together. VERIFIED (https://baileys.wiki/concepts/events.md)
- There is no dedicated event when the agent leaves or is removed; `groups.update` is not guaranteed to fire for removals. Treat `removed from group` as needing reconciliation from `groupFetchAllParticipating` on reconnect. UNVERIFIED

### 5. Receiving group messages

- Incoming messages arrive in `'messages.upsert'` with `{ messages: WAMessage[], type: 'append' | 'notify', requestId? }`. `notify` means live, `append` means history backfill. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- For a group message, `msg.key.remoteJid` is the group JID (`...@g.us`), `msg.key.participant` is the sender, and `msg.key.fromMe` is true for messages sent by the linked account. VERIFIED (https://baileys.wiki/concepts/jids.md)
- `WAMessageKey` in 7.x also has `remoteJidAlt` (alternate JID for direct chats), `participantAlt` (alternate JID for groups and broadcasts, the matching PN when `participant` is a LID, and vice versa), `participantUsername`, `remoteJidUsername`, and `addressingMode`. VERIFIED (vendor/baileys/lib/Types/Message.d.ts)
- History sync re-delivers old messages; dedupe on `(remoteJid, id)` and resolve identity separately via `participantAlt`. VERIFIED (https://baileys.wiki/concepts/data-store.md)
- The message body is one of the fields of `msg.message` (for example `conversation` or `extendedTextMessage.text`); use `getContentType` to discover which. VERIFIED (vendor/baileys/README.md)
- Group metadata (`presence.update` with per-participant typing state keyed by participant JID) is also available and is keyed `{ id: groupJid, presences: { [participant]: PresenceData } }`. VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- Group protocol messages (subject change, description change, participant add/remove, ephemeral toggle) come through as normal messages whose `message` holds a `protocolMessage`, and their `messageStubType` (via `WAMessageStubType`) describes the action. VERIFIED (vendor/baileys/lib/Types/Message.d.ts)

### 6. Sending group messages

- `sock.sendMessage(jid, content, options?)` is the single send entry point; pass the group JID as `jid`. VERIFIED (https://baileys.wiki/messaging/sending-messages.md)
- Plain text: `sock.sendMessage(groupJid, { text: '...' })`. VERIFIED (https://baileys.wiki/messaging/sending-messages.md)
- Reply: pass the original `WAMessage` as `options.quoted`. This works for every content type. VERIFIED (https://baileys.wiki/messaging/sending-messages.md)
- Mention: put `@<number>` in the text and list the full participant JIDs in `mentions`. The 'text' helper takes `mentions?: string[]` and `mentionAll?: boolean`. The `@` prefix is optional but recommended for highlighting. VERIFIED (https://baileys.wiki/messaging/sending-messages.md)
- Because group participants are LIDs in 7.x, the mention list should use the same form as the participants (`...@lid`), and `textOf` helpers can rewrite JIDs; when you mention a LID the visible `@number` in text should be built from the participant's PN if you have it via `participantAlt`. UNVERIFIED
- Other options: `ephemeralExpiration` (seconds: 86400, 604800, 7776000) to send a disappearing message, `timestamp`, `messageId` to override the id, and `useCachedGroupMetadata` (default true) to tell Baileys whether to read the group member list from the cache or re-fetch it. VERIFIED (vendor/baileys/lib/Types/Message.d.ts)
- The lower-level `relayMessage(jid, message, options)` is what `sendMessage` eventually calls; its options include `useCachedGroupMetadata` and `useUserDevicesCache`. Do not call it directly unless you must. VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts)
- Polls in announcement groups need `toAnnouncementGroup: true` in the poll options. VERIFIED (vendor/baileys/lib/Types/Message.d.ts)
- `sock.readMessages([key])` marks individual keys as read; there is no bulk mark-chat-read call, so track unread keys yourself. VERIFIED (https://baileys.wiki/messaging/message-actions.md)

### 7. Sending cost: sender keys and per-device encryption

- Group encryption in Baileys uses the Signal group (sender-key) scheme. `SignalRepository.encryptGroupMessage({ group, data, meId })` returns `{ senderKeyDistributionMessage, ciphertext }`; the payload is encrypted once per group, not once per member. VERIFIED (vendor/baileys/lib/Types/Signal.d.ts)
- New members need the sender-key distribution message: `getSenderKeyDistributionMessage({ group, meId })`, and `hasSenderKey` reports whether one exists. VERIFIED (vendor/baileys/lib/Types/Signal.d.ts)
- Despite the single ciphertext, the send still needs every recipient's device list so the distribution message can be wrapped for each device. `createParticipantNodes(recipientJids, message, ...)` and `getUSyncDevices(jids, useCache, ignoreZeroDevices)` implement this. Each group send therefore costs a device-list lookup for every member (a USync query) unless the device list is cached. VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts)
- The wiki and README state the practical rule: every `sendMessage` to a group fetches the participant list to encrypt to each member, so without caching you hit rate limits fast. VERIFIED (https://baileys.wiki/faq.md)
- Memory cost is linear in participants: a 500-member group with 1 to 3 devices each is 500 to 1500 encrypted envelopes built in one `sendMessage`, plus the intermediate `BinaryNode[]` list. That is tens to hundreds of milliseconds of CPU per send. UNVERIFIED
- `userDevicesCache` (`CacheStore` or `PossiblyExtendedCacheStore` with `mget`/`mset`/`mdel`) caches device lists across sends. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- `browser` and `syncFullHistory` affect how much history WhatsApp delivers; `Browsers.macOS('Desktop')` plus `syncFullHistory: true` yields more history, which matters for group backfill. VERIFIED (https://baileys.wiki/concepts/socket-config.md)

### 8. Caching group metadata (the main rate-limit defence)

- `SocketConfig.cachedGroupMetadata: (jid: string) => Promise<GroupMetadata | undefined>` is the hook Baileys calls instead of fetching group metadata from the server; the type comment says it exists "to prevent redundant requests to WA & speed up msg sending". VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- Recommended pattern (README and wiki): a `NodeCache({ stdTTL: 5 * 60, useClones: false })`, passed as `cachedGroupMetadata: async (jid) => groupCache.get(jid)`, and refreshed in `groups.update` and `group-participants.update` handlers by calling `sock.groupMetadata(event.id)` and writing the result back (the README passes the event array and uses `[event]`). VERIFIED (vendor/baileys/README.md)
- `useClones: false` avoids cloning large metadata objects on every get. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- The README pattern refreshes only on the two events; also refresh on `groups.upsert` and after `groupFetchAllParticipating`, otherwise a newly added group is missing from the cache. UNVERIFIED
- `MessageRelayOptions.useCachedGroupMetadata` (default assumed true) decides per send whether the cache is consulted at all. VERIFIED (vendor/baileys/lib/Types/Message.d.ts)
- `SocketConfig.shouldIgnoreJid(jid)` lets you skip an entire JID (no events, no decryption); skipping a noisy group this way also means its messages never reach the store. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
- Baileys is stateless: there is no built-in group store, so the cache is ours to own (Redis if the socket must survive pod restarts, in-process Map or NodeCache otherwise). VERIFIED (https://baileys.wiki/concepts/data-store.md)

### 9. Admin actions and settings

All methods are on the socket object from `makeGroupsSocket`. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)

- `groupCreate(subject: string, participants: string[])` returns `GroupMetadata`. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- `groupParticipantsUpdate(jid, participants, action)` with `action: 'add' | 'remove' | 'promote' | 'demote' | 'modify'`; returns `{ status, jid, content }[]` per participant. Check each `status` string (for example `200` for success, `403`/`409` for forbidden or already a member); do not assume the whole call succeeded. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- `groupUpdateSubject(jid, subject)` and `groupUpdateDescription(jid, description?)` (omitting the description clears it). VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- `groupSettingUpdate(jid, setting)` with `'announcement'` (only admins can send), `'not_announcement'`, `'locked'` (only admins change settings), `'unlocked'`. This is how you switch a group to announcement-only. VERIFIED (https://baileys.wiki/features/groups.md)
- `groupMemberAddMode(jid, 'admin_add' | 'all_member_add')` and `groupJoinApprovalMode(jid, 'on' | 'off')`. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- `groupToggleEphemeral(jid, seconds)` with 0 off, 86400 one day, 604800 seven days, 7776000 ninety days. VERIFIED (https://baileys.wiki/features/groups.md)
- `groupRequestParticipantsList(jid)` lists pending join requests; `groupRequestParticipantsUpdate(jid, participants, 'approve' | 'reject')` decides them. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- `groupLeave(id)`; `groupUpdateSubject` etc. throw when the account is not admin. VERIFIED (https://baileys.wiki/features/groups.md)
- Group profile picture: `updateProfilePicture(groupJid, content, { width, height })` and `removeProfilePicture(groupJid)`. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)

### 10. Invite links

- `groupInviteCode(jid)` returns the raw code; the shareable link is `'https://chat.whatsapp.com/' + code`. VERIFIED (https://baileys.wiki/features/groups.md)
- `groupRevokeInvite(jid)` rotates the code and invalidates every previously shared link. VERIFIED (https://baileys.wiki/features/groups.md)
- `groupAcceptInvite(code)` joins by raw code (no URL prefix) and returns the group JID string. `groupGetInviteInfo(code)` returns the `GroupMetadata` of a group you are not in (subject, size) for a preview. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- v4 invites: `groupAcceptInviteV4(key, inviteMessage)` joins from an in-chat `groupInviteMessage`, and `groupRevokeInviteV4(groupJid, invitedJid)` revokes a direct person-to-person invite. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- An invite code is a secret. Treat it as PII: never log it, never show it in the web app to anyone but the group's own admins. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts) — `inviteCode` is part of the metadata object you will be caching.

### 11. Communities and their sub-groups

- Communities are groups with `isCommunity: true`; the announcement feed of a community has `isCommunityAnnounce: true`. A sub-group carries `linkedParent` set to the community JID. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Dedicated methods on `communities.d.ts`: `communityCreate(subject, body)`, `communityCreateGroup(subject, participants, parentCommunityJid)`, `communityLinkGroup(groupJid, parentCommunityJid)`, `communityUnlinkGroup`, `communityLeave`, `communityUpdateSubject`, `communityUpdateDescription`. VERIFIED (vendor/baileys/lib/Socket/communities.d.ts)
- `communityFetchLinkedGroups(jid)` returns `{ communityJid, isCommunity, linkedGroups: { id, subject, creation, owner, size }[] }` — the sub-group list. VERIFIED (vendor/baileys/lib/Socket/communities.d.ts)
- `communityFetchAllParticipating()`, `communityMetadata(jid)`, `communityParticipantsUpdate`, `communityRequestParticipantsList/Update`, `communitySettingUpdate` (also `'announcement'`), `communityJoinApprovalMode`, `communityMemberAddMode`, `communityInviteCode/RevokeInvite/AcceptInvite/GetInviteInfo`, `communityToggleEphemeral`. VERIFIED (vendor/baileys/lib/Socket/communities.d.ts)
- Sub-groups are regular groups: you receive their messages via `messages.upsert` with the sub-group `@g.us` JID, and a community announcement post needs `toAnnouncementGroup: true` for polls. VERIFIED (vendor/baileys/lib/Types/Message.d.ts)
- A community JID also appears as a normal group in `groupFetchAllParticipating` when the account is a member (the community itself is a group with `isCommunity`). UNVERIFIED

### 12. Sending limits, rate limits and ban risk

- The FAQ answers "rate-limited or banned when sending to groups" by pointing at uncached participant fetches, and recommends `cachedGroupMetadata`. VERIFIED (https://baileys.wiki/faq.md)
- WhatsApp may temporarily or permanently ban an account that links an unofficial app or website, even if the link happened in the past. Baileys is not affiliated with WhatsApp, and the maintainers do not endorse uses that violate the terms of service. VERIFIED (https://faq.whatsapp.com/378279804439436)
- Baileys 7 stopped sending delivery acknowledgments because WhatsApp was banning accounts for sending them. VERIFIED (https://baileys.wiki/migration/v7.md)
- Group size limit: WhatsApp officially caps a group at 1024 members (WhatsApp Business allows 1024 too; the Meta Groups API caps its own groups at 8). UNVERIFIED — not stated on the pages I could read.
- Numeric per-account rate limits for group sends (messages per minute, group adds per day) are not published by WhatsApp or Baileys. UNVERIFIED
- `NewChatMessageCapInfo` and `fetchNewChatMessageCap()` on the socket expose WhatsApp's "new chat" message cap metadata; `message-capping.update` emits it. Treat it as a signal to slow down cold outbound. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts) and VERIFIED (vendor/baileys/lib/Types/Events.d.ts)
- `fetchAccountReachoutTimelock()` returns `ReachoutTimelockState`: WhatsApp's reach-out restriction state for the account. Check it before any group invite or cold outbound. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
- Baileys itself does not throttle group sends. Throttling is our responsibility. UNVERIFIED
- `sendPresenceUpdate('composing', groupJid)` shows typing in the group; presence expires after about 10 seconds, so repeat it if needed. VERIFIED (https://baileys.wiki/messaging/message-actions.md)

### 13. Meta Cloud API contrast: what it can and cannot do with groups

- The Cloud API has a Groups API, open to businesses with an Official Business Account (OBA). VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)
- Max group participants is 8; max groups created is 10,000 per business number; max Cloud API businesses per group is 1. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)
- Supported message types: text, media, text-based templates, media-based templates. Not supported: calling, disappearing messages, view-once, auth, commerce, interactive messages. Not supported actions: hide participant list, edit message, delete message. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)
- Groups are invite-only: participants join with a group invite link that the business sends (usually as an approved utility template). The business cannot add participants directly. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/reference)
- Group creation: `POST /<BUSINESS_PHONE_NUMBER_ID>/groups` with `subject` (max 128 characters), optional `description` (max 2048 characters) and `join_approval_mode` (`approval_required` or `auto_approve`, default `auto_approve`). `DELETE /<GROUP_ID>` deletes the group. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/reference)
- Sending: `POST /<PHONE_NUMBER_ID>/messages` with `recipient_type: "group"` and `to` set to the Cloud API group ID (an opaque base64-style id such as `Y2FwaV9ncm91cDox...`). VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/groups-messaging)
- Cloud API groups are not WhatsApp group JIDs. The business can only message groups it created; there is no API to read groups the phone number was added to on the WhatsApp app, and groups are not available for WhatsApp Business app numbers. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups) — the "cannot read your existing groups" part is an inference from the docs' model. UNVERIFIED for the negative claim.
- Webhooks: `group_lifecycle_update`, `group_participants_update`, `group_settings_update`, `group_status_update`, plus `messages` for group message sends/deliveries. Delivered and read statuses for a group message arrive as one aggregated webhook. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/groups-messaging)
- Pinning: one message per call, max 3 pinned, pin duration 1 to 30 days, admin only; `type: "pin"` with `pin.type` set to `pin` or `unpin`. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/groups-messaging)
- Pricing is per-message. Template performance metrics are not available for group templates. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)
- The Cloud API groups product therefore matches none of Mr. Agent's launch needs (read the agent's existing Dubai buyer/seller groups of hundreds of people, reply inside them with the agent's own number visible as a normal member). It is only useful for opt-in 8-person "deal rooms" that our business number itself creates. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)

## Limitations

- Baileys is unofficial. Linking it can get the agent's number banned, temporarily or permanently, and the phone number is the agent's business asset. VERIFIED (https://faq.whatsapp.com/378279804439436)
- No published group size or rate numbers from WhatsApp; any throttle we pick is a heuristic. UNVERIFIED
- Group member lists have no change feed richer than `group-participants.update`; drift is possible after long offline periods and needs a periodic `groupFetchAllParticipating` reconciliation. UNVERIFIED
- `cachedGroupMetadata` with a 5-minute TTL can be stale: a message sent to a just-removed member still encrypts for them, and a just-added member may miss the first message. UNVERIFIED
- LID addressing means the agent sees member ids that are not phone numbers; names come from `notify`/`Contact.name`, which are whatever the member set, and phone numbers may never be available. VERIFIED (https://baileys.wiki/concepts/jids.md)
- `getPNForLID` only works for mappings already seen in inbound traffic, so backfilling phone numbers for historical group members is not possible. VERIFIED (https://baileys.wiki/migration/v7.md)
- The wiki documents a LID dependency on auth keys `lid-mapping`, `device-list` and `tctoken`; a custom auth store missing them breaks group decryption. VERIFIED (https://baileys.wiki/migration/v7.md)
- Sending to a large group is CPU-bound: one sender-key ciphertext but one envelope per member device, and a device-list lookup per uncached member. VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts)
- Group metadata includes invite codes; caching metadata in Redis or Postgres means invite codes get stored and must be treated as secrets. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Announcement-only groups reject sends from non-admins; Mr. Agent must check `metadata.announce` before drafting a group reply. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
- Member tags, join requests and community linking are exposed, but the wiki has no tutorial for join-request auto-approval rules, and there is no documented event for "I was removed from a group". UNVERIFIED
- `makeInMemoryStore` is gone in v7; we must build our own group store. VERIFIED (https://baileys.wiki/concepts/data-store.md)
- History sync delivers a limited amount of group history and the amount depends on the `browser` preset. VERIFIED (https://baileys.wiki/concepts/socket-config.md)
- One Baileys socket = one linked device on the agent's number; WhatsApp allows up to four linked devices and disconnects inactive ones after 30 days. Our socket therefore competes for a slot with the agent's own WhatsApp Desktop. VERIFIED (https://faq.whatsapp.com/378279804439436)
- The `baileys.wiki/docs/intro` page returns 404; the working introduction is `baileys.wiki/introduction.md`. Some `faq.whatsapp.com` article ids return empty bodies, so WhatsApp-side limits could not be confirmed there. VERIFIED (https://baileys.wiki/docs/intro)

## Recommendations for Mr. Agent

1. **Adopt groups as a first-class entity in Postgres.** Table `groups(jid PK, subject, desc, owner_pn, addressing_mode, announce bool, restrict bool, join_approval_mode bool, member_add_mode bool, linked_parent, is_community bool, size int, ephemeral_duration, invite_code_encrypted, meta_json jsonb, fetched_at)`, and `group_members(group_jid, member_lid, member_pn, phone, name, is_admin, is_superadmin, joined_at, left_at)` keyed by `(group_jid, member_lid)`. Derive the PN or LID flag with `jidDecode`. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
2. **Bootstrap the group list in one call.** On `connection === 'open'` and after `receivedPendingNotifications` is true, call `sock.groupFetchAllParticipating()` once, upsert everything, then keep it fresh from `groups.upsert`, `groups.update`, `group-participants.update` and `group.join-request`. Do not call `groupFetchAllParticipating` in a loop. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts)
3. **Wire `cachedGroupMetadata` and `userDevicesCache` on day one.** Use `NodeCache({ stdTTL: 300, useClones: false })` for groups (Redis-backed for multi-process), refreshed exactly from the four group events; this is the documented fix for group-send rate limiting. VERIFIED (https://baileys.wiki/faq.md)
4. **Key every stored message by `(remoteJid, participant LID, id)`,** and keep `participantAlt` alongside. Group messages never have the sender in `remoteJid`. VERIFIED (vendor/baileys/lib/Types/Message.d.ts)
5. **Check `metadata.announce` before drafting a group reply** and mark announcement groups as read-only in the app UI; only offer "send" when the agent is an admin. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
6. **Human approval stays mandatory for group sends.** Nothing the AI drafts goes out without the agent pressing approve, because group sends are the highest ban-risk action and visible to many people at once. UNVERIFIED (product decision)
7. **Throttle group sends to one per 3–5 seconds per group and cap automated group replies per hour,** and pause all group sending when `fetchAccountReachoutTimelock()` or the `message-capping.update` payload indicates a restriction. VERIFIED (vendor/baileys/lib/Socket/groups.d.ts) for the methods, UNVERIFIED for the numbers.
8. **Use `quoted` for replies and `mentions` with LID JIDs** so the AI's answers land under the question in a busy Dubai listing group. VERIFIED (https://baileys.wiki/messaging/sending-messages.md)
9. **Store invite codes encrypted (S3/KMS or pgcrypto),** never show them in logs or analytics, and rotate with `groupRevokeInvite` only on the agent's explicit command. VERIFIED (vendor/baileys/lib/Types/GroupMetadata.d.ts)
10. **Treat communities as parent-plus-subgroup.** Store `linkedParent` and use `communityFetchLinkedGroups` to render the community tree in the app. VERIFIED (vendor/baileys/lib/Socket/communities.d.ts)
11. **Add a daily reconciliation job** calling `groupFetchAllParticipating` and diffing against the table to catch removals and silent drift. UNVERIFIED
12. **Exclude noisy groups via `shouldIgnoreJid`** (for example the agent's own social groups) only if the agent opts out in the app, because ignored JIDs are never decrypted or stored. VERIFIED (vendor/baileys/lib/Types/Socket.d.ts)
13. **Keep the Cloud API inbox adapter group-capable in shape only.** Design the adapter interface with `listGroups`, `sendToGroup`, `onGroupMessage` so that the Cloud API variant can later implement 8-person, OBA-only, invite-only groups, and document that it can never read the agent's existing groups. VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups)

## Sources

https://baileys.wiki/introduction.md
https://baileys.wiki/features/groups.md
https://baileys.wiki/concepts/jids.md
https://baileys.wiki/concepts/events.md
https://baileys.wiki/concepts/socket-config.md
https://baileys.wiki/concepts/data-store.md
https://baileys.wiki/messaging/sending-messages.md
https://baileys.wiki/messaging/message-actions.md
https://baileys.wiki/migration/v7.md
https://baileys.wiki/faq.md
https://baileys.wiki/docs/intro
https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://faq.whatsapp.com/
https://faq.whatsapp.com/378279804439436
https://developers.facebook.com/docs/whatsapp/cloud-api/groups
https://developers.facebook.com/documentation/business-messaging/whatsapp/groups
https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/overview
https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/reference
https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/groups-messaging
https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/get-started
vendor/baileys/lib/Socket/groups.d.ts
vendor/baileys/lib/Socket/communities.d.ts
vendor/baileys/lib/Socket/messages-send.d.ts
vendor/baileys/lib/Types/GroupMetadata.d.ts
vendor/baileys/lib/Types/Events.d.ts
vendor/baileys/lib/Types/Socket.d.ts
vendor/baileys/lib/Types/Message.d.ts
vendor/baileys/lib/Types/Signal.d.ts
vendor/baileys/README.md
