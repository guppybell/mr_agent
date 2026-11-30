# S1 Connector notes (2026-11-30). INCOMPLETE. Branch claude/eager-cohen-d2bfea
## Done
Migration 100; wa-engine (FakeEngine, BaileysEngine, encrypted login store, local/AWS KMS, Redis caches); host parts: lease,
identity, groups store, watchdog, inbound/privacy gate (+ retry fix), media, lifecycle, SQL pipeline stand-in; wa-supervisor;
wa-connector safety fixes (+ label jid leak fix).
## NOT done
Quarantine and outbox sender (each failed twice; tests hung, then round-trip limit), so also SessionHost core, control API,
host main.ts (supervisor starts this file, so it cannot run yet), end-to-end FakeEngine tests (restart, logout, quarantine),
provenance script + OUTBOUND.md (failed twice). The host is therefore NOT usable yet. index.ts exports pipeline-port only.
Partial work (unverified, may be pruned): D:/cline-worker/state/wt/ j-mx2xtnlm, j-mx2zn90k (quarantine), j-mx2xtw0n, j-mx2znb3t (sender).
## Tests
Full run: 209/210 pass; tsc clean (wa-engine, session-host, supervisor, db, wa-connector). Fails only in the full run:
inbound.test "retries a transient database failure ... in order" (seq 101, expected 100; alone passes 3/3).
Treat as a possible real ordering race under load. Includes rls.test.ts (passes).
Run: MR_AGENT_ROOT=<worktree> node scripts/check.mjs --tsc=<projects> <test folders>
## Faked
FakeEngine; SQL stand-in for S2 functions; mocked baileys socket; local KMS. No real WhatsApp.
## Review
Lead glanced at I, J, D security code only; worker-written tests are not independently reviewed.
## Open / contract requests
- Local S3 is port 9000, not 8333 (CONTRACTS, config.ts).
- EngineEvent lacks "caught up" and chat names (privacy picker).
- Plan 8.3 columns raw_proto/media_key/expires_at live in S1 tables instead; outbox lacks quotedId/by.
- Whoever changes chats.privacy must invalidate the private-list cache (PrivateChatList.invalidateIn).
