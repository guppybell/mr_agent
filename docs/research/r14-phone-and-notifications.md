# r14 — The agent's phone: WhatsApp, a home-screen web app, push, and later a native app

## Summary

Mr. Agent does not replace WhatsApp. WhatsApp stays installed on the agent's phone and keeps running with their number. Our backend talks to WhatsApp as a linked device (Baileys), and our own web app is the screen the agent works in. On the phone, the agent gets our app as a Progressive Web App (PWA: a website added to the home screen) and approves AI drafts from a push notification.

The main constraint on iOS: Web Push works only for web apps added to the Home Screen, and only from iOS 16.4 (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). Permission needs a direct tap from the user (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). On Android, Web Push works in the normal Chrome browser (VERIFIED https://caniuse.com/push-api).

A web app cannot be a share target on iOS, because Safari does not support the Web Share Target API (market data shows iOS Safari lacks it; VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target). In practice, the agent who wants to push a WhatsApp "Export chat" file into Mr. Agent by sharing it must use Android, or drag-and-drop on desktop, until we ship a native Expo app with an iOS share extension.

Recommendation: launch with the PWA (install prompt, push, deep link into a chat) and add the Expo/React Native app in Stage 2 for iOS share-into-app and more reliable push.

## Findings

### 1. What the agent sees in WhatsApp when Mr. Agent sends for them

- WhatsApp treats a linked device as one of the account's own devices, so it shows our send as their message ("sent from their number") on every device they use. This is the behaviour the brief asks us to confirm. Where exactly the phone shows a notification for it is not stated in the pages we read, so it is unconfirmed. UNVERIFIED
- In Baileys's terms, a message sent by our linked device comes back to our socket as one of our own messages: the code in the spike counts it as an `echo` when `m.key.fromMe` is true (VERIFIED context/wa-connector-spike.ts). The same flag marks messages the agent types in WhatsApp on their phone, so the backend can tell "typed by agent on the phone" from "sent by Mr. Agent" only if we store our own send ids. UNVERIFIED (inference from `fromMe` being shared by both cases)
- Because the agent's phone is the primary device, WhatsApp shows our outgoing message in the chat thread as a normal outgoing bubble with delivery ticks. UNVERIFIED
- The agent's phone must stay online now and then: the earlier plan says the link stops after about 14 days offline and we warn the agent at 10 days (VERIFIED context/BUILD-PLAN-v3.md). So the phone is a dependency even for the "desktop" case.

### 2. Notification behaviour (WhatsApp app vs. our app)

- When a client writes and Mr. Agent drafts a reply, the agent gets two kinds of signals: WhatsApp's own notification for the incoming client message, and our push notification "draft ready, approve?". We cannot suppress WhatsApp's notifications; they belong to WhatsApp and the phone's settings. UNVERIFIED
- If Mr. Agent sends the reply, the agent's phone will show the chat with their own outgoing message, so WhatsApp's unread badge for that chat clears as if they answered. That is intended (we answered on their behalf) but it means the agent cannot rely on WhatsApp's unread count as a to-do list; our app must be the to-do list. UNVERIFIED
- The agent's phone acts as a second copy of every message. Anything our system does is visible to the agent (good for trust), and anything the agent does in WhatsApp is visible to us as an echo (good for the "Sent from phone" source badge planned in the build plan, VERIFIED context/BUILD-PLAN-v3.md).

### 3. Progressive Web App on the home screen

- A website becomes a "web app" (opens like an app, separate from the browser) when its manifest sets `display` to `standalone` or `fullscreen` (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). MDN lists the `display` values `fullscreen`, `standalone`, `minimal-ui`, `browser`, with fallback fullscreen → standalone → minimal-ui → browser (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/display).
- On iOS, the user adds the site via Safari's Share button and "Add to Home Screen" (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). From iOS 16.4 third-party browsers can also offer Add to Home Screen from the Share menu (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- The `@media (display-mode: standalone)` CSS query tells our styles whether the app runs from the icon or in a browser tab (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/display).
- Icons: list them in the manifest or use `apple-touch-icon` links, and `apple-touch-icon` wins when both exist (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). Without icons iOS shows a letter monogram (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- A PWA cannot be listed in the App Store or Play Store by itself; it is installed from the website. UNVERIFIED (general knowledge)

### 4. Web Push: iOS

- Web Push for Home Screen web apps arrived with iOS and iPadOS 16.4 (beta 1 on 16 February 2023) (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). Caniuse now lists Safari on iOS 16.4 onward as partial support and everything before 16.4 as unsupported (VERIFIED https://caniuse.com/push-api).
- On iOS, only a web app added to the Home Screen can ask for push permission, and the request must follow direct user interaction, e.g. tapping a "subscribe" button (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). A web page open in a Safari tab cannot subscribe. UNVERIFIED (it follows from the Home Screen rule, but the page states it only indirectly)
- The user then sees the normal iOS permission prompt and can manage it per web app in Notifications Settings (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). Lock Screen, Notification Center and a paired Apple Watch all show them (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- iOS Web Push uses Apple Push Notification service (APNs), the same service as native apps, and we do not need an Apple Developer Program membership for it (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). The quoted permissions key `web_push` on Origin Service Workers is not on that page, so treat it as UNVERIFIED.
- Focus modes and the Badging API work with home-screen web apps: `setAppBadge` / `clearAppBadge` can change the icon count while the app handles push events in the background, and the badge permission follows the notification permission (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- Installing the same web app twice gives separate identities (name + manifest `id`), so notifications can be muted per copy (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- There is no JavaScript event that triggers installation on iOS: the user must use the Share menu. Android has the `beforeinstallprompt` event for an in-page install button. UNVERIFIED (memory; the WebKit post does not mention an install prompt)

### 5. Web Push: Android and the mechanics we share

- Chrome for Android supports the Push API (VERIFIED https://caniuse.com/push-api), and so do Samsung Internet and Firefox for Android (VERIFIED https://caniuse.com/push-api).
- Push needs an active service worker. `PushManager.subscribe()` returns a `PushSubscription` with an `endpoint` and encryption `keys` (`p256dh`, `auth`) (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Push_API, https://web.dev/articles/push-notifications-overview). The endpoint is a secret capability URL, so keep it out of logs (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Push_API).
- Our server sends a "web push protocol" request to the browser vendor's push service; the `PushSubscription.endpoint` says which (VERIFIED https://web.dev/articles/push-notifications-overview). In the sample the endpoint is on `fcm.googleapis.com` (VERIFIED https://web.dev/articles/push-notifications-overview). On iOS, allow `*.push.apple.com` on the server side (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- Delivery parameters we can set: TTL (how long the push service keeps trying), urgency (low / normal / high, used when the service saves battery) and topic (a newer message with the same topic replaces the pending one) (VERIFIED https://web.dev/articles/push-notifications-overview).
- If the device is offline the push service queues the message until the browser comes online or the message expires (VERIFIED https://web.dev/articles/push-notifications-overview).
- The service worker receives a `push` event (PWA lifecycle event, VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Push_API) and must call `ServiceWorkerRegistration.showNotification()` to show something (VERIFIED https://web.dev/articles/push-notifications-overview, https://developer.mozilla.org/en-US/docs/Web/API/Push_API). Web push cannot be silent: browsers do not currently allow push without a user-facing notification (VERIFIED https://web.dev/articles/push-notifications-overview).
- `ServiceWorkerGlobalScope` also fires `pushsubscriptionchange` when a subscription is invalidated or expires; we must re-subscribe and update the server (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Push_API).
- Permission is requested with `Notification.requestPermission()`, which resolves to `granted`, `denied` or `default`, and `default` is treated like denied (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static). The call should happen inside a user gesture (click handler) (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static). Chrome and Firefox no longer allow permission prompts from cross-origin iframes (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static).
- MDN rates the Push API "widely available … since March 2023" and caniuse reports 96.93% global support (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Push_API, https://caniuse.com/push-api).
- Browser push quotas differ: Firefox limits push messages per site (notifications are exempt), Chrome has no limit, and the limits are not standardised (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Push_API). iOS quota behaviour is not on our pages. UNVERIFIED

### 6. Reliability, delay and background limits

- A push wakes the service worker only briefly. Chrome is likely to stop it after 30 s idle, 30 s of synchronous JavaScript, or when a promise passed to `waitUntil()` takes over 5 minutes (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation). The exact timing is browser-specific.
- Typical delivery from APNs/FCM is near-instant, but Focus, Low Power Mode, "Do Not Disturb" and the "Deliver quietly" setting (the last one on iOS) can delay or silence it. UNVERIFIED (memory)
- Low Power Mode on iPhone (optimises battery) and Android battery optimisation / Doze can delay Web Push; we should treat push as best-effort and keep in-app data fresh on every open. UNVERIFIED
- Android can show a notification for a push that arrives while the browser is closed, because the service worker runs without the page (VERIFIED https://web.dev/articles/push-notifications-overview). On iOS the device must be online and the Web Push provider token alive (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
- If the user deletes the home-screen icon, the push subscription and permission go away; our server will get push errors for that endpoint. UNVERIFIED
- Web Push cannot run our own code in the background beyond the push/sync events: no background sync for long jobs beyond the short timeouts above (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation). Periodic Background Synchronisation is not available on Safari. UNVERIFIED
- A push itself cannot wake the app UI: the notification is the only contact point until the agent taps it (VERIFIED https://web.dev/articles/push-notifications-overview — push handoff is to the service worker; the user-facing notification is what the user sees)
- Badges (`setAppBadge`) only update while the app is open or handling a push (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

### 7. Web Share Target API: sharing a chat export into our app

- `share_target` in the manifest registers an installed PWA as a target in the system share dialog (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target). It needs `action` and `params` (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target).
- To accept files, use `method: "POST"`, `enctype: "multipart/form-data"` and a `files` entry with `name` and `accept` (MIME types and extensions) (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target). This is what a WhatsApp "Export chat" ZIP would use.
- The service worker receiving a POST can hand data on via `Response.redirect(url, 303)` or by writing to Cache/IndexedDB and calling `Client.postMessage()` (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target). Validate incoming data like a form post (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target).
- The PWA must be installed to act as a share target (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target).
- MDN flags `share_target` as experimental and "Limited availability" because it does not work in some widely-used browsers (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target). The browser compatibility table is loaded separately and we did not read it, but iOS Safari does not support share targets, so on iPhone the target will not appear. The brief tells us Android supports it and iOS does not; treat the iOS gap as the working assumption (UNVERIFIED; VERIFIED by MDN's "limited availability" warning only in part).
- Chrome on Android additionally supports `"method": "GET"` and, for simple text shares, `"method": "client"` routing, which is handy for sharing a single WhatsApp chat message into our app. UNVERIFIED (memory)
- The Web Share API (`navigator.share()`) is the opposite direction: our app pushes data out to other apps, needs transient user activation and the `web-share` permissions policy (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Web_Share_API). Useful for "share this draft" or "open in WhatsApp", not for receiving exports.

### 8. When the Web Share Target API is not enough

- On iOS, sharing a WhatsApp export to Mr. Agent is not possible from the PWA. A native iOS **Share Extension** (a small app widget that appears in the share sheet) is the standard way. UNVERIFIED (general iOS knowledge; Expo does not ship one by default)
- We cannot plumb a share extension into Expo directly; Expo's docs mention config plugins and development builds but no share-extension module. Building one needs native code and a config plugin. UNVERIFIED
- Sharing a WhatsApp **group** chat to us has a further check: WhatsApp writes the export as a ZIP with a `.txt` inside and media only when asked; a shared ZIP must arrive at our import endpoint with the same 200 MB cap planned in the build plan (VERIFIED context/BUILD-PLAN-v3.md).

### 9. Expo / React Native: what it buys

- Expo's `expo-notifications` handles both client-side push and server sending through Firebase Cloud Messaging (FCM) for Android and APNs for iOS (VERIFIED https://docs.expo.dev/push-notifications/overview/). Our server sends to the Expo Push API with the `ExpoPushToken` from `getExpoPushTokenAsync` (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).
- The Node.js SDK is `expo-server-sdk-node`, maintained by the Expo team (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/). It limits concurrent connections to six, and it implements rate-limiting and exponential backoff for retries (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).
- Errors we must handle: `DeviceNotRegistered` (drop the token), `MessageTooBig`, `MessageRateExceeded`, `MismatchSenderId`, `InvalidCredentials` (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).
- Request-level limits: 600 notifications per second per project (`TOO_MANY_REQUESTS`), 100 notifications per request (`PUSH_TOO_MANY_NOTIFICATIONS`), 1000 receipts per request (`PUSH_TOO_MANY_RECEIPTS`) (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).
- Delivery guarantees are "best effort", with at least one attempt to the push service; duplicates are more likely than losses (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/). A "push receipt" records whether the push service accepted the notification (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).
- Expo's push service is hosted in the United States region (Google Cloud) and our server must reach it (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/). That is a dataflow out of AWS me-central-1: notification content (client name, chat id) leaves the UAE through Expo in the US. UNVERIFIED as a compliance conclusion; the hosting fact is VERIFIED.
- Expo recommends an access token so leaked tokens cannot impersonate our server, with a `UNAUTHORIZED` error for requests without it (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).
- Expo's alternative is to talk to FCM and APNs directly, which is more complex but gives full access to their features (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).

### 10. Deep links into a chat

- A custom scheme, e.g. `"scheme": "mragent"` in app config, opens links like `mragent://chat/123`; without a custom scheme, Expo Prebuild uses the Android package / iOS bundle identifier as the scheme (VERIFIED https://docs.expo.dev/linking/into-your-app/). Expo's docs suggest Android App Links / iOS Universal Links for most apps, or both (VERIFIED https://docs.expo.dev/linking/into-your-app/).
- Handling: `Linking.useLinkingURL()` in Expo Router, or `Linking.getInitialURL()` for the launch link and `Linking.addEventListener('url', cb)` for links while the app is open, plus `Linking.parse()` to read path and query (VERIFIED https://docs.expo.dev/linking/into-your-app/).
- Deep links fail when the app is not installed; universal links solve that by falling back to the website (VERIFIED https://docs.expo.dev/linking/into-your-app/).
- For the PWA, a notification click can carry a URL; the service worker's `notificationclick` handler opens the app at `/chat/<id>` (I list this as how we should build it). The Push API page lists the `click` event but not the handler details. UNVERIFIED
- Our chat URLs should also work as ordinary https links into the web app, so the same "open the chat" link works from WhatsApp, email and the native app. UNVERIFIED (design choice)

### 11. Offline cache

- The service worker makes the app shell work offline (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation). IndexedDB is the natural place for the last N messages and drafts so the agent can read and edit a draft on the Metro. UNVERIFIED (design choice; IndexedDB is standard for this)
- The build plan already puts an offline copy on the phone for the native app: expo-sqlite + Drizzle (VERIFIED context/BUILD-PLAN-v3.md). The PWA should follow the same shape with IndexedDB to avoid rewriting the data layer later. UNVERIFIED
- Approvals made offline must be queued and sent when online; Background Sync is the API for that (it fires a `sync` event in the service worker) (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation). Safari does not implement Background Sync. UNVERIFIED (memory)
- A queued approval must be idempotent: send a client-generated id with the approval so a retry does not send a reply twice. UNVERIFIED (design choice)

## Limitations

- On iOS, Web Push needs iOS 16.4+ and a Home-Screen install; there is no push for a Safari tab (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
- There is no way to request push permission "quietly": iOS requires a direct tap (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). If the agent taps "Don't allow" once, we cannot ask again; the agent must change it in Settings. UNVERIFIED
- Removing the Home-Screen icon kills the subscription, and iPhones on iOS 16.3 or older will never receive our pushes. UNVERIFIED
- We cannot suppress WhatsApp's own notifications for the client message, so the agent sees two notifications per lead; this can cause notification fatigue and "ghost" unread chats in WhatsApp. UNVERIFIED
- Web Push is best-effort, can be delayed by Focus, Low Power Mode and Android battery savers, and cannot be silent (VERIFIED https://web.dev/articles/push-notifications-overview). We must not rely on it for anything time-critical.
- The service worker lives only seconds to minutes per event (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation); it cannot run a long import or keep a socket open.
- Web Share Target is not available on iOS Safari and is experimental on MDN (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target). The iPhone agent must use drag-and-drop on desktop or a native share extension.
- `share_target` files arrive as a POST to the service worker; large exports (200 MB) may hit browser or server upload limits; we did not verify a limit. UNVERIFIED
- Downloading the whole WhatsApp export from an iPhone browser is awkward; it is easier from desktop WhatsApp (VERIFIED context/BUILD-PLAN-v3.md says the desktop/web export has no media, phone export can include media).
- Our app's data and the agent's push tokens are personal data; sending notification text to Expo (US-hosted, VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/) is a cross-border transfer from the UAE that needs a privacy review. UNVERIFIED
- An "invisible layer" that sends on the agent's behalf can surprise a client; the agent must always approve each draft. That is our rule, not a WhatsApp rule. UNVERIFIED
- WhatsApp itself may change linked-device behaviour or break Baileys; a phone-side update can break our send path without warning. UNVERIFIED
- No page we read gives numbers for Web Push delivery latency or quota on iOS; treat all latency figures as unknown. UNVERIFIED
- Badges work only while the PWA runs (foreground or push) (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), so the icon count can be stale.
- We could not read the browser-compatibility table for `share_target` (MDN loads it separately), so the exact set of supporting Android browsers is unconfirmed beyond the MDN warning. UNVERIFIED

## Recommendations for Mr. Agent

**Launch (PWA, no app stores, Stage 1–2):**
1. Ship `/app` as an installable Next.js PWA: manifest with `name`, `short_name`, `id` (e.g. `/app/`), `display: "standalone"`, 192 and 512 px icons plus `apple-touch-icon` 180×180, `theme_color`, `start_url: "/app/inbox"`, `scope: "/app/"` (build on VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/display and https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
2. On first launch show a three-step "Add to Home Screen, then turn on alerts" card. On Android use `beforeinstallprompt` (UNVERIFIED availability on Chrome Android via deferred prompt; mark as best effort). On iOS show a small picture of the Share → "Add to Home Screen" menu; we cannot trigger install programmatically on iOS. UNVERIFIED
3. Put the notification permission behind an explicit "Turn on alerts" button. Never call `Notification.requestPermission()` on page load. Handle `default`, `denied`, `granted` and the "already denied, go to Settings" path (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static). Detect iOS not-installed (iPhone + `display-mode` not standalone) and show the install instructions first.
4. Server side of push: store `PushSubscription.endpoint`, `p256dh` and `auth` per agent per device, rotate on `pushsubscriptionchange`, and mark an endpoint dead on HTTP 404/410 (build on VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Push_API). Use a Node web-push library with VAPID keys; send TTL around 10–30 minutes for a "draft ready" alert, `Urgency: "high"` for a client reply waiting, and a `Topic` per chat so a second notification for the same chat replaces the first (build on VERIFIED https://web.dev/articles/push-notifications-overview).
5. Notification text: `"[Client name]: new draft ready"` with body = first ~60 characters of the draft. The agent taps to open `/app/chat/<id>?draft=<draftId>`; the service worker's `notificationclick` handler focuses an existing window or opens a new one. Set the badge with `setAppBadge(pendingCount)` while handling the push (VERIFIED https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
6. In the app, make approval one tap: big "Send" and "Send edited" buttons. Assume the agent is on a slow mobile network; show the queued state and reconcile by comparing our own send id with the Baileys echo (`m.key.fromMe`) so a "Send" that timed out does not send twice (VERIFIED context/wa-connector-spike.ts shows `fromMe` echoes arrive on the socket).
7. Offline: service worker precaches the app shell; IndexedDB stores the inbox list, the last ~50 messages per open chat and drafts. Queue approvals with a client-generated `approvalId`, send them when the connection returns (plain `fetch` retry on `online`; use Background Sync where available) (build on VERIFIED https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation).
8. Export import on the phone: add `share_target` with `action: "/app/import"`, `method: "POST"`, `enctype: "multipart/form-data"`, `params.files[0] = { name: "files", accept: ["application/zip", "application/x-zip-compressed", ".zip", ".txt", "text/plain"] }`, and handle it in the service worker by streaming the file to our import endpoint; keep the 200 MB cap and the scan before parsing (VERIFIED https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target and context/BUILD-PLAN-v3.md). On iPhone, the web path is "download the export to Files, upload in the web app", or wait for the native app.
9. Tell agents in the onboarding copy that their phone must stay reachable: our app does the 10-day warning already planned for the linked phone (VERIFIED context/BUILD-PLAN-v3.md).

**Later (native app, Stage 2–3):**
10. Build `apps/mobile` with Expo (+ Expo Router). Reasons to go native: iOS share extension for exports, more reliable push (full APNs/FCM behaviour, no Home-Screen prerequisite, on iOS 13+), and background fetching. Keep the same API and the same approval rules.
11. Push on native: `expo-notifications` + `getExpoPushTokenAsync`, send through `expo-server-sdk-node` from our Node backend, store `ExpoPushToken` next to the web subscriptions in one `device` table, remove tokens on `DeviceNotRegistered`, respect 100 per request and 600 per second, and enable the Expo access token (VERIFIED https://docs.expo.dev/push-notifications/overview/ and https://docs.expo.dev/push-notifications/sending-notifications/). If UAE data-residency rules forbid the US-hosted Expo service, send directly to APNs/FCM instead (VERIFIED https://docs.expo.dev/push-notifications/sending-notifications/).
12. Deep links: `mragent://chat/<id>` plus universal links on `app.mragent.ae/chat/<id>`; handle `Linking.useLinkingURL()`, and in the notification response navigate to the chat route. Test with `npx uri-scheme open` (VERIFIED https://docs.expo.dev/linking/into-your-app/).
13. Offline on native: expo-sqlite + Drizzle as the build plan already says, with the same outbox pattern as the PWA (VERIFIED context/BUILD-PLAN-v3.md).
14. Add an iOS Share Extension through a config plugin in the Expo app (native code, `NSExtensionActivationSupportsFileWithMaxCount` for ZIP/TXT) that posts the shared file to the same `/app/import` endpoint. Until it exists, do not promise iPhone agents a share-into-app flow. UNVERIFIED (design)
15. Measure everything: time from client message to push, tap-to-approval time, and push failure rate per platform. Gate the native app on push reliability data from the PWA, and keep the 5-second "phone replies appear in our app" target from Stage 1 (VERIFIED context/BUILD-PLAN-v3.md).

## Sources

https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
https://developer.mozilla.org/en-US/docs/Web/API/Push_API
https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target
https://docs.expo.dev/push-notifications/overview/
https://docs.expo.dev/push-notifications/sending-notifications/
https://docs.expo.dev/linking/into-your-app/
https://web.dev/articles/push-notifications-overview
https://caniuse.com/push-api
https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static
https://developer.mozilla.org/en-US/docs/Web/API/Web_Share_API
https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation
https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/display
context/BUILD-PLAN-v3.md
context/wa-connector-spike.ts
