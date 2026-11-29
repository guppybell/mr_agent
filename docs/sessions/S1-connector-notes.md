# S1 Connector notes (WORK IN PROGRESS: stopped at the usage limit, 2026-11-29)

## Built and committed (branch claude/eager-cohen-d2bfea)
- `packages/db/migrations/100_connector.sql`: tenant_keys, wa_auth_creds, wa_signal_keys, session_leases, session_egress,
  groups, group_members, quarantine_batches, media_objects, wa_raw_messages, wa_chat_timers, message_expiry; forced RLS;
  SECURITY DEFINER `wa_sessions_to_run()` and `accounts_with_expired_messages()`. `rls.test.ts` passes with it.
- `packages/wa-engine`: FakeEngine (worker, 8 tests), crypto (AES-256-GCM + AAD), kms (local + AWS KMS wrapper with
  encryption context {accountId, sessionId}, per-session DataKeys), auth-store (Baileys auth state in Postgres, encrypted,
  wipe on 401). 16 tests pass, tsc clean.
- `apps/wa-session-host/src/pipeline-port.ts`: PipelineFns (S2 signatures) + `loadDbPipeline()`.
- Contracts/tests: sql-pipeline stand-in, redis-cache.

## In flight when stopped (worker jobs; they merge themselves if they pass)
- `apps/wa-session-host/test/support/sql-pipeline.ts` (SQL stand-in for S2's functions)
- `packages/wa-engine/src/redis-cache.ts` (RedisCacheStore, GroupMetadataCache)

## Written but NOT committed (in the worktree; commit after redis-cache lands and tsc passes)
- `packages/wa-engine/src/baileys-engine.ts` (lead-written; all plan 4.3 socket settings), `src/jid.ts`, updated `src/index.ts`
- tests/contracts: `apps/wa-session-host/test/{lease,identity-groups,watchdog}.test.ts` (implementations not started)

## Still to do
lease, identity + groups store, watchdog, quarantine (S3, encrypted), media, deletions/edits/ephemeral, host core
(privacy gate, ingest, outbox sender with send guard + human wins, restrictions, disconnect handling, recycle),
control API (127.0.0.1 + INTERNAL_TOKEN), wa-supervisor, wa-connector Stage 0 fixes, provenance check script, final notes.

## Facts found
- Local S3 runs on port 9000 (docker-compose), not 8333 as CONTRACTS/config.ts say.

## Contract requests (draft)
- EngineEvent has no "caught up" event and no chat-name event (privacy picker needs dm names); BaileysEngine exposes `caughtUp`.
- Plan 8.3 puts raw_proto/media_key/expires_at on messages; S1 uses its own tables (wa_raw_messages, media_objects, message_expiry).
- outbox has no columns for quotedId / by; the stand-in keeps them in guard_result.
- Whoever changes chats.privacy must invalidate the session host's private-list cache.
