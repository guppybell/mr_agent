# S1 Connector (plan stage 1; sections 4.2-4.5, 4.7-4.9, 4.11-4.12, 4.14, 4.16, 8.1)

Build the WhatsApp Web side: everything that talks to Baileys, behind `ChannelAdapter` (`@mr-agent/shared`).

1. `packages/wa-engine`: `BaileysEngine implements ChannelAdapter` with every socket setting in 4.3 (`Browsers.macOS('Desktop')`, `syncFullHistory`, the `shouldSyncHistoryMessage` override, `getMessage` from our store, `cachedGroupMetadata` through a Redis 5-minute cache, `emitOwnEvents`, no auto mark-online), events mapped to `EngineEvent` through core `normalizeMessage`. Also `FakeEngine implements ChannelAdapter` (scriptable, in-memory) that every other session can use in tests. Export both.
2. Encrypted login store (4.4): Baileys auth state in `wa_auth_creds` / `wa_signal_keys`, envelope encryption with a per-account data key in `tenant_keys`. `KMS_MODE=local` (AES-256-GCM, master key from `LOCAL_MASTER_KEY`) and an AWS KMS implementation behind the same interface, with encryption context `{accountId, sessionId}`. Keys deleted on 401. Write this yourself (security).
3. `apps/wa-session-host`, one session per process:
   - disconnect handling with core `decideDisconnect` + `FailureCounter`; Redis lease lock (4.3); watchdogs (4.12); daily jittered recycle;
   - privacy gate before anything is stored (8.2 step 1); history quarantine, encrypted, to S3 bucket `quarantine` until `wa_sessions.privacy_done` (4.5), then released through the privacy picker list;
   - calls the db pipeline functions named in `shared/pipeline.ts`. Code against those signatures; until S2 lands, use an in-memory stand-in in your tests;
   - claims the outbox for its session, re-runs core `checkSendGuard` at send time, "human wins" cancel, typing presence only on opt-in, `markSent`;
   - restriction signals (time-lock, capping, 463 / 475 / 479) become `restriction` events and `wa_sessions.restriction_state`;
   - deletions, edits, disappearing messages, view-once (4.16); groups bootstrap, daily reconciliation and group cache (4.6); identity table (4.7); media to S3, one-to-one at once and groups on demand (4.8);
   - internal control API on 127.0.0.1 only, with `INTERNAL_TOKEN`.
4. `apps/wa-supervisor`: session registry, leases, start/stop hosts, re-link queue, internal health API.
5. Stage 0 fixes in `apps/wa-connector`: token and origin check on its control API; no message text in logs.
6. Outbound allow-list notes and a Baileys package provenance check script.

Migrations 100-199. **Done when:** everything runs against `FakeEngine` in tests (restart with no missed, duplicated or out-of-order messages; logout leads to needs_relink without exiting; group sends use the cache; quarantine holds until the picker), and `BaileysEngine` type-checks against the real Baileys 7.0.0-rc14 types. Linking a real phone is the owner's step later (Spike A), not yours.
