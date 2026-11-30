# Outbound allow-list — session host (S1, plan 4.3 / 4.14, r19, review P10)

Session hosts have **no public port**. Outbound traffic is deny-all except the
destinations below: WhatsApp's servers, our own services (Postgres, Redis, S3,
KMS) and the session's own proxy, so a compromised library cannot send the
stored logins anywhere else. This is a network policy around the host process,
not code in this package.

## Allowed destinations

| Destination | Address | Why | Status |
|---|---|---|---|
| WhatsApp WebSocket | `web.whatsapp.com:443` | Baileys `DEFAULT_ORIGIN`, the linked-device stream | VERIFIED (r01) |
| WhatsApp media | `mmg.whatsapp.net:443` | default media download host (`MediaDownloadOptions.host`) | VERIFIED (r01) |
| WhatsApp media, other | whatever `refreshMediaConn` returns | Baileys may rotate media hosts | unverified |
| IP-echo service | host not chosen yet | exit-IP check at every connect (plan 4.14.3) | unverified |
| Postgres | local `localhost:55432`; prod RDS `me-central-1` (port unverified) | app data; only via `withTenant` as `app_user` (RLS) | local VERIFIED (docker-compose.yml) |
| Redis | `REDIS_URL`, local `redis://localhost:6379` | leases `wa:lock:<sid>`, private-list + group-metadata caches, relink queue | VERIFIED (config.ts) |
| S3 | `S3_ENDPOINT`, local `http://localhost:9000`, path-style | buckets `media`, `library`, `exports`, `quarantine`; local creds in infra/s3/s3.json, never logged | VERIFIED (docker-compose.yml, media.ts); config.ts says 8333, wrong locally (S1 notes) |
| KMS | `KMS_MODE=local`: no network (in-process AES-256-GCM, dev only, blocked in prod). `KMS_MODE=aws`: AWS KMS `me-central-1` via `KMS_KEY_ID` | wrap/unwrap per-session data keys, encryption context `{accountId, sessionId}` | VERIFIED (kms.ts) |
| Secrets Manager | AWS `me-central-1` | proxy credentials behind `session_egress.secret_ref` | unverified |
| Per-session proxy | `session_egress` row: `proxy_type` http/https/socks5, `host`, `port` | this session's only route to WhatsApp | VERIFIED (100_connector.sql, plan 4.14) |

## Proxy rules (plan 4.14)

- The proxy is passed as both `agent` (socket) and `fetchAgent` (media) through
  `HttpsProxyAgent`. **Fail closed**: if the proxy record exists but the agent
  cannot be built, refuse to connect; a silent direct connection leaks the
  datacenter address.
- Exit IP is echoed at every connect and compared with `session_egress.pinned_ip`;
  alert on drift. One IP per number, never shared between numbers, never rotated
  mid-session.

## Not allowed / notes

- Everything else is denied: no general internet egress, no Anthropic or Meta
  calls from the host (the brain does its own), no package registries or CDNs.
- Baileys might reach other WhatsApp endpoints (version check, uploads). We pin
  `version` so no version-fetch host is needed; the full host set beyond
  `web.whatsapp.com` / `mmg.whatsapp.net` is unverified.
- Logs carry ids only: never message text, phone numbers, invite codes, tokens
  or keys.
