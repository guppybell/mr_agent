# r10 - One number on Baileys AND Meta Coexistence: allowed, or pick one?

Scope: Mr. Agent launches on a WhatsApp Web linked device (a Baileys companion device on the agent's own number). This note asks whether the SAME number can later also be connected through Meta's Cloud API "Coexistence" (WhatsApp Business app + Cloud API at once), what happens to companion devices during that onboarding, whether messages arrive twice, which channel is allowed to send, what the risk is to the Meta connection and to our Tech Provider status, and how we move an agent from Web-only to dual without losing history. All web pages were fetched on 2026-11-28.

## Summary

Short answer: **you can connect one number through both, but not at the same time by design.** Coexistence onboarding deliberately UNLINKS every companion device, including our Baileys session, and only the primary phone stays connected VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). After onboarding the WhatsApp Business app still works on the phone and companion devices can be re-linked, but Meta only guarantees echo/webhook mirroring for "supported" companion clients and explicitly names WhatsApp for Windows and WhatsApp for WearOS as NOT supported VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Baileys is not on WhatsApp's list of supported clients and WhatsApp's Help Center calls such clients "unofficial" and warns of bans VERIFIED (https://faq.whatsapp.com/378279804439436). UNVERIFIED: no page we read says whether Meta will refuse, silently stop mirroring, or penalise a re-linked unofficial device - the only evidence points to "you are on your own".

So the answer to the brief is: **technically the number can hold both a re-linked companion session and a Coexistence Cloud API connection, but the only officially supported configuration is phone + supported companion apps + Cloud API. Running Baileys next to Coexistence is an unofficial add-on that Meta does not design for.** Our recommendation is therefore the one already written in the build plan: one active mode per number at a time, switchable, never both sending at once VERIFIED (context/BUILD-PLAN-v3.md line 113).

Double delivery: when both channels run on one number, an inbound client message should reach us twice - once as a Baileys `messages.upsert` event and once as a Cloud API `messages` webhook - and an agent-sent phone message reaches us as a Baileys event plus an `smb_message_echoes` webhook VERIFIED (vendor/baileys/lib/Types/Events.d.ts line 78) VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). UNVERIFIED: no page documents the exact double-delivery behaviour of an unofficial session on a Coexistence number, so we must assume duplicates and dedupe by WhatsApp message id.

History: Coexistence does not lose history - Meta pushes up to the last 6 months of 1:1 chats and all contacts to our webhook once per onboarding, within 24 hours VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Groups are never synced through the API VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence).

## Findings

### 1. What "Coexistence" is, in one paragraph

Coexistence lets an existing WhatsApp Business app account and phone number also be used on the WhatsApp Business Platform (Cloud API). Meta converts the existing account into a backward-compatible Messaging account that keeps the same `waba_id`, and the agent keeps using the app for 1:1 chats while our API can send at scale VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Coexistence is only possible for numbers currently on the WhatsApp Business app: a number already active on Cloud API cannot be converted, and a number on Cloud API cannot later be registered on the Business app VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence) VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). That "app first, API second" rule is good for us: every launch agent is on the app, so every launch agent is a valid Coexistence candidate later.

### 2. Does onboarding unlink companion devices? YES (VERIFIED)

Meta: once a business onboards to Cloud API with an existing app account, "all companion apps will be unlinked from the account", and the business can then re-link any supported companion apps VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). 360dialog says the same and adds that after onboarding only supported devices can be re-linked VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). Infobip: after connecting, "All companion devices are unlinked" and "Only the primary device remains connected"; the business must relink companions in the app VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence). Consequence for us: the moment an agent completes Coexistence signup, our Baileys socket dies. We must treat it as a planned unlink, not an outage.

### 3. Can a companion be re-linked afterwards? YES, up to four, but only "supported" ones (VERIFIED)

Meta: businesses can link "up to four" companion clients to the app account and re-link "any supported companion apps" after onboarding VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). WhatsApp's general linked-device rule is still four devices plus the phone VERIFIED (https://faq.whatsapp.com/378279804439436). So after Coexistence there is still room for our device - the device limit is not the blocker.

The blocker is the word "supported". Meta says all companion clients are supported except WhatsApp for Windows and WhatsApp for WearOS, and that messages from unsupported companion clients do not trigger webhooks, so the business cannot mirror them through the API; they also see placeholder text instead of content VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). UNVERIFIED: whether a Baileys/WhatsApp Web session counts as a "supported companion" for this rule. Meta does not list WhatsApp Web as unsupported on that page, but it also does not describe a Web session as an approved third-party client. We must treat "our Baileys device is unsupported" as the default assumption.

### 4. Does the WhatsApp Business app still support linked devices while Coexistence is active? YES, on the primary phone (VERIFIED)

The app keeps working for 1:1 chats, including message edit and revoke, and phone-sent messages are mirrored to the API through `smb_message_echoes` VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence) VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). Companion devices can be re-linked, but the app must be opened on the phone at least once every 13 days, or the account goes inactive VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). Meta's `account_update` webhook reports `PRIMARY_INACTIVITY` after about 14 days and `COMPANION_INACTIVITY` after about 30 days, plus `ACCOUNT_DISCONNECTED`, `BUSINESS_DOWNGRADE`, `CHANGE_NUMBER` and `USER_RE_REGISTERED` VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). These are the same 14-day / 30-day rules WhatsApp applies to ordinary linked devices VERIFIED (https://faq.whatsapp.com/378279804439436), so our existing 14-day nudge still applies after migration.

### 5. Features that change on the phone during Coexistence (VERIFIED)

Disappearing messages, view-once and live location are switched off for 1:1 chats; broadcast lists are disabled and existing ones become read-only; groups stay usable in the app but are not synchronised and not supported on the API; calls, catalogue, orders, status, quick replies and labels remain in the app but are not on the API VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence). OBA (blue badge) is not available for Coexistence numbers; Meta Verified for Business is the alternative VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). Throughput is fixed at 20 messages per second VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Note: ChakraHQ's article says "5 messages/second" and claims "No (Limited to 4 devices)" is solved by Coexistence - both contradict Meta, Infobip and 360dialog, so we do not rely on that article for numbers VERIFIED (https://chakrahq.com/article/whatsapp-coexistence-live-eu-uk-europe-whatsapp-business-for-api-live/).

### 6. Would messages arrive twice? Almost certainly YES (dedupe required)

- Inbound 1:1 message from a client: with our Baileys device re-linked, WhatsApp fans out to every companion device VERIFIED (https://faq.whatsapp.com/378279804439436), and the Cloud API delivers it as a `messages` webhook VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Expect two copies.
- Outbound from the phone app (or any re-linked companion): Baileys emits `messages.upsert` with `type: 'append' | 'notify'` VERIFIED (vendor/baileys/lib/Types/Message.d.ts line 299) VERIFIED (vendor/baileys/lib/Types/Events.d.ts line 78), and Meta sends an `smb_message_echoes` webhook for every message the business sends from the app or a companion device VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). Two copies again.
- Outbound from our API: the Cloud API send returns a `wamid.<base64>` id; the same message appears on our re-linked device as a `fromMe` Baileys event VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). Two copies a third time.
- Meta also retries webhooks for up to 7 days on non-200 answers and says retries can duplicate notifications VERIFIED (research/r09-meta-cloud-api.md, section on webhook retries), so even Cloud-API-only dedupe is mandatory.
- UNVERIFIED: whether the `smb_message_echoes` payload and the Baileys `key.id` carry the same WhatsApp message id on a Coexistence number. We assume they do (both are the WhatsApp message id, `wamid.` prefix on the API side) and must verify it in Test T3 below before relying on id-only dedupe.
- UNVERIFIED: exact duplicate timing/order. Both streams are independent, so the second copy may arrive seconds later, which also means a naive "insert if not exists" can lose an otherwise good message if the first copy is a stub (`protocolMessage` / placeholder).

### 7. Which channel can send?

The app on the phone can always send 1:1 (and group) messages - it is the primary device VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence). The Cloud API can send 1:1 messages at any time inside the 24-hour customer service window, and outside it only with a template VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence) VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Phone-sent messages do NOT open, extend or affect Cloud API windows and do not cost anything VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). The Cloud API cannot send to groups on a Coexistence number (groups are "not supported" and "not synchronized") VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence). Baileys can send both 1:1 and groups VERIFIED (vendor/baileys/lib/Socket/messages-send.d.ts) VERIFIED (vendor/baileys/lib/Socket/groups.d.ts).

The dangerous pattern is "send through same draft twice". If an approved draft is dispatched to both adapters, the client receives two copies and we pay for the API one. Rule: exactly one adapter owns sends for a given chat at any time.

### 8. Risk: does running Baileys on a Coexistence number harm the Meta connection or our Tech Provider status?

What we can verify:
- WhatsApp's Help Center calls third-party clients "unofficial", says it does not support them, and warns that the account "may be temporarily or permanently banned" for linking to an unofficial app or website, even if linked in the past VERIFIED (https://faq.whatsapp.com/378279804439436). Coexistence keeps that same phone number and account in use, so a ban hits BOTH channels at once - that is the single biggest risk of dual mode.
- Coexistence eligibility requires that the Meta Business Portfolio, WABA and phone number are not restricted or banned, and that the number is not connected to competing inboxes such as Meta Business Suite or Business AI VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
- Cloud API disconnection sends `account_update` with `PARTNER_REMOVED` and a `disconnection_info.reason`, including `ACCOUNT_DISCONNECTED` for enforcement VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). So if Meta enforces, we at least see an event.
- Our build plan already keeps Web mode on separate servers, with no shared Meta credentials, and calls this "one mode per number" VERIFIED (context/BUILD-PLAN-v3.md lines 113-117).

What we cannot verify:
- UNVERIFIED: whether Meta explicitly revokes Cloud API access, or downgrades our app's Tech Provider status, because a linked unofficial session exists on a Coexistence number. No fetched page describes such a linkage rule. The Tech Provider Programme docs (Infobip nav) describe onboarding requirements, not device policing.
- UNVERIFIED: whether Meta's systems can even distinguish a re-linked Baileys device from a legitimate WhatsApp Web tab. Both present as a companion client.
- UNVERIFIED: how a Cloud API `131060` unsupported-message webhook behaves if Meta classifies our Baileys device as "unsupported companion": Meta says that webhook is "expected" for unsupported companion devices, meaning the message will not appear on our side (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) for the rule itself; the behaviour on an unofficial device is our inference.

Practical risk ranking: (1) account ban on the agent's business number, (2) Cloud API enforcement event on the WABA, (3) silent mirror gaps (client messages seen in the app, missing from our API webhooks), (4) reputational risk with Meta partner reviewers if a reviewer inspects a number running an unofficial client. UNVERIFIED: all four for severity.

### 9. History: what survives the migration

- Coexistence does not delete chats. The 1:1 history from the most recent 6 months and all contacts with a WhatsApp number can be synchronised, delivered to our webhook VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Vendors say the same VERIFIED (https://chakrahq.com/article/whatsapp-coexistence-live-eu-uk-europe-whatsapp-business-for-api-live/).
- There is a 24-hour window: contacts and history must be requested within 24 hours of onboarding, otherwise the business must be offboarded and redo Embedded Signup VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
- Synchronisation is ONE-SHOT per onboarding: "You can only perform this step once" for contacts and again for history; a second run needs a full offboard and re-onboarding VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
- The agent must tap **Confirm** in the app to allow sharing history; if they refuse, a `history` webhook with error code `2593109` is sent instead VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
- History arrives as many large webhooks within minutes; webhook must answer 200 fast VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
- History comes via the `history` field and contacts via `smb_app_state_sync`; contacts can be requested with `POST https://graph.facebook.com/<API_VERSION>/<PHONE_NUMBER_ID>/smb_app_data` and body `{"messaging_product":"whatsapp","sync_type":"smb_app_state_sync"}`; history uses `"sync_type":"history"` VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Each `smb_app_state_sync` entry has `type: "contact"`, `contact.full_name`, `contact.first_name`, `contact.phone_number`, `contact.user_id`, `action` = `add` | `remove` and `metadata.timestamp` VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_app_state_sync).
- Groups are NEVER synced through the API, so our group history exists only on the phone and in our own DB from the Web-mode period VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence).
- UNVERIFIED: whether Meta's 6-month history and our Baileys-stored messages share IDs (we believe they do, because both are the WhatsApp message id) - Test T3 covers it.

### 10. Offboarding / rollback

- The Deregister API cannot be used on a Coexistence number; the agent disconnects from the phone via Settings > Account > Business Platform > Disconnect (360dialog and Meta say the same) VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
- A disconnection raises `account_update` with `PARTNER_REMOVED` and a reason; `ACCOUNT_OFFBOARDED` / `ACCOUNT_RECONNECTED` describe device changes / re-onboarding VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
- Do NOT uninstall the WhatsApp Business app: it disconnects the account VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
- Rollback to Web-only is simple in principle: disconnect the API from the phone, our Baileys link is unaffected because Coexistence already unlinked and we re-linked it. UNVERIFIED: whether offboarding also unlinks companions again; we must test it.

### 11. The internal "inbox adapter" (design, mapped to our code)

Goal: every part of Mr. Agent (queue, AI drafting, approvals, thread view) sees one message shape, whether it came from Baileys or from Meta webhooks. Our build plan already names this boundary VERIFIED (context/BUILD-PLAN-v3.md line 119). Concretely:

```
interface InboxAdapter {
  kind: 'baileys' | 'cloud_api'
  start(): Promise<void>                 // connect socket or verify webhook + token
  stop(): Promise<void>
  normalizeInbound(raw: unknown): InboxEvent[]   // one WhatsApp message -> 0..1 InboxEvent
  normalizeEcho(raw: unknown): InboxEvent[]      // smb_message_echoes / Baileys fromMe -> 0..1
  send(draft: Draft): Promise<SendResult>        // exactly one channel is enabled for sends
  capabilities(): { groups, labels, templates, receipts, typing, mediaUpload }
}

type InboxEvent = {
  tenantId: string                 // agent/account id
  waMessageId: string              // Baileys key.id OR Cloud API wamid  -> dedupe key
  chatJid: string                  // '9715...@s.whatsapp.net' or '...@g.us'
  direction: 'in' | 'out'
  fromMe: boolean
  timestamp: Date                  // seconds precision
  kind: 'text' | 'image' | 'audio' | 'document' | 'location' | 'reaction' | 'revoke' | 'edit' | 'other'
  body?: string
  media?: { mimeType: string, sha256?: string, size?: number, ref: string }
  origin: 'phone' | 'api' | 'companion' | 'echo'
  rawS3Key: string
}
```

- **Baileys adapter**: subscribes to `messages.upsert` (`type: 'notify' | 'append'`), `messages.update`, `messaging-history.set` for history, `labels.edit` / `labels.association` for labels, `connection.update` for link state VERIFIED (vendor/baileys/lib/Types/Events.d.ts lines 14-81) VERIFIED (context/wa-connector-spike.ts lines 105-201). `waMessageId = key.id`, `chatJid = key.remoteJid`, `fromMe = key.fromMe` VERIFIED (vendor/baileys/lib/Types/Message.d.ts lines 9-26). Capabilities: groups=true, labels=true.
- **Cloud API adapter**: an HTTPS endpoint subscribed to `messages`, `smb_message_echoes`, `history`, `smb_app_state_sync`, `account_update` VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). `waMessageId = messages[].id` (`wamid.` prefixed), `chatJid = <wa_id>@s.whatsapp.net` or `<user_id>` BSUID when phone number omitted VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users). Sends via `POST https://graph.facebook.com/<API_VERSION>/<PHONE_NUMBER_ID>/messages`. Capabilities: groups=false (Coexistence), labels=false, templates=true.
- **Channel registry** (Postgres, per tenant): `channel` enum `'baileys' | 'cloud_api'`, `send_channel`, `state` (`linked | unlinked | onboarded | suspended`), `waba_id`, `phone_number_id`, `primary_device_last_seen`. One row per transport; the invariant is exactly one row with `send_channel = true` per agent.
- **Dedupe**: a unique index on `(tenant_id, wa_message_id)` plus an idempotent upsert; keep `source` column as `baileys` / `cloud_api` / `echo` for debugging. Because retries duplicate Cloud API webhooks and because the same message may come down both adapters, the unique index is the safety net (this matches r09's dedupe recommendation) VERIFIED (research/r09-meta-cloud-api.md). Raw webhook bodies go to S3 first, keyed by wamid, then parse VERIFIED (research/r09-meta-cloud-api.md).
- **Echo handling**: `smb_message_echoes` is the Cloud-side view of a phone-sent message. When the Baileys adapter is ALSO live, both events map to the same `waMessageId`. The echo should not create a second bubble; it can upgrade an existing row with `origin: 'api-confirmed'`.
- **Outbound idempotency**: each draft gets a `client_ref` (UUID) that we store with the send; a retry checks the row first so a Web send and an API send can never both fire. The Cloud API also supports a `biz_opaque_callback_data`-style correlation on our side via our own `client_ref` keyed idempotency (UNVERIFIED: exact parameter name - r09 covers the send API; we did not re-read it here).

### 12. Migration playbook: Web-only agent -> Web + Cloud API

Order matters; each step is reversible except the history request (one-shot).

1. **Pre-checks (before anything).** Confirm the number is on the WhatsApp Business app version 2.24.17+; the app account has been active at least 7 days (30 days recommended); marketing messages are not enabled; the number is not connected to Meta Business Suite inbox or Business AI; no connected Instagram/Page trouble; the WABA and number are not restricted VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence). Also confirm UAE eligibility - UNVERIFIED for UAE specifically; ChakraHQ claims global coverage from 2026 but is a vendor blog and conflicts with Meta elsewhere VERIFIED (https://chakrahq.com/article/whatsapp-coexistence-live-eu-uk-europe-whatsapp-business-for-api-live/).
2. **Freeze Web-mode work.** Put the tenant in `draft_only` (no automatic/queued sends), flush the per-chat queue, and snapshot the Baileys session (creds + keys, encrypted) to S3 so we can audit or restore VERIFIED (context/BUILD-PLAN-v3.md line 114 for the kill-switch idea; storage per research/r12-session-storage-security.md).
3. **Tell the agent what will change.** The moment they finish signup, all linked devices (including ours) go away, they will get a "Connect to the Business Platform" prompt in the app, they must tap Confirm to share history, disappearing messages/view-once/live location get switched off, broadcast lists go read-only, groups stay in the app but will not be visible in our app VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
4. **Agent runs Embedded Signup** with `featureType: "whatsapp_business_app_onboarding"` (v5: on by default) and session logging; the session event comes back as `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` with `waba_id` VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
5. **We capture assets and skip registration.** Use the returned asset ids + exchangeable token code, and skip phone-number registration because the number is already registered VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
6. **Within 24 hours request contacts then history**: `POST /<PHONE_NUMBER_ID>/smb_app_data` with `sync_type: smb_app_state_sync`, then `sync_type: history`; store both `request_id`s; make the webhook answer 200 within milliseconds (queue the body, process async) VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
7. **Verify with Graph**: `GET /<PHONE_NUMBER_ID>?fields=is_on_biz_app,platform_type` should return `is_on_biz_app: true` and `platform_type: "CLOUD_API"` VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
8. **Switch send channel.** Set `send_channel = 'cloud_api'` for 1:1 chats. Groups have no API path, so if we keep Baileys for groups we must run Baileys only on a number where we accept the risk, or drop group mirroring. If we choose "Cloud only", groups now show "not available" in Mr. Agent.
9. **Optionally re-link the companion (high-risk decision).** Only after the history sync is done and the invariant is proven. If we re-link Baileys: start the socket in "read-only observer" mode, keep `send_channel = 'cloud_api'`, dedupe every event against the DB, and watch for silent gaps. Decision owner: product + legal, not engineering alone (see Recommendations).
10. **Run for 7 days in shadow mode**: compare Baileys events vs Cloud API webhooks per message id; alert on any message present on only one side (that is the exact "unsupported companion" failure mode Meta describes as `131060`), and on any `account_update`.
11. **Rollback**: if anything breaks, disconnect on the phone (Settings > Account > Business Platform > Disconnect), set `send_channel = 'baileys'`, and reconnect the Baileys socket, but never reuse credentials from a logged-out session - issue a fresh QR. UNVERIFIED: whether the Baileys device survives the disconnect untouched; Test T6.

### 13. Tests we must run on a real UAE number (staging, spare number)

- **T1 - Onboard/unlink**: link a Baileys test client, then complete Coexistence signup. Expected: Baileys socket receives `connection.update` with a close (expect `DisconnectReason.loggedOut` 401 or `forbidden` 403); phone shows the device removed. VERIFIED expectation for "unlinked" VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence); exact close code UNVERIFIED.
- **T2 - Re-link**: after onboarding, link Baileys again with a fresh QR. Does the app allow it? Does Baileys connect normally and receive `messages.upsert`?
- **T3 - ID equivalence & double delivery**: one inbound client text, one phone-sent message, one API-sent message. Record: Baileys `key.id` vs Cloud `wamid`; timings; whether phone-sent messages reach the API only via `smb_message_echoes`, or also as `messages`.
- **T4 - Unsupported-companion behaviour**: send/receive from the Baileys device while Coexistence is on. Look for `131060` unsupported-message webhooks, placeholder text on the phone, `smb_message_echoes` absence for our device's sends VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
- **T5 - History sync**: accept history, confirm 6-month 1:1 messages and contacts arrive, spot-check 50 random messages for content/id match; then test refusal path (expect `2593109`).
- **T6 - Offboard/rollback**: Disconnect from the phone; observe `account_update` `PARTNER_REMOVED`; check whether companions are dropped; confirm Baileys can be re-linked and Web mode works; then re-onboard.
- **T7 - Inactivity**: do not open the phone for 14 days; expect `PRIMARY_INACTIVITY` and disconnection VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) (run in parallel on a spare number).
- **T8 - Load/throughput**: sustained send stays at or under 20 msg/s VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
- **T9 - UAE/eligibility**: repeat T1 on an Etisalat and a du number; record any error code such as `3441069` or `3441077` VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) (referenced as Embedded Signup errors).

## Limitations

1. **No page states a dual-running policy.** Meta's Coexistence docs describe a phone plus supported companion apps. They do not mention third-party/unofficial clients on a Coexistence number in either direction. All statements about Baileys-next-to-Coexistence are inference. UNVERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
2. **"Supported companion" is undefined.** Meta lists only WhatsApp for Windows and WearOS as unsupported. Whether WhatsApp Web as implemented by Baileys is "supported" is unknown. UNVERIFIED.
3. **Onboarding unlinks all companions without notice to us.** We get a socket close; we do not get a Meta webhook telling us they are about to unlink. The only pre-signal is our own "agent started Embedded Signup" flow event. VERIFIED for the unlink (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence); UNVERIFIED for "no warning".
4. **Groups disappear from the API after migration.** Groups are not synced and not supported over the API. Our group mirroring only exists in Web mode VERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence).
5. **Feature downgrades on the phone** (disappearing messages, view-once, live location, broadcast lists) are permanent while Coexistence is active and may be unacceptable for some agents VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
6. **One-shot history sync.** If our webhook is down or slow at that moment, we cannot repeat the import without a full offboard/re-onboard VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
7. **App inactivity window of 13-14 days** and companion inactivity of ~30 days apply after migration, exactly as in Web mode VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence) VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
8. **Vendor contradiction on limits.** ChakraHQ's 5 msg/s, "unlimited devices via Coexistence" and "up to 6 months sync" mix claims; only the 6-month figure agrees with Meta. Do not use the blog for capacity planning VERIFIED (https://chakrahq.com/article/whatsapp-coexistence-live-eu-uk-europe-whatsapp-business-for-api-live/).
9. **OBA/blue badge unsupported on Coexistence numbers** VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
10. **Infobip's earlier limitation (Nigeria/South Africa unsupported)** is contradicted by ChakraHQ's 2026 claim of global availability; UAE status is still UNVERIFIED (https://www.infobip.com/docs/whatsapp/manage-integration/coexistence).
11. **Webhook duplicate delivery for 7 days** on non-200 responses means dedupe is mandatory even in single-channel Cloud mode VERIFIED (research/r09-meta-cloud-api.md).
12. **Echo coverage depends on the companion being supported.** Meta says messages from unsupported companions "will not trigger webhook events", so a re-linked Baileys device could silently break our echo stream VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
13. **Ban risk stacks.** A WhatsApp ban on the number kills both the app and the Cloud API asset at once; priority risk for dual mode VERIFIED (https://faq.whatsapp.com/378279804439436).
14. **Tech Provider / partner exposure** for running an unofficial client on a number onboarded through our app is unknown. UNVERIFIED.
15. **App must stay installed and opened every 13 days**; reinstalling or uninstalling disconnects Coexistence VERIFIED (https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence).
16. **The Infobip deep-link for "Connect a number" was not readable** (HTTP 404 when fetched directly), so its step-by-step onboarding details are not included here. UNVERIFIED (limitation of this research).
17. **Deregister API cannot be used** for Coexistence numbers; offboarding must be done by the phone owner VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).

## Recommendations for Mr. Agent

1. **Keep "one send channel per number" as a hard invariant.** Exactly one adapter may dispatch a draft. Store it as `channels.send_channel` with a unique partial index. This is already a plan rule and the research confirms it is the only safe posture VERIFIED (context/BUILD-PLAN-v3.md line 113).
2. **Launch on Baileys, but architect every message with a `waMessageId` column now**, and a `source` enum (`baileys`, `cloud_api`, `echo`). Retrofitting ids later is the expensive part; unique `(tenant_id, wa_message_id)` makes the migration and dedupe painless.
3. **Treat Coexistence onboarding as a planned unlink event.** Add a state machine: `web_linked -> unlink_pending -> coexist_onboarded -> api_active -> (optional) observer_relinked`. The agent sees a "Reconnect?" button after step 8.
4. **Do not run Baileys and Cloud API in the same "live" mode on the same number in production** until T1-T6 pass and a lawyer + Meta partner manager sign off. Read-only shadow mode is the only acceptable pilot configuration for dual running.
5. **Prefer Cloud API as the send channel after migration** for 1:1 chats (official, reliable, free inbound within 24h from customer), and use the app for anything else. Groups stop being visible in Mr. Agent after migration - plan a clear UX message for that.
6. **Run the 24-hour history sync with a dedicated ingestion path**: answer webhooks with 200 immediately, buffer to Redis/S3, then process. Never let an IO call block the 200.
7. **Build an "unsupported companion" detector.** Subscribe to `messages/unsupported` (the `131060` error field) and alert if any message is only visible on the phone.
8. **Subscribe to `account_update`** and map `PRIMARY_INACTIVITY`, `COMPANION_INACTIVITY`, `ACCOUNT_DISCONNECTED`, `PARTNER_REMOVED`, `ACCOUNT_OFFBOARDED`, `ACCOUNT_RECONNECTED`, `BUSINESS_DOWNGRADE`, `CHANGE_NUMBER`, `USER_RE_REGISTERED` to user-facing banners.
9. **Add a `capabilities()` method to the adapter** and gate UI features on it (groups, labels, templates, typing). This hides the difference from the rest of the product exactly as the brief asks.
10. **Use `is_on_biz_app` and `platform_type` as the post-onboarding health check** for every Coexistence tenant.
11. **Keep the sessions physically separate**: Cloud API tokens only in the official service; Baileys creds encrypted in the Web-mode service (research/r12). No shared KMS key or IAM role, which lowers the blast radius if Meta acts.
12. **Add a 14-day phone-open reminder** across both modes; Coexistence adds a 13-day rule from the app itself.
13. **Publish an agent-facing "before you migrate" checklist**: app updated, Confirm history, expect disappearing messages off, broadcast lists read-only, groups stay on the phone.
14. **Update the note when Meta changes the rule.** Re-check Embedded Signup v5 behaviour because v2/v3 deprecate on 2026-10-15 and features like Baileys onboarding are now default-on in v5 (opt-out via `features`) VERIFIED (https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
15. **Budget for a spare UAE number for every dual-mode test**, and do not risk an agent's production number until T1-T8 are green.

## Sources

https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_app_state_sync
https://www.infobip.com/docs/whatsapp/manage-integration/coexistence
https://docs.360dialog.com/docs/hub/embedded-signup/whatsapp-coexistence
https://docs.360dialog.com/docs/resources/phone-numbers/coexistence
https://chakrahq.com/article/whatsapp-coexistence-live-eu-uk-europe-whatsapp-business-for-api-live/
https://faq.whatsapp.com/378279804439436
vendor/baileys/lib/Types/Events.d.ts
vendor/baileys/lib/Types/Message.d.ts
vendor/baileys/lib/Socket/groups.d.ts
context/BUILD-PLAN-v3.md
context/wa-connector-spike.ts
research/r09-meta-cloud-api.md
research/r12-session-storage-security.md
