# r05 - WAHA (WhatsApp HTTP API by devlikeapro) as an alternative or wrapper for our WhatsApp Web connector

Scope: Mr. Agent launches on a WhatsApp Web linked-device (Baileys) connection. This note asks whether WAHA could replace that connector or sit in front of it, and what we gain and lose.

## Summary

WAHA (WhatsApp HTTP API) is an open-source server, run in Docker, that turns a WhatsApp Web linked device into a plain REST API plus webhooks. It is a "glue layer" written in Node.js that wraps one of several community WhatsApp libraries, called engines: WEBJS and WPP (real Chromium browser), NOWEB (Baileys-style WebSocket client) and GOWS (Golang WebSocket client) VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
We would not write WhatsApp code. We would call HTTP endpoints such as `POST /api/sessions`, `POST /api/sendText` and `GET /api/{session}/groups`, and receive events such as `message`, `session.status`, `group.v2.*` and `label.*` on our own webhook URL VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
Groups are supported by all four engines, including group create, list, participants, invite links and join requests VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). That matters because groups are exactly why we chose WhatsApp Web over the Cloud API.
Labels are supported through `GET/POST /api/{session}/labels` and `PUT /api/{session}/labels/chats/{chatId}` on all engines, but the label webhooks (`label.upsert`, `label.deleted`) only fire on WPP and GOWS VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
Licence and price changed for good: WAHA is Apache-2.0 and, since version 2026.6.1, every former "Plus" feature (unlimited sessions, media, all storages, built-in security) is free in the single `devlikeapro/waha` image VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/).
The biggest catch is architectural: moving to WAHA means our typed in-process Baileys code is replaced by HTTP calls and JSON webhooks over the network, and WAHA's own docs warn that responses and webhook payloads can differ a lot between engines VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
Recommendation in one line: keep Baileys as our default launch connector, and treat WAHA as a fallback / escape hatch behind our "inbox adapter", mainly for its NOWEB engine with the prebuilt anti-ban helpers we would otherwise rebuild.

## Findings

### 1. What WAHA is

WAHA stands for WhatsApp HTTP API. It is installed on our own server and runs in under five minutes through Docker VERIFIED (https://waha.devlike.pro/docs/overview/introduction/).
It is a Node.js application that acts as a unified layer on top of several open-source WhatsApp libraries VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
The GitHub repository describes it as a REST API "that you can configure in a click", with multiple engines VERIFIED (https://github.com/devlikeapro/waha).
The repo has about 7.9k stars, 1.9k forks, 475 open issues and 23 open pull requests at the time of reading VERIFIED (https://github.com/devlikeapro/waha).
The project is not affiliated with WhatsApp, and its own disclaimer says using it does not guarantee you will not be blocked; WhatsApp does not allow bots or unofficial clients VERIFIED (https://waha.devlike.pro/docs/overview/introduction/).
For critical integrations the same disclaimer recommends official methods (Twilio or the official API) instead VERIFIED (https://waha.devlike.pro/docs/overview/introduction/).
The project ships a Swagger (OpenAPI) UI at `http://localhost:3000/`, a dashboard with a live Event Monitor, and an OpenAPI JSON file VERIFIED (https://github.com/devlikeapro/waha).

### 2. Engines and how they differ

The engine is selected globally with the environment variable `WHATSAPP_DEFAULT_ENGINE`, whose default is `WEBJS` VERIFIED (https://waha.devlike.pro/docs/how-to/config/).

- **WEBJS** - browser engine. It runs a real instance of WhatsApp Web in a headless Chromium through Puppeteer, with the stated aim of avoiding blocks VERIFIED (https://waha.devlike.pro/docs/engines/webjs/). Under the hood it uses devlikeapro's fork of whatsapp-web.js VERIFIED (https://waha.devlike.pro/docs/engines/webjs/). Puppeteer arguments can be added with `WAHA_WEBJS_PUPPETER_ARGS` (sic) VERIFIED (https://waha.devlike.pro/docs/engines/webjs/). It is the only engine that can return a `GET /api/screenshot` of the browser VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
- **WPP** - a second browser engine, also Puppeteer plus WhatsApp Web, with the same anti-block rationale VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
- **NOWEB** - no browser; it talks to WhatsApp directly over a WebSocket using a Node.js/TypeScript library VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). Its docs page links to `github.com/devlikeapro/Baileys`, so it is a Baileys fork, i.e. the same protocol family we already ship VERIFIED (https://waha.devlike.pro/docs/engines/noweb/). Not running Chromium "saves you CPU and Memory, so you can run more instances on a single server" VERIFIED (https://waha.devlike.pro/docs/engines/noweb/).
- **GOWS** - no browser; Go library over WebSocket, described as the new-generation engine and the future replacement for NOWEB VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). Because it has no Chromium, it also saves CPU and memory VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
- **VENOM** - a fifth engine listed in the site navigation but not documented in the engines overview text we read; treat it as legacy VERIFIED (https://waha.devlike.pro/docs/overview/introduction/ for the listing), UNVERIFIED for status and support.

Reliability and ban risk by engine, as far as the docs state it:

- Browser engines exist explicitly "to avoid getting blocked" VERIFIED (https://waha.devlike.pro/docs/engines/webjs/). This is a claim by the project, not a measured result. UNVERIFIED that WEBJS is in practice less likely to be banned than NOWEB/GOWS.
- NOWEB and GOWS pipe the same WhatsApp Web protocol. WAHA documents the same WhatsApp enforcement mechanisms (reachout timelock error 463, message capping error 475) as supported on GOWS, NOWEB and WEBJS alike VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/). So the platform's abuse detection is per account, not per engine. UNVERIFIED inference: switching engines does not change the account's trust score.
- NOWEB ships a built-in WhatsApp Web version that can be overridden with `WAHA_NOWEB_WA_VERSION`, `auto-web` or `auto-baileys`, and `WAHA_NOWEB_WA_VERSION_FORCE` VERIFIED (https://waha.devlike.pro/docs/engines/noweb/). A stale client version gets rejected by WhatsApp with code 405, listed as the `ClientOutdated` failure reason VERIFIED (https://waha.devlike.pro/docs/engines/gows/). This is the same class of breakage every unofficial connector has. UNVERIFIED that WAHA fixes it faster than we would fix Baileys.
- GOWS lets us cap history sync depth with `WAHA_GOWS_DEVICE_HISTORY_SYNC_FULL_SYNC_DAYS_LIMIT`, `WAHA_GOWS_DEVICE_HISTORY_SYNC_RECENT_SYNC_DAYS_LIMIT`, `WAHA_GOWS_DEVICE_HISTORY_SYNC_INITIAL_SYNC_MAX_MESSAGES_PER_CHAT`, `WAHA_GOWS_DEVICE_HISTORY_SYNC_FULL_SYNC_SIZE_MB_LIMIT` and `WAHA_GOWS_DEVICE_HISTORY_SYNC_STORAGE_QUOTA_MB`. By default GOWS syncs the full history, which the docs warn can consume proxy bandwidth and bloat the database VERIFIED (https://waha.devlike.pro/docs/engines/gows/). This matters for us because a full history sync of a Dubai agent's phone is a large download.

Memory per session: WAHA states that browser engines (WEBJS, WPP) cost more CPU and memory than WebSocket engines (NOWEB, GOWS) and that skipping Chromium lets you "run more instances on a single server" VERIFIED (https://waha.devlike.pro/docs/engines/noweb/). The docs give no MB-per-session numbers. UNVERIFIED: a Chromium-per-session footprint is typically several hundred MB; a Baileys/NOWEB session is typically tens of MB. Both figures are my estimate from general experience, not from these pages.

### 3. Feature matrix relevant to Mr. Agent

| Feature | WEBJS | WPP | NOWEB | GOWS | Source |
|---|---|---|---|---|---|
| Session CRUD, start, stop, restart, logout | yes | yes | yes | yes | https://waha.devlike.pro/docs/how-to/engines/ VERIFIED |
| Screenshot of the browser | yes | yes | n/a | n/a | same page VERIFIED |
| Groups: create, list, count, join info, join, get, leave | yes | yes | yes | yes | same page VERIFIED |
| Groups: delete group, pin/unpin messages | yes | yes | no | no | same page VERIFIED |
| Group participant add/remove, join requests, promote/demote | yes | yes | yes | yes | same page VERIFIED |
| Group participant tags | no | yes | yes | yes | same page VERIFIED |
| `group.v2.*` webhooks | yes | yes | yes | yes | same page VERIFIED |
| Labels API (list, create, update, delete, chats by label, label by chat, set label) | yes | yes | yes | yes | same page VERIFIED |
| Label webhooks `label.upsert`, `label.deleted` | no | yes | no | yes | same page VERIFIED |
| `label.chat.added`, `label.chat.deleted` webhooks | yes | yes | yes | no | same page VERIFIED |
| Chats: list, overview, picture, unread, read messages, get messages, get message by id | yes | yes | yes (needs store) | yes | same page VERIFIED |
| Archive/unarchive chat | yes | yes | yes (needs store) | no | same page VERIFIED |
| Delete chat, delete all messages | yes | yes | no | no | same page VERIFIED |
| Contacts: all, get, update, check-exists, profile picture | yes | yes | yes (needs store); update contact no | yes | same page VERIFIED |
| LIDs (WhatsApp's hidden user IDs): lookup both ways | yes | yes | yes (needs store) | yes | same page VERIFIED |
| Send text, image, file, voice, video, sticker | yes | yes | yes | yes | same page VERIFIED |
| `sendSeen`, edit message, delete message | yes | yes | yes | yes | same page VERIFIED |
| Send list message | yes | yes | no | no | same page VERIFIED |
| Forward message | no | #588 (feature request) | yes | yes | same page VERIFIED |
| Presence: send, get, subscribe, list (`GET /api/{session}/presence` only 3 of 4 engines) | yes | yes | yes | yes | same page VERIFIED |
| Channels: search, get, list, preview messages, get messages, send text/image/video | yes | yes | yes | yes | same page VERIFIED |
| Channels: create, delete, follow, mute | only 2 of the engines, not named in the table text | same | same | same | same page, table marks 2 ticks VERIFIED |
| `message`, `message.any`, `message.reaction`, `message.ack`, `message.edited`, `message.revoked` webhooks | yes | yes | yes | yes | same page VERIFIED |
| Polls: send poll on all; `sendPollVote` only WEBJS and WPP | yes | yes | no vote | no vote | same page VERIFIED |
| Calls: reject call endpoint and `call.received` on all | yes | yes | yes | yes | same page VERIFIED |

History: WAHA does not expose a "history download" endpoint. History arrives as part of the sync when a session is paired, and NOWEB must have `config.noweb.store.enabled` turned on before chat and message endpoints return data VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). So history depth is controlled by the engine's device flags (see GOWS variables above), not by an API call VERIFIED (https://waha.devlike.pro/docs/engines/gows/).

Media: media is downloaded for webhooks by default (`WAHA_EVENTS_DOWNLOAD_MEDIA=true`) and can be filtered by mimetype with `WAHA_EVENTS_DOWNLOAD_MEDIA_MIMETYPES`; when download is off, `media.url` is null but `hasMedia`, `mimetype` and `filename` are still present VERIFIED (https://waha.devlike.pro/docs/how-to/config/).

### 4. Multi-session support

A session in WAHA equals one WhatsApp account (phone number) connected to the server VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
Several sessions (accounts) can run inside a single Docker container, by creating sessions with different `name` values VERIFIED (https://github.com/devlikeapro/waha).
The docs recommend running multiple sessions in one container specifically to save the server's CPU and memory VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
Session names work like IDs; WAHA generates one if the `name` is omitted VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
There is no documented hard cap on sessions per server in the pages we read. The old Core limit is gone: unlimited sessions are now part of the free Core since 2026.6.1 VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/). UNVERIFIED: practical limits depend on RAM; my estimate is a few dozen NOWEB/GOWS sessions or a handful of WEBJS sessions per 8 GB server.
Sessions can be created with `"start": false` and started later with `POST /api/sessions/{session}/start` VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
Autostart: WAHA remembers which sessions ran on which worker and restarts them when the worker restarts; this can be turned off with `WAHA_WORKER_RESTART_SESSIONS=False` VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
Running several WAHA workers against the same database requires a unique `WAHA_WORKER_ID` per worker VERIFIED (https://waha.devlike.pro/docs/how-to/storages/).

### 5. Core vs Plus and price

WAHA is free. After version 2026.6.1 there is one product, called WAHA Core, and one public Docker image `devlikeapro/waha`; all former Plus features (unlimited sessions, multimedia messages, all storages, built-in security and more) are included VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/).
Before 2026.6.1 there were two builds: Core, described as meeting about 80 percent of users' needs, and Plus, obtained through donations, with a separate `devlikeapro/waha-plus` image behind a Docker login VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/).
The requested URL `https://waha.devlike.pro/docs/overview/plus-version/` returned HTTP 404 when fetched; the current live page is `https://waha.devlike.pro/docs/how-to/waha-plus/`, which is what this note cites VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/). The exact former price of Plus is UNVERIFIED because the site no longer publishes one.
Today the only paid item is an optional Community support tier at 5 US dollars per month on Patreon, Boosty or crypto, which the docs say gives nothing extra VERIFIED (https://waha.devlike.pro/docs/overview/introduction/).

### 6. Licence terms

The repository states Apache-2.0, and the `LICENSE` file in the `core` branch is the Apache License 2.0 text VERIFIED (https://github.com/devlikeapro/waha) VERIFIED (https://raw.githubusercontent.com/devlikeapro/waha/core/LICENSE).
Apache-2.0 permits commercial use, modification and redistribution, requires keeping copyright and licence notices, and includes a patent grant VERIFIED (https://raw.githubusercontent.com/devlikeapro/waha/core/LICENSE).
This is a big practical difference from Baileys, which we vendor locally. UNVERIFIED: Baileys' own licence file was not checked in this job; the project rules describe the vendored copy under `vendor/baileys/` without stating a licence.
Licence covers code only. Running an unofficial WhatsApp client still breaks WhatsApp's terms regardless of the software licence. UNVERIFIED for WAHA specifically, but the project's own disclaimer says WhatsApp does not allow bots or unofficial clients VERIFIED (https://waha.devlike.pro/docs/overview/introduction/).

### 7. Storage of sessions and media

There are two storage types: session storage (auth data, config, whatever keeps the session connected) and media storage VERIFIED (https://waha.devlike.pro/docs/how-to/storages/).
Session storage options: local SQLite in `/app/.sessions/{namespace}/waha.sqlite3`, PostgreSQL, or MongoDB. The engine features table shows Local and PostgreSQL session storage supported on WEBJS, NOWEB and GOWS, and MongoDB marked as deprecated, with no new features to be added VERIFIED (https://waha.devlike.pro/docs/how-to/storages/) VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
Media storage options: local disk (default `/tmp/whatsapp-files`), PostgreSQL, or any S3-compatible store (AWS S3, MinIO, DigitalOcean Spaces). S3 media is marked supported on WEBJS, NOWEB and GOWS VERIFIED (https://waha.devlike.pro/docs/how-to/storages/) VERIFIED (https://waha.devlike.pro/docs/how-to/config/).
With PostgreSQL or MongoDB, WAHA creates a main database `waha_{namespace}` plus one database per session named `waha_{session_namespace}_{session}`; the database user therefore needs create and drop rights VERIFIED (https://waha.devlike.pro/docs/how-to/storages/).
S3 objects carry metadata keys `x-amz-meta-waha-session`, `x-amz-meta-waha-chat-id`, `x-amz-meta-waha-message-id`, `x-amz-meta-waha-created-at` and `x-amz-meta-waha-media-filename` (percent-encoded) VERIFIED (https://waha.devlike.pro/docs/how-to/storages/).
S3 settings are `WAHA_MEDIA_STORAGE=S3`, `WAHA_S3_REGION`, `WAHA_S3_BUCKET`, `WAHA_S3_ACCESS_KEY_ID`, `WAHA_S3_SECRET_ACCESS_KEY`, `WAHA_S3_ENDPOINT`, `WAHA_S3_FORCE_PATH_STYLE` and `WAHA_S3_PROXY_FILES` VERIFIED (https://waha.devlike.pro/docs/how-to/config/).
Sessions and engines are isolated by namespaces `WAHA_NAMESPACE` and `WAHA_SESSION_NAMESPACE`, which default to the engine name; the docs advise leaving `WAHA_SESSION_NAMESPACE` unset because changing it breaks existing session data VERIFIED (https://waha.devlike.pro/docs/how-to/storages/).
This maps neatly onto our stack: S3 for media is the same decision we already made, and PostgreSQL 17 is a supported session store VERIFIED (https://waha.devlike.pro/docs/how-to/storages/) with `context/docker-compose.yml` VERIFIED (context/docker-compose.yml). PostgreSQL 17 appears in WAHA's own multi-worker example VERIFIED (https://waha.devlike.pro/docs/how-to/storages/). Note PostgreSQL 17 plus pgvector as our main DB: WAHA creates and drops extra databases, which conflicts with a locked-down single-database setup UNVERIFIED.

### 8. Webhooks and events

Events arrive either as webhooks or over websockets, and can be watched live in the dashboard Event Monitor VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
Webhooks can be set per session at `POST /api/sessions` in `config.webhooks[]` with `url` and `events`, or globally with `WHATSAPP_HOOK_URL` and `WHATSAPP_HOOK_EVENTS` VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
`WHATSAPP_HOOK_EVENTS=*` subscribes to everything; the docs advise against it in production because it generates many requests VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
Retry policy options are `constant`, `linear` and `exponential` (exponential adds 20 percent jitter), configured as `retries.policy`, `retries.delaySeconds` and `retries.attempts` (example: constant, 2 seconds, 15 attempts) VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
Every webhook carries `X-Webhook-Request-Id` and `X-Webhook-Timestamp`; with HMAC turned on it also carries `X-Webhook-Hmac` and `X-Webhook-Hmac-Algorithm` (sha512) VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
Event names we care about: `session.status`, `message`, `message.any`, `message.ack`, `message.ack.group`, `message.edited`, `message.revoked`, `message.reaction`, `chat.archive`, `group.v2.join`, `group.v2.leave`, `group.v2.participants`, `group.v2.update`, `presence.update`, `label.upsert`, `label.deleted`, `label.chat.added`, `label.chat.deleted`, `poll.vote`, `call.received`, `engine.event` VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
`group.join`, `group.leave` and `state.change` are deprecated event names VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
Session statuses are `STOPPED`, `STARTING`, `SCAN_QR_CODE`, `PASSKEY_REQUIRED`, `PASSKEY_CONFIRMATION_REQUIRED`, `WORKING` and `FAILED` VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
`SCAN_QR_CODE` is re-sent every time the QR changes, so the client must re-fetch the QR VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
Pairing is also possible by phone number with `POST /api/{session}/auth/request-code` (pairing code) instead of scanning a QR VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
Webhook payloads include a `metadata` field and an `engine`/`environment` block, so one handler can tell which engine sent the event VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
API security: `X-Api-Key` header (or `x-api-key` query parameter), API keys with admin or per-session scope and actions `read`, `send`, `control`, `setting`, `app`, `delete`, managed with `POST /api/keys` VERIFIED (https://waha.devlike.pro/docs/how-to/security/).
The docs explicitly say not to expose the API on public networks VERIFIED (https://waha.devlike.pro/docs/how-to/security/).

### 9. Proxy support

Two levels exist. Global: `WHATSAPP_PROXY_SERVER` (host:port, no scheme), `WHATSAPP_PROXY_SERVER_USERNAME`, `WHATSAPP_PROXY_SERVER_PASSWORD`, plus `WHATSAPP_PROXY_SERVER_LIST` for a comma-separated round-robin list and `WHATSAPP_PROXY_SERVER_INDEX_PREFIX` to map session names to proxies VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).
Per session: `config.proxy.server`, `config.proxy.username` and `config.proxy.password` in `POST /api/sessions` VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).
The proxy page is framed around QR-scan symptoms: long loading, login failures, instant logout, immediate `FAILED` state VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).
Alternative to a proxy: run WAHA on a local network near the phone and expose it through a tunnel such as ngrok VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).
The page ends with a blunt admission about network detection from Meta's side VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).

### 10. Their advice on avoiding blocks

The blocking guide's first rule is to never start a conversation; the bot should only reply to messages it receives, and a `wa.me` link lets a client start the chat first VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/).
Recommended message flow: send seen, start typing, wait a random interval based on message length, stop typing, then send the text, using `POST /api/sendSeen`, `POST /api/startTyping` and `POST /api/stopTyping` VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/).
Other advice: randomise phrasing and timing, wait 30 to 60 seconds between the first and second message, keep a profile picture, avoid non-HTTPS links, cap volume (for example 4 messages per hour per contact that replied, then pause an hour), and send one short opening message VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/).
The guide says 5 to 10 spam reports are enough to get an account banned VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/).
Several of these tips are attributed to a third-party "WhatsApp Bots Catcher" methodology, not to WhatsApp documentation UNVERIFIED (checked): the page text is presented as advice, not measurement.
WAHA surfaces WhatsApp's newer enforcement directly. Reachout timelock: sending to new contacts fails with "server returned error 463" while the session stays `WORKING`; the real state can be fetched with `GET /api/sessions/{session}/timelock` with fields `enforcementType`, `isActive`, `timeEnforcementEnds` VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
Message capping: new chats fail with "server returned error 475" until the cycle resets; state `cappingStatus` is `NONE`, `FIRST_WARNING`, `SECOND_WARNING` or `CAPPED`, with `totalQuota` (-1 means no cap), `usedQuota`, `cycleStart`, `cycleEnd`, readable at `GET /api/sessions/{session}/capping` or in `me.messageCapping` VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
In both cases the docs say do not restart, logout or re-pair the session; WAHA does not block API calls itself and WhatsApp enforces server-side VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
GOWS additionally decodes account-level failures: `LoggedOut` with reason codes 401, 402, 403, 405, 406, 409, 413, 414, 415 and 418, and `TemporaryBan` with ban reasons 101 (too many messages to strangers), 102 (too many people blocked you), 103 (too many groups with strangers), 104 (same message to too many people) and 106 (broadcast list) and `Expire` in nanoseconds VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
`ClientOutdated` means WhatsApp rejected the client version with HTTP 405 and WAHA needs updating VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
`StreamReplaced` means another client used the same session keys, usually two WAHA instances on one session store VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
The GOWS page also repeats the ban-code list in the GOWS-specific format (`Code`, `Expire`) VERIFIED (https://waha.devlike.pro/docs/engines/gows/).

### 11. Docker deployment

Quickest start: `docker pull devlikeapro/waha` then `docker run -it --rm -p 3000:3000/tcp --name waha devlikeapro/waha`, then open `http://localhost:3000/` for Swagger VERIFIED (https://github.com/devlikeapro/waha).
A compose example uses `restart: unless-stopped`, binds `127.0.0.1:3000:3000` and sets `WAHA_WORKER_ID` and `WAHA_PRINT_QR` VERIFIED (https://waha.devlike.pro/docs/how-to/config/).
Image variants: `devlikeapro/waha` (x86, Chromium), `devlikeapro/waha:chrome` (x86, Chrome, needed to receive video), `devlikeapro/waha:noweb` (x86, no browser), `devlikeapro/waha:gows` (x86, no browser), `devlikeapro/waha:arm`, `devlikeapro/waha:noweb-arm`, and the pattern `devlikeapro/{image}:{browser}[-cpu][-version]` with pinned versions VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
To keep sessions across restarts, mount a volume, for example `-v ./sessions:/app/.sessions` VERIFIED (https://waha.devlike.pro/docs/engines/noweb/).
GOWS sometimes needs the Go DNS resolver, set with `GODEBUG=netdns=go` and Docker DNS servers VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
Default HTTP port is 3000; it can be changed with `WHATSAPP_API_PORT` and the hostname with `WHATSAPP_API_HOSTNAME` VERIFIED (https://waha.devlike.pro/docs/how-to/config/).
Media URLs in webhooks are built from `WAHA_BASE_URL`, and `WAHA_PUBLIC_URL` overrides the public dashboard link VERIFIED (https://waha.devlike.pro/docs/how-to/config/).
Building WAHA from source needs Node 22 or newer, plus Bun 1.3.9, a Rust nightly toolchain, wasm-pack 0.14.0 and `yarn gows:proto` VERIFIED (https://github.com/devlikeapro/waha). For us the prebuilt image is the only sensible route.

### 12. How this compares to Baileys directly in our own Node service

What we already have locally: Baileys 7.0.0-rc14, vendored under `vendor/baileys/`, declaring Node `>=20.0.0` and depending on `whatsapp-rust-bridge` 0.5.4, `libsignal` 6, `ws` 8 and `pino` 9 VERIFIED (vendor/baileys/package.json).
Its socket config exposes `version`, `browser`, `connectTimeoutMs`, `keepAliveIntervalMs`, `defaultQueryTimeoutMs`, `retryRequestDelayMs` and `maxMsgRetryCount` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts).
Its typed event map includes `connection.update`, `creds.update`, `messaging-history.set`, `contacts.upsert`, `messages.upsert`, `message-receipt.update`, `groups.upsert`, `groups.update`, `labels.edit`, `labels.association` and `presence.update` VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
WAHA's NOWEB engine, being a Baileys fork, therefore exposes the same underlying events, but wrapped into JSON webhooks with different names (`message`, `group.v2.*`, `label.*`) VERIFIED (https://waha.devlike.pro/docs/how-to/events/) VERIFIED (https://waha.devlike.pro/docs/engines/noweb/).

Direct-Baileys advantages:
1. In-process. No extra container, no HTTP hop, no webhook retries to debug. We call `sock.sendMessage` and read typed objects from `vendor/baileys/lib/Types/Message.d.ts` VERIFIED (vendor/baileys/package.json).
2. One deployable. Our connector code and the protocol client scale and fail together, which simplifies the reconnect watchdog the build plan asks for VERIFIED (context/BUILD-PLAN-v3.md).
3. No cross-engine payload drift. WAHA itself warns that API responses and webhook payloads "may differ significantly" between engines VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
4. We control the WhatsApp Web version pin ourselves (`version: WAVersion` in the socket config) VERIFIED (vendor/baileys/lib/Types/Socket.d.ts).
5. No licence or vendor-size risk: 7.9k stars and 475 open issues mean the WAHA bus factor is one small maintainer team UNVERIFIED (assessment), whereas we can patch the vendored Baileys copy ourselves VERIFIED (vendor/baileys/).

WAHA advantages:
1. Blocks already written: sessions, QR/pairing, status machine, webhooks with HMAC and retries, dashboard, Swagger, Docker images, proxying per session, PostgreSQL/S3 storage VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/) VERIFIED (https://waha.devlike.pro/docs/how-to/storages/).
2. Engine switching by one env var, so a broken WEBJS day can be met by NOWEB or GOWS without rewriting our client VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
3. It decodes WhatsApp's newer enforcement signals (timelock 463, capping 475, temporary ban codes) into readable fields, which we would otherwise have to reverse-engineer in our own code VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/) VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
4. Built-in anti-ban message flow (seen, typing, stop typing, send) behind simple endpoints VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/).
5. Multi-session by design, which fits a future where each Dubai agent has his own session VERIFIED (https://github.com/devlikeapro/waha).

Architectural fit with our "inbox adapter": WAHA's REST plus webhook shape is closer to the Cloud API's webhook shape than our in-process Baileys socket. UNVERIFIED (design judgement). That could make WAHA a convenient second adapter implementation behind the same interface, at the cost of one more moving service.

## Limitations

1. **Terms of service.** WAHA is still an unofficial WhatsApp Web client. Its own disclaimer says the method is not guaranteed safe and WhatsApp does not allow bots or unofficial clients VERIFIED (https://waha.devlike.pro/docs/overview/introduction/). Moving to WAHA does not reduce our legal exposure; it just adds a middleman.
2. **Ban risk is on the account, not the tool.** The account-level ban codes (101, 102, 103, 104, 106) and temporary bans affect the agent's own phone as well VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
3. **Human-speed helpers are advice, not enforcement.** WAHA's "act human" tips come from a third-party anti-bot methodology, not from WhatsApp VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/). They can reduce risk but cannot prove it.
4. **Engine drift.** Payloads and API responses "may differ significantly" between engines; switching engines requires retesting our integration VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
5. **Label events incomplete.** `label.upsert` and `label.deleted` only on WPP and GOWS; `label.chat.*` events absent on GOWS VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). Our label mirroring would be half-blind on some engines.
6. **History depth is not an API.** History only comes from the sync at pairing time; GOWS by default syncs everything and the docs warn of database bloat and proxy bandwidth use VERIFIED (https://waha.devlike.pro/docs/engines/gows/). Our export-file import path stays necessary VERIFIED (context/BUILD-PLAN-v3.md).
7. **NOWEB needs a store.** Without `config.noweb.store.enabled`, chat, contact, message and LID endpoints return nothing VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). The docs also warn never to open the SQLite store manually while the session runs, as it can lose chat history VERIFIED (https://waha.devlike.pro/docs/engines/noweb/).
8. **Database sprawl.** PostgreSQL mode creates one database per session and needs create/drop rights on the database server VERIFIED (https://waha.devlike.pro/docs/how-to/storages/). Our Postgres 17 has one database, `mr_agent`, today VERIFIED (context/docker-compose.yml). This is a real operational mismatch UNVERIFIED (exact failure mode not tested).
9. **Extra network surface.** `X-Api-Key` protects the API, and the docs say not to expose it publicly VERIFIED (https://waha.devlike.pro/docs/how-to/security/). We would need a private network, an ALB with mutual TLS, or only loopback access. Webhook HMAC is sha512 and optional VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
10. **Webhook delivery is at-least-once, not guaranteed.** Retries exist (`attempts`, `policy`), but a long outage can exceed them, and the docs do not describe a dead-letter queue UNVERIFIED (not documented). We must keep our own reconciliation (fetch message by id).
11. **Memory and CPU.** Browser engines run Chromium per session; the docs say skipping Chromium saves CPU and memory, with no numbers given VERIFIED (https://waha.devlike.pro/docs/engines/noweb/). Cost per agent in AWS me-central-1 is therefore still unknown UNVERIFIED.
12. **Desktop-only media quirks.** The Chrome image is recommended if you need to receive videos VERIFIED (https://waha.devlike.pro/docs/how-to/engines/). That is a hint that Chromium alone struggles with video media.
13. **Version churn.** NOWEB needs a WhatsApp Web version pinned and occasionally refreshed; a stale version fails with code 405 VERIFIED (https://waha.devlike.pro/docs/engines/noweb/) VERIFIED (https://waha.devlike.pro/docs/engines/gows/). Auto-version fetching (`auto-web`) exists since 2026.8.1 only VERIFIED (https://waha.devlike.pro/docs/engines/noweb/).
14. **Pairing-code edge cases.** Custom device names are only applied on the QR flow and pairing code auth is likely to fail when a custom device name is set VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
15. **Passkey pairing is new and rare.** Statuses `PASSKEY_REQUIRED` and `PASSKEY_CONFIRMATION_REQUIRED` exist; most pairings never reach them VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/). Our onboarding UI would need to handle them anyway UNVERIFIED (frequency in UAE).
16. **Proxy does not erase geography.** The proxy page admits nothing can be done about network detection on Meta's side VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). Hosting in AWS me-central-1 helps only if the API egress matches the agent's region UNVERIFIED.
17. **Single-maintainer project.** 475 open issues and 23 open PRs, with dependency on forks (whatsapp-web.js, Baileys, gows) VERIFIED (https://github.com/devlikeapro/waha). A breaking WhatsApp change can stall all engines at once UNVERIFIED (risk).
18. **Licence of components.** WAHA is Apache-2.0 VERIFIED (https://raw.githubusercontent.com/devlikeapro/waha/core/LICENSE), but the engines are separate projects with their own licences, which we did not read in this job UNVERIFIED.
19. **No published SLA or support contract.** Only a free optional support tier at 5 USD per month, with no perks VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/). For a paying Dubai agent base this is a support gap UNVERIFIED (business judgement).
20. **Pricing history.** The old Core/Plus split (2026.6.1 and earlier) may return or change; a future paid tier would force a build-vs-buy re-decision UNVERIFIED.

## Recommendations for Mr. Agent

1. **Keep Baileys 7.0.0-rc14 as the launch connector.** We already vendor it, it is in-process, and we need typed access to the same events WAHA would wrap into webhooks VERIFIED (vendor/baileys/package.json) VERIFIED (vendor/baileys/lib/Types/Events.d.ts).
2. **Define the inbox adapter with a REST-plus-webhook shape, not a socket shape.** Model incoming messages as `{sessionId, chatId, messageId, from, fromMe, body, hasMedia, timestamp}` and outgoing as `sendText(sessionId, chatId, text)`. That way a WAHA adapter is a thin map from `POST /api/sendText` and the `message` webhook, and the same interface fits the Cloud API later VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
3. **Port three WAHA ideas into our Baileys service now**, because they cost little and reduce ban risk: (a) send seen (`POST /api/sendSeen` equivalent) before drafting, (b) send typing on/off with a delay scaled to draft length, (c) random 30 to 60 second gaps between a first and second message to the same person VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/).
4. **Watch for reachout timelock (463) and message capping (475) in our own logs.** Detect those error strings from the Baileys send result, stop outreach to new chats, and surface a status to the agent. Do not restart or re-pair on these errors VERIFIED (https://waha.devlike.pro/docs/how-to/sessions/).
5. **Build a WAHA sidecar as a staging experiment only.** Run the `devlikeapro/waha:gows` or `devlikeapro/waha:noweb` image (no Chromium, lower memory) with `WHATSAPP_DEFAULT_ENGINE` set to `GOWS` or `NOWEB`, PostgreSQL session storage and S3 media pointing at our existing S3, and feed two spare UAE numbers for the 7-day test VERIFIED (https://waha.devlike.pro/docs/how-to/engines/) VERIFIED (https://waha.devlike.pro/docs/how-to/config/) VERIFIED (https://waha.devlike.pro/docs/how-to/storages/) VERIFIED (context/docker-compose.yml).
6. **If that experiment wins, wire WAHA in as a peer adapter, not as the only connector.** Keep Baileys available as a fallback so a WAHA release break or a stalled engine does not strand agents. This matches our plan's "behind the same inbox adapter" principle VERIFIED (context/BUILD-PLAN-v3.md).
7. **Prefer NOWEB or GOWS over WEBJS if we adopt WAHA.** Memory per session is lower and no Chromium vulnerabilities to patch VERIFIED (https://waha.devlike.pro/docs/engines/noweb/). Accept that WPP/GOWS are the only engines that give `label.upsert` and `label.deleted` webhooks, so if labels matter choose GOWS and accept that `label.chat.*` events are missing VERIFIED (https://waha.devlike.pro/docs/how-to/engines/).
8. **Use GOWS history limits if we adopt WAHA for real agents.** Set `WAHA_GOWS_DEVICE_HISTORY_SYNC_FULL_SYNC_DAYS_LIMIT` and `WAHA_GOWS_DEVICE_HISTORY_SYNC_INITIAL_SYNC_MAX_MESSAGES_PER_CHAT` to keep the first sync small, given UAE agents may have years of chat history VERIFIED (https://waha.devlike.pro/docs/engines/gows/).
9. **Security checklist for a WAHA deployment:** run the container on a private subnet only, bind `127.0.0.1:3000` in compose, set `WAHA_API_KEY`, create per-session keys with `actions.send: true` and `actions.control: false` for the app, and mint media-only keys with `POST /api/keys/media` for media downloads, plus HMAC `config.webhooks[].hmac.key` on our receiver VERIFIED (https://waha.devlike.pro/docs/how-to/security/) VERIFIED (https://waha.devlike.pro/docs/how-to/config/) VERIFIED (https://waha.devlike.pro/docs/how-to/events/).
10. **Do not rely on WAHA for group history.** Group history only comes from pairing-time sync; our WhatsApp export import remains the reliable source for older group context VERIFIED (https://waha.devlike.pro/docs/engines/gows/) VERIFIED (context/BUILD-PLAN-v3.md).
11. **Treat WAHA's ban numbers as secondary.** Codes 101 to 106 and the 5-to-10-reports figure are useful signals to log but are not WhatsApp-published policy VERIFIED (https://waha.devlike.pro/docs/engines/gows/) VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/). Keep the UAE-law and WhatsApp-terms work item open regardless of which connector we use VERIFIED (context/BUILD-PLAN-v3.md).
12. **Re-read the Plus page before budgeting.** Everything is free today (2026.6.1 onward) with only an optional 5 USD per month tier VERIFIED (https://waha.devlike.pro/docs/how-to/waha-plus/). Budget on the assumption this may change, since it changed once already.

## Sources

- https://waha.devlike.pro/docs/overview/introduction/
- https://waha.devlike.pro/docs/how-to/engines/
- https://waha.devlike.pro/docs/engines/webjs/
- https://waha.devlike.pro/docs/engines/noweb/
- https://waha.devlike.pro/docs/engines/gows/
- https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/
- https://waha.devlike.pro/docs/how-to/sessions/
- https://waha.devlike.pro/docs/how-to/events/
- https://waha.devlike.pro/docs/how-to/storages/
- https://waha.devlike.pro/docs/how-to/config/
- https://waha.devlike.pro/docs/how-to/proxy/
- https://waha.devlike.pro/docs/how-to/security/
- https://waha.devlike.pro/docs/how-to/waha-plus/
- https://waha.devlike.pro/docs/overview/plus-version/
- https://github.com/devlikeapro/waha
- https://raw.githubusercontent.com/devlikeapro/waha/core/README.md
- https://raw.githubusercontent.com/devlikeapro/waha/core/LICENSE
- vendor/baileys/package.json
- vendor/baileys/lib/Types/Socket.d.ts
- vendor/baileys/lib/Types/Events.d.ts
- context/BUILD-PLAN-v3.md
- context/docker-compose.yml
