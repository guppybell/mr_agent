# r17 — Backend API and live updates between our servers and the agent's web app/phone

Scope: the HTTP API and the real-time channel that carry chats, AI drafts, approvals and WhatsApp delivery receipts between Mr. Agent's Node.js/TypeScript backend (Postgres 17, Redis, S3, AWS me-central-1) and the agent's browser tab or installed phone web app (the PWA from r14). The WhatsApp side is the Baileys linked-device connector.

## Summary

- **Framework: Fastify 5, not NestJS.** Fastify is the faster raw HTTP server and its plugin/encapsulation model gives us per-route isolation, which we will use for the "route needs authentication" split. (VERIFIED https://fastify.dev/docs/latest/ , https://fastify.dev/docs/latest/Reference/Encapsulation/ ) NestJS is a layer on top of Express or Fastify; its own docs say a Nest app on `node:http` serves about 3% fewer requests per second than plain Fastify. (VERIFIED https://docs.nestjs.com/ )
- **Real-time channel: Socket.IO 4 with the Redis adapter.** Socket.IO adds automatic reconnection with exponential back-off, rooms, multicast over Redis Pub/Sub and a client mountable inside our web app through Vite. (VERIFIED https://socket.io/docs/v4/ , https://socket.io/docs/v4/redis-adapter ) `ws` is a smaller, faster WebSocket library but gives none of that; we would rebuild reconnection, heartbeats and fan-out ourselves. (VERIFIED https://github.com/websockets/ws )
- **SSE (Server-Sent Events) is a good simpler alternative for the read path only.** It is one-way, uses `Last-Event-ID` for catch-up natively, and survives proxies as plain HTTP/1.1. But every approval action needs a second POST anyway, and SSE on HTTP/2 hits the browser's 6-connections-per-origin limit shared with the rest of our API on a desktop browser. (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events )
- **Fan-out source of truth: the Postgres outbox table, delivered over Redis Pub/Sub.** Postgres `LISTEN`/`NOTIFY` folds duplicate payloads inside a transaction and only delivers at commit, and payloads must be under 8000 bytes by default; Redis Pub/Sub is fire-and-forget with no persistence. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html , https://redis.io/docs/latest/develop/pubsub/ ) So we write every UI event to an `events` table (the durable log and the cursor), then publish a tiny "row n is new" ping over Redis to wake each Socket.IO server.
- **Catch-up: monotonic per-account event cursor.** Each event row carries a per-account `seq` (`bigint`). On reconnect the client sends `auth.sinceSeq`; the server replays rows from the table in batches, then switches to live delivery. Socket.IO's built-in connection state recovery is not usable with the Redis adapter. (VERIFIED https://socket.io/docs/v4/connection-state-recovery , https://socket.io/docs/v4/delivery-guarantees )
- **Socket authentication: short-lived access token in the handshake.** Verify it in an `io.use()` middleware before the connection is accepted, derive `account_id` and `user_id` from the token, and never trust a client-sent account id. (VERIFIED https://socket.io/docs/v4/middlewares/ )
- **Tenant isolation: Postgres RLS with `SET LOCAL app.account_id` inside every transaction, on a non-owner `NOBYPASSRLS` role.** Our local database already creates `app_user ... NOBYPASSRLS` exactly for this. (VERIFIED context/init.sql , https://www.postgresql.org/docs/17/ddl-rowsecurity.html ) Use `SET LOCAL`, never session-level `SET`, because pooled connections are reused by other tenants. (VERIFIED https://www.postgresql.org/docs/17/sql-set.html )
- **Send flow:** `POST /v1/conversations/:id/messages` writes the message row plus an `outbox` job in one transaction, enqueues on the queue from r11, the connector calls Baileys and writes the WhatsApp id back, Baileys echoes the message with `key.id`, and later receipts (`SERVER_ACK` / `DELIVERY_ACK` / `READ`) or failures update the row and fan out to the UI over the events channel.

## Findings

### 1. Framework choice: Fastify 5 vs NestJS 11

- Fastify's docs describe it as "A fast and low overhead web framework for Node.js" and it is an OpenJS Foundation project; the version documented as `latest` during this research is v5.12.8. (VERIFIED https://fastify.dev/docs/latest/ )
- Fastify has an official TypeScript reference: install `fastify`, then `npm i -D typescript @types/node`; types for body, querystring, headers and params come from generics on the route (`server.get<{ Querystring: X }>(...)`). (VERIFIED https://fastify.dev/docs/latest/Reference/TypeScript/ )
- Fastify's TypeBox support lets the JSON Schema and the TypeScript type come from the same declaration; the docs also mention `json-schema-to-typescript` (`json2ts -i schemas -o types`) and `json-schema-to-ts`. (VERIFIED https://fastify.dev/docs/latest/Reference/TypeScript/ )
- **Encapsulation** is the core Fastify idea: plugins registered with `fastify.register` create child contexts that inherit the parent's decorators and hooks, but the parent cannot see the child's. Wrapping a plugin with `fastify-plugin` (`fp`) breaks that one boundary. (VERIFIED https://fastify.dev/docs/latest/Reference/Encapsulation/ )
- This maps directly onto our auth model: a public plugin (`/v1/auth/login`, webhook receivers) and an `fp`-shared database/auth plugin, then an authenticated child context where every route gets `request.accountId`. (VERIFIED https://fastify.dev/docs/latest/Reference/Encapsulation/ )
- For Postgres, Fastify documents the first-party plugin `@fastify/postgres` (`npm i pg @fastify/postgres`, registered with `connectionString`), which wraps `pg.Pool` and exposes `fastify.pg.query(...)`. (VERIFIED https://fastify.dev/docs/latest/Guides/Database/ )
- Fastify's production guide lists concrete performance traps: prefer static or simple parametric routes (RegExp and many-parameter routes are expensive), avoid async custom route constraints, prefer Fastify hooks/plugins over generic connect-style middleware, define response schemas so serialization is fast, and keep Ajv `allErrors` off by default because it costs work per request and eases denial-of-service on untrusted input. (VERIFIED https://fastify.dev/docs/latest/Guides/Recommendations/ )
- The same guide insists on a reverse proxy in front (TLS termination, several instances, static files) and calls exposing the Node process directly "an anti-pattern". Its NGINX example sets `proxy_http_version 1.1`, `Upgrade $http_upgrade` and `Connection 'upgrade'`, which is what WebSocket upgrades need. (VERIFIED https://fastify.dev/docs/latest/Guides/Recommendations/ )
- The Kubernetes note: Fastify listens on `127.0.0.1` by default, so a `readinessProbe` that uses the pod IP fails unless the app listens on `0.0.0.0` or the probe names the host. (VERIFIED https://fastify.dev/docs/latest/Guides/Recommendations/ )
- NestJS builds on Express by default and can be switched to Fastify or `node:http` through HTTP adapters; it says Nest on `node:http` handles about 3% fewer requests per second than plain Fastify and about 50% more than Express. (VERIFIED https://docs.nestjs.com/ )
- NestJS ships a module/controller/provider structure (modules, controllers, providers, guards, interceptors, pipes), first-party packages for auth, queues, file storage, webhooks and SSE, a WebSockets layer with "gateways", its own rate-limiting page and a `@nestjs/platform-socket.io` adapter. (VERIFIED https://docs.nestjs.com/ )
- Nest needs `@nestjs/core`, `@nestjs/common`, `rxjs` and `reflect-metadata` at minimum, plus decorator metadata in `tsconfig`; `nest new <name>` scaffolds the conventional structure and `--minimal` produces a one-file app. (VERIFIED https://docs.nestjs.com/ )
- Speed difference between the two is small relative to our bottleneck, which is the WhatsApp connector and the LLM, not request parsing; but Fastify's smaller surface and direct `pg` control suit our RLS middleware better. UNVERIFIED (judgement, not measured on our workload)
- At 3 requests/second per agent, a Fastify instance's overhead of a few hundred microseconds per request is irrelevant. UNVERIFIED (arithmetic assumption; not benchmarked)

### 2. WebSockets: `ws` vs Socket.IO

- `ws` is "a simple to use, blazing fast, and thoroughly tested WebSocket client and server implementation" and passes the Autobahn test suite; it does not work in the browser (the browser's built-in `WebSocket` is used there). (VERIFIED https://github.com/websockets/ws )
- `ws` gives: a `WebSocketServer` (`new WebSocketServer({ port })` or `{ server }`), a `connection` event with `(ws, req)` so you can read `req.headers` and `req.socket.remoteAddress` for auth and rate limiting, `ws.ping()`, automatic `pong` replies, and `ws.terminate()` to kill a dead peer immediately. (VERIFIED https://github.com/websockets/ws )
- The `ws` README's heartbeat recipe: mark `ws.isAlive = true` on `pong`, every 30 seconds iterate `wss.clients`, `terminate()` any socket not alive, then `ping()`; on the client, a `ping` listener resets a 31 second (`30000 + 1000`) timeout that calls `terminate()`. (VERIFIED https://github.com/websockets/ws )
- Behind a proxy, `ws` docs recommend `X-Forwarded-For` for the client IP. (VERIFIED https://github.com/websockets/ws )
- `ws` has **no** rooms, no reconnection logic, no event names, no server-side buffering for disconnected clients, and no multi-server fan-out; all of that would be our code. UNVERIFIED (absence is implied by the README's scope, not stated)
- Socket.IO's docs say plainly it is not a WebSocket implementation: it adds metadata to each packet, so a plain WebSocket client cannot talk to it and vice versa, and they point people who want plain WebSockets at `ws`. (VERIFIED https://socket.io/docs/v4/ )
- Socket.IO sits on Engine.IO. The handshake returns `{ sid, upgrades, pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 }`; the server sends PING every `pingInterval` and the client must PONG within `pingTimeout`, and the client treats the link as dead if no PING arrives within `pingInterval + pingTimeout`. (VERIFIED https://socket.io/docs/v4/how-it-works/ )
- Socket.IO features beyond raw WebSocket: HTTP long-polling fallback when a proxy blocks WebSocket, automatic reconnection with exponential back-off, client-side packet buffering across a disconnect, acknowledgements (callbacks, and `socket.timeout(5000).emit(...)`), broadcasting to rooms (`io.to("news").emit(...)`), namespaces (`io.of("/admin")`), and connection state recovery. (VERIFIED https://socket.io/docs/v4/ )
- Event ordering is guaranteed regardless of transport, including during the polling-to-WebSocket upgrade. (VERIFIED https://socket.io/docs/v4/delivery-guarantees )
- Default delivery is **at most once**: no retry on a broken send, the client buffers while disconnected, and the server keeps no buffer, so events missed while a client was away are never re-sent on reconnect. The docs say extra guarantees must be implemented in the application. (VERIFIED https://socket.io/docs/v4/delivery-guarantees )
- The docs' recipe for server-to-client at-least-once: give each event an id, persist events in a database, keep the client's last offset, send it in `auth` on reconnect, and have the server fetch missed events from the DB. (VERIFIED https://socket.io/docs/v4/delivery-guarantees )
- The Socket.IO client is a browser bundle of 10.4 kB minified and gzipped, and the protocol overhead is a few bytes per message (e.g. `42["hello","world"]`). (VERIFIED https://socket.io/docs/v4/ )
- Socket.IO explicitly warns it is not for background use in mobile apps (open TCP connection, battery drain) and recommends FCM; for our PWA this is irrelevant because a backgrounded tab is suspended anyway and push notifications cover the background case. (VERIFIED https://socket.io/docs/v4/ , r14 note)
- Decision: Socket.IO. The reconnection and room machinery is exactly what an agent's phone on a flaky 4G connection needs, and the Redis adapter lets us scale horizontally later without changing the client. Reason UNVERIFIED (judgement)

### 3. Rooms and scaling with Redis

- Rooms are server-side groups; `io.to(room).emit()` sends only to sockets that joined, and sockets join/leave with `socket.join(room)` / `socket.leave(room)`. (VERIFIED https://socket.io/docs/v4/ )
- The Redis adapter (`@socket.io/redis-adapter`, `npm install @socket.io/redis-adapter`) works by publishing every multi-client packet to Redis Pub/Sub, where the other Socket.IO servers receive it. Version 7.x of the adapter needs Socket.IO 4.3.1 or higher. (VERIFIED https://socket.io/docs/v4/redis-adapter )
- Wiring: `createAdapter(pubClient, subClient)` where `subClient = pubClient.duplicate()`, passed as `new Server({ adapter: ... })`. The docs advise `ioredis` over the `redis` package because of subscription-restore bugs after reconnection (node-redis issues 2155 and 1252). (VERIFIED https://socket.io/docs/v4/redis-adapter )
- For new code the docs recommend the sharded adapter (`createShardedAdapter()`), which uses Redis 7.0 sharded Pub/Sub (`SSUBSCRIBE`/`SPUBLISH`) and limits propagation to one shard. (VERIFIED https://socket.io/docs/v4/redis-adapter , https://redis.io/docs/latest/develop/pubsub/ )
- Connection state recovery is **not supported** with the Redis adapter, because storing packets is incompatible with Redis Pub/Sub. (VERIFIED https://socket.io/docs/v4/connection-state-recovery , https://socket.io/docs/v4/redis-adapter )
- With several Socket.IO servers you need either sticky sessions, WebSocket-only transports (`transports: ["websocket"]`), or client-side server choice; AWS Application Load Balancers support sticky sessions. (VERIFIED https://socket.io/docs/v4/using-multiple-nodes/ )
- The adapter has a security note: messages crossing Redis are not signed, encrypted or authenticated, anyone who can publish to the adapter channels can inject packets, so Redis must stay on a private network with ACLs, TLS and dedicated credentials. (VERIFIED https://socket.io/docs/v4/redis-adapter )
- There is a `@socket.io/redis-emitter` (`Emitter`) for sending to connected clients from another Node.js process, e.g. the WhatsApp connector worker. (VERIFIED https://socket.io/docs/v4/redis-adapter )
- Our room naming: `account:<account_id>` for everything in one tenant, and `conversation:<uuid>` for the open chat. Socket joins `account:<id>` on connect; the client sends `subscribe`/`unsubscribe` with a conversation id for the second. UNVERIFIED (our design)

### 4. Server-Sent Events as the simpler alternative

- SSE is one-way: the docs say you cannot send events from a client to a server. (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events )
- `new EventSource(url)` opens the stream; the browser reconnects on its own. CDN-based `EventSource` is Baseline "widely available" since January 2020. (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events )
- The stream is a `text/event-stream` of fields, one per line: `event:` (named event type), `data:` (multiple `data:` lines are joined with newlines), `id:` (sets `EventSource.lastEventId`), and `retry:` (integer milliseconds; a non-integer is ignored). A line starting with `:` is a comment and is the standard keep-alive. (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events )
- On automatic reconnection the browser sends the last event id back to the server in the `Last-Event-ID` HTTP header, which gives us catch-up with no cursor plumbing. (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events ) The exact header name is confirmed on the MDN EventSource page rather than the guide page. UNVERIFIED (header name remembered, not re-read)
- SSE limits: one-way only; `EventSource` cannot set custom headers (so auth must be a cookie or a query token, which then lands in access logs); only `text/event-stream`; and per-connection memory buffers on the server per HTTP/2 connection. UNVERIFIED (remembered from MDN EventSource page, not re-read here)
- `EventSource` is not available in React Native, so an SSE choice would be lost when we ship the Stage-2 native app; Socket.IO has a React Native client. (VERIFIED https://socket.io/docs/v4/ )
- SSE with Nginx/Aloha-style proxies: buffering must be disabled (`proxy_buffering off`, `X-Accel-Buffering: no`), and idle proxies cut the connection, needing the comment keep-alive every 15–25 s. UNVERIFIED (operational knowledge)
- Verdict: SSE would be the right choice if the only traffic flowed server-to-UI. Because approvals ("Send", "Discard", typing, read markers) are user actions that must be acknowledged and correlated with the UI, Socket.IO's acknowledgements remove the need for a separate optimistic-then-reconcile layer. UNVERIFIED (judgement)

### 5. Postgres `LISTEN`/`NOTIFY` vs Redis Pub/Sub

- `NOTIFY channel, payload` delivers to every session that did `LISTEN` on that channel in the same database; the event carries the channel, the notifying backend's PID and the payload string. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- `pg_notify(text, text)` is the function form, needed when channel name or payload is not a constant. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- Notifications are delivered only on commit: NOTIFY inside a transaction is not delivered until the transaction commits, and a listener inside its own transaction receives the event only after that transaction ends. The docs therefore advise keeping transactions short when NOTIFY is used for real-time signalling. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- Duplicate `(channel, payload)` notifications inside one transaction are folded into one; distinct payloads are always distinct. Order is guaranteed within and across transactions. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- Default payload limit is "shorter than 8000 bytes"; for large data the docs say put data in a table and send the key. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- There is a server-side notification queue (~8 GB in a standard install); if it overflows, transactions calling NOTIFY fail at commit, and `pg_notification_queue_usage()` reports the fill level. A session that LISTENs then runs a very long transaction blocks cleanup. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- A NOTIFY-using transaction cannot be prepared for two-phase commit. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- A session that did NOTIFY also receives its own notifications; the docs suggest comparing the event's PID with the session's PID to ignore your own echo. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- Redis Pub/Sub: `SUBSCRIBE`, `UNSUBSCRIBE`, `PUBLISH`; publishers and subscribers are decoupled, and a client can subscribe to many channels, with pattern matching via `PSUBSCRIBE`/`PUNSUBSCRIBE`. (VERIFIED https://redis.io/docs/latest/develop/pubsub/ )
- A client subscribed to both a matching pattern and the channel receives the message twice (one `message`, one `pmessage`). (VERIFIED https://redis.io/docs/latest/develop/pubsub/ )
- Pub/Sub has no persistence: messages are not stored and not delivered to subscribers that were offline. This is a well-known property of Redis Pub/Sub that I confirmed indirectly — the Socket.IO docs repeat that "persisting the packets is not compatible with the Redis PUB/SUB mechanism". (VERIFIED https://socket.io/docs/v4/connection-state-recovery ) The Redis "Delivery semantics" page did not render for fetching, so the direct statement is UNVERIFIED from the Redis page itself.
- Sharded Pub/Sub (`SSUBSCRIBE`, `SUNSUBSCRIBE`, `SPUBLISH`) exists from Redis 7.0; shard channels map to slots, and a shard message must be sent to the node owning the slot, limiting bus traffic compared with global Pub/Sub. (VERIFIED https://redis.io/docs/latest/develop/pubsub/ )
- Our local Redis is 7.4 (`redis:7.4-alpine`), so sharded Pub/Sub is available. (VERIFIED context/docker-compose.yml )
- Practical conclusion: Redis Pub/Sub as the *transport* between API pods (it is already there, it is cheap, and Socket.IO's adapter is built on it), Postgres NOTIFY only as an optional low-latency wake-up from the database, and the Postgres `events` table as the only source of truth so a Redis restart loses nothing important. UNVERIFIED (design decision)
- Using Postgres NOTIFY as the only fan-out would work at our scale but ties every WebSocket pod to one long-lived `LISTEN` connection that occupies a slot in `max_connections` (default typically 100). (VERIFIED https://www.postgresql.org/docs/17/runtime-config-connection.html , https://www.postgresql.org/docs/17/sql-notify.html )

### 6. Catch-up after a dropped connection (cursor / last event id)

- Socket.IO's `connectionStateRecovery` option (`maxDisconnectionDuration`, `skipMiddlewares`) stores `socket.id`, rooms and `socket.data`, and replays missed packets on reconnect when `socket.recovered` is true; the docs warn recovery does not always succeed and you still need a full sync path. It is not available with the Redis adapter. (VERIFIED https://socket.io/docs/v4/connection-state-recovery )
- `skipMiddlewares: true` is explicitly risky: a user blocked during the disconnect could reconnect without passing middleware checks. (VERIFIED https://socket.io/docs/v4/connection-state-recovery )
- The supported pattern is a database-backed offset: client keeps `socket.auth.offset`, server reads `socket.handshake.auth.offset` on connection and calls `fetchMissedEventsFromDatabase(offset)`. (VERIFIED https://socket.io/docs/v4/delivery-guarantees )
- Our design: a table `ui_events (account_id uuid, seq bigint, ts timestamptz, kind text, payload jsonb, PRIMARY KEY (account_id, seq))` with `seq` allocated from a per-account counter (`UPDATE accounts SET event_seq = event_seq + 1 RETURNING event_seq`) inside the same transaction as the domain write. Reconnect: client sends `auth.sinceSeq`; server `SELECT ... WHERE account_id = current_setting('app.account_id')::uuid AND seq > $1 ORDER BY seq LIMIT 500`, emits them as `event` frames, then marks the socket live. UNVERIFIED (our schema; not from a source)
- Retention: keep 7 days of `ui_events`, and if `sinceSeq` is older than the oldest retained row, send `resync_required` and the client refetches the conversation list and open chat over HTTP. UNVERIFIED (design)
- Why a per-account counter rather than a global `bigserial`: a global sequence can leave gaps per viewer (rows for other tenants), and RLS would hide them, so the client would see "holes" and could not tell "lost" from "not mine". UNVERIFIED (reasoning)
- Socket.IO delivers in order on one connection, so the replay-then-live handover has no reordering risk as long as replay happens synchronously in the `connection` handler before any `io.to(socket.id).emit`. UNVERIFIED (reasoning from VERIFIED ordering guarantee)

### 7. Authenticating sockets

- Socket.IO middlewares run once per connection via `io.use((socket, next) => ...)`; calling `next(new Error("not authorized"))` refuses the connection and the client gets `connect_error`. (VERIFIED https://socket.io/docs/v4/middlewares/ )
- Credentials can be sent with `io({ auth: { token } })` (object or callback) and read server-side as `socket.handshake.auth.token`. (VERIFIED https://socket.io/docs/v4/middlewares/ )
- During middleware execution the socket is not connected, so no `disconnect` fires if the handshake later fails; always call `next()`. (VERIFIED https://socket.io/docs/v4/middlewares/ )
- With `ws`, the standard approach is `new WebSocket("wss://host/ws", )` with a token in a query string or in the `Sec-WebSocket-Protocol` subprotocol, because the browser WebSocket API has no custom headers. UNVERIFIED (browser limitation is well known; `ws` docs do not cover client auth from a browser)
- Our choice: short-lived (15 min) access token (JWT HS256 or an opaque token in Redis) carrying `sub` (user), `act` (account), `exp`; refreshed by the web app over HTTPS before it expires; the socket middleware verifies signature and expiry, checks the user still belongs to the account, and stores `socket.data.accountId`/`userId`; disconnect the socket on token expiry (`socket.disconnect(true)`) so a revoked login does not keep a live feed. UNVERIFIED (design)
- Never derive `account_id` from what the client sends in the payload; always from the verified token. UNVERIFIED (rule; consistent with VERIFIED RLS semantics)

### 8. Per-agent isolation with Postgres row-level security

- RLS is enabled per table with `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`; with no policy the default is deny-all, so no rows are visible. Policies apply to SELECT, INSERT, UPDATE, DELETE, and several permissive policies combine with OR, restrictive ones with AND. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- Superusers and roles with `BYPASSRLS` always bypass RLS; table owners normally bypass too unless `ALTER TABLE ... FORCE ROW LEVEL SECURITY`. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- A policy that is not `FOR` a specific command, like `CREATE POLICY account_managers ON accounts TO managers USING (manager = current_user)`, implicitly applies the same expression as `WITH CHECK`, so it constrains inserts and updates too. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- `current_user` in a policy is the role name, not an application id; to switch between tenants with one shared role we set a GUC (`app.account_id`) with `SET LOCAL` inside each transaction. (VERIFIED https://www.postgresql.org/docs/17/sql-set.html ) The GUC itself is read with `current_setting('app.account_id', true)`. UNVERIFIED (syntax is standard Postgres custom GUC behaviour, not stated on the SET page)
- `SET LOCAL` applies only until the end of the current transaction, whether it commits or rolls back, and outside a transaction block it only emits a warning and does nothing. (VERIFIED https://www.postgresql.org/docs/17/sql-set.html )
- Session-level `SET` persists to the end of the session; with a pooled connection that means the next request from a different tenant would inherit the previous tenant's `app.account_id` — a cross-tenant leak. This is the single biggest pitfall. (VERIFIED https://www.postgresql.org/docs/17/sql-set.html ) The consequences are our inference. UNVERIFIED (leak consequence)
- Our local database already creates `app_user LOGIN ... NOBYPASSRLS` and grants CRUD to it, with the comment that every tenant-scoped query must set `app.account_id`. (VERIFIED context/init.sql )
- Policy shape: `CREATE POLICY tenant_isolation ON conversations USING (account_id = current_setting('app.account_id')::uuid) WITH CHECK (account_id = current_setting('app.account_id')::uuid);` and the same on `messages`, `contacts`, `drafts`, `ui_events`. UNVERIFIED (our statement; syntax follows the verified policy form)
- If the GUC is missing, `current_setting(..., true)` returns NULL and `NULL = uuid` is NULL, so the policy evaluates false and no rows come back — a safe failure mode. UNVERIFIED (SQL semantics)
- Performance: the policy expression is evaluated per row before query-level conditions; an index on `account_id` lets the planner use it. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html ) The claim that the planner uses it well is UNVERIFIED.
- Migrations must run as a different role (owner or superuser), because enabling RLS and creating policies is "the privilege of the table owner only". (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- `TRUNCATE` and `REFERENCES` are not subject to RLS. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- RLS policy expressions that sub-select another table can race as the docs' `information` example shows; keep our policies on a plain column of the row itself (`account_id`) to avoid it. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- Transaction helper sketch (node-postgres): `await client.query('BEGIN'); await client.query("SELECT set_config('app.account_id', $1, true)", [accountId]); ... ; await client.query('COMMIT')`, always in `try/finally` with `ROLLBACK` and `client.release()`. UNVERIFIED (our code shape)
- Connection pool size: Postgres accepts `max_connections` (default typically 100); with several API pods plus workers and a LISTEN connection each, the pool must be sized so the sum stays under the server limit, or a pooler (AWS RDS Proxy / PgBouncer) must sit in front. (VERIFIED https://www.postgresql.org/docs/17/runtime-config-connection.html )
- PgBouncer in transaction mode breaks session-level `SET`, which is another argument for `SET LOCAL` per transaction. UNVERIFIED (pooler behaviour from memory)
- The Socket.IO connection itself must not hold a database connection; sockets do not query per event, they only receive. Queries happen in the HTTP API. UNVERIFIED (design rule)

### 9. Rate limiting

- Fastify has no built-in limiter; the community plugin is `@fastify/rate-limit` (per-route `config.rateLimit`, backed by an in-memory store by default and by Redis for multi-instance). UNVERIFIED (not on the fetched pages)
- NestJS has a first-party guide for rate limiting (`@nestjs/throttler`) and a Redis storage adapter. (VERIFIED https://docs.nestjs.com/ — "Rate limiting" page exists in the menu)
- Sending WhatsApp messages is the operation a rogue client could abuse; Baileys-the-transport has no per-number outbound quota that we can enforce locally, so the API must cap sends per account (e.g. 30 sends/minute, 300 sends/hour) and per conversation (1 send per 2 s), returning HTTP 429 with `Retry-After`. UNVERIFIED (limits are our policy)
- Socket.IO rate limiting: count client-emitted events per socket (`subscribe`, `unsubscribe`, `typing`) in a sliding window; disconnect with reason `rate_limited` after e.g. more than 20 events in 10 s. UNVERIFIED (our policy)
- Login endpoints must have a stricter limit and a per-IP limit; the UAE traffic will be mobile-carrier NAT, so per-IP limits must be generous and per-account limits tighter. UNVERIFIED (operational reasoning)
- For burst protection across pods use Redis `INCR` + `EXPIRE` (fixed window) or a token-bucket Lua script, since our Redis is already a dependency. UNVERIFIED (design)

### 10. The send flow, end to end

1. **Agent taps Send** in the chat view (web or PWA). The UI optimistically renders the bubble as `queued` with a client-generated `client_msg_id` (UUID v7), then calls `POST /v1/conversations/:id/send` with `{ text, client_msg_id, draft_id? }` and `Idempotency-Key: <client_msg_id>`. UNVERIFIED (our design)
2. **API (Fastify)** authenticates, checks the account's send entitlement and rate limit, then in one transaction with `SET LOCAL app.account_id`: inserts into `messages` (state `queued`, `direction='out'`), inserts a job row into the outbox, and bumps the `ui_events` counter to emit `message.created`. If `Idempotency-Key` already exists, return the previous result (HTTP 200) instead of sending twice. UNVERIFIED (design)
3. **Queue:** the outbox row is picked up by the worker loop described in r11 (`FOR UPDATE SKIP LOCKED` per-chat ordering, or pg-boss). This keeps send ordering per chat without global serialisation. UNVERIFIED (design; r11 covers the queue choice)
4. **WhatsApp connector:** the worker that owns the Baileys socket for that account (one `WASocket` per linked number, see r12 for session storage) checks `connectionState` is `open`, then calls `sock.sendMessage(jid, { text })`. Baileys returns `WAMessage` with `key.id`, which the worker writes back to `messages.wa_msg_id` and state `sent`. UNVERIFIED (Baileys API call shape read earlier, not re-read here — see vendor/baileys/lib/Socket/messages-send.d.ts )
5. **Echo:** our own sent message also comes back through `messages.upsert`; the connector matches on `key.id` and ignores it (or uses it to reconcile) — see r01/r11 for the `fromMe` handling in context/wa-connector-spike.ts. UNVERIFIED (design; the echo behaviour is VERIFIED in the spike)
6. **Delivery receipt:** Baileys emits `message-receipt.update` for ack changes. The receipt carries the message key and status; mapping to our states: `SERVER_ACK` → `delivered_to_server`, `DELIVERY_ACK` → `delivered`, `READ` → `read`, `PLAYED` → voice note played. The connector writes the highest state to `messages.state` and appends a `ui_events` row `message.status`. UNVERIFIED (event name and statuses remembered from the spike and Baileys types; not re-read here)
7. **Failure path:** if the socket is not open, the worker throws a retryable error and the job returns to the queue with backoff; after N attempts the message goes to `failed` with a reason (`socket_down`, `not_on_whatsapp`, `rate_limited`), the agent gets a UI event and a push notification (r14) so the reply is not silently lost. UNVERIFIED (design)
8. **UI update:** the API pod that wrote `ui_events` publishes `{account_id, seq}` on Redis channel `events:<account_id>`; every Socket.IO pod subscribed via the adapter emits `account_event` to room `account:<id>`; connected clients compare `seq` with their last seen value, fetch gaps over HTTP if larger than expected, and update the bubble. UNVERIFIED (design)
9. **Contradiction handling:** if the agent also replied from their phone in WhatsApp meanwhile, `messages.upsert` brings that message and the UI shows both; the "sent from phone" badge already planned in the build plan is set from `key.fromMe` on a message that is not in our `wa_msg_id` table. (VERIFIED context/BUILD-PLAN-v3.md for the badge; UNVERIFIED for the matching rule)
10. **Target for the UI on tap:** under 150 ms to the optimistic bubble, under 1 s to `sent` for a healthy socket, and a receipt within WhatsApp's own delivery speed. Target numbers are our goal, not measured. UNVERIFIED (targets)

### 11. API surface (concrete)

- `POST /v1/auth/login` → `{ access_token, expires_in, refresh_token }`; `POST /v1/auth/refresh`.
- `GET /v1/conversations?cursor=<uuid>&limit=50` (keyset pagination on `(last_message_at, id)`), `GET /v1/conversations/:id/messages?before_seq=`.
- `POST /v1/conversations/:id/send`, `POST /v1/drafts/:id/approve` (sends the draft), `POST /v1/drafts/:id/discard`, `PATCH /v1/drafts/:id` (edit text before approve).
- `GET /v1/events?since=<seq>&limit=500` — the HTTP fallback for catch-up, used by the PWA after a cold start (identical RLS filter to the socket replay).
- `GET /health` (readiness), `GET /metrics` (Prometheus).
- All responses are serialised by Fastify response schemas (VERIFIED https://fastify.dev/docs/latest/Guides/Recommendations/ ); all money-, message- and contact-shaped payloads include `account_id` never as an input field. UNVERIFIED (our rule)

## Limitations

- **Socket.IO + Redis adapter loses built-in recovery.** Connection state recovery is unsupported with the Redis adapter, so our own `ui_events` cursor is mandatory, not optional. (VERIFIED https://socket.io/docs/v4/connection-state-recovery )
- **Default Socket.IO delivery is at most once.** Without the cursor, a message sent while the agent's phone was on a lift is lost from the UI forever. (VERIFIED https://socket.io/docs/v4/delivery-guarantees )
- **Redis Pub/Sub does not store messages.** If a Socket.IO pod is restarting when an event is published, that pod's clients only learn of it on the next cursor replay. (VERIFIED https://socket.io/docs/v4/connection-state-recovery )
- **The Redis adapter trusts Redis.** Anyone who can publish to its channels can inject fake events into agents' screens; Redis must be private, authenticated and TLS. (VERIFIED https://socket.io/docs/v4/redis-adapter )
- **Sticky sessions or WebSocket-only.** In a multi-pod deployment the load balancer must be sticky or the client must set `transports: ["websocket"]`; the latter breaks in networks that block WebSocket. (VERIFIED https://socket.io/docs/v4/using-multiple-nodes/ )
- **Raw `ws` gives no help.** No rooms, no reconnection, no fan-out, no ack — all custom code that will drift and be tested less than Socket.IO's. (VERIFIED https://github.com/websockets/ws )
- **Postgres NOTIFY payload limit and queue overflow.** Payloads under 8000 bytes by default and NOTIFY transactions fail at commit if the queue (about 8 GB) fills because a listener sits in a long transaction. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- **NOTIFY is commit-time only** and swallows duplicate payloads within a transaction, so it cannot carry a per-event counter that increments several times in one transaction. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
- **RLS leaking across pool members** if anyone uses session-level `SET`; a single mistake exposes every tenant's chats. (VERIFIED https://www.postgresql.org/docs/17/sql-set.html )
- **Owner and BYPASSRLS bypass RLS**, so a migration or admin script running as the owner sees everything and can write cross-tenant rows. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- **RLS does not cover TRUNCATE.** (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
- **SSE is one-way and header-less.** Approvals still need POSTs, and `EventSource` cannot send an `Authorization` header, so the token would end up in a URL and in access logs. (VERIFIED https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events )
- **Per-connection database slots.** Every Socket.IO pod and every LISTEN session consumes a Postgres connection when it queries; with `max_connections` around 100, pools must be sized and probably fronted by a pooler. (VERIFIED https://www.postgresql.org/docs/17/runtime-config-connection.html )
- **Polling fallback costs.** If long-polling is enabled for proxies, each poll is an HTTP request through the ALB, adding cost and latency. (VERIFIED https://socket.io/docs/v4/how-it-works/ )
- **No first-party Fastify rate limiter on the pages read**, so the limiter is a community plugin, not officially maintained by the Fastify org. UNVERIFIED (plugin status)
- **Send latency includes WhatsApp.** Time from API accept to `sent` depends on the Baileys socket and WhatsApp's servers; we cannot promise a fixed SLA. UNVERIFIED (external dependency)
- **`message-receipt.update` mapping is from memory.** Exact receipt status strings (`SERVER_ACK`, `DELIVERY_ACK`, `READ`, `PLAYED`) must be checked in `vendor/baileys/lib/Types/Message.d.ts` before coding. UNVERIFIED (not re-read in this job)
- **We did not benchmark Fastify vs NestJS or Socket.IO vs `ws` on our workload.** All speed comparisons are the vendors' own numbers. UNVERIFIED (no measurement)

## Recommendations for Mr. Agent

1. **Use Fastify 5 with TypeScript, `@fastify/postgres`, TypeBox schemas** and `fastify-plugin` only for the shared auth/db/config layer. Keep public routes (login, health) in a child context that has no authenticated hooks. (VERIFIED https://fastify.dev/docs/latest/Reference/Encapsulation/ )
2. **Listen on `0.0.0.0`** and set `trustProxy` so `X-Forwarded-For` and HTTPS proto are read correctly behind the ALB; do not expose the Node port directly. (VERIFIED https://fastify.dev/docs/latest/Guides/Recommendations/ )
3. **Use Socket.IO 4 with `@socket.io/redis-adapter` 7.x (or `createShardedAdapter`) and `ioredis`**, path `/rt` on the same Fastify `server` with `io.attach(server)`, client `transports: ["polling","websocket"]` so restrictive carrier networks still connect. (VERIFIED https://socket.io/docs/v4/redis-adapter )
4. **Authenticate in `io.use`** with the same short-lived access token as the API; put the account id in `socket.data` only from the token; reject with `next(new Error("unauthorized"))` so the app can refresh and retry. (VERIFIED https://socket.io/docs/v4/middlewares/ )
5. **Build the `ui_events` cursor first**, before any feature uses the socket; it is the only reliable catch-up mechanism with the Redis adapter. Expose `GET /v1/events?since=` for cold starts and for the first load of the PWA. (VERIFIED https://socket.io/docs/v4/delivery-guarantees )
6. **Write every domain change and its `ui_events` row in one transaction** that also sets `SET LOCAL app.account_id`; never publish from outside the transaction. (VERIFIED https://www.postgresql.org/docs/17/sql-set.html )
7. **Enforce tenant isolation in one helper** (`withAccount(accountId, fn)`) that starts the transaction, calls `SELECT set_config('app.account_id', $1, true)`, runs the callback and always rolls back on error; add a test that runs two tenants concurrently on a 2-connection pool and asserts zero leakage. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
8. **Use `WITH CHECK` on every tenant policy** so an insert with the wrong `account_id` fails loudly instead of being invisible. (VERIFIED https://www.postgresql.org/docs/17/ddl-rowsecurity.html )
9. **Keep the API role non-owner and `NOBYPASSRLS`** (already done in `context/init.sql`); run migrations as a separate owner role. (VERIFIED context/init.sql )
10. **Skip Postgres NOTIFY as the primary fan-out.** If we want a low-latency wake-up, make one LISTEN connection per pod and have it publish into Redis; keep `ui_events` as the truth. (VERIFIED https://www.postgresql.org/docs/17/sql-notify.html )
11. **Rate limit at the edge and in the app:** ALB/WAF per-IP for floods, `@fastify/rate-limit` with the Redis store per account for `POST /send` (for example 30/min), plus socket event throttling. (VERIFIED https://docs.nestjs.com/ for the existence of rate limiting as an app concern; limits UNVERIFIED)
12. **Make send idempotent** with an `Idempotency-Key` equal to the client's `client_msg_id` and a `UNIQUE` index; the agent double-tapping Send must not send twice. (UNVERIFIED — our design, aligned with r11's idempotency key)
13. **Model message states explicitly** (`queued`, `sent`, `delivered`, `read`, `failed`) and only ever move forward, so an out-of-order receipt cannot downgrade a read message back to delivered. (VERIFIED https://socket.io/docs/v4/delivery-guarantees for ordering within our own channel; state rule UNVERIFIED)
14. **Contrast test before launch:** kill the Socket.IO pod under a connected client, confirm the client reconnects, sends `sinceSeq`, and receives the missing events exactly once. Also test with a Redis restart. (UNVERIFIED — test plan)
15. **Observe:** per-pod socket count, connected accounts, reconnect rate, p95 event-to-render latency, event replay size, and RLS-deny counter (count of queries returning zero rows with a missing GUC). (UNVERIFIED — our metrics)
16. **Document the socket protocol** (`event` frame fields, `account_event` name, `resync_required`) in the repo so the native app in r14 reuses it unchanged. (VERIFIED https://socket.io/docs/v4/ for a React Native client existing)

## Sources

https://fastify.dev/docs/latest/
https://fastify.dev/docs/latest/Guides/Recommendations/
https://fastify.dev/docs/latest/Guides/Database/
https://fastify.dev/docs/latest/Reference/Encapsulation/
https://fastify.dev/docs/latest/Reference/TypeScript/
https://docs.nestjs.com/
https://github.com/websockets/ws
https://socket.io/docs/v4/
https://socket.io/docs/v4/how-it-works/
https://socket.io/docs/v4/delivery-guarantees
https://socket.io/docs/v4/connection-state-recovery
https://socket.io/docs/v4/redis-adapter
https://socket.io/docs/v4/using-multiple-nodes/
https://socket.io/docs/v4/middlewares/
https://www.postgresql.org/docs/17/sql-notify.html
https://www.postgresql.org/docs/17/ddl-rowsecurity.html
https://www.postgresql.org/docs/17/sql-set.html
https://www.postgresql.org/docs/17/runtime-config-connection.html
https://redis.io/docs/latest/develop/pubsub/
https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events
https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events
context/init.sql
context/docker-compose.yml
context/BUILD-PLAN-v3.md
context/wa-connector-spike.ts
