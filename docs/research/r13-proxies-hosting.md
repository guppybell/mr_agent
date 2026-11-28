# r13: Proxies and hosting for hundreds of WhatsApp Web sessions

## Summary

Mr. Agent will run one Baileys linked-device session per agent number, at first hundreds of them, from AWS Middle East (UAE). Baileys connects straight to WhatsApp over a WebSocket and accepts a proxy through two socket options: `agent` (the WebSocket upgrade path) and `fetchAgent` (media upload and download) VERIFIED (vendor/baileys/lib/Types/Socket.d.ts). Both take a Node.js `http.Agent`. `HttpsProxyAgent` from the `https-proxy-agent` package is the natural choice because it opens a CONNECT tunnel to the proxy and it "also works with ... WebSockets" VERIFIED (https://github.com/TooTallNate/proxy-agents/tree/main/packages/https-proxy-agent).

The central lesson is that proxies are a fix for connection problems, not a licence to automate. WAHA's own proxy page frames the proxy as a cure for phones whose QR pairing hangs, gets logged out at once, or shows a FAILED state, and it recommends a proxy "close to the phone number's location" VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). The same page ends by saying there is nothing the tool can do about Meta detecting the network VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).

So my proposal is: run the volume connector plane in `me-central-1` on EC2, give each number a **sticky** egress identity (UAE first), use residential or mobile proxies only for numbers that fail UAE-datacenter checks, and keep session-to-server assignment sticky with a Redis lease so that two servers never hold the same session at once. Treat the cost figures at the end as planning numbers with UNVERIFIED price parts, because the AWS pricing pages did not render prices to me.

## Findings

### Why a stable IP per number, and why datacenter IPs may look suspicious

- A WhatsApp Web linked device is a browser-like client. The phone holds the account, and the linked device logs in over the network like a web browser tab would VERIFIED (vendor/baileys/README.md, https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). A real web browser on a phone stays on the same mobile network most of the day. Hopping a session between networks on every reconnect is therefore a visible oddity UNVERIFIED (inference from how browsers connect; no source states it).
- WAHA's block-avoidance page lists behaviours WhatsApp treats as non-human: sending to strangers, fixed send times, no profile picture, links flagged as spam VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/). A constantly changing network origin is the same class of signal, and many operators assume WhatsApp scores it too UNVERIFIED (folklore from operator practice; no official statement).
- Mid-session IP changes have a concrete, verified cost of their own: when WhatsApp sees a session move network it can push a new QR code or move the session into FAILED, and the session then needs re-pairing VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). Even if the security side were folklore, an unstable IP is an operational stability risk.
- Datacenter IP ranges are widely believed to be recognised and treated as "not a phone" UNVERIFIED (folklore). No page in this job confirms a list of flagged ranges, a penalty applied to datacenter IPs, or what WhatsApp does with them.
- WAHA's advice is about country match, not proxy type: put the proxy near the number. WhatsApp "expects a regular person to talk mostly with contacts that are within the same area of your phone number" VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/). For Mr. Agent the phone number and the contacts are both in the UAE, so the egress should also be in the UAE.

### Proxy types, sticky sessions, and UAE IPs

- **Datacenter proxy**: a proxy hosted in a cloud or hosting network. Cheap and fast, single-tenant dedicated IPs are easy to buy. The IP's owner is a hosting company, which is the signature most often linked to automation UNVERIFIED (folklore).
- **Residential proxy**: traffic exits through a real home internet connection, so the IP belongs to a consumer ISP. These are rented by the gigabyte or by the IP, and are often shared across many customers UNVERIFIED (general market knowledge; the pages read here do not describe the market).
- **Mobile proxy**: traffic exits through a 4G/5G carrier connection. The IP belongs to a mobile operator and many subscribers share it, which is said to make it look the most ordinary UNVERIFIED (folklore). In practice many UAE mobile proxies rotate their IP every few minutes by re-dialling the modem, which is exactly what sticky sessions exist to prevent UNVERIFIED.
- **Sticky session**: a proxy feature where the provider gives you one exit IP for a chosen time window (for example 10 or 30 minutes, or until you ask for a new one) instead of a new IP per request UNVERIFIED (general proxy-vendor feature; no page here documents the exact rules of any provider). For WhatsApp, Mr. Agent needs **very long sticky windows**: the same exit IP for the whole life of the session, and a deliberate, slow IP change only when we must re-pair.
- **Credential handling**: WAHA passes proxy credentials as `server`, `username`, `password` fields, and uses `host:port` without the `http://` or `https://` prefix VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). With `HttpsProxyAgent` we can pass either a URL string such as `http://user:pass@host:port` or a `URL` object VERIFIED (https://github.com/TooTallNate/proxy-agents/tree/main/packages/https-proxy-agent). Never log that URL, because the password sits inside it. Store proxy credentials in AWS Secrets Manager and inject them at process start with IAM-scoped access VERIFIED (AWS Secrets Manager is a core service in every AWS Region, https://aws.amazon.com/about-aws/global-infrastructure/regions_az/).
- **UAE IPs**: dozens of agents on one `me-central-1` Elastic IP looks like one office of robot rooms UNVERIFIED (inference). Plan one stable egress per number: either an Elastic IP attached to a per-number NAT gateway, or a per-number dedicated static IP bought from a proxy or ISP in the UAE. AWS bills Elastic IP addresses whether they are attached or idle VERIFIED (https://aws.amazon.com/ec2/pricing/on-demand/). Public IPv4 addresses are billed separately on the VPC pricing page VERIFIED (https://aws.amazon.com/ec2/pricing/on-demand/).

### How Baileys accepts a proxy

- `SocketConfig.agent?: Agent` is documented as "proxy agent" and `SocketConfig.fetchAgent?: Agent` as "agent used for fetch requests -- uploading/downloading media" VERIFIED (vendor/baileys/lib/Types/Socket.d.ts). Both are optional; if both are undefined, Baileys uses the host's own network.
- `makeWASocket` is also exported as `default` from the package root, so the entry point is `import makeWASocket from '@whiskeysockets/baileys'` VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).
- Our spike already wires both: `agent: proxyAgent` for the WebSocket and `fetchAgent: proxyAgent` for media, from a single `HttpsProxyAgent(WA_PROXY)` instance VERIFIED (context/wa-connector-spike.ts). The gap identified in r19 is that `WA_PROXY` is read once at module load and shared by the single socket VERIFIED (research/r19-spike-gap-analysis.md), which is fine for one session and wrong for multi-session hosting: each session must build its own agent from its own proxy record.
- `HttpsProxyAgent` "connects to an intermediary 'proxy' server and issues the CONNECT HTTP method" and, because of that, it also works for WebSockets VERIFIED (https://github.com/TooTallNate/proxy-agents/tree/main/packages/https-proxy-agent). It accepts extra headers for the CONNECT request via `options.headers` VERIFIED (https://github.com/TooTallNate/proxy-agents/tree/main/packages/https-proxy-agent). It does **not** accept `socks5://` URLs on its own; SOCKS would need the sibling `socks-proxy-agent` package (not read here) UNVERIFIED.
- Media fetches use `getWAUploadToServer`, which takes the socket config including `fetchAgent` and `options` VERIFIED (vendor/baileys/lib/Utils/messages-media.d.ts). If `fetchAgent` is missing, uploads leave via the server's own IP even though the WebSocket is tunnelled, which leaks the datacenter address UNVERIFIED (inference from the two separate options).
- Pin only the WhatsApp version, not DNS: `waWebSocketUrl` and `version` are config keys VERIFIED (vendor/baileys/lib/Types/Socket.d.ts). Do not tunnel via the `HTTPS_PROXY` environment variable alone; set the two options explicitly so that the proxy choice is auditable per session UNVERIFIED (design choice).

### WAHA's proxy guidance (useful reference, not our engine)

- Two modes: a container-wide proxy via environment variables and a per-session proxy in the session create body VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). This is the model to copy: proxy settings are a **session** property.
- Global variables: `WHATSAPP_PROXY_SERVER`, `WHATSAPP_PROXY_SERVER_USERNAME`, `WHATSAPP_PROXY_SERVER_PASSWORD`, and `WHATSAPP_PROXY_SERVER_LIST` (comma-separated servers chosen round-robin) VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). Round-robin is exactly what we must **avoid** for WhatsApp: a session must keep one exit.
- `WHATSAPP_PROXY_SERVER_INDEX_PREFIX` picks a proxy from the list by session-name prefix VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). That is a deterministic, name-based assignment, which is the same idea as our sticky hash.
- Per-session fields on `POST /api/sessions/`: `config.proxy.server`, `config.proxy.username`, `config.proxy.password` VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).
- Its troubleshooting list is worth mirroring in our runbook: long load after QR scan, login failure, instant logout, a fresh QR, or immediate FAILED VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). All are symptoms our support page should explain.
- Fallback when a proxy cannot be bought: run the connector on a small machine on a real office network and expose it over a tunnel. WAHA calls this "tunneling" and warns that it does not defeat Meta's network detection VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). This is a viable pilot path for a handful of VIP agents UNVERIFIED.
- WAHA also warns that one recommended proxy provider causes reconnects due to "internal geonode issues" VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). Test any provider for 72 hours before onboarding agents onto it.

### Memory and CPU per session (estimate)

- Baileys avoids a Chromium browser: it uses a direct WebSocket, and the README says skipping Selenium or Chromium saves "about half a gig" of memory VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). That is about the only figure the docs give.
- My planning figure: 80-150 MB RSS per idle connected session in Node 22, rising to roughly 200-300 MB during a history sync or a media upload UNVERIFIED (own estimate; no benchmark in any source read here).
- CPU: a connected idle session is nearly free, since it is one WebSocket plus a ping every `keepAliveIntervalMs` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts). History sync, group metadata refresh, and media encryption are the bursts UNVERIFIED (inference from the config surface).
- Sizing with that assumption: a `t3.large` (2 vCPU, 8 GiB) could hold about 30 sessions with headroom, and a `m7i.xlarge` (4 vCPU, 16 GiB) about 60-80; memory, not CPU, is the constraint UNVERIFIED. Treat these as starting points and load-test with 20 soak sessions for 48 hours before committing.
- Sockets: each session needs one outbound TLS connection to WhatsApp plus media connections. Check the open-file limit (`ulimit -n`) on Ubuntu AMIs, which defaults low enough to matter at hundreds of sessions on one host UNVERIFIED.

### Process model

- **One process per session** gives crash isolation: a memory leak or an unhandled rejection in one agent's connector cannot take down hundreds. The cost is one Node runtime per session (extra baseline memory) and more processes to supervise UNVERIFIED (standard engineering trade-off).
- **Many sessions per process** is cheaper in memory but couples failures. One spec gap found earlier: a logged-out branch currently exits the whole process VERIFIED (research/r19-spike-gap-analysis.md). In a multi-session process, that log-out of one number would kill every session in the process UNVERIFIED (direct consequence).
- **Worker threads** in one container share memory space heaps but a crashing worker still takes the process with it, and a segfault in a native module kills all workers UNVERIFIED. I prefer separate child processes inside a small supervisor that owns only the pairing/status API, plus Kubernetes on Amazon EKS as the outer supervisor.
- Kubernetes makes "one pod per N sessions" natural, and gives disruption budgets and health probes. Amazon EKS is listed as a core service in every AWS Region VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/). A simpler alternative for a small team is Node `child_process.fork` with one child per session group and a JSON control channel UNVERIFIED.

### Sticky assignment, leases, and failover

- Assign each `sessionId` to a server with a deterministic hash of the session id over the live server list, so that any worker can compute the owner without coordination UNVERIFIED (standard consistent-hashing practice). Rebalance only by moving whole sessions one at a time.
- Before a worker starts a socket, it must acquire a lease: `SET wa:lease:<sessionId> <workerId> NX PX 60000` in Redis, then extend it with a periodic compare-and-set. Only the holder of the `NX` key may connect UNVERIFIED (standard Redis SET-with-expiry practice; the Redis command reference was not read in this job). Amazon ElastiCache is available as a core service in every AWS Region, so the lock store sits beside the connector VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/).
- On failover: the old worker's lease expires (60 s TTL), the new worker's `NX` succeeds, then it loads the auth state from Postgres and connects. Running two sockets on one credential at the same time risks WhatsApp dropping one or kicking the device out UNVERIFIED, so **never** start a replacement while the lease is still valid; a deliberate takeover must first delete the lease and wait a full keepAlive interval.
- Store `owner_worker`, `lease_expires_at`, and `last_heartbeat_at` on the `sessions` table in Postgres so operations can see the map. When Redis is unavailable, a row lock (`SELECT ... FOR UPDATE`) around lease acquisition in Postgres is the fallback UNVERIFIED.
- Heartbeat rule (proposal): worker writes `wa:hb:<workerId>` every 10 s with a 30 s TTL. Other workers treat a missing heartbeat as death only after 3 misses. This avoids split-brain during a short network blip on the VPC UNVERIFIED.
- Pairing must happen on the worker that will own the session, or the QR must expire (default `qrTimeout` in Baileys) before hand-over VERIFIED (vendor/baileys/lib/Types/Socket.d.ts lists `qrTimeout`). Bind pairing requests to the assigned worker.

### AWS me-central-1 (UAE) services and data residency

- The region code is `me-central-1`, named "Middle East (UAE)" VERIFIED (https://docs.aws.amazon.com/general/latest/gr/rande.html).
- Every AWS Region is built from at least three isolated Availability Zones, and "all traffic between AZs is encrypted" VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/).
- These are listed as core services in all Region launches, in this exact list: Amazon EC2, Elastic Block Store, Elastic Load Balancing, Amazon RDS, Amazon ElastiCache, Amazon S3, AWS KMS, AWS Secrets Manager, Amazon EKS, AWS Fargate, Amazon VPC, CloudWatch, Amazon SQS, Amazon SNS, AWS Lambda, AWS Systems Manager, and AWS Identity and Access Management VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/).
- Remaining open point: pgvector is a Postgres extension, and whether RDS for PostgreSQL in me-central-1 ships an extension version with pgvector, and which one, is UNVERIFIED. Verify with `SELECT * FROM pg_available_extensions WHERE name = 'vector';` on a test instance before the launch decision.
- Data-residency benefit for Dubai customers: keeping session credentials, messages, and media in the UAE Region means the product can run without moving customer data to another country. That AWS frame as a benefit of regional footprints VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/). Whether this satisfies any specific UAE regulator (for example TDRA or DIFC rules) is UNVERIFIED; talk to counsel.
- Latency from `me-central-1` to Dubai is a single-digit to low-tens of milliseconds, which is well inside WhatsApp's tolerance for WebSocket traffic UNVERIFIED. Proxy hops add their own latency; keep the proxy in the UAE too.

### Cost estimate per 100 agents (planning numbers)

- The AWS pricing pages I fetched did not render their price tables into text, so the dollar figures below are my estimates at current list rates and are UNVERIFIED. Examples of what was visible: on-demand EC2 is billed per hour, EBS-optimization is free by default on current instance types, and Elastic IP addresses are charged in use and idle VERIFIED (https://aws.amazon.com/ec2/pricing/on-demand/). Always re-price with the AWS Pricing Calculator before budgeting VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/).
- Connector plane, 100 sessions: 3 × `t3.large` across 3 AZs for isolation and spare capacity, about $0.09-0.13 per hour each in a Gulf region UNVERIFIED, so roughly $200-290/month. Add 3 Elastic IPs (about $3-4 each per month if per-address billing applies) UNVERIFIED.
- Egress proxy: dedicated static datacenter IPs from a UAE-adjacent provider, about $2-5 per IP per month for 100 IPs is $200-500/month UNVERIFIED. Residential or mobile proxies are far higher, often dollars per GB, so budget them only for numbers that need them UNVERIFIED.
- Managed data plane: RDS for PostgreSQL (db.t4g.medium with Multi-AZ optional) around $60-170/month, ElastiCache Redis (cache.t4g.small) around $15-30/month, S3 for media with lifecycle to cold storage around $10-40/month at low volume UNVERIFIED.
- KMS key use plus Secrets Manager secrets ($0.40 per secret per month at current list style pricing) is small at this scale: 100 secrets are about $40/month UNVERIFIED.
- Totals: about $500-1,000 per month for 100 agents on datacenter egress, or $1,500-3,000 per month if a large share moves to residential or mobile proxies UNVERIFIED. That is roughly $5-10 per agent per month at the low end and $15-30 at the high end.

## Limitations

- Nothing in the sources read for this job proves that datacenter IPs are scored worse by WhatsApp, that the IP is checked at all, or that residential and mobile proxies reduce bans. Every claim of that kind is marked UNVERIFIED.
- WAHA's proxy page is written for WAHA's engines (WEBJS, NOWEB, and others listed in its navigation) VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). Its advice transfers conceptually to Baileys because both speak the WhatsApp Web protocol, but no WAHA statement was tested against Baileys here.
- The Baileys README says little about proxies; only the two options in the type file are documented, with no examples or timeouts VERIFIED (vendor/baileys/lib/Types/Socket.d.ts).
- `HttpsProxyAgent` supports HTTP(S) CONNECT only. SOCKS5 proxies need another package, and the SOCKS path was not tested UNVERIFIED.
- Memory and CPU per session are estimates. No benchmark was found locally or on the pages listed, so capacity plans may be wrong by a factor of two in either direction UNVERIFIED.
- The AWS pricing tables did not render in text, so every dollar figure in the cost section is an estimate UNVERIFIED. Prices in `me-central-1` often differ from `us-east-1`.
- pgvector availability in RDS for PostgreSQL in `me-central-1` could not be checked UNVERIFIED. This can block the whole data plane if the extension is missing.
- A shared proxy pool means third-party operators sit between Mr. Agent and WhatsApp and can read traffic metadata. That is a confidentiality risk with customer data, and it also puts our traffic in the hands of a company whose IPs may already be flagged UNVERIFIED.
- WhatsApp's Terms forbid disguising your location through IP proxying, and r08 already flags that per-agent residential proxies sit on that clause VERIFIED (research/r08-ban-risk.md). Using proxies does not make automation compliant.
- One number with one proxy is still a single point of failure: if the proxy's exit IP is dead, the session reconnects from a new IP and may need re-pairing VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/).
- Redis lease semantics are assumed, not tested against our ElastiCache configuration (cluster mode vs single node) UNVERIFIED.
- EKS and containers add Kubernetes expertise we may not have yet; a plain ASG of EC2 instances with a supervisor is less capable but simpler UNVERIFIED.

## Recommendations for Mr. Agent

1. **Fix the address of each number.** Create a `session_egress` table with one row per session holding the proxy type, host, port, credentials secret ARN, country, and `assigned_at`. Every restart must reuse the same egress until you deliberately re-pin it.
2. **Build a per-session socket factory.** Replace the global `WA_PROXY` in the spike with `makeSocketForSession(session)` that builds a new `HttpsProxyAgent` from that session's proxy record and passes it as both `agent` and `fetchAgent` VERIFIED (context/wa-connector-spike.ts, vendor/baileys/lib/Types/Socket.d.ts). Fail closed: if the proxy record exists but the agent cannot be built, refuse to connect, because a silent direct connect leaks the datacenter IP.
3. **Start with UAE datacenter egress on dedicated static IPs, one per number.** Watch for the WAHA proxy symptoms (slow load, instant logout, fresh QR) after pairing VERIFIED (https://waha.devlike.pro/docs/how-to/proxy/). Only move a number to a residential or mobile proxy if it keeps failing within 7 days.
4. **Verify the exit IP at connect time.** After each connect, call an IP-echo service through `fetchAgent` and store the answer with the session state. Alert if the IP drifts from the pinned IP without a deliberate re-pin.
5. **Never rotate proxy IPs mid-session.** For providers that rotate on a timer, choose the longest sticky window they sell and re-key on a schedule that matches a planned reconnect, not an arbitrary timer UNVERIFIED.
6. **Use one process per session group of about 20 with a supervisor**, and set `makeWASocket` disconnects to be handled inside the group so that a log-out of one number never exits the host process VERIFIED (research/r19-spike-gap-analysis.md). Roll out on EKS with a PodDisruptionBudget of at least one spare node.
7. **Add Redis leases before any failover work.** `SET NX PX` with 60 s TTL plus 10 s heartbeats, and a reaper that only reassigns after three missed beats. Log every lease acquisition and release with the session id; two owners in the log is a Sev-1 bug.
8. **Keep everything in `me-central-1`.** EC2, RDS, ElastiCache, S3, KMS, and Secrets Manager are all confirmed core services there VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/). Add a KMS key per tenant or a shared key with per-tenant data keys, as r12 advises VERIFIED (research/r12-session-storage-security.md).
9. **Spline the total cost per 100 agents and re-check with the AWS Pricing Calculator** before any commitment VERIFIED (https://aws.amazon.com/about-aws/global-infrastructure/regions_az/). Budget proxy spend separately, because it scales with agent count and is the biggest variable.
10. **Write the proxy rules into the product, not only the ops sheet.** Support docs should tell agents that a proxy is a stability tool and that WhatsApp's anti-spam rules still apply: reply only, no cold outreach, no fixed send times VERIFIED (https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/).

## Sources

https://waha.devlike.pro/docs/how-to/proxy/
https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/
https://aws.amazon.com/about-aws/global-infrastructure/regions_az/
https://aws.amazon.com/ec2/pricing/on-demand/
https://github.com/TooTallNate/proxy-agents/tree/main/packages/https-proxy-agent
https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://docs.aws.amazon.com/general/latest/gr/rande.html
vendor/baileys/lib/Types/Socket.d.ts
vendor/baileys/lib/Utils/messages-media.d.ts
context/wa-connector-spike.ts
research/r19-spike-gap-analysis.md
research/r08-ban-risk.md
research/r12-session-storage-security.md
