# r06 — WhatsApp Web libraries and wrappers: build, wrap, or assemble

This note compares the six ways we could get a WhatsApp linked-device connection into the Mr. Agent backend: Baileys (the library we already vendor), whatsmeow (the Go library behind tulir's tools), whatsapp-web.js (a managed browser), Evolution API (a Baileys-based REST server), WAHA (a REST server over several engines), and mautrix-whatsapp (a Matrix bridge, not a competitor but the reference deployment of whatsmeow at scale). For each one it covers language, how it connects, memory per session, maturity and maintenance, groups, labels, history sync, multi-device, licence, known ban exposure, and community size. It ends with a decision for a TypeScript backend serving hundreds of Dubai agents and a fallback plan.

## Summary

There are only three protocol engines in this market. Baileys (TypeScript) and whatsmeow (Go) speak WhatsApp Web directly over a WebSocket; whatsapp-web.js, WEBJS and WPP drive a real Chromium browser through Puppeteer. Evolution API and WAHA are servers wrapped around those engines, and mautrix-whatsapp is a server wrapped around whatsmeow. Baileys is MIT-licensed, TypeScript, requires Node.js 20 or newer, and is the only one that sits directly inside a TypeScript backend with no extra process or REST hop. whatsmeow is the most battle-tested engine because the mautrix bridge runs it for large Matrix homeservers, but adopting it would mean a Go sidecar and a third MPL-2.0 licence surface. Conclusion: keep Baileys 7.0.0-rc14 as the launch engine in-process, one socket per agent, and use WAHA with the GOWS (whatsmeow) engine as the fallback because it gives us the second engine family without a REST contract rewrite.

## Findings

### The field at a glance

| Option | Language | Connection | Memory per session | Latest release seen | Licence | Stars seen |
|---|---|---|---|---|---|---|
| Baileys | TypeScript/JavaScript | WebSocket to WhatsApp Web, no browser | Low (no Chromium) | v7.0.0-rc14, 29 Jul | MIT | 11.8k |
| whatsmeow | Go | WebSocket, no browser | Low | Go module, no GitHub release page | MPL-2.0 | 8.0k |
| whatsapp-web.js | JavaScript | Puppeteer driving a real browser | High (one Chromium) | v1.34.8, 12 Nov | Apache-2.0 | not read |
| Evolution API | TypeScript | REST server over Baileys and Cloud API | Low for Baileys instances | v2.3.8, 23 Nov, plus 2.4.0-rc1/rc2 | Apache-2.0 plus extra conditions | not read |
| WAHA | TypeScript core | REST server over WEBJS, WPP, NOWEB, GOWS | Low on NOWEB/GOWS, high on WEBJS/WPP | 2026.6.1 line | Apache-2.0 (per r05) | not read |
| mautrix-whatsapp | Go | Matrix bridge over whatsmeow | Not relevant (one bridge, many users) | main branch only | AGPL-3.0 | 1.9k |

Every "stars seen", "release date" and "latest version" cell comes from the GitHub pages I fetched on 28 Nov 2026-ish as rendered by the bundled GitHub UI VERIFIED (https://github.com/WhiskeySockets/Baileys, https://github.com/tulir/whatsmeow, https://github.com/wwebjs/whatsapp-web.js/releases, https://github.com/evolution-foundation/evolution-api/releases, https://github.com/mautrix/whatsapp).

### 1. Baileys (WhiskeySockets)

- **What it is.** Baileys describes itself as a "WebSockets-based TypeScript library for interacting with the WhatsApp Web API" VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
- **Version we ship.** The vendored copy is `baileys` version `7.0.0-rc14`, package type `module` (ESM only), engine requirement Node.js 20 or newer, licence `MIT` VERIFIED (vendor/baileys/package.json). The same version is the newest item in the GitHub Releases list, released 29 Jul by the release bot VERIFIED (https://github.com/WhiskeySockets/Baileys/releases).
- **How it connects.** No Selenium and no browser. It opens a WebSocket to WhatsApp Web directly, which the README says saves roughly half a gigabyte of RAM compared with driving a browser VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). By default it presents itself with the default browser descriptor from `Browsers` in `vendor/baileys/lib/Defaults/` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts).
- **Runtime dependencies.** `ws` for the socket, `libsignal` for the end-to-end encryption, `protobufjs`, `pino` for logging, `lru-cache`, `@cacheable/node-cache`, `p-queue`, `async-mutex`, `music-metadata`, and `whatsapp-rust-bridge` version 0.5.4 (a prebuilt Rust binary shipped as a dependency) VERIFIED (vendor/baileys/package.json). That last one is worth noting: a native binary now ships inside a pure-TypeScript library.
- **Optional peers.** `sharp`, `jimp`, `link-preview-js` and `audio-decode` are declared peer dependencies and marked optional, so sticker, image and link-preview helpers need them only if used VERIFIED (vendor/baileys/package.json).
- **Maturity.** The project moved from `6.7.x` to a long `7.0.0-rc` series (rc.7 through rc14) and its README carries a breaking-change notice for 7.0.0 with a migration page VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md, https://github.com/WhiskeySockets/Baileys/releases). The repository shows 297 open issues, 53 open pull requests, 2,267 commits, 11.8k stars and 3.5k forks VERIFIED (https://github.com/WhiskeySockets/Baileys).
- **Maintenance model.** The README says the only official repository is the community one, that the original had to be removed by its original author, and that the current maintainer (Rajeh) sells one-hour support calls to businesses VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). So it is one lead maintainer plus community pull requests.
- **Support and documentation.** There is a Discord and a new wiki at baileys.wiki that the README calls a work in progress VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
- **Groups.** Group JIDs use the `...@g.us` form, documented in the README's WhatsApp ID section VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). The socket exposes `groupMetadata` and the event map carries the group events VERIFIED (vendor/baileys/lib/Socket/groups.d.ts, vendor/baileys/lib/Types/Events.d.ts).
- **Labels.** The event map has `labels.edit` and `labels.association`, and `vendor/baileys/lib/Types/Label.d.ts` defines `Label` and `LabelActionBody` VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/Label.d.ts).
- **History sync.** On first connection the README says `connection.update` fires first and then history messages arrive in `messaging.history-set` VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). The vendored event map also has `messaging-history.set`. The README recommends building our own store because keeping "someone's entire chat history in memory is a terrible waste of RAM" VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
- **Multi-device.** The README says Baileys supports the multi-device and web versions of WhatsApp VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
- **Licence.** MIT. The LICENSE file is the plain MIT text, "Copyright (c) 2026 Rajeh Taher/WhiskeySockets" VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/LICENSE). MIT lets us embed it in a closed-source backend as long as we keep the notice VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/LICENSE).
- **Ban exposure.** The README's disclaimer says the maintainers do not endorse using it in violation of WhatsApp's terms and discourage "bulk or automated messaging usage" VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). It publishes no ban statistics. UNVERIFIED: from general experience, linked-device library users get numbers banned for unsolicited outbound messaging or for opening many new chats quickly, and WhatsApp's own client protects against this through server-side reachout limits (error 463) and message capping (error 475) that WAHA documents (see the WAHA section below).

### 2. whatsmeow (tulir)

- **What it is.** A Go library for the "WhatsApp web multidevice API" VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md).
- **How it connects.** It speaks the multidevice protocol directly over a WebSocket, the same family as Baileys, with no browser. WebSocket-only engines are described by WAHA as saving CPU and memory compared with Chromium VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). whatsmeow's own README does not give memory figures VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md).
- **Feature list.** Sending text and media to private chats and groups, receiving all messages, managing groups and receiving group change events, joining via invite, invite links, typing notifications, delivery and read receipts, reading and writing app state (contact list, chat pin/mute), retry receipts, and status messages marked experimental. Not implemented: broadcast list messages (which WhatsApp Web does not support either) and calls VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md).
- **Files that show its shape.** The repository root contains `appstate.go`, `newsletter.go`, `pair-code.go`, `pair-passkey.go`, `qrchan.go`, `retry.go`, `group.go`, `sendfb.go`, and `tctoken.go` among others VERIFIED (https://github.com/tulir/whatsmeow). The presence of `pair-passkey.go` matters because WhatsApp now can ask for a passkey (WebAuthn) during pairing, which WAHA also documents as a session status VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
- **Maturity and releases.** whatsmeow has no GitHub releases at all; the releases page says there are none, so consumers track Go module tags and pseudo-versions VERIFIED (https://github.com/tulir/whatsmeow/releases). The repository shows 1,742 commits, 8.0k stars, 1.3k forks, 33 open issues and 159 watchers VERIFIED (https://github.com/tulir/whatsmeow).
- **Maintenance model.** tulir maintains it alongside mautrix-whatsapp, which is its main production consumer, and discussion happens in the `#whatsmeow:maunium.net` Matrix room VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md).
- **Groups.** Full group management and group change events are listed as present VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md).
- **Labels.** Labels are stored in app state, and whatsmeow says it can read and write app state generally VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md). UNVERIFIED: that its app-state helpers cover the label user-preference key specifically; the README does not name labels.
- **History sync.** Not described in the README. UNVERIFIED: whatsmeow has history-sync handling flags and returns history in its event stream, and mautrix-whatsapp exposes backfill counters for it; I did not read that code.
- **Multi-device.** It is named for multidevice, i.e. it is a linked device like Baileys VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md).
- **Licence.** The LICENSE file is the Mozilla Public License 2.0 text and the repository tag says MPL-2.0 VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/LICENSE, https://github.com/tulir/whatsmeow). MPL-2.0 is file-level copyleft: we may use it in a larger work, but changes to MPL-licensed files must be published. That is acceptable for a sidecar we do not modify, and awkward if we patch it VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/LICENSE).
- **Ban exposure.** No ban rate is published. UNVERIFIED: the mautrix deployment model (personal accounts, one bridge for many users) is widely deployed, which suggests the protocol handling is stable, but a stable protocol does not make unsolicited messaging safe.

### 3. whatsapp-web.js (wwebjs / pedroslopez)

- **What it is.** A Node.js library that drives WhatsApp Web inside a managed browser: it uses Puppeteer to reach the web client's internal functions "to reduce the risk of being blocked" VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md).
- **Stack.** It depends on `puppeteer` 24.38.0 in its dependency list, plus `fluent-ffmpeg`, `mime`, `node-fetch`, `node-webpmux`, with `archiver`, `fs-extra` and `unzipper` optional. It requires Node.js 18 or newer. Version is 1.34.8 VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/package.json).
- **Memory per session.** Every session needs a full Chromium. Baileys' README puts browser saving at roughly half a gigabyte, which is the same cost class VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). UNVERIFIED: a realistic figure is several hundred MB of RSS per WhatsApp session; the whatsapp-web.js README gives no number.
- **Feature table.** Multi Device, send and receive messages, media, stickers, contact cards, location, mentions, mute and block, contact info, profile pictures, status message, reactions, polls, channels and vote in polls are all supported; Communities is marked as coming VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md). Sending video requires Google Chrome, not the bundled Chromium VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md).
- **Event model.** A `Client` object with `qr`, `ready` and `message` events and `client.initialize()`, and `client.on('message', ...)` gives a message object with `msg.reply()` and `msg.body` VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md).
- **Maturity.** Active: v1.34.8 on 12 Nov, then 1.34.7, 1.34.6, 1.34.4 down to 1.33.3, with 62 open issues and 67 open pull requests VERIFIED (https://github.com/wwebjs/whatsapp-web.js/releases). Release notes mention frequent adaptive fixes for WhatsApp web changes such as renamed `id._serialized` to `id.$1`, duplicate ready events on SPA re-injection, and the LID/phone change VERIFIED (https://github.com/wwebjs/whatsapp-web.js/releases).
- **Groups.** Mention groups, mute and group-related features are ticked; `getCommonGroups` appears in release notes as a fixed method VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md, https://github.com/wwebjs/whatsapp-web.js/releases).
- **Labels.** Not listed in the supported feature table VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md). UNVERIFIED: label APIs exist in some forks and in WAHA's WPP engine, not confirmed for whatsapp-web.js itself.
- **History sync.** Not described. The browser client loads chat history naturally when the page renders, but the README exposes no history download API VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md).
- **Licence.** Apache-2.0. The README states it and the package field says `Apache-2.0` VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/package.json).
- **Ban exposure.** The README explicitly says it is "not guaranteed you will not be blocked by using this method" and that WhatsApp does not allow bots or unofficial clients VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md).
- **Problem for us at scale.** One Chromium per agent is a container-shape decision, not a coding detail: hundreds of agents means hundreds of browser processes to schedule, patch and restart. UNVERIFIED: that is my sizing judgement, not a published figure.

### 4. Evolution API (evolution-foundation)

- **What it is.** An open-source REST API server for WhatsApp and multi-channel messaging, built with Node.js 20 or newer, TypeScript 5 or newer and Express, with Prisma over PostgreSQL or MySQL VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md).
- **How it connects.** It supports two WhatsApp providers: "WhatsApp API — Baileys" over WhatsApp Web, and the official WhatsApp Cloud API VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md). That makes it a direct architectural sibling of our own inbox adapter plan.
- **Maturity.** v2.3.8 released 23 Nov is the latest stable, and 2.4.0-rc1 and rc2 already exist, with 171 open issues and 105 open pull requests VERIFIED (https://github.com/evolution-foundation/evolution-api/releases). Its v2.3.8 notes are unusually relevant: it patches Baileys 7.0.0-rc.9 to acknowledge the top-level status stanzas WhatsApp started sending, because instances otherwise stayed connected but stopped receiving messages, or received them hours late, and the connection dropped with a status ack roughly every 50 minutes VERIFIED (https://github.com/evolution-foundation/evolution-api/releases). That is the same 7.0.0-rc line we ship; we should check whether rc14 already fixed it in our vendored copy.
- **Integration surface.** Typebot, Chatwoot, RabbitMQ, Apache Kafka, Amazon SQS, Socket.io, S3/MinIO, OpenAI, Dify, Flowise and n8n are named integrations; API-key auth via the `apikey` header; per-instance tokens; webhook signature validation VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md).
- **Sessions.** Evolution calls each WhatsApp account an "instance"; an instance is the pairing unit, and releases mention `/instance/logout/{instance}` and instance events VERIFIED (https://github.com/evolution-foundation/evolution-api/releases).
- **Groups, labels, history.** Not enumerated in the README I read. Its release history mentions history sync race conditions being fixed and a `messages.set` event being enriched with `isLatest` and `progress`, which is a history-sync completion signal VERIFIED (https://github.com/evolution-foundation/evolution-api/releases). UNVERIFIED: label support depth and group event coverage; these live in docs.evolutionfoundation.com.br, which I did not fetch.
- **Licence conditions.** Apache-2.0 "with additional brand-protection conditions (LOGO/copyright preservation and Usage Notification requirement)" plus a Trademarks policy. That extra "Usage Notification requirement" is the part to read before embedding it in a commercial product VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md).
- **Telemetry.** It collects anonymous telemetry (routes used, most accessed routes, API version) by default VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md). For an app handling client conversations, that has to be turned off and disclosed.
- **Ban exposure.** No ban statistics published; it inherits Baileys' exposure because it wraps Baileys for the Web connection VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md).

### 5. WAHA (DEV LIKE APRO)

- **What it is.** A Node.js server that acts as a "glue layer" over several community engines and exposes one REST API and webhook interface, so the engine can be switched with one environment variable VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
- **Engines.** WEBJS and WPP use a real Chromium or Chrome through Puppeteer. NOWEB talks WhatsApp directly over a WebSocket using a Node.js/TypeScript library (a Baileys fork). GOWS talks directly over WebSocket using a Go library (whatsmeow), described as a new-generation engine and the future replacement for NOWEB VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
- **How you select an engine.** The `WHATSAPP_DEFAULT_ENGINE` environment variable takes `WEBJS`, `WPP`, `NOWEB` or `GOWS` VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). Docker images are split by browser: `devlikeapro/waha:latest` has Chromium, `waha:chrome` has Chrome and supports video, `waha:noweb` and `waha:gows` have no browser, and ARM variants exist VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
- **Portability warning.** WAHA itself says API responses and webhook payloads may differ significantly between engines and to test before switching VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). So "switch engine with one variable" is true for the server, not for our parser.
- **Sessions.** A session is one WhatsApp account. Lifecycle statuses include `STOPPED`, `STARTING`, `SCAN_QR_CODE`, `PASSKEY_REQUIRED`, `PASSKEY_CONFIRMATION_REQUIRED`, `WORKING` and `FAILED`, and the `session.status` event is re-issued every time the QR changes VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
- **Rate-limit signals.** WAHA exposes two server-side WhatsApp limits in `me` and in `session.status` data. Reachout timelock: sending to new contacts fails with server error 463 until `timeEnforcementEnds`; the session stays `WORKING`. Message capping: sending to new contacts fails with server error 475 once `cappingStatus` is `CAPPED`; `GET /api/sessions/{session}/capping` returns `cappingStatus`, `totalQuota`, `usedQuota`, `cycleStart`, `cycleEnd`. A zero-to-a-thousand scale is shown in the example payload (`totalQuota` 1000, `usedQuota` 640) VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/). These two error codes (463 and 475) are the most useful concrete fact in this comparison, because any Baileys deployment sees them.
- **Groups.** The engine feature matrix lists group APIs such as `GET /api/{session}/groups/{id}/participants`, `POST /api/{session}/groups/{id}/participants/add`, join-request approval and admin promote/demote, and events `group.v2.join`, `group.v2.leave`, `group.v2.participants`, `group.v2.participants.join-request`, `group.v2.update`, all ticked for all four engines VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
- **Labels.** Labels API is ticked for all four engines (`GET /api/{session}/labels`, create, update, delete, chats by label, set labels on chat), but the `label.upsert` and `label.deleted` events are only ticked for WEBJS and WPP, while `label.chat.added` and `label.chat.deleted` are ticked for WEBJS, NOWEB and GOWS VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
- **Licence and price.** Apache-2.0 per r05, and since version 2026.6.1 every former Plus feature (unlimited sessions, multimedia, all storages, built-in security) is in the free `devlikeapro/waha` image, with a single optional paid support tier VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/).
- **Ban exposure.** WAHA ships a page on avoiding blocking, which by itself shows bans are a real operational topic VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). No figures.

### 6. mautrix-whatsapp (tulir), the bridge reference

- **What it is.** A Matrix-WhatsApp puppeting bridge built on whatsmeow; it is a server that relays one user's WhatsApp into Matrix rooms VERIFIED (https://github.com/mautrix/whatsapp).
- **Why it matters here.** It is the long-running production deployment of whatsmeow. 2,286 commits, 1.9k stars, 300 forks, 58 open issues VERIFIED (https://github.com/mautrix/whatsapp). Its licence is AGPL-3.0, which is far stricter than MPL-2.0, so we must not copy code from it into a closed product without legal review VERIFIED (https://github.com/mautrix/whatsapp).
- **Not an option for us directly.** It speaks Matrix, not REST or TypeScript, so we would have to run Matrix plus the bridge to use it. That is two extra servers for a feature Baileys already gives us VERIFIED (https://github.com/mautrix/whatsapp).

### Memory per session, honestly stated

No source in this comparison publishes megabytes per session. What is verifiable is relative: browser engines (WEBJS, WPP, whatsapp-web.js) start a Chromium or Chrome per session, while WebSocket engines (Baileys, whatsmeow, NOWEB, GOWS) do not, so the latter use less CPU and memory and fit more sessions per server VERIFIED (https://waha.devlike.pro/docs/how-to/engines/, https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). UNVERIFIED estimate for planning: 50–150 MB RSS per Baileys or whatsmeow session when we persist history to Postgres instead of the in-memory store, versus 300–800 MB per Chromium session once WhatsApp Web is fully loaded. Hundreds of agents therefore fit on a few Node pods with Baileys but would need one browser per agent, i.e. a container-level fan-out, with whatsapp-web.js. These numbers must be measured: the plan in r19-style spikes should log `process.memoryUsage().rss` per socket.

### Groups: the launch reason

Every engine here reaches groups, but not to the same depth. Baileys documents `@g.us` JIDs and exposes group metadata and group events VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md, vendor/baileys/lib/Socket/groups.d.ts). whatsmeow lists "managing groups and receiving group change events" VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md). WAHA exposes the richest documented REST for group administration, including join requests and participant-add approval VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). whatsapp-web.js supports groups but not Communities yet VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md). Dubai real-estate agents run nearly all their deal flow in "off-plan" and "investor" groups, so Communities lag is a real gap for whatsapp-web.js VERIFIED (context/BUILD-PLAN-v3.md).

### Labels

Agents use WhatsApp's chat labels to mark leads. Baileys has typed `labels.edit` and `labels.association` events and a `Label` type VERIFIED (vendor/baileys/lib/Types/Events.d.ts, vendor/baileys/lib/Types/Label.d.ts). WAHA exposes the labels REST API on all engines but only fires `label.upsert` and `label.deleted` on WEBJS and WPP VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). whatsapp-web.js does not list labels VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md). Labels stored in app state may arrive via history sync or app-state resync rather than at all, so our label mirror must be a cache the agent's phone can overwrite UNVERIFIED (my inference).

### History sync

Baileys: `messaging.history-set` plus a `messaging-history.set` event, and the README warns that first connection delivers history in bulk and that an in-memory store is wasteful VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). Evolution v2.3.7 adds `isLatest` and `progress` to a `messages.set` event so consumers know when sync is complete, which is exactly the signal we need to gate "inbox ready" VERIFIED (https://github.com/evolution-foundation/evolution-api/releases). WAHA hands history control to the engine, e.g. `WAHA_GOWS_DEVICE_HISTORY_SYNC_*` flags, and NOWEB needs `config.noweb.store.enabled` for chat and message endpoints to return data VERIFIED (research/r05-waha.md). Only the last two statements are about a wrapper; the underlying Baileys sync is what we already have.

### Ban reports

None of the pages in this job publishes a ban rate. Baileys, whatsapp-web.js and WAHA all publish disclaimers that blocking is possible or that WhatsApp forbids unofficial clients VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md, https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md, https://waha.devlike.pro/docs/how-to/engines/). What we do know concretely is that WhatsApp enforces server-side limits regardless of library: reachout timelock (463) and message capping (475) VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/). UNVERIFIED: my read of the ecosystem, based on issue volume and release notes, is that bans in practice track a number's outbound behaviour more than which library is used; whatsapp-web.js's README claim of lower blocking risk for a real browser is marketing-tinged, since WAHA (the same browser engine family) still sells an "avoid blocking" guide.

### Community size

Baileys 11.8k stars and 3.5k forks, whatsmeow 8.0k stars and 1.3k forks, whatsapp-web.js active but star count not captured in this job's page, mautrix-whatsapp 1.9k stars, Evolution API 171 open issues, WAHA's numbers come from r05 VERIFIED (https://github.com/WhiskeySockets/Baileys, https://github.com/tulir/whatsmeow, https://github.com/mautrix/whatsapp, https://github.com/evolution-foundation/evolution-api/releases). Issue and PR counts are a better health signal than stars: Baileys 297 open issues, whatsmeow 33, whatsapp-web.js 62, Evolution 171, mautrix 58 VERIFIED (same pages). whatsmeow's low issue count with 8k stars is the strongest maintenance signal in the table VERIFIED (https://github.com/tulir/whatsmeow).

### Decision

Use Baileys 7.0.0-rc14 in-process in the TypeScript backend. It is MIT, ESM-only, needs no sidecar, reaches groups and labels with typed events, and is the only option that shares types with our code. It is versioned as a release candidate, so pin the exact version and keep a migration note. Fall back to WAHA with `WHATSAPP_DEFAULT_ENGINE=GOWS` (whatsmeow inside, Apache-2.0 server we can fork) if Baileys suffers a protocol break or a ban wave, because it keeps a REST boundary behind our inbox adapter and does not force a browser fleet. Do not use whatsapp-web.js for launch (hundreds of Chromium instances), and do not embed Evolution API (extra licence conditions and telemetry) when a thin Rust/Go sidecar or WAHA gives us the same second engine.

## Limitations

1. **No published memory numbers anywhere in this job.** Every per-session memory figure except the relative "browser is worse" claim is my estimate and marked UNVERIFIED VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
2. **Ban rates are unknowable from these pages.** None of the six projects publishes statistics; all disclaim risk VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
3. **Baileys is still a release candidate.** We vendored 7.0.0-rc14 with its breaking-change notice; an 8.x rewrite is already talked about in the wiki, so our auth and store layers must be swappable VERIFIED (vendor/baileys/package.json, https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
4. **Two new native and licence surfaces.** Baileys now depends on `whatsapp-rust-bridge` 0.5.4, a prebuilt binary, and whatsmeow adds MPL-2.0 file-level copyleft if we adopt it VERIFIED (vendor/baileys/package.json, https://raw.githubusercontent.com/tulir/whatsmeow/main/LICENSE).
5. **The 7.0.0-rc.9 status-stanza bug is documented in Evolution's release notes.** If the same stanza handling is still weak in rc14, our sockets could stay connected but stop receiving messages VERIFIED (https://github.com/evolution-foundation/evolution-api/releases).
6. **WAHA's "one env var to switch engine" is not free.** Payloads differ per engine, so our parser must be tested per engine VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
7. **Label event coverage is partial everywhere I checked (except Baileys/WAHA WEBJS/WPP).** WAHA's NOWEB and GOWS engines fire `label.chat.*` but not `label.upsert` or `label.deleted` VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
8. **whatsapp-web.js Communities is not shipped and video needs real Chrome** (not Chromium) VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md).
9. **Evolution API has extra licence conditions (logo preservation and a usage notification requirement) and anonymous telemetry on by default** VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md).
10. **mautrix-whatsapp is AGPL-3.0**, so it must not leak into our product code VERIFIED (https://github.com/mautrix/whatsapp).
11. **None of this changes WhatsApp's own terms.** WhatsApp forbids unofficial clients, and the server-side reachout timelock (463) and message capping (475) apply to every engine VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
12. **Star counts and release dates are snapshots from late Nov 2026** and drift quickly VERIFIED (https://github.com/WhiskeySockets/Baileys/releases).

## Recommendations for Mr. Agent

1. **Standardise on Baileys in-process, pinned to exactly 7.0.0-rc14.** Add a `waEngine` column on the agent row now, with the value `baileys`, so the inbox adapter can return a whatsmeow-backed connector later without a data migration VERIFIED (vendor/baileys/package.json).

2. **Put a real engine seam between our code and Baileys.** Define an interface with the operations we need (connect, sendText, sendMedia, getGroupMetadata, setLabel, onMessage, onHistoryBatch, onConnectionUpdate, getRateLimitState) and implement it once over Baileys `makeWASocket`. Everything above it (drafting, approvals, notifications) then survives an engine swap VERIFIED (vendor/baileys/lib/Socket/index.d.ts, vendor/baileys/lib/Types/Events.d.ts).

3. **Map the two WhatsApp server limits into product behaviour immediately.** Treat server errors 463 and 475 as first-class states: pause outbound to new chats, show "WhatsApp is limiting this number" in the agent app, and resume at the publisher's end time. Baileys exposes the same signals as `reachoutTimeLock` and `message-capping.update` VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/, vendor/baileys/lib/Types/State.d.ts).

4. **Never let an agent's approval flow become cold outreach.** Because capping only counts 1:1 messages to contacts without an established chat, keep AI drafts aimed at chats that already exist, and route "first contact" through the official Cloud API once it is live VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).

5. **Build the WAHA GOWS sidecar as a staging fallback now, not after an incident.** Run `devlikeapro/waha:gows` (no Chromium) with `WHATSAPP_DEFAULT_ENGINE=GOWS`, PostgreSQL session storage and S3 media pointed at our bucket, pair two spare UAE numbers, and check that our parser handles its payload differences VERIFIED (https://waha.devlike.pro/docs/how-to/engines/, research/r05-waha.md).

6. **Do not adopt Evolution API for launch.** Its Apache-2.0 plus brand and usage-notification conditions and its default telemetry add legal and privacy work for a server that, in our case, would duplicate our own API VERIFIED (https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md).

7. **Do not adopt whatsapp-web.js at all.** One Chromium per session is the wrong shape for hundreds of agents and Communities is not shipped VERIFIED (https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md).

8. **Keep whatsmeow as the deep fallback and measure it.** If a second engine is needed beyond WAHA, a small Go sidecar using whatsmeow behind the same engine interface is cheaper than a browser fleet and is the engine the mautrix bridge proves at scale; budget for MPL-2.0 file notices if we patch it VERIFIED (https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md, https://github.com/mautrix/whatsapp).

9. **Measure memory before we size AWS.** Log RSS per socket over 24 hours for 20 agents with the in-memory store disabled and our own Postgres store on, then extrapolate; do not use my UNVERIFIED estimates for capacity planning VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).

10. **Watch the upstream rc.9 status-stanza fix.** Compare the Evolution patch description with our vendored rc14 code and, if missing, add a regression test that a socket keeps receiving after the roughly 50-minute status ack cycle VERIFIED (https://github.com/evolution-foundation/evolution-api/releases).

11. **Track upstream release cadence for Baileys, whatsapp-web.js and Evolution** with simple version checks (e.g. a scheduled job reading the npm registry for `baileys`, `whatsapp-web.js`, and GitHub releases for Evolution), since all three are reverse-engineering-sensitive and patch fast VERIFIED (https://github.com/wwebjs/whatsapp-web.js/releases, https://github.com/evolution-foundation/evolution-api/releases).

12. **For QR pairing, prefer pairing codes over QR wherever the UI allows**, because the QR has to be re-fetched every time `session.status` reports a new one, and phones are the device agents use most VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).

## Sources

https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/LICENSE
https://github.com/WhiskeySockets/Baileys
https://github.com/WhiskeySockets/Baileys/releases
https://raw.githubusercontent.com/tulir/whatsmeow/main/README.md
https://raw.githubusercontent.com/tulir/whatsmeow/main/LICENSE
https://github.com/tulir/whatsmeow
https://github.com/tulir/whatsmeow/releases
https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/README.md
https://raw.githubusercontent.com/pedroslopez/whatsapp-web.js/main/package.json
https://github.com/wwebjs/whatsapp-web.js/releases
https://raw.githubusercontent.com/evolution-foundation/evolution-api/main/README.md
https://github.com/evolution-foundation/evolution-api/releases
https://waha.devlike.pro/docs/how-to/engines/
https://waha.devlike.pro/docs/how-to/sessions/
https://waha.devlike.pro/docs/how-to/waha-plus/
https://github.com/mautrix/whatsapp
vendor/baileys/package.json
vendor/baileys/lib/Types/Events.d.ts
vendor/baileys/lib/Types/Label.d.ts
vendor/baileys/lib/Types/State.d.ts
vendor/baileys/lib/Types/Socket.d.ts
vendor/baileys/lib/Socket/index.d.ts
vendor/baileys/lib/Socket/groups.d.ts
research/r05-waha.md
context/BUILD-PLAN-v3.md
