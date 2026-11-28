# r07: WhatsApp linked devices (multi-device) — the rules our connector lives under

## Summary

Mr. Agent appears to WhatsApp as one **linked device** (also called a **companion device** or a **secondary device**) on the agent's own account. The phone is the **primary device**: it registers the number and is the only device that can add or remove linked devices. Our Baileys connector asks WhatsApp to link a new companion device, exactly like WhatsApp Web does VERIFIED (vendor/baileys/README.md line 184).

The short answer to the brief's questions:
- One account can have **up to four linked devices** besides the phone, and this is the live number WhatsApp publishes VERIFIED (https://faq.whatsapp.com/378279804439436, https://faq.whatsapp.com/1324084875126592). WhatsApp's 2021 launch post said "up to four other nonphone devices simultaneously" VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- The **phone does not need to stay online** for a linked device to work VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/, https://faq.whatsapp.com/1324084875126592). But the **primary phone must open WhatsApp at least once every 14 days** or linked devices get disconnected VERIFIED (https://faq.whatsapp.com/1324084875126592). Separately, a linked device that is **inactive for 30 days** is disconnected automatically VERIFIED (https://faq.whatsapp.com/378279804439436).
- In the agent's phone under **Linked devices** they see a list of linked devices, can log each one out, and get a push notification when a new device is linked (the notification carries the device name and location) VERIFIED (https://faq.whatsapp.com/378279804439436, https://faq.whatsapp.com/1324084875126592, https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- Every device has its **own identity key**, and messages are encrypted **individually per device** ("client fan-out") VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- Linking is offered on WhatsApp Web, WhatsApp for Windows and Mac, Android tablets, companion phones, AI glasses, watches and cars VERIFIED (https://faq.whatsapp.com/378279804439436). WhatsApp Web and the Windows/Mac apps are themselves linked devices, so **they count toward the four** UNVERIFIED (inference from them being listed as "linked devices" while the FAQ says "up to four devices at a time").

The biggest risk for Mr. Agent is not technology but rules: the live FAQ says WhatsApp does **not support unofficial apps/websites** and that an account "may be temporarily or permanently banned if you link to an unofficial WhatsApp app or website" VERIFIED (https://faq.whatsapp.com/378279804439436). Our launch plan depends on exactly that kind of link.

## Findings

### 1. How many devices can be linked: four, plus the phone

- WhatsApp Help Center: you can link "up to four devices at a time" in addition to the primary phone, and the primary device is still needed to register the account and to link new devices VERIFIED (https://faq.whatsapp.com/378279804439436).
- The pairing-by-phone-number page repeats the number: "Up to four linked devices can be linked" without the primary phone staying connected VERIFIED (https://faq.whatsapp.com/1324084875126592).
- WhatsApp's engineering post from the July 2021 multi-device beta said a phone plus "up to four other nonphone devices" can work at the same time, even with the phone battery dead VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- That gives **five devices in total per account: one phone plus four companions**, and one slot is used by our connector. UNVERIFIED (simple arithmetic from the two statements above).
- Whether WhatsApp has ever raised the limit above four since 2021 is not stated on any page I could read. The live FAQ still says four, so four is the working number VERIFIED (https://faq.whatsapp.com/378279804439436) for the "still four" part; no page shows a higher figure UNVERIFIED.
- Baileys has no client-side switch to change the limit; the limit is enforced by WhatsApp's servers when the link request is made UNVERIFIED (the vendored TypeScript types contain no such option; checked vendor/baileys/lib/Types/Socket.d.ts).

### 2. Does the phone need to stay online?

- No. The current architecture makes each linked device connect to WhatsApp independently, and the 2021 post says this removes the requirement for the phone to be the "source of truth" VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- Concretely: a linked device can send and receive messages "even if your phone battery is dead" VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- The **old** WhatsApp Web (before multi-device, i.e. the "legacy" mode) did require the phone: companion devices kept a persistent secure connection to the phone and only mirrored it, were slower, and got disconnected when the phone had a poor connection or its process was killed VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/). Multi-device mode replaced this VERIFIED (same page).
- The phone is still needed for some actions: registering the account, linking new devices, and (per the pairing page) the 14-day "log in on the phone" rule described below VERIFIED (https://faq.whatsapp.com/378279804439436, https://faq.whatsapp.com/1324084875126592).
- In Baileys, `ConnectionState.legacy` still exists with `phoneConnected` and `user`, described as "legacy connection options" VERIFIED (vendor/baileys/lib/Types/State.d.ts lines 28-32). Our connector should use multi-device behaviour (no dependency on the phone) and ignore `legacy.phoneConnected` UNVERIFIED (recommendation, not something Baileys documents).

### 3. How long a linked device stays logged in while the phone is offline — two different clocks

There are two time rules and they are often confused:

- **14 days — the phone must come back.** "You'll need to log in to WhatsApp on your primary phone every 14 days to keep linked devices connected to your WhatsApp account" VERIFIED (https://faq.whatsapp.com/1324084875126592). The page does not say exactly what "log in" means (open the app vs. unlock); it is safe to assume "open WhatsApp on the phone at least once per 14 days" UNVERIFIED.
- **30 days — an inactive linked device is disconnected.** "We'll also automatically disconnect linked devices after 30 days of inactivity" VERIFIED (https://faq.whatsapp.com/378279804439436). "Inactivity" is not defined on the page. For a server-run connector that keeps a WebSocket open and sends keep-alive pings every 30 s (Baileys `keepAliveIntervalMs` default) it most likely counts as active, but WhatsApp could measure activity differently (e.g. user messages only) UNVERIFIED.
- Both statements come from WhatsApp's current Help Center; neither is a server API rule we can read in code. Treat 14 days as a **hard upper bound on phone absence** and 30 days as a **lower bound on idle time** UNVERIFIED (inference from the two statements).
- Whichever limit fires, from our side it looks like a normal disconnection. Baileys signals it through `connection.update` with `connection: 'close'` and `lastDisconnect.error` carrying a `Boom` status code; `DisconnectReason.loggedOut` is **401** and `badSession` is **500** VERIFIED (vendor/baileys/lib/Types/index.d.ts lines 26-37, vendor/baileys/lib/Types/State.d.ts lines 14-21). Which code WhatsApp sends for a 14-day or 30-day expiry is not documented anywhere I could read UNVERIFIED.
- There is **no Baileys option to extend the 14 or 30 days**. They are WhatsApp-side account rules UNVERIFIED (no such option in vendor/baileys/lib/Types/Socket.d.ts).

### 4. What the agent sees on their phone

- **Linked devices list.** On Android: tap the menu, then **Linked devices**. On iPhone: **Settings**, then **Linked devices**. The list shows every linked device; tapping a device offers **Log out** VERIFIED (https://faq.whatsapp.com/378279804439436).
- **Device name.** Each entry shows a name and a type. The link confirmation step "will show the location and name of the device you're trying to link" VERIFIED (https://faq.whatsapp.com/1324084875126592). The 2021 post says people can see all linked companion devices "as well as when they were last used" VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- In Baileys the device name comes from the `browser` option, a `[platform, browserName, version]` tuple (`WABrowserDescription`); helpers exist as `Browsers.ubuntu('My App')`, `Browsers.macOS(..)`, `Browsers.windows(..)`, `Browsers.baileys(..)`, `Browsers.android(..)`, `Browsers.appropriate(..)` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts line 10, vendor/baileys/lib/Types/index.d.ts lines 18-25, vendor/baileys/README.md line 202). Which tuple element the phone shows as the name is not documented in the vendored types UNVERIFIED. Our spike uses `Browsers.macOS('Desktop')`, so the agent would see something like "Desktop (Mac OS)" VERIFIED (context/wa-connector-spike.ts line 97) for the tuple used; the rendered text is UNVERIFIED.
- **Notifications.** When a device asks to link, the phone shows an "Enter code to link new device" / link notification carrying the device's location and name, which the agent must **Confirm** VERIFIED (https://faq.whatsapp.com/1324084875126592). The FAQ also tells people to turn on push notifications on the phone so they can review and remove devices they do not recognise VERIFIED (https://faq.whatsapp.com/378279804439436).
- **Biometric / PIN confirmation.** If the phone has biometric authentication, WhatsApp asks for it before linking; otherwise it asks for the phone's unlock PIN. If WhatsApp detects an unrecognised device it adds an extra "Link device" / "Don't link" prompt VERIFIED (https://faq.whatsapp.com/1324084875126592). The 2021 post also mentions biometric authentication before linking VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- **QR code path.** The agent can also link by scanning a QR code shown by the new device, from **Linked devices > Link a device** on the phone VERIFIED (https://faq.whatsapp.com/378279804439436 lists "How to link a device with QR code" as a related article; the steps themselves are on that article, which I did not open). In Baileys the QR arrives on `connection.update` as the `qr` field VERIFIED (vendor/baileys/lib/Types/State.d.ts line 25).
- **Phone-number path.** The agent can choose "Link with phone number" on the new device and type an **eight-character code** shown on that device into the phone VERIFIED (https://faq.whatsapp.com/1324084875126592). In Baileys this is `sock.requestPairingCode(phoneNumber, customPairingCode?)` which returns the code VERIFIED (vendor/baileys/lib/Socket/index.d.ts line 245). The FAQ limits the phone-number method to WhatsApp for Windows and WhatsApp Web VERIFIED (https://faq.whatsapp.com/1324084875126592); whether a Baileys connector presenting a Windows or Web identity is accepted through this path is UNVERIFIED.
- **Online status and push notifications.** While a client is "online" in WhatsApp, the other devices usually do not receive the push notification for a new message. Baileys has `markOnlineOnConnect` and `connection.update` carries `isOnline`; the type comment says when this is false "the primary phone and other devices will receive notifs" VERIFIED (vendor/baileys/lib/Types/State.d.ts lines 33-37). r01 records the docs saying `markOnlineOnConnect` defaults to online VERIFIED (research/r01-baileys-core.md line 59).
- Messages our connector sends appear to recipients and on the agent's other devices as coming from the agent's number, because we are one of the account's devices; Baileys marks them with `key.fromMe = true` VERIFIED (research/r14-phone-and-notifications.md lines 17-18, context/wa-connector-spike.ts).

### 5. Personal WhatsApp app vs. WhatsApp Business app

- The pages I read describe linked devices for the WhatsApp account in general and do not exclude the WhatsApp Business app VERIFIED (https://faq.whatsapp.com/378279804439436).
- WhatsApp has two business products: the **WhatsApp Business app** (the free app on a phone) and the **WhatsApp Business Platform** (the official Cloud API, used by companies) VERIFIED (https://faq.whatsapp.com/5957850900902049). The Cloud API is not a linked device at all, and comes later for us.
- The Help Center has a "WhatsApp for Business" help section beside the linked-device articles, which suggests the Business app follows the same linked-device rules VERIFIED (https://faq.whatsapp.com/378279804439436, seen in the site navigation). The exact Business-app limits are not stated on the pages I read UNVERIFIED.
- Baileys itself connects as WhatsApp Web, not as a phone app, and the library makes no distinction between personal and Business accounts UNVERIFIED (no such flag in vendor/baileys/lib/Types/Socket.d.ts).
- Dubai agents very often run the **WhatsApp Business app** for their listings, so assume most of our users are on it and test linking on a Business-app account before launch UNVERIFIED (recommendation).

### 6. End-to-end encryption with several devices

- "Each device now has its own identity key" after multi-device; before it, the account had one identity key VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- WhatsApp's servers keep a mapping from each account to all of its device identities, and senders fetch the **device list** of the recipient before encrypting VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- One-to-one messages use a **pairwise session between each sender device and each recipient device**, and the sender encrypts and sends the message once per device ("client fan-out") VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/). With five devices per side, one message can become up to 5×5 encrypted copies; the post does not state whether the server forwards to the sender's own devices, so the exact multiplier is UNVERIFIED.
- Group messages still use the Signal **Sender Key** scheme, where one key per sender per group encrypts the message once for all members VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/). Baileys stores that state as `sender-key` and `sender-key-memory` keys VERIFIED (vendor/baileys/lib/Types/Auth.d.ts, as summarised in research/r12-session-storage-security.md line 22).
- **Security codes** were extended to cover the combination of all of a person's device identities, so users can verify every device they are sending to VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- **Automatic Device Verification** lets devices establish trust with each other so a contact only has to compare codes again if the other account re-registers completely, not each time a device is linked VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- The server cannot add a hidden device without being noticed: the device list is covered by the extended security codes, which is the protection against a malicious server inserting a device VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- **Each linked device is a trusted endpoint.** Anything it can read, an attacker who steals its keys can read. Our auth state (creds plus Signal keys) is therefore as sensitive as the agent's WhatsApp login VERIFIED (research/r12-session-storage-security.md line 7, vendor/baileys/lib/Types/Auth.d.ts).
- **Calls**: the caller generates 32-byte SRTP master secrets per recipient device; servers never see them VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/). Linked devices can therefore make calls; our connector will not use calls, but the capability exists on the account side UNVERIFIED (inference).
- The `WhatsApp-Security-Whitepaper.pdf` URL from the brief is a binary PDF and could not be fetched as text (fetch returned "not a text page (application/pdf)"), and a direct PDF mirror returned HTTP 403; everything about encryption above therefore rests on the Meta engineering post, not the whitepaper UNVERIFIED (whitepaper contents).

### 7. How history is transferred to a newly linked device

- When a companion device is linked, the **primary device encrypts a bundle of messages from recent chats** and sends it to the new device; the key to that bundle arrives as an end-to-end encrypted message. The new device downloads, decrypts and unpacks the bundle, then **deletes the keys**. From then on the device reads history from its **own local database** VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- So the history arrives **from the phone**, not from the server, and only "recent chats" plus whatever the server later pushes as history sync. The amount of history is not stated on the page UNVERIFIED.
- Other app state (contact names, archived chats, starred messages, mute state) is synchronised continuously through an encrypted copy kept on WhatsApp's servers, with keys only the user's devices know VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- In Baileys this arrives as the pinned message **`protocolMessage` of type `HISTORY_SYNC_NOTIFICATION`** (type `proto.Message.IHistorySyncNotification`), downloaded with `downloadHistory(msg, options)` and parsed by `processHistoryMessage(item, logger)` or `downloadAndProcessHistorySyncNotification(...)`, yielding `chats`, `contacts`, `messages`, `lidPnMappings`, `pastParticipants`, `syncType` and `progress` VERIFIED (vendor/baileys/lib/Utils/history.d.ts lines 4-23). The socket emits the result as **`messaging-history.set`** VERIFIED (vendor/baileys/lib/Types/Events.d.ts line 18).
- Baileys's `syncFullHistory: true` and a desktop-like `browser` such as `Browsers.macOS('Desktop')` are described by the library as the way to "emulate a desktop connection (and receive more message history)" VERIFIED (vendor/baileys/README.md lines 234-243, vendor/baileys/lib/Types/Socket.d.ts line 97). `shouldSyncHistoryMessage` is a predicate over `IHistorySyncNotification` that lets us skip history types VERIFIED (vendor/baileys/lib/Types/Socket.d.ts line 75).
- The 2021 post says messages are not stored on the server after delivery VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/), which is why the phone sends the initial bundle and why a freshly linked device that gets no history sync starts nearly empty UNVERIFIED (inference).
- History rules for a **second phone** live on a separate article ("About message history on linked devices") that I did not open; its contents are UNVERIFIED.

### 8. Logging a device out, reinstalling WhatsApp, changing phones

- **Agent logs us out from the phone** (Linked devices > our device > Log out). The linked device loses its session; it cannot reconnect with the same credentials. In Baileys this shows up as `connection.update` with `connection: 'close'` and `lastDisconnect.error` a Boom with status code 401 `DisconnectReason.loggedOut` VERIFIED (vendor/baileys/lib/Types/index.d.ts line 31, vendor/baileys/lib/Types/State.d.ts lines 17-21, vendor/baileys/README.md line 347). The documented pattern is not to reconnect on that code VERIFIED (vendor/baileys/README.md line 347).
- A logout from the phone also **removes our device from the account's device list**, so recipients' future messages are no longer encrypted for us; re-linking creates a new device identity UNVERIFIED (inference from per-device identity keys).
- **We log ourselves out** with `sock.logout(msg?)` VERIFIED (vendor/baileys/lib/Socket/index.d.ts line 237), which tells WhatsApp to unlink this companion device; on the phone the entry disappears from Linked devices, though I found no page that states this explicitly UNVERIFIED.
- **Force-logout from elsewhere.** When another session replaces ours (same credentials used twice), Baileys receives `DisconnectReason.connectionReplaced` = **440**; it also has `multideviceMismatch` = **411**, `forbidden` = **403**, `unavailableService` = **503**, `connectionClosed` = **428**, `connectionLost`/`timedOut` = **408**, `restartRequired` = **515** and `badSession` = **500** VERIFIED (vendor/baileys/lib/Types/index.d.ts lines 26-37).
- **Reinstall WhatsApp without restoring a backup**: the account is re-registered on the phone. WhatsApp security page says past conversations are safe on the phone and cannot be read by anyone else, and to re-register the number to recover the account VERIFIED (https://www.whatsapp.com/security). A full re-registration changes the account identity, so linked devices are expected to be dropped and everything must be re-linked UNVERIFIED (inference; the security page does not mention linked devices).
- **New phone / change of number** is covered by WhatsApp's "About changing phones" article, which I did not open; its rules are UNVERIFIED. In practice a new phone means a new primary device and the agent must link us again UNVERIFIED.
- Each of these events is an incident for us: our stored auth state for that agent is dead, and any drafts still pending must be held until the agent re-links. The spike already treats `DisconnectReason.loggedOut` as final VERIFIED (context/wa-connector-spike.ts line 142).

### 9. Do WhatsApp Web and the Windows/Mac apps count toward the four?

- WhatsApp lists Windows, Mac and WhatsApp Web **as supported linked devices** in the same list as iPhone/Android tablets VERIFIED (https://faq.whatsapp.com/378279804439436). The page says "up to four devices at a time" for that whole list.
- Therefore WhatsApp Web and the Windows/Mac desktop apps are companions and are expected to consume the same four slots VERIFIED (https://faq.whatsapp.com/378279804439436) for the list; the explicit "each desktop app takes one of the four" sentence is not on the page, so the counting is UNVERIFIED (inference).
- Practical consequence: an agent who has WhatsApp Web open on their laptop **and** WhatsApp on a Mac uses two of the four slots before Mr. Agent links VERIFIED (https://faq.whatsapp.com/378279804439436) for the four-slot limit and the device list; that each desktop app consumes exactly one slot is UNVERIFIED (inference).
- The 2021 post listed "web, macOS, Windows, and Portal" as companion devices in the legacy architecture, confirming they were already companions before multi-device VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/).
- The FAQ also lists watches (Wear OS, Garmin, Apple Watch), Meta Quest, AI glasses, Android Auto and Apple CarPlay as linked devices VERIFIED (https://faq.whatsapp.com/378279804439436). Whether those count against the same four slots, or are free accessories, is not stated UNVERIFIED.

### 10. Unsupported on linked devices, and the rules we must respect

- Not supported on linked devices: viewing live location, creating or viewing broadcast lists, and using WhatsApp Flows with businesses VERIFIED (https://faq.whatsapp.com/378279804439436). For Mr. Agent that means a live-location pin from a buyer will not be readable by our connector, and we cannot create broadcast-list campaigns through our link UNVERIFIED (application of the list).
- The FAQ warns against **unofficial WhatsApp apps and websites**, says WhatsApp cannot validate their security, that they could allow spam and scams from the account, and that an account "may be temporarily or permanently banned if you link to an unofficial WhatsApp app or website", even retroactively VERIFIED (https://faq.whatsapp.com/378279804439436).
- The FAQ distinguishes WhatsApp's own "third-party agent" feature (an agent you connect through WhatsApp itself, "currently only available in limited countries") from unofficial apps VERIFIED (https://faq.whatsapp.com/378279804439436). That is a different thing from Mr. Agent and does not authorise us.
- WhatsApp's policy page says its products "are not intended for bulk or automated messaging" and that this violates the Terms of Service, and that it takes **legal action** against companies it links to such abuse VERIFIED (https://faq.whatsapp.com/5957850900902049).
- Baileys' own README disclaims WhatsApp affiliation and says the maintainers do not condone use that violates WhatsApp's Terms of Service, discouraging "stalkerware, bulk or automated messaging" VERIFIED (vendor/baileys/README.md lines 27-32).
- In short: our per-agent, human-approved, low-volume use is far from bulk messaging, but linking a third-party library to an agent's account is still what the FAQ calls an unofficial app, and the account-level ban risk is real VERIFIED (https://faq.whatsapp.com/378279804439436) for the quoted ban rule; the risk estimate for our specific volume is UNVERIFIED.

## Limitations

1. **Hard cap of four companions per account.** One slot is ours; phone, laptop Web, Mac/Windows app, tablet or a second phone fight for the rest. If all four are taken the link fails, and the exact error the phone shows is not documented UNVERIFIED.
2. **14-day phone log-in rule.** If the agent does not open WhatsApp on their phone for 14 days, linked devices stop working VERIFIED (https://faq.whatsapp.com/1324084875126592). This turns inactivity on the phone into an outage for our product.
3. **30-day inactivity rule.** A linked device idle for 30 days is disconnected VERIFIED (https://faq.whatsapp.com/378279804439436). "Inactivity" is undefined, so a server that only mirrors traffic could trip it.
4. **Account ban risk for unofficial clients.** The live FAQ says linking an unofficial app can cause a temporary or permanent account ban VERIFIED (https://faq.whatsapp.com/378279804439436). A ban would hit the agent's business number, their customer chats and their reputation in Dubai.
5. **Terms of service and automated-messaging policy.** WhatsApp says its products are not for bulk or automated messaging and considers that a Terms violation VERIFIED (https://faq.whatsapp.com/5957850900902049). Our AI drafting sits close to that line; only human approval keeps it defensible.
6. **Configuration durability.** WhatsApp can change the limits (device count, 14 days, 30 days) or the unofficial-app policy at any time; we have no contract or SLA. The 2021 post already shows the limit language changing between "nonphone devices" and the current generic list.
7. **Each device is a new endpoint to protect.** The auth state we store is a live login to the agent's account and can read all their chats including groups VERIFIED (vendor/baileys/lib/Types/Auth.d.ts, research/r12-session-storage-security.md line 7).
8. **Lost or stolen phones and support burden.** Agents will log us out, lose phones, reinstall WhatsApp and change numbers; each event kills our session and needs a re-link flow with clear guidance.
9. **History is partial.** Only "recent chats" are bundled from the phone; anything not synced is permanently missing from our mirror UNVERIFIED (inference from the engineering post's wording).
10. **Unsupported features.** Live location, broadcast lists and WhatsApp Flows do not work on linked devices VERIFIED (https://faq.whatsapp.com/378279804439436).
11. **Online presence side effects.** If our connector marks the account online, the agent's phone may stop receiving push notifications for new messages VERIFIED (vendor/baileys/lib/Types/State.d.ts lines 33-37). If it stays offline, the phone and other devices keep getting their notifications, but WhatsApp may treat us as less active.
12. **Phone-number pairing path.** The FAQ limits "link with phone number" to WhatsApp for Windows and Web VERIFIED (https://faq.whatsapp.com/1324084875126592). Whether our connector passes that check is UNVERIFIED.
13. **Device name visibility.** The agent will see our device in Linked devices with a name derived from the `browser` tuple; the exact rendering is not documented VERIFIED (https://faq.whatsapp.com/1324084875126592) for the "name and location" part, UNVERIFIED for how the tuple maps to it.
14. **No local whitepaper.** The PDF named in the brief could not be fetched, so whitepaper-only statements (e.g. formal man-in-the-middle notices) are not included UNVERIFIED.
15. **Business-app specifics unstated.** No page I read says whether the WhatsApp Business app has a different device limit, history rules or notification flow UNVERIFIED.
16. **Facts that change with the clock.** All numbers here were read on the date of this note; re-check the Help Center before launch and quarterly after UNVERIFIED.

## Recommendations for Mr. Agent

1. **Make the link step self-explaining on the phone.** Before showing the QR or code, tell the agent three things: (a) they will see a new entry in **Settings > Linked devices** named after our device, (b) they should tap **Confirm** in the notification (and pass biometric/PIN), (c) we use one of their **four** device slots VERIFIED (https://faq.whatsapp.com/378279804439436, https://faq.whatsapp.com/1324084875126592).
2. **Pre-check the slot count in onboarding copy.** Ask the agent to open Linked devices and tell us how many devices are already there (we cannot read the list ourselves through Baileys). If they have three or more, suggest logging out an unused device first. Treat four devices as the working limit VERIFIED (https://faq.whatsapp.com/378279804439436) for the limit; the pre-check UX is UNVERIFIED.
3. **Set a stable, human-readable device name.** Use one `browser` tuple for every agent, for example `Browsers.macOS('Mr. Agent')` or `Browsers.windows('Mr. Agent')`, and include the agent's team name where possible, so support can identify our device in a screenshot VERIFIED (vendor/baileys/lib/Types/index.d.ts lines 18-25, vendor/baileys/lib/Types/Socket.d.ts line 10).
4. **Prefer desktop-like identity for history.** Use a desktop tuple plus `syncFullHistory: true` to get the most history on first link, as Baileys recommends, then persist `messaging-history.set` to Postgres VERIFIED (vendor/baileys/README.md lines 234-243, vendor/baileys/lib/Types/Events.d.ts line 18).
5. **Keep the session visibly alive.** Reconnect promptly on `connection: 'close'` when the code is not `loggedOut` (401), so the device never looks idle; use `keepAliveIntervalMs` (default 30 s) to hold the WebSocket VERIFIED (vendor/baileys/lib/Types/index.d.ts lines 26-37) for the codes, vendor/baileys/lib/Defaults/index.d.ts for constants. This should keep us under the 30-day inactivity rule UNVERIFIED.
6. **Run a 14-day nudge.** Because the phone must log in every 14 days, send the agent a reminder from day 10 ("open WhatsApp on your phone to keep Mr. Agent connected") and again at day 13 VERIFIED (https://faq.whatsapp.com/1324084875126592) for the rule; the cadence is our choice UNVERIFIED.
7. **Watch notification behaviour.** Decide `markOnlineOnConnect`. Recommended: `false` so the agent's phone keeps getting push notifications, and rely on our own "draft ready" push instead VERIFIED (vendor/baileys/lib/Types/State.d.ts lines 33-37, research/r14-phone-and-notifications.md).
8. **Handle every unlink as a first-class state.** On `DisconnectReason.loggedOut` (401), `badSession` (500) or `forbidden` (403): stop reconnecting, mark the session `unlinked`, show a "Reconnect WhatsApp" banner, pause AI drafts, and keep queued approvals for when the agent re-links VERIFIED (vendor/baileys/lib/Types/index.d.ts lines 26-37, context/wa-connector-spike.ts line 142).
9. **On re-link, create a fresh device identity.** Never reuse credentials from a logged-out session; delete the old `creds`/keys rows (or archive them), request a new pairing, and rebuild the Signal key store VERIFIED (https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/) for per-device identity keys, research/r12-session-storage-security.md for storage.
10. **Never run the same auth state in two processes.** Doing so gives `connectionReplaced` (440) and churns the session; keep one worker per agent with a Redis lock VERIFIED (vendor/baileys/lib/Types/index.d.ts line 29).
11. **Write the ban-risk story down for sales.** Agents should know Mr. Agent is a linked device that WhatsApp's FAQ calls an unofficial client, that WhatsApp says such links can cause bans, and what we do if a ban happens (stop all sends, help with appeal, offer the Cloud API channel later) VERIFIED (https://faq.whatsapp.com/378279804439436) for the risk text.
12. **Keep volume human-scale.** Send only approved drafts, one reply per inbound conversation, no bulk or broadcast campaigns, so we stay far from WhatsApp's automated-messaging prohibition VERIFIED (https://faq.whatsapp.com/5957850900902049).
13. **Prepare for the Business-app majority.** Test linking on an account running the **WhatsApp Business app** and document any differences (catalogue, quick replies, labels) before launch UNVERIFIED.
14. **Add a "Manage devices" help page** telling agents how to log us out from the phone (Linked devices > our device > Log out) and how to reconnect VERIFIED (https://faq.whatsapp.com/378279804439436).
15. **Re-check these rules quarterly.** Put the Help Center URLs in a watching list, because device limits and the 14/30-day rules are product decisions WhatsApp can change VERIFIED (https://faq.whatsapp.com/378279804439436).

## Sources
https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/
https://faq.whatsapp.com/378279804439436
https://faq.whatsapp.com/5957850900902049
https://faq.whatsapp.com/
https://blog.whatsapp.com/
https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf
https://faq.whatsapp.com/1324084875126592
https://www.whatsapp.com/security
https://business.whatsapp.com/products/business-app
https://github.com/WhiskeySockets/Baileys/blob/master/README.md
vendor/baileys/README.md
vendor/baileys/lib/Types/index.d.ts
vendor/baileys/lib/Types/State.d.ts
vendor/baileys/lib/Types/Socket.d.ts
vendor/baileys/lib/Types/Events.d.ts
vendor/baileys/lib/Types/Auth.d.ts
vendor/baileys/lib/Utils/history.d.ts
vendor/baileys/lib/Utils/companion-reg-client-utils.d.ts
vendor/baileys/lib/Socket/index.d.ts
context/wa-connector-spike.ts
research/r01-baileys-core.md
research/r12-session-storage-security.md
research/r14-phone-and-notifications.md
