# r11: Message pipeline ordering, exactly-once handling and retries

Scope: how Mr. Agent should move an incoming WhatsApp message from the Baileys connector (WhatsApp Web linked-device connection) to the database, media store and AI drafting step so that each chat's messages are handled once and in order, with retries, at hundreds of agents and thousands of chats. Tools compared: BullMQ open source, BullMQ Pro groups, pg-boss, Postgres advisory locks with an inbox table, and Redis streams with consumer groups.

## Summary

- **Exactly once cannot be promised by any queue.** Every queue in this note gives at-least-once delivery or at-most-once; the honest target is "effectively once": at-least-once delivery plus idempotent processing keyed on the WhatsApp message id. (UNVERIFIED) pg-boss's own docs frame it the same way: "guaranteed atomic commits" with retries implies a job can run twice. (VERIFIED https://pgboss.io/)
- **Ordering is only needed per chat, not globally.** A per-chat ordering key (the WhatsApp chat JID, e.g. `9715xxxx@s.whatsapp.net` or `1203...@g.us`) is enough. Adding a sequence number per chat in Postgres internalises "in order" into a single SQL predicate, which is cheaper to reason about than any queue's ordering feature. (UNVERIFIED — design inference)
- **The transactional outbox pattern fits Mr. Agent better than a "job id as dedupe key" trick.** BullMQ job ids dedupe only while the job exists in Redis; auto-removal destroys the duplicate protection. (VERIFIED https://docs.bullmq.io/guide/jobs/job-ids) A Postgres `UNIQUE` constraint on the WhatsApp idmp id never forgets.
- **Recommended design:** Postgres `inbox_messages` table as the durable log and outbox, `UNIQUE (channel_account_id, msg_id)` as the idempotency key, `UNIQUE (owner_account_id, chat_jid, seq)` for order plus a `pg_try_advisory_xact_lock` per chat serializer, a worker pool of Node.js processes polling with `FOR UPDATE SKIP LOCKED`, BullMQ used only for retryable side-effects (media download, AI draft, S3 upload) and Redis for back-pressure counters. Schema sketch in section 6.
- **At this scale Postgres is enough.** Hundreds of agents x thousands of chats is on the order of tens of thousands of rows per day; a single Postgres 17 primary with `FOR UPDATE SKIP LOCKED` handles this comfortably. pg-boss is the closest off-the-shelf fit if we do not want to write the worker loop. (UNVERIFIED — capacity estimate)
- **Group chats are a trap for ordering.** Baileys emits `messages.upsert` with `type: 'notify'` for live messages and other batches for history; history arrives "reverse chronologically sorted", so replay must be re-sorted before insertion. (VERIFIED vendor/baileys/lib/Types/Events.d.ts)

## Findings

### 1. What Baileys gives us (the producer side of the pipeline)

- The connector receives messages on the `messages.upsert` event. The payload is `{ messages: WAMessage[], type: MessageUpsertType, requestId?: string }`. (VERIFIED vendor/baileys/lib/Types/Events.d.ts)
- The comment in the type file says a message received while connected is delivered with `type: 'notify'`; a message fetched from the phone because the socket was unavailable carries a `requestId`. (VERIFIED vendor/baileys/lib/Types/Events.d.ts) This means the same message can arrive twice: once as a delayed phone relay and once as a live notify. Dedupe must therefore be based on the message id, not on the array position.
- History sync arrives on `messaging-history.set` with `chats`, `contacts`, `messages`, `progress`, `chunkOrder`, `isLatest` and `syncType`, and the chat array is "reverse chronologically sorted". (VERIFIED vendor/baileys/lib/Types/Events.d.ts)
- `messaging-history.status` tells us when a sync phase is `complete` or `paused`, and whether completion was explicit or inferred from a timeout. (VERIFIED vendor/baileys/lib/Types/Events.d.ts)
- Every `WAMessage` has a `key` with `id`, `remoteJid`, and `fromMe`; the key type is `WAMessageKey` in `vendor/baileys/lib/Types/Message.d.ts`. (VERIFIED vendor/baileys/lib/Types/Message.d.ts)
- Baileys also emits `messages.update` (`WAMessageUpdate[]`), `messages.reaction`, `message-receipt.update`, `messages.delete` and `messages.media-update`. (VERIFIED vendor/baileys/lib/Types/Events.d.ts) These updates target an existing message and must land after the message row exists, so they belong in the same ordered per-chat stream as the message itself.
- Baileys needs a message store to retry outgoing messages, and our spike has none; the build plan lists "No message store, which Baileys needs to retry messages" as missing. (VERIFIED context/BUILD-PLAN-v3.md)

### 2. Why "exactly once" is the wrong target

- In a distributed system a worker can process a message and crash before acknowledging it. The queue then redelivers. Therefore a queue can only give at-least-once (may repeat) or at-most-once (may drop). "Effectively once" = at-least-once delivery + a dedupe key checked inside the same database transaction as the side-effect. (UNVERIFIED)
- BullMQ open source says a worker with concurrency larger than one still "provide[s] guarantees such as at-least-once and order of processing" within that worker. (VERIFIED https://docs.bullmq.io/guide/workers/concurrency)
- BullMQ's own idempotent-jobs pattern page says jobs should be written so it does not matter "if a job successfully completes on its first attempt, or if it fails initially and succeeds when retried". (VERIFIED https://docs.bullmq.io/patterns/idempotent-jobs)
- pg-boss says it relies on `SKIP LOCKED` so concurrent workers claim jobs "without blocking each other" and processing gets atomic commits. (VERIFIED https://github.com/timgit/pg-boss)

### 3. The idempotency key: the WhatsApp message id

- The natural key is the pair (`account_id` — the agent's WhatsApp account row, `wa_message_id` — the `key.id` of the `WAMessage`). Scoping by account costs nothing and keeps two linked sessions of the same number apart. (UNVERIFIED)
- An additional natural key is (`chat_jid`, `fromMe`, `wa_message_id`): a group message has one id shared by all receivers. (UNVERIFIED)
- Enforce with `UNIQUE (account_id, wa_message_id)` and `INSERT ... ON CONFLICT DO NOTHING RETURNING id`. A returned row means "new", no row means "duplicate". This is the single point of dedupe; every downstream consumer reads the row, so they cannot create a second copy. (UNVERIFIED — standard Postgres pattern)
- For our own outbound drafts and sends, create an additional idempotency key (`approval_id` or a random UUID generated when the agent taps "approve"), so a double tap on the approval button cannot send the same reply twice. (UNVERIFIED — design inference)

### 4. Ordering: per chat, and why the sequence number is the key trick

- Messages must be applied per chat in the order the agent would read them. Global ordering across chats is unnecessary and hurts throughput. (UNVERIFIED)
- WhatsApp does not give a trustworthy per-chat sequence number. `messageTimestamp` is a Unix time in seconds and is frequently identical for two messages in a busy chat; Baileys' own types only guarantee timestamp ordering for history batches. (VERIFIED vendor/baileys/lib/Types/Events.d.ts for the history note; identical-second risk UNVERIFIED)
- Therefore assign our own `seq BIGINT` per chat from a `chats.next_seq` counter incremented in the same transaction that inserts the message row. The counter update takes a row lock on the chat row (`SELECT ... FOR UPDATE` or `UPDATE ... RETURNING`), which serialises inserts for that chat only. (UNVERIFIED — design inference)
- Process order = `seq` ascending. A worker running `UPDATE ... WHERE seq = (SELECT min(seq) ...)` never applies message N+1 before N. (UNVERIFIED)
- Late arrivals (a phone relay with an older timestamp than the last processed seq) need a "gap" rule. Simplest acceptable rule for Mr. Agent: order by arrival into our system, not by WhatsApp timestamp. Rationale: the AI drafts from what is stored, so as long as we store history in the right order at import time and store live messages in arrival order, the draft sees a consistent transcript. (UNVERIFIED — design decision, flag for review)
- For history import, re-sort the batch by `messageTimestamp` then `key.id` before assigning `seq`, because the array is reverse-chronologically sorted. (VERIFIED vendor/baileys/lib/Types/Events.d.ts)

### 5. Tool comparison

#### 5a. BullMQ open source (Redis)

- A queue is "a list of jobs waiting to be processed", controlled by the `Queue` class; `queue.add(name, data, opts)` is the main method. Options include `delay`, `priority`, `backoff`, `removeOnComplete`, `removeOnFail`. (VERIFIED https://docs.bullmq.io/guide/queues)
- **Job ids as dedupe keys:** every job needs a unique id, auto-generated as an increasing counter unless `jobId` is passed. Adding a job with an existing id is "ignored and not added to the queue at all". (VERIFIED https://docs.bullmq.io/guide/jobs/job-ids)
- **Job id limits:** ids are scoped per queue; they must not contain `:`; they must not be strings of only digits (`Custom Id cannot be integers` error is thrown), so prefix message ids (e.g. `wa-3EB0...`). (VERIFIED https://docs.bullmq.io/guide/jobs/job-ids)
- **Critical trap:** jobs removed by `removeOnComplete` / `removeOnFail` "will not be considered as duplicates", so the same id can be re-added after removal. Auto-removal also happens lazily. (VERIFIED https://docs.bullmq.io/guide/jobs/job-ids ; https://docs.bullmq.io/guide/queues/auto-removal-of-jobs)
- **Retries:** `attempts` (max attempts) plus `backoff` of type `fixed`, `exponential` or `custom`. Exponential delay is `2^(attempts-1) * delay`; with `delay: 3000` the 7th attempt waits `2^6 * 3000 ms = 3.2 minutes`. (VERIFIED https://docs.bullmq.io/guide/retrying-failing-jobs)
- **Jitter:** `backoff.jitter` between 0 and 1 randomises the delay between the max value and `max * jitter`; jitter 0 means no randomness (default). (VERIFIED https://docs.bullmq.io/guide/retrying-failing-jobs)
- **Custom backoff:** `settings.backoffStrategy(attemptsMade, type, err, job)` in `Worker` options; returning `0` moves the job to the end of the waiting list, returning `-1` fails it immediately. `defaultJobOptions` applies attempts/backoff to every job in the queue. (VERIFIED https://docs.bullmq.io/guide/retrying-failing-jobs)
- **Concurrency:** `new Worker(name, fn, { concurrency: 50 })`; concurrency is only useful for async work, and `worker.concurrency = 5` can change it at runtime. (VERIFIED https://docs.bullmq.io/guide/workers/concurrency)
- **Global concurrency:** `queue.setGlobalConcurrency(n)` caps parallel jobs across all workers; worker concurrency can never exceed it. (VERIFIED https://docs.bullmq.io/guide/queues/global-concurrency)
- **Rate limiting:** `new Worker(..., { limiter: { max, duration } })` and per-queue `queue.setGlobalRateLimit(max, duration)` (e.g. `1, 1000` for one job per second); `getRateLimitTtl()` tells you if the queue is currently limited; `removeRateLimitKey()` resets it. A rate-limited job is moved back to `wait` "without consuming an attempt". (VERIFIED https://docs.bullmq.io/guide/rate-limiting ; https://docs.bullmq.io/guide/queues/global-rate-limit)
- **Stalled jobs:** jobs are protected by a lock renewed every `stalledInterval`; a job whose lock lapses (event loop blocked) is marked stalled and moved back to `waiting`, or to `failed` after the maximum stalls. (VERIFIED https://docs.bullmq.io/guide/workers/stalled-jobs)
- **No per-key ordering:** FIFO is per queue and per worker, so with two workers or concurrency > 1 messages for the same chat can run in parallel and finish out of order. (UNVERIFIED — consequence of the FIFO/concurrency docs above)
- **Deduplication option:** `deduplication: { id, ttl }` ignores new jobs with the same id within the TTL; debounce mode uses `extend` and `replace` together with `delay`. (VERIFIED https://docs.bullmq.io/guide/jobs/deduplication)
- **When Redis is down:** `add()` is buffered by ioredis and waits for reconnection by default; `enableOfflineQueue: false` makes it throw instead. Limitation: Redis must be online at queue construction time. (VERIFIED https://docs.bullmq.io/patterns/failing-fast-when-redis-is-down)
- **Observability:** `queue.exportPrometheusMetrics(globalVariables?)` returns gauges like `bullmq_job_count{queue=..., state="waiting"}`; `globalVariables` adds labels. (VERIFIED https://docs.bullmq.io/guide/metrics/prometheus)
- **Licence:** the BullMQ guide pages are "Released under the MIT License". (VERIFIED https://docs.bullmq.io/guide/queues)

#### 5b. BullMQ Pro: groups (paid)

- BullMQ Pro is the commercial version with "dedicated support from the library's authors", installed as a drop-in replacement (`@taskforcesh/bullmq-pro`, `QueuePro`, `WorkerPro`). (VERIFIED https://docs.bullmq.io/bullmq-pro/introduction)
- Groups let one queue hold jobs of many owners; jobs "are processed one by one relative to the group they belong to", served round-robin across groups so one busy user cannot starve the rest. (VERIFIED https://docs.bullmq.io/bullmq-pro/groups)
- Usage: `queue.add('test', data, { group: { id: 1 } })` with `QueuePro`, processed by `WorkerPro`, and `job.opts.group` is available inside the processor. (VERIFIED https://docs.bullmq.io/bullmq-pro/groups)
- No hard limit on the number of groups, and an empty group consumes no Redis resources. (VERIFIED https://docs.bullmq.io/bullmq-pro/groups)
- Per-group concurrency: `new WorkerPro(name, fn, { group: { concurrency: 3 }, concurrency: 100 })`; the per-group limit is global across all workers. It can be changed at runtime via `queue.setGroupConcurrency(groupId, n)` and `worker.groupConcurrency = n`. (VERIFIED https://docs.bullmq.io/bullmq-pro/groups/concurrency)
- `groupConcurrency` is a worker-instance property, not stored in Redis; every process must be updated (their example publishes the new value over Pub/Sub, and notes Pub/Sub messages are not persisted). (VERIFIED https://docs.bullmq.io/bullmq-pro/groups/concurrency)
- **Licence and price:** Pro uses a "per-organization licensing model" with unlimited use across projects, available as a free trial token and then a subscription. (VERIFIED https://docs.bullmq.io/bullmq-pro/introduction) The exact price and terms are not on the pages I could read: https://www.taskforce.sh/pricing returned a fetch error. **Price: UNVERIFIED — get a written quote before budgeting.**
- **Risk:** a Pro token is a licence that must be embedded in the deployment; the code acquires it at runtime. (UNVERIFIED — memory of Pro's token model, not confirmed on the pages read)

#### 5c. pg-boss (Postgres)

- pg-boss is a job queue in Node.js built on PostgreSQL, using `SKIP LOCKED` so concurrent workers claim jobs without blocking. (VERIFIED https://github.com/timgit/pg-boss)
- It requires Node 22.12 or higher and PostgreSQL 13 or higher; MIT licensed. (VERIFIED https://pgboss.io/)
- **Transactional enqueue:** "Create jobs in an existing db transaction", with adapters for Drizzle, Knex, Kysely and Prisma. (VERIFIED https://github.com/timgit/pg-boss)
- **Back-pressure:** "Backpressure-compatible polling workers", with optional `LISTEN/NOTIFY` for low latency. (VERIFIED https://pgboss.io/)
- **Queue storage policies** exist "to support a variety of rate limiting, debouncing, and concurrency use cases", plus priority queues, dead letter queues with redrive, automatic retries with exponential backoff, cron/RRULE scheduling and job deferral. (VERIFIED https://pgboss.io/)
- It offers OpenTelemetry traces and metrics, a web dashboard (`@pg-boss/dashboard`), an HTTP proxy, and multi-master support (Kubernetes ReplicaSet). (VERIFIED https://pgboss.io/)
- API surface in the README example: `new PgBoss(url)`, `boss.on('error', ...)`, `await boss.start()`, `boss.createQueue(name)`, `boss.send(queue, data)` returning an id, `boss.work(queue, async ([job]) => ...)`. (VERIFIED https://github.com/timgit/pg-boss)
- **Maintained by one person** — the project says so itself, funding maintenance through sponsors. (VERIFIED https://pgboss.io/)
- **singletonKey / policies:** the brief names `singletonKey` and "policies". The docs page that would document the exact option shape (https://pgboss.io/docs/queues) returned HTTP 404, so the exact semantics are **UNVERIFIED**. What is verified is that storage policies for "rate limiting, debouncing" exist (VERIFIED https://pgboss.io/). Reasonable inference: a singleton/unique key dedupes enqueues within a policy window, i.e. the same idea as BullMQ `deduplication.id + ttl`. (UNVERIFIED)

#### 5d. Per-chat Postgres advisory lock and the "inbox" table

- Postgres advisory locks are application-managed locks that do not touch tables. Two forms: **session-level** (`pg_advisory_lock`, held until unlocked or the session ends, survives rollback) and **transaction-level** (`pg_advisory_xact_lock`, released automatically at commit or rollback). (VERIFIED https://www.postgresql.org/docs/17/explicit-locking.html)
- Advisory locks are "faster" than a flag column, "avoid table bloat, and are automatically cleaned up by the server at the end of the session". (VERIFIED https://www.postgresql.org/docs/17/explicit-locking.html)
- Advisory locks share the shared lock table sized by `max_locks_per_transaction` and `max_connections`; the docs warn the server can grant "tens to hundreds of thousands" of them depending on configuration. Exhausting it means no locks can be granted at all. (VERIFIED https://www.postgresql.org/docs/17/explicit-locking.html)
- Pitfall from the docs: `SELECT pg_advisory_lock(id) FROM foo WHERE id > 12345 LIMIT 100` is "danger!". The LIMIT is not guaranteed to be applied before the lock call, so you can acquire unintended locks that are never released. Wrap the row selection in a subquery first. (VERIFIED https://www.postgresql.org/docs/17/explicit-locking.html)
- Advisory lock functions also include `pg_try_advisory_lock` (non-blocking, returns bool) and `pg_advisory_xact_lock`; the non-blocking variant lets a worker skip a busy chat and move on. (VERIFIED https://www.postgresql.org/docs/17/functions-admin.html)
- `max_locks_per_transaction` defaults to 64. (VERIFIED https://www.postgresql.org/docs/17/runtime-config-locks.html)
- Key uniqueness: a two-int advisory lock key `(agent_id, chat_hash)` or a bigint built from `hashtextextended(chat_jid, 0)` gives one lock per chat. (UNVERIFIED — `hashtextextended` signature from memory)
- **Inbox table pattern:** a table `inbox_messages` with `UNIQUE (account_id, wa_message_id)` and a `status` column (`new → processing → done | failed | dead`). The uniqueness is the dedupe; the status column plus `FOR UPDATE SKIP LOCKED` is the claim mechanism. This is the same trick pg-boss uses inside its own tables. (UNVERIFIED — design inference from the pg-boss docs)
- **Row-level locks** conflict modes: `SELECT ... FOR UPDATE` takes ROW SHARE table lock and a row lock; `SKIP LOCKED` lets a queued row be skipped instead of waited on. (VERIFIED https://www.postgresql.org/docs/17/sql-select.html)
- **Deadlocks:** keep lock acquisition order consistent (always chat row then message row) to avoid deadlocks; `deadlock_timeout` defaults to 1s. (VERIFIED https://www.postgresql.org/docs/17/runtime-config-locks.html)
- **Serializable retries:** a serializable transaction can abort with `could not serialize access due to read/write dependencies among transactions`; applications must "retry the transaction until it succeeds". (VERIFIED https://www.postgresql.org/docs/17/transaction-iso.html) We do not need SERIALIZABLE for this pipeline; READ COMMITTED plus uniqueness and ordering predicates is enough. (UNVERIFIED)

#### 5e. Redis streams with consumer groups

- Streams entries have auto-generated ids (e.g. `1526919030474-55`) that are monotonically increasing within a stream. (UNVERIFIED — from memory of the streams tutorial; the fetched page was mostly navigation/metadata)
- Consumer groups (`XGROUP CREATE`, `XREADGROUP`, `XACK`, `XPENDING`) let many consumers split a stream; un-acked entries stay "pending" and can be claimed again. (UNVERIFIED for the tutorial text; the command list on the page includes `XACK`, `XGROUP CREATE`, `XREADGROUP`, `XPENDING`, `XCLAIM`, `XAUTOCLAIM`, `XINFO GROUPS`, `XLEN`, `XTRIM` — VERIFIED https://redis.io/docs/latest/develop/data-types/streams/)
- `XAUTOCLAIM key group consumer min-idle-time start [COUNT count] [JUSTID]` "Changes, or acquires, ownership of messages in a consumer group, as if the messages were delivered to as consumer group member"; complexity is O(1) when COUNT is small. (VERIFIED https://redis.io/docs/latest/commands/xautoclaim/)
- Redis 6.2.0 introduced XAUTOCLAIM (the version note "since": "6.2.0" is on that page). (VERIFIED https://redis.io/docs/latest/commands/xautoclaim/)
- **Ordering per chat is not free:** a consumer group hands entries to whichever consumer asks; two consumers can process consecutive entries of one chat at the same time. Achieving per-chat order requires sharding by hash of chat id into one stream per shard, or a "one active consumer per chat" lock keyed in Redis. (UNVERIFIED — inference)
- **Persistence:** streams are in-memory; only the added log history is capped by `MAXLEN`/`MINID` on XADD or by `XTRIM`; a stream grows until trimmed. (UNVERIFIED — from memory)
- Our local Redis is `redis:7.4-alpine` with `--appendonly yes`. (VERIFIED context/docker-compose.yml) AOF reduces but does not remove message loss on an abrupt failure; Redis is not the system of record for messages, Postgres is. (UNVERIFIED)

#### 5f. Transactional outbox pattern

- Problem: the connector receives a message and must both (a) persist it and (b) publish an event to a queue. If it persists and then crashes before enqueueing, the message is never processed; if it enqueues and then fails to persist, the consumer sees a phantom. (UNVERIFIED)
- Outbox: write the message row and an "outbox" row (or just the message row with `status='new'`) in **one** Postgres transaction. A relay or the worker itself then picks rows up. No second system needs a distributed transaction. (UNVERIFIED)
- pg-boss supports this natively: `boss.send` inside the caller's transaction with ORM adapters. (VERIFIED https://github.com/timgit/pg-boss)
- With BullMQ you cannot join Redis to the Postgres transaction, so the outbox row must store `bullmq_job_id` and a sweeper re-adds missing jobs (BullMQ is idempotent on `jobId` while the job exists). (UNVERIFIED — design inference)
- The outbox must be drained in order. Draining per chat (oldest `seq` first) gives order without global serialisation. (UNVERIFIED)

#### 5g. Dead-letter handling

- BullMQ: jobs that exhaust `attempts` land in the `failed` set; `removeOnFail: 1000` keeps the last 1000 failed jobs. There is no built-in DLQ, but a failed set plus a manual re-add is the usual approach; the docs mention `queue.retryJobs` style manual retrying under Patterns. (VERIFIED https://docs.bullmq.io/guide/jobs/fifo for removeOnFail; DLQ absence UNVERIFIED)
- pg-boss: "dead letter queues with redrive" are a built-in feature. (VERIFIED https://pgboss.io/)
- For Mr. Agent, a dead letter is a message we could not process after N attempts: a throwaway table `inbox_dead_letters` or `status='dead'` with `last_error`, so the agent sees the chat as "stale" instead of silently missing a lead. (UNVERIFIED — design inference)
- Retries should be split by error type: a transient error (S3 timeout, AI provider 429/503) retries with exponential backoff; a permanent error (corrupt media, unsupported message type, unknown JID) should go straight to dead letter without burning attempts. (UNVERIFIED)

#### 5h. Back-pressure

- Producer-side back-pressure: if the inbox insert rate exceeds worker throughput, the table grows. Monitor `count(*) WHERE status='new'` per agent. If above a threshold for one agent, pause that agent's Baileys socket reads (do not ack? Baileys handles acks itself) or degrade: store rows, skip AI drafts, mark "draft pending". (UNVERIFIED)
- BullMQ: `queue.setGlobalConcurrency(n)` and `setGlobalRateLimit(max, duration)`; a `RateLimitError` moves the job back to wait without consuming an attempt. (VERIFIED https://docs.bullmq.io/guide/queues/global-concurrency ; https://docs.bullmq.io/guide/rate-limiting)
- pg-boss: polling workers are described as "backpressure-compatible", so a worker only polls when it has capacity. (VERIFIED https://github.com/timgit/pg-boss)
- Per-agent fairness: a chatty agent must not starve others. With Postgres, the worker query `ORDER BY priority, created_at LIMIT n FOR UPDATE SKIP LOCKED` on rows of all agents gives approximate fairness; a per-agent fair scheduler (weighted round-robin over the `agents` table) is more work. (UNVERIFIED)
- AIMD-style: when the AI provider returns 429, halve the draft concurrency for a minute. (UNVERIFIED)

#### 5i. Observability

- BullMQ: `exportPrometheusMetrics()` gives `bullmq_job_count{queue, state}`. (VERIFIED https://docs.bullmq.io/guide/metrics/prometheus)
- pg-boss: OpenTelemetry traces and metrics, plus a dashboard package. (VERIFIED https://pgboss.io/)
- Postgres-based design: expose one Prometheus gauge per important SQL query (inbox depth per status, age of oldest `new` row per agent, dead-letter count, processing latency p50/p95). Postgres `pg_stat_activity` and `pg_locks` help find lock waits. (VERIFIED https://www.postgresql.org/docs/17/explicit-locking.html for pg_locks existence)
- End-to-end lag metric: `now() - message.timestamp` for the row just marked `done`, per agent, exported as a histogram. This is the number that proves "under 5 seconds" from the build plan. (VERIFIED context/BUILD-PLAN-v3.md for the 5 second target)

### 6. Recommended design (for Mr. Agent)

One Postgres primary, one writer path, one ordered per-chat lane, Redis for caching only.

**Pipeline stages:**
1. Baileys `messages.upsert` handler (in the connector process) writes each message in a single transaction: `INSERT INTO inbox_messages ... ON CONFLICT (account_id, wa_message_id) DO NOTHING`; if a row was inserted, take the chat row lock and assign `seq`. On commit, `NOTIFY inbox_new` (payload = row id) to wake workers.
2. Worker pool (`FOR UPDATE SKIP LOCKED`, `LIMIT batch`) claims the lowest `seq` per chat; one claim per chat at a time because the claim predicate is `seq = (SELECT min(seq) FROM inbox_messages WHERE status IN ('new','failed_retryable') AND chat_id = m.chat_id)`.
3. Worker steps inside one transaction: upsert chat/contact, copy media reference, insert conversation message, update `chat_read_state`. Media bytes go to S3 first with a content key `sha256`; the DB transaction records the key only, so S3 writes are outside the transaction and idempotent by hash.
4. After the DB transaction commits, enqueue a `draft-reply` job (BullMQ) keyed `draft-<chat_id>-<seq>`; BullMQ handles retries on AI provider errors. Draft results are written back with `UNIQUE (inbox_message_id)` so a duplicate job cannot create two drafts.
5. Metrics and dead letter as in 5g/5i.

**Schema sketch:**
```sql
-- one row per agent WhatsApp account (Baileys session or later Cloud API)
CREATE TABLE wa_accounts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id      uuid NOT NULL,
  channel       text NOT NULL CHECK (channel IN ('baileys','cloud_api')),
  phone_e164    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE chats (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES wa_accounts(id),
  chat_jid              text NOT NULL,              -- e.g. 9715...@s.whatsapp.net or 1203...@g.us
  is_group              boolean NOT NULL DEFAULT false,
  next_seq              bigint NOT NULL DEFAULT 1,  -- per-chat counter, guarded by row lock
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, chat_jid)
);

CREATE TABLE inbox_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES wa_accounts(id),
  chat_id         uuid NOT NULL REFERENCES chats(id),
  chat_jid        text NOT NULL,
  wa_message_id   text NOT NULL,                    -- Baileys WAMessage.key.id
  from_me         boolean NOT NULL,
  sender_jid      text,
  wa_timestamp    bigint,                           -- seconds from WhatsApp, for display only
  seq             bigint NOT NULL,                  -- ordering within the chat
  kind            text NOT NULL DEFAULT 'message',  -- message|reaction|receipt|update|delete
  payload         jsonb NOT NULL,                   -- trimmed WAMessage (do not keep binary)
  status          text NOT NULL DEFAULT 'new',      -- new|processing|done|retry|dead
  attempts        int  NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_by       text,
  locked_at       timestamptz,
  last_error      text,
  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz,
  UNIQUE (account_id, wa_message_id),               -- idempotency key
  UNIQUE (chat_id, seq)                             -- ordering key
);

-- claim query (one row per chat, the oldest unprocessed one)
-- SELECT m.* FROM inbox_messages m
-- WHERE m.status IN ('new','retry') AND m.next_attempt_at <= now()
--   AND m.seq = (SELECT min(seq) FROM inbox_messages x
--                WHERE x.chat_id = m.chat_id AND x.status IN ('new','retry'))
-- ORDER BY m.received_at
-- LIMIT 50
-- FOR UPDATE SKIP LOCKED;

CREATE INDEX inbox_pending_idx
  ON inbox_messages (status, next_attempt_at, chat_id, seq);

-- optional explicit serializer; transaction-scoped, releases on commit
-- SELECT pg_try_advisory_xact_lock(hashtextextended(chat_id::text, 0));

CREATE TABLE inbox_dead_letters (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inbox_message_id uuid NOT NULL REFERENCES inbox_messages(id),
  account_id      uuid NOT NULL,
  reason          text NOT NULL,
  last_error      text,
  moved_at        timestamptz NOT NULL DEFAULT now()
);
```

**Retry policy:** `attempts = 8`; delays `[1s, 5s, 30s, 2m, 10m, 1h, 3h, 6h]` with jitter; after the last attempt set `status='dead'` and copy to `inbox_dead_letters`. (UNVERIFIED — values chosen, not from a source)

**Why not BullMQ for the main lane:** BullMQ gives job-id dedupe, retries and concurrency, but not per-chat ordering without Pro groups; the job-id dedupe disappears once the job is auto-removed; and Redis cannot be joined to the Postgres transaction that stores the message. (VERIFIED above for each mechanism; combined conclusion UNVERIFIED)

## Limitations

1. **No true exactly-once.** Every approach is at-least-once; duplicate processing is prevented only by the idempotency key, and a bug that skips the key reintroduces duplicates. (UNVERIFIED)
2. **Per-chat ordering has a cost.** The claim query with `seq = min(seq) ... FOR UPDATE SKIP LOCKED` needs the `(status, next_attempt_at, chat_id, seq)` index and grows slower as the backlog grows; with a very long stuck chat the lane stalls for that chat until the row is dead-lettered or timeouts are introduced. (UNVERIFIED)
3. **A poison message stalls its chat.** Until the row is dead-lettered, later messages in that chat wait. Mitigation: bounded attempts and a "skip after timeout" rule. (UNVERIFIED)
4. **Tail latency from the gap rule.** Using arrival order instead of WhatsApp timestamp can show a delayed phone relay after newer live messages; using timestamp order risks "a message older than the last processed one" being invisible. Either rule needs a documented decision. (UNVERIFIED)
5. **Advisory lock exhaustion.** All advisory locks share the lock table (`max_locks_per_transaction`, `max_connections`); the docs warn of a hard ceiling in the tens/hundreds of thousands and that exhaustion stops all locking. Transaction-level locks per chat are short, which limits exposure, but a leaked session-level lock is a risk. (VERIFIED https://www.postgresql.org/docs/17/explicit-locking.html)
6. **`pg_advisory_lock` with `LIMIT` is dangerous** as documented; copy the subquery form. (VERIFIED https://www.postgresql.org/docs/17/explicit-locking.html)
7. **BullMQ job-id dedupe is not durable** when auto-removal is on, and ids must avoid `:` and be non-numeric. (VERIFIED https://docs.bullmq.io/guide/jobs/job-ids)
8. **BullMQ job-id dedupe is per queue**, not global. (VERIFIED https://docs.bullmq.io/guide/jobs/job-ids)
9. **BullMQ open source has no per-group ordering or per-group concurrency**; that is a Pro feature and Pro is a paid per-organization licence. (VERIFIED https://docs.bullmq.io/bullmq-pro/groups ; https://docs.bullmq.io/bullmq-pro/introduction)
10. **BullMQ Pro price and contract terms are UNVERIFIED** because the pricing page could not be fetched; budget a sales conversation.
11. **BullMQ stalls** when the Node.js event loop is blocked; our AI drafting (JSON parsing, embeddings) must run in a sandboxed processor or stay outside the queue processor. (VERIFIED https://docs.bullmq.io/guide/workers/stalled-jobs)
12. **Redis loss = queue loss.** BullMQ's in-flight state lives in Redis; a flush or failover can lose jobs. Our local Redis enables AOF, but Postgres remains the system of record in the recommended design. (VERIFIED context/docker-compose.yml)
13. **Redis streams per-chat ordering is not built in**; consumer groups spread entries across consumers, so ordered processing needs one stream per shard or external locks. (UNVERIFIED)
14. **Stream growth** must be trimmed (`MAXLEN`/`XTRIM`); an untrimmed stream consumes memory indefinitely. (UNVERIFIED)
15. **pg-boss singletonKey/policy option shapes are UNVERIFIED** — the docs page returned 404; only the existence of "storage policies" is verified. (VERIFIED https://pgboss.io/)
16. **pg-boss has a single maintainer.** Bus-factor risk and slower security response. (VERIFIED https://pgboss.io/)
17. **Baileys can deliver the same message twice** (phone relay with `requestId` and a later notify). (VERIFIED vendor/baileys/lib/Types/Events.d.ts)
18. **History is reverse-chronological** and can arrive in many chunks; importing without re-sorting corrupts the transcript and the AI style-learning. (VERIFIED vendor/baileys/lib/Types/Events.d.ts)
19. **WhatsApp Web mode itself breaks WhatsApp's terms** and can get the agent's number banned; the queue design cannot fix that product risk. (VERIFIED context/BUILD-PLAN-v3.md)
20. **Multi-tenant fairness** is only approximate with `ORDER BY received_at`; one noisy agent can delay others. (UNVERIFIED)
21. **S3 media writes cannot be inside the Postgres transaction**; a crash between S3 put and commit leaves orphan objects, and a crash after commit but before put leaves a dangling key. Use content-addressed keys and a repair job. (UNVERIFIED)
22. **Clock skew / identical seconds:** WhatsApp timestamps are second-resolution, so `messageTimestamp` alone cannot order messages. (UNVERIFIED)
23. **Sequence assignment under retry:** if the connector calls the insert transaction twice for the same message (e.g. reconnect), `ON CONFLICT DO NOTHING` prevents a second seq, but only if the transaction body is written that way. (UNVERIFIED)

## Recommendations for Mr. Agent

1. **Build the Postgres inbox + outbox first, not a queue.** Add `wa_accounts`, `chats`, `inbox_messages`, `inbox_dead_letters` to `context/init.sql` migrations; the connector's `messages.upsert` handler does one `INSERT ... ON CONFLICT DO NOTHING` in the same transaction that bumps `chats.next_seq`. This satisfies the build-plan item "message pipeline: intake, privacy gate, database tables, per-chat queue, duplicate checks". (VERIFIED context/BUILD-PLAN-v3.md)
2. **Use `(account_id, wa_message_id)` as the only dedupe key** and never delete `inbox_messages` rows; keep them forever or move to a cold partition. BullMQ job-id dedupe is not a substitute because removed jobs are no longer duplicates. (VERIFIED https://docs.bullmq.io/guide/jobs/job-ids)
3. **Order by `seq`, not by WhatsApp `messageTimestamp`.** Increment `next_seq` under the chat row lock. Re-sort history chunks by timestamp before assigning seq. (UNVERIFIED — design decision)
4. **Claim with `FOR UPDATE SKIP LOCKED` plus a per-chat `seq = min(seq)` predicate.** Skip `pg_advisory_lock` for the hot path; if a second serializer is needed, use `pg_try_advisory_xact_lock(hashtextextended(chat_id::text, 0))` so a busy chat never blocks the worker. (VERIFIED https://www.postgresql.org/docs/17/sql-select.html ; https://www.postgresql.org/docs/17/explicit-locking.html)
5. **Run workers in the same Node.js/TypeScript service as the API, with `NOTIFY`/`LISTEN` wake-up** plus a 1-2 second polling fallback; batch size 50. This keeps idle load low at hundreds of agents. (UNVERIFIED)
6. **Use BullMQ only after the inbox commit**, for `draft-reply`, `download-media`, `upload-s3` and `notify-agent` jobs. Set `jobId` to a prefixed id (`draft-<uuid>`, no `:`), `removeOnComplete: { age: 3600, count: 5000 }`, `removeOnFail: { age: 7 * 86400 }`, `attempts: 5`, `backoff: { type: 'exponential', delay: 2000, jitter: 0.3 }`. (VERIFIED https://docs.bullmq.io/guide/retrying-failing-jobs ; https://docs.bullmq.io/guide/queues/auto-removal-of-jobs for the options)
7. **Set `enableOfflineQueue: false` on the production BullMQ connection** so a Redis outage returns HTTP 503 and the outbox sweeper retries, rather than hanging requests. Remember the limitation that Redis must be up when the queue object is created. (VERIFIED https://docs.bullmq.io/patterns/failing-fast-when-redis-is-down)
8. **Do not buy BullMQ Pro groups at launch.** Our ordering key is per chat and already enforced in Postgres; Pro's value (round-robin across groups, per-group concurrency, group rate limits) applies if we later move drafting to a single BullMQ queue shared by all agents. Re-evaluate when queue lag exceeds targets or when per-agent rate limits become mandatory; then request a written per-organization price. (VERIFIED https://docs.bullmq.io/bullmq-pro/groups ; price UNVERIFIED)
9. **Do not adopt Redis streams as the system of record.** If we later need fan-out to several consumers (e.g. analytics + drafting), add a second consumer that reads from Postgres, or use pg-boss's Pub/Sub API for fan-out. (VERIFIED https://github.com/timgit/pg-boss for pub/sub; recommendation UNVERIFIED)
10. **Cap per-agent AI spend and provider rate limits** with `Worker` `limiter: { max: 10, duration: 1000 }` per agent queue or `setGlobalRateLimit`; treat 429s as `RateLimitError` so the attempt is not consumed. (VERIFIED https://docs.bullmq.io/guide/rate-limiting)
11. **Dead letter with redrive.** Put unrecoverable rows in `inbox_dead_letters`, surface a count per agent in the web app, and provide a "replay" action that sets `status='new'`, `attempts=0`, and keeps the original `seq`. (UNVERIFIED — design)
12. **Export metrics to Prometheus:** `bullmq_job_count` from `queue.exportPrometheusMetrics()`, plus custom gauges `inbox_new_depth`, `inbox_oldest_age_seconds{agent}`, `inbox_dead_total`, `draft_latency_seconds`. Alert if `inbox_oldest_age_seconds > 5` (the build-plan target) or if dead letters increase. (VERIFIED https://docs.bullmq.io/guide/metrics/prometheus ; context/BUILD-PLAN-v3.md)
13. **Back-pressure rule:** if `inbox_new_depth` for one agent exceeds e.g. 500 rows or the oldest `new` row is older than 10 seconds, stop creating draft jobs for that agent (store messages only) and show "catching up" in the app. (UNVERIFIED — thresholds chosen)
14. **Test the failure paths now:** kill a worker mid-batch, restart Postgres, simulate double delivery of the same `wa_message_id`, deliver history chunks out of order, and assert one row and correct order. This is what proves "no missed, duplicated or out-of-order messages" from the build plan. (VERIFIED context/BUILD-PLAN-v3.md)
15. **Partition `inbox_messages` by month** once it passes a few million rows, and keep an index on `(status, next_attempt_at, chat_id, seq)`. Postgres partitioning is native and keeps the claim query fast. (UNVERIFIED)

### Assumptions

- "Hundreds of agents and thousands of chats" means roughly 100-1000 agent accounts, 1-50k active chats, and 10k-1M messages per day. (UNVERIFIED — assumption)
- One Postgres primary with async read replicas is the deployment; no multi-region writes. (UNVERIFIED — assumption)
- The connector and the workers run in the same AWS me-central-1 VPC and share the Postgres primary. (UNVERIFIED — assumption)
- The task brief refers to "BullMQ Pro groups"; I compared open-source BullMQ with Pro groups and treated Pro as optional. (UNVERIFIED — interpretation)

## Sources

https://docs.bullmq.io/guide/queues
https://docs.bullmq.io/guide/jobs/job-ids
https://docs.bullmq.io/guide/retrying-failing-jobs
https://docs.bullmq.io/bullmq-pro/groups
https://docs.bullmq.io/bullmq-pro/groups/concurrency
https://docs.bullmq.io/bullmq-pro/introduction
https://docs.bullmq.io/guide/workers/concurrency
https://docs.bullmq.io/guide/workers/stalled-jobs
https://docs.bullmq.io/guide/queues/global-concurrency
https://docs.bullmq.io/guide/queues/global-rate-limit
https://docs.bullmq.io/guide/rate-limiting
https://docs.bullmq.io/guide/queues/auto-removal-of-jobs
https://docs.bullmq.io/guide/jobs/deduplication
https://docs.bullmq.io/guide/jobs/fifo
https://docs.bullmq.io/guide/metrics/prometheus
https://docs.bullmq.io/patterns/idempotent-jobs
https://docs.bullmq.io/patterns/failing-fast-when-redis-is-down
https://github.com/timgit/pg-boss
https://pgboss.io/
https://redis.io/docs/latest/develop/data-types/streams/
https://redis.io/docs/latest/commands/xautoclaim/
https://www.postgresql.org/docs/17/explicit-locking.html
https://www.postgresql.org/docs/17/transaction-iso.html
https://www.postgresql.org/docs/17/sql-select.html
https://www.postgresql.org/docs/17/runtime-config-locks.html
https://www.postgresql.org/docs/17/functions-admin.html
vendor/baileys/lib/Types/Events.d.ts
vendor/baileys/lib/Types/Message.d.ts
context/BUILD-PLAN-v3.md
context/docker-compose.yml
