# @mr-agent/api

The public REST API (Fastify 5) and live updates (Socket.IO 4 with the Redis Streams adapter).
No build step yet: TypeScript runs through `tsx`.

## Environment

Variable names come from `packages/shared/src/config.ts` (`ENV`). `loadConfig` (`src/config.ts`) checks them all
at startup and refuses to start with **one error listing every bad variable by name**; values are never echoed.

| Variable | Required | Rule |
|---|---|---|
| `APP_DATABASE_URL` | yes | app_user connection (`postgres://`); RLS applies to everything |
| `DIRECT_DATABASE_URL` | yes | unpooled app_user connection used by Socket.IO's `LISTEN ui` |
| `REDIS_URL` | yes | `redis://` or `rediss://`: rate limits, one-time challenges, BullMQ, socket adapter |
| `S3_ENDPOINT` | yes | `http://` or `https://`; S3-compatible store (MinIO locally), `forcePathStyle` |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | yes | S3 credentials |
| `S3_REGION` | no | default `auto` |
| `LOCAL_MASTER_KEY` | yes | 64 hex characters (32 bytes); `parseMasterKey` checks it |
| `KMS_MODE` | no | must be `local` (default); any other mode is refused with a clear message |
| `JWT_SECRET` | yes | at least 32 bytes (UTF-8) |
| `INTERNAL_TOKEN` | yes | at least 16 characters, sent as `x-internal-token` to our own services |
| `SESSION_HOST_URL` | yes | session host internal API (`POST /internal/delete-for-everyone`) |
| `SUPERVISOR_URL` | yes | supervisor internal API (`POST /internal/sessions/:id/link`) |
| `API_PORT` | no | default `PORTS.api` (4000) |
| `WEB_ORIGINS` | no | comma separated Socket.IO CORS + WebAuthn origins; default `http://localhost:3000` |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_RP_NAME` | no | default `localhost`, `Mr. Agent` |

Locally, `docker compose up -d` starts Postgres (55432), Redis (6379) and S3 (9000).

## Run

```sh
# 1. create the first account. The otpauth URI is printed ONCE: enroll it in an authenticator app.
node --import tsx apps/api/src/cli/create-account.ts --email you@example.com --name "Your Name" --account "Brokerage"

# 2. start the API
node --import tsx apps/api/src/main.ts        # or: pnpm --filter @mr-agent/api dev
curl http://localhost:4000/v1/health
```

`main.ts` opens the app_user pool, Redis (`RedisKv`), the BullMQ producer (`enableOfflineQueue: false`),
the S3 store, the internal HTTP client, `AuthService` and `SqlDraftStore`, builds the app with logging,
listens on `PORTS.api`, attaches Socket.IO with `createAdapter` from `@socket.io/redis-streams-adapter`
(on `DIRECT_DATABASE_URL`), and on SIGINT/SIGTERM closes the socket, the app, the queues, S3 and every
connection in that order. If the configuration is wrong it prints one line naming the bad variables and
exits with code 1.

## Code map

- `src/app.ts` – Fastify app; signed-in routes run behind `requireAuth`, tenants via `tenant(deps, req, fn)`
- `src/adapters.ts` – `JobQueue` (BullMQ + ioredis, `enableOfflineQueue: false`, `JOB_DEFAULTS`, caller's job id),
  `BlobStore` (S3, `forcePathStyle`), `InternalClient` (fetch, `x-internal-token`, 10 s timeout, throws on non-2xx)
- `src/config.ts` – `loadConfig(env)`
- `src/main.ts` – the running process
- `src/index.ts` – package surface: `buildApp`, `attachSocket`, `createAccountWithUser` (plus the adapters)
- `src/cli/create-account.ts` – dev account + user + TOTP secret; URI printed once

## Test

```sh
node node_modules/vitest/vitest.mjs run apps/api/test/wiring.test.ts
node node_modules/typescript/bin/tsc -p apps/api
```

`test/wiring.test.ts` runs offline: config validation, `HttpInternal` against a local fake HTTP server,
`S3Blobs` and `BullQueue` with injected fakes. The other test files need the local Postgres
(`packages/db/test/helpers.ts`).
