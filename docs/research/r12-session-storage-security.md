# r12: Storing WhatsApp Web session credentials safely (Baileys auth state) and the security model around them

## Summary

Mr. Agent runs one Baileys ("WhatsApp Web linked device") session per agent. Each session has a credential bundle called the **auth state**: `creds` plus a key-value store of Signal keys (`AuthenticationState = { creds: AuthenticationCreds; keys: SignalKeyStore }`) VERIFIED (vendor/baileys/lib/Types/Auth.d.ts). Whoever holds that bundle can act as the agent on WhatsApp. Baileys' own docs say the bundled file-based helper `useMultiFileAuthState` is not a production store, and they point to a proper SQL or No-SQL database VERIFIED (vendor/baileys/lib/Utils/use-multi-file-auth-state.d.ts, https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md).

For hundreds of agents the safe design is: one custom `SignalKeyStore` backed by Postgres (Redis as read cache only), every value encrypted with a per-agent data key wrapped by a shared AWS KMS key, one isolated session process per agent, a fail-closed control API with mutual TLS and HMAC, and a backup/restore rule that refuses to reuse slept sessions. The auth state is more sensitive than normal user data: it is a live credential, equivalent to a copy of the agent's WhatsApp login UNVERIFIED (inference from how the linked-device login works, see the README pairing section VERIFIED (vendor/baileys/README.md line 184)).

## Findings

### What is inside the auth state

**`creds` (type `AuthenticationCreds`)** holds:
- `signedIdentityKey` and `signedPreKey` (a `KeyPair` plus signature and `keyId`), `registrationId`, `noiseKey`, `pairingEphemeralKeyPair` VERIFIED (vendor/baileys/lib/Types/Auth.d.ts).
- `advSecretKey` (a string used for the "adv" encrypted secrets in messages), `me` (our own JID), `account` (`IADVSignedDeviceIdentity` — the signed device identity from the phone), `signalIdentities`, `myAppStateKeyId` VERIFIED (vendor/baileys/lib/Types/Auth.d.ts).
- Pre-key bookkeeping: `firstUnuploadedPreKeyId`, `nextPreKeyId` VERIFIED (vendor/baileys/lib/Types/Auth.d.ts).
- Sync bookkeeping: `lastAccountSyncTimestamp`, `processedHistoryMessages` (a `MinimalMessage[]` list that can grow with every history chunk), `accountSyncCounter`, `accountSettings`, `lastPropHash`, `routingInfo`, `platform`, `registered`, `pairingCode`, `additionalData` VERIFIED (vendor/baileys/lib/Types/Auth.d.ts).

**`keys` (type `SignalKeyStore`)** is a typed key-value store. `SignalDataTypeMap` lists the allowed key types VERIFIED (vendor/baileys/lib/Types/Auth.d.ts):
- `pre-key` → `KeyPair` (one-time keys other people use to start a session with us).
- `session` → `Uint8Array` (one Double Ratchet state per contact/device; this is what changes on nearly every message).
- `sender-key` → `Uint8Array` (group SenderKey state — the key that lets us encrypt to a whole group).
- `sender-key-memory` → `{ [jid: string]: boolean }` (which group members already received the sender key; per group).
- `app-state-sync-key` (`IAppStateSyncKeyData`) and `app-state-sync-version` (`LTHashState`) — these are the app-state keys that decode synced settings: labels, chat properties, mute/pin and contact changes.
- `lid-mapping` → `string` (phone number JID ↔ LID mapping; WhatsApp's newer local identifier).
- `device-list` → `string[]` (the other devices of a contact).
- `tctoken` → `{ token: Buffer; timestamp?; senderTimestamp? }` (privacy tokens for "new chat" messaging).
- `identity-key` → `Uint8Array` (Signal identity keys of other users, for safety-number checks).

The store interface has exactly three members: `get(type, ids)`, `set(data)` and optional `clear()` VERIFIED (vendor/baileys/lib/Types/Auth.d.ts). Note `set` takes a map of key type → { id → value }, and `null` means delete (`SignalDataTypeMap[T] | null`) VERIFIED (vendor/baileys/lib/Types/Auth.d.ts). Our store must honor null as a delete, or pre-keys and sessions will pile up forever.

The socket's `authState` is exposed with `keys` already upgraded to `SignalKeyStoreWithTransaction` VERIFIED (vendor/baileys/lib/Socket/socket.d.ts, `makeSocket` return type) and the config field is `auth: AuthenticationState` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts line 73).

### How often it is written

- `creds` change from time to time. Baileys emits `'creds.update': Partial<AuthenticationCreds>` and the README wiring is `sock.ev.on('creds.update', saveCreds)` VERIFIED (vendor/baileys/lib/Types/Events.d.ts line 16, vendor/baileys/README.md lines 299-300).
- Signal keys change on **every message received and sent**. The README states that when a message is received or sent the auth keys update and you must persist them (`authState.keys.set()`), or messages will not reach the recipient VERIFIED (vendor/baileys/README.md line 307).
- This means write volume is proportional to message volume. Earlier jobs of ours counted WhatsApp traffic per agent only in orders of magnitude UNVERIFIED (no per-agent message-rate measurement in this repo). For a busy Dubai agent at, say, 300 sends and 900 receives a day UNVERIFIED, each message touches at least one or two session rows plus occasional sender-key and device-list rows.
- `processedHistoryMessages` grows during the first history sync and is re-serialized on each creds save, so `creds` can get large. `syncFullHistory: false` is already set in our spike VERIFIED (context/wa-connector-spike.ts line 99).

### Serialization

Baileys docs insist on the `BufferJSON` utility for reliable auth-state serialization, especially as JSON VERIFIED (vendor/baileys/README.md line 331). Key values are `Uint8Array`/`Buffer`/protobuf objects and will corrupt if naively JSON-stringified VERIFIED (vendor/baileys/lib/Types/Auth.d.ts). Use `Buffer.toJSON`/`Buffer.from(...)` style replacer/reviver (BufferJSON) before writing to Postgres `jsonb` or Redis, and store binary blobs as `bytea` where possible UNVERIFIED (implementation detail; BufferJSON is verified, its exact API in 7.0.0-rc14 is not read here).

### Why `useMultiFileAuthState` is not for production

The official comments in the library say it is far more efficient than the old single-file store but not endorsed for production use except perhaps for a bot, and recommend a proper SQL or No-SQL database VERIFIED (vendor/baileys/lib/Utils/use-multi-file-auth-state.d.ts). Its API is `useMultiFileAuthState(folder) => { state, saveCreds }` VERIFIED (same file). Concrete problems for hundreds of tenants:
- One directory per session on a local disk, so credentials are unencrypted files and tied to one machine; a container restart with an ephemeral disk loses the session and forces a QR re-link UNVERIFIED (inference).
- No encryption, no access control beyond filesystem permissions, no audit trail UNVERIFIED.
- No concurrency control between two processes pointing at the same folder; two writers can interleave UNVERIFIED.
- It rewrites whole JSON files per key change UNVERIFIED (inference from the "single folder" design), which is slow I/O per message.
- Our spike uses it directly: `useMultiFileAuthState('.wa-auth')` VERIFIED (context/wa-connector-spike.ts lines 33 and 84). That is fine for a spike but must not ship.

### Storing it in Postgres (recommended) or Redis (cache only)

Recommended shape UNVERIFIED (design proposal):
- Table `wa_auth_creds (agent_id uuid primary key, version bigint, ciphertext bytea, iv bytea, tag bytea, wrapped_dek bytea, updated_at timestamptz)` — one row per agent for `creds`.
- Table `wa_signal_keys (agent_id uuid, key_type text, key_id text, ciphertext bytea, iv bytea, tag bytea, wrapped_dek bytea, updated_at timestamptz, primary key (agent_id, key_type, key_id))`.
- The `SignalKeyStore.get(type, ids)` becomes one `SELECT ... WHERE agent_id = $1 AND key_type = $2 AND key_id = ANY($3)`.
- The `set(data)` becomes one batched upsert (and `DELETE ... WHERE key_id IN (...)` for null values) inside a single Postgres transaction. That matches the transactional nature of Signal session updates VERIFIED (vendor/baileys/lib/Types/Auth.d.ts, `SignalKeyStoreWithTransaction`, `TransactionCapabilityOptions { maxCommitRetries, delayBetweenTriesMs }`).
- Write amplification: one message = a handful of row upserts. Wrap `set()` in a short debounce/batch (10-50 ms) UNVERIFIED so a burst of group messages becomes one commit.
- Locking: keep a single writer per agent. Postgres row locks plus `SELECT ... FOR UPDATE` on the creds row for creds saves are enough; `addTransactionCapability(state, logger, { maxCommitRetries, delayBetweenTriesMs })` exists in the library and is applied by the socket itself to `authState.keys` VERIFIED (vendor/baileys/lib/Utils/auth-utils.d.ts line 17, vendor/baileys/lib/Socket/socket.d.ts `authState.keys: SignalKeyStoreWithTransaction`).
- The `transaction(exec, key)` argument lets Baileys serialize work per key, so our store should not add its own global lock across key types UNVERIFIED.
- `makeCacheableSignalKeyStore(store, logger?, _cache?)` wraps a store with an in-memory (or passed) `CacheStore` VERIFIED (vendor/baileys/lib/Utils/auth-utils.d.ts line 9). `CacheStore` = `{ get, set, del, flushAll, close? }` VERIFIED (vendor/baileys/lib/Types/Socket.d.ts lines 11-21). Use it in front of Postgres to cut `get()` round-trips. Caveat: a cache that outlives a process and replays stale session keys is a correctness risk (see restore section) UNVERIFIED.
- Redis: good as a L2 cache with short TTL, and good for the per-agent lock (`SET lock:agent-id token NX PX 30000`). Do **not** make Redis the system of record unless persistence (AOF) is guaranteed, otherwise an eviction loses Signal sessions and messages fail to decrypt UNVERIFIED.
- Size: hundreds of agents × (sessions per active contact + sender keys per group + device lists) can reach thousands to hundreds of thousands of rows total. That is small for Postgres 17 UNVERIFIED.

### Encryption at rest: per-agent data key + AWS KMS envelope

- "Envelope encryption" = encrypt the payload with a data key (DEK), and encrypt the DEK with a wrapping key (KEK). The practice of using a wrapping key to encrypt data keys is known as envelope encryption VERIFIED (https://docs.aws.amazon.com/encryption-sdk/latest/developer-guide/concepts.html).
- A KMS key is a logical key resource. Keys you create are "customer managed keys", controlled by you, with your own key policy and logged in CloudTrail VERIFIED (https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html).
- We propose one KMS customer managed key in `me-central-1` per environment (not one per agent — that costs money and hits quotas), and one random 256-bit DEK per agent, stored only wrapped with `kms:Encrypt` (or via `GenerateDataKey`) in the same row UNVERIFIED. KMS pricing is per-key monthly plus per request VERIFIED (https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html).
- Data encryption should use AES-256-GCM with a random 96-bit IV per write and the tenant id in the additional authenticated data (AAD) so ciphertext cannot be copied between tenants UNVERIFIED. OWASP recommends authenticated encryption and a KEK at least as strong as the DEK, with the DEK encrypted form stored with the data and the KEK kept separately VERIFIED (https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html).
- AWS Encryption SDK alternative: it encrypts each message with a unique data key and stores the encrypted data key with the data, and supports an encryption context for integrity VERIFIED (https://docs.aws.amazon.com/encryption-sdk/latest/developer-guide/concepts.html). Keyrings are available for JavaScript VERIFIED (same page). Using the SDK with a KMS keyring is the least-code option UNVERIFIED.
- OWASP says to use KMS / key vault style stores rather than keys in config files, and to avoid storing keys in environment variables VERIFIED (https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html).
- Postgres Row-Level Security (RLS): with `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` every row needs to match a policy, and with no policy it is default-deny VERIFIED (https://www.postgresql.org/docs/17/ddl-rowsecurity.html). Table owners "typically" bypass RLS unless `FORCE ROW LEVEL SECURITY` is used, and `BYPASSRLS` roles always bypass VERIFIED (same). So the API's DB role must not be the table owner and must not have BYPASSRLS UNVERIFIED. RLS stops cross-tenant reads inside the app; it does not hide plaintext from someone with DB access — encryption does that UNVERIFIED (inference).

### What an attacker could do with a stolen session

- The auth state is what lets a linked device talk to WhatsApp without the QR scan — Baileys loads saved credentials and connects without QR VERIFIED (vendor/baileys/README.md lines 287-297).
- With `creds` + `keys` an attacker can:
  - Read new incoming messages and decrypt them (message/sender keys are in the store) VERIFIED (vendor/baileys/lib/Types/Auth.d.ts, README line 307).
  - Send messages as the agent on that number, 1:1 and in groups (`sendMessage`) VERIFIED (vendor/baileys/README.md, "Sending Messages").
  - Read and change labels / app state through the app-state keys VERIFIED (vendor/baileys/lib/Types/Auth.d.ts, `app-state-sync-key`).
  - Impersonate the device that already synced, so no new "linked device" warning appears on the agent's phone UNVERIFIED (inference from how the linked-device model works).
- Limits on what they can do: they cannot read the phone's local backups or messages that were never delivered to this device UNVERIFIED. Device-list and identity keys can break or trigger WhatsApp safety warnings if used from another IP than the agent's normal egress UNVERIFIED.
- Likely consequence: the number is a real estate agent's business identity; abuse can lead to spam reports and a ban UNVERIFIED.

### Key rotation

- AWS KMS automatic key rotation creates new key material for the **same** KMS key (default yearly, custom period possible). Old ciphertext still decrypts transparently VERIFIED (https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html).
- Crucially: "Key rotation has no effect on the data that the KMS key protects" — it does not rotate data keys or re-encrypt data, and it does not mitigate a compromised data key VERIFIED (same page).
- So rotation is two layers UNVERIFIED:
  1. KMS-level rotation of the KEK: free of code changes, protects future wraps only VERIFIED (same page).
  2. Per-agent DEK rotation: re-encrypt all rows for one agent with a new DEK and a new GCM IV, keep the old wrapped DEK in a `key_version` column until done, then delete it. Do this on a schedule (e.g. quarterly) and immediately if a DEK may have leaked UNVERIFIED.
- The WhatsApp-side keys (pre-keys, sessions, sender keys) are not "rotated" by us; they change as Baileys uses them VERIFIED (vendor/baileys/README.md line 307). The one thing we can do after a suspected compromise is remove the linked device from the phone, which can be done by calling `sock.logout()` (socket method `logout` exists) VERIFIED (vendor/baileys/lib/Socket/socket.d.ts) or by the agent unlinking the device in WhatsApp settings UNVERIFIED.

### Isolating each agent's session process

- One Node.js process (or worker) per agent session. Reasons UNVERIFIED (proposal):
  - A crash in one WhatsApp session does not take down the others.
  - Each session can have its own stable egress IP (`WA_PROXY` in our spike already sets a per-number proxy) VERIFIED (context/wa-connector-spike.ts lines 13-14, 37-38).
  - Memory limits and CPU limits per tenant are enforceable.
  - Secrets for one tenant are never loaded into another tenant's heap.
- Cost: the README notes Baileys replaces Selenium/Chromium and saves about half a gigabyte of RAM VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md). Hundreds of Node processes are still a lot; plan for a pool of small workers (e.g. 20-50 sessions per host) UNVERIFIED.
- The process must not log auth state. The spike uses pino at level `warn` VERIFIED (context/wa-connector-spike.ts line 41). Add a redaction list for `creds`, `keys`, tokens, and never dump `sock` in errors. Add a test that greps logs for `advSecretKey` UNVERIFIED.

### Audit logs

Log these events with agent id, actor, IP, time and result VERIFIED (vendor/baileys/lib/Types/Events.d.ts line 14 for `connection.update`) / UNVERIFIED (the rest is a proposal):
- `session.link.start` (pairing code or QR requested), `session.link.success`, `session.link.failed`.
- `session.connect` and `session.close` with `lastDisconnect` reason code (our spike already records `lastDisconnect` codes).
- `session.unlink` (logout / agent unlinks from the phone).
- `authstate.read` for control-plane reads (should be near zero — only the session process reads).
- `dek.unwrap` with reason; high unwrap rates are a signal of exfiltration.
- `control.api.call` — every send, label change and logout, with the API key id.
- KMS itself logs use of the key in CloudTrail when it is a customer managed key VERIFIED (https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html).
- Never log message plaintext into these audit rows — message content belongs in the message tables with its own access rules UNVERIFIED.

### Restore from backup and stale keys

- Signal sessions are ratcheting: each side advances the chain per message. Restoring a DB backup from before the last messages means the restored session state is behind what WhatsApp already used VERIFIED (inference from the Double Ratchet; the Signal repository type has `validateSession(jid) → { exists, reason? }` and `deleteSession(jids)`) VERIFIED (vendor/baileys/lib/Types/Signal.d.ts).
- Effect: incoming messages may fail to decrypt (`decryptMessage`) or outgoing messages may be rejected/silently broken because the README warns that failing to save key updates prevents messages reaching the recipient VERIFIED (vendor/baileys/README.md line 307).
- Baileys already has a recovery path: `migrateSession(fromJid, toJid)` and `deleteSession(jids)`, plus `validateSession` VERIFIED (vendor/baileys/lib/Types/Signal.d.ts), and the repo has `identity-change-handler.d.ts` for identity changes VERIFIED (file list). Use `validateSession` after a restore and `deleteSession` for broken ones so the next message triggers a fresh pre-key exchange UNVERIFIED.
- Same trap applies to Redis caches: a Redis L2 cache restored from an older snapshot than Postgres replays old sessions into the process UNVERIFIED.
- Rule: after any restore, always flush caches, run `validateSession` per known contact, and prefer "re-link the device" over "hope the keys are fine" for the affected agents UNVERIFIED.

### Control API security (our spike has none)

- The spike starts an HTTP server on `127.0.0.1` with `createServer` and handlers `/status`, `/labels`, `POST /send`, `POST /label`. There is no authentication, no authorization, no CSRF token, no rate limit and no TLS VERIFIED (context/wa-connector-spike.ts lines 215-256).
- Binding to `127.0.0.1` limits exposure to the host, but anything on the box (another container on host network, a compromised dependency, an SSRF in a local web page via `fetch('http://127.0.0.1:3001/send')` — browser won't send JSON cross-origin without CORS, but curl-like local code can) can send messages as the agent VERIFIED (code shows no auth) / UNVERIFIED (threat inference).
- `POST /send` accepts any `to` and `text` and sends immediately VERIFIED (context/wa-connector-spike.ts lines 232-240). One unauthenticated request = one WhatsApp message from the agent's number.
- Production needs:
  - Bind only to a private interface (or a unix socket), never `0.0.0.0` UNVERIFIED.
  - Mutual TLS between the API/backend and each session worker, with one client certificate per service UNVERIFIED.
  - Per-agent bearer token or HMAC signature over the request body plus a timestamp to stop replay UNVERIFIED.
  - Allow-list of actions per agent, and re-check that the recipient JID belongs to a chat the agent sees; reject `status@broadcast` and broadcast lists by default UNVERIFIED.
  - Per-agent rate limits, request size caps, and structured audit on every call UNVERIFIED.
  - The control password fix is already item 1 of our build order VERIFIED (context/BUILD-PLAN-v3.md line 24).

## Limitations

1. `useMultiFileAuthState` keeps plaintext JSON files on local disk; our spike uses it today VERIFIED (context/wa-connector-spike.ts line 84).
2. Baileys writes keys on nearly every message; any store that batches too long or drops writes breaks messaging VERIFIED (vendor/baileys/README.md line 307).
3. `processedHistoryMessages` in `creds` can grow large and is re-written with creds VERIFIED (vendor/baileys/lib/Types/Auth.d.ts).
4. BufferJSON is required for correct serialization; a naive JSON store corrupts keys VERIFIED (vendor/baileys/README.md line 331). Exact BufferJSON API in 7.0.0-rc14 not read here UNVERIFIED.
5. Redis is not durable by default; using it as system of record risks losing sessions UNVERIFIED.
6. Postgres RLS is bypassed by table owners and `BYPASSRLS` roles, and the pg_dump/superuser path ignores it VERIFIED (https://www.postgresql.org/docs/17/ddl-rowsecurity.html).
7. KMS key rotation does not re-encrypt existing data or fix a leaked data key VERIFIED (https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html).
8. KMS has per-key monthly cost and per-request cost; one key per agent would be expensive at hundreds of agents VERIFIED (https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html).
9. Stolen auth state = full send/receive/labels control of the agent's WhatsApp, with no phone prompt UNVERIFIED (inference).
10. Restoring old backups or old Redis snapshots restores stale ratchet state and can break decrypt/send VERIFIED (README line 307) / UNVERIFIED (ratchet explanation).
11. Run per-agent processes means many Node processes and many egress IPs; each proxy costs money and can fail UNVERIFIED.
12. The spike's control API is unauthenticated and unencrypted VERIFIED (context/wa-connector-spike.ts lines 215-256).
13. WhatsApp's terms: Baileys is not affiliated with WhatsApp and its maintainers discourage banned practices; using it at launch is a ToS risk already flagged in the build plan VERIFIED (https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md, context/BUILD-PLAN-v3.md lines 7-10).
14. The auth state cannot be "password-protected" on WhatsApp's side; there is no second factor on the linked device beyond the phone UNVERIFIED.
15. AWS Encryption SDK keyring features differ per language; the JS keyring set used here was not listed in detail UNVERIFIED.
16. We have no measured per-agent message rate in this repo, so write-volume numbers remain estimates UNVERIFIED.

## Recommendations for Mr. Agent

1. Build our own `PostgresSignalKeyStore` implementing `SignalKeyStore` (`get`, `set`, `clear`) per agent and pass it as `auth: { creds, keys }` to `makeWASocket` (vendor/baileys/lib/Types/Auth.d.ts, vendor/baileys/lib/Types/Socket.d.ts line 73). Make `null` in `set()` a delete.
2. Wrap it with `makeCacheableSignalKeyStore(store, logger)` and give that an in-memory `CacheStore` per process (vendor/baileys/lib/Utils/auth-utils.d.ts line 9, vendor/baileys/lib/Types/Socket.d.ts lines 11-21). Do not share that cache across processes.
3. Persist `creds` on `'creds.update'` and use `sock.ev.on('creds.update', saveCreds)`-style wiring (vendor/baileys/lib/Types/Events.d.ts line 16, vendor/baileys/README.md line 300).
4. Encrypt every `creds` and key row with AES-256-GCM under a per-agent DEK, store the DEK wrapped by one shared customer managed KMS key in `me-central-1`, and bind ciphertext to `agent_id` as AAD (https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html, https://docs.aws.amazon.com/encryption-sdk/latest/developer-guide/concepts.html, https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html).
5. Enable RLS on `wa_auth_creds` and `wa_signal_keys` filtered by a session `agent_id` setting, use a non-owner app role, enable `FORCE ROW LEVEL SECURITY`, and never give the app role `BYPASSRLS` (https://www.postgresql.org/docs/17/ddl-rowsecurity.html).
6. Run one isolated worker process per agent, with a `SET lock:agent:<id> NX PX 30000` Redis lock so only one worker owns a session at a time; give each a stable proxy via `WA_PROXY`, as in the spike.
7. Add DEK rotation: yearly automatic KMS rotation plus quarterly per-agent re-encrypt with a `dek_version` column; on suspected leak, re-link the device (`sock.logout()`) and rotate the DEK immediately.
8. After any DB or cache restore: flush all caches, call `validateSession(jid)` for known contacts, `deleteSession()` broken ones, and re-link devices when errors persist (vendor/baileys/lib/Types/Signal.d.ts).
9. Replace the spike control API now: mutual TLS to the backend, per-agent HMAC-signed requests with timestamps, recipient allow-list, rate limits, and an audit row for every call (context/wa-connector-spike.ts lines 232-240). This is already build-order item 1 (context/BUILD-PLAN-v3.md line 24).
10. Redact auth state from logs, forbid dumping `sock.authState`, and alert on unusual `dek.unwrap` volume and on KMS `Decrypt` calls from unexpected roles (CloudTrail) (https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html).
11. Keep `syncFullHistory: false` (as in the spike) to keep `creds.processedHistoryMessages` small and reduce write volume.
12. Treat a lost or stolen agent phone as an incident: remove the linked device from WhatsApp settings and delete the stored session rows.

## Sources
https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html
https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html
https://docs.aws.amazon.com/encryption-sdk/latest/developer-guide/concepts.html
https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/README.md
https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html
https://www.postgresql.org/docs/17/ddl-rowsecurity.html
vendor/baileys/lib/Types/Auth.d.ts
vendor/baileys/lib/Types/Signal.d.ts
vendor/baileys/lib/Types/Socket.d.ts
vendor/baileys/lib/Types/Events.d.ts
vendor/baileys/lib/Utils/auth-utils.d.ts
vendor/baileys/lib/Utils/use-multi-file-auth-state.d.ts
vendor/baileys/lib/Utils/pre-key-manager.d.ts
vendor/baileys/lib/Socket/socket.d.ts
vendor/baileys/README.md
context/wa-connector-spike.ts
context/BUILD-PLAN-v3.md
