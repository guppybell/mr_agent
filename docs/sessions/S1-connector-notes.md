# S1 Connector notes (2026-11-30). Pieces built; NOT yet safe to call finished. Branch claude/eager-cohen-d2bfea
## Done
Migration 100; wa-engine (Fake + Baileys engines, encrypted login store, KMS, Redis caches, provenance script, OUTBOUND.md);
session host: lease, inbound/privacy gate, media, deletions/edits, groups, watchdog, connection policy, quarantine
(3 modules), sender, SessionHost, control API, main.ts; wa-supervisor; wa-connector safety fixes. Ordering race fixed.
Lead review found and workers fixed: history bypassed quarantine into the inbox; private chats with no row were ingested;
expiry marked privacy done without a choice; held data deleted before commit; same lock owner id; logout kept login keys.
## Tests (2 full runs)
Run 1: 336/337. Run 2: 337/337. tsc clean (wa-engine, session-host, supervisor, db, wa-connector). Provenance offline: pass.
FLAKY, open: session-host.test "restart ... files offline messages once, in arrival order, and dedupes a redelivery".
Possible real ordering/loss bug under load: fix before any real phone.
core/test/export-parser.test cannot load: src/export-parser is not on this branch (not S1's).
Run: MR_AGENT_ROOT=<worktree> node scripts/check.mjs --tsc=<projects> <test folders>
## Not verified
FakeEngine only; host never started against real services (needs S2 pipeline functions; SQL stand-in in tests).
Worker-written tests not independently reviewed; sender, send-state, connection-policy, quarantine-crypto code not read by lead.
Provenance --online likely misreads npm's real reply shape (untested; should fail closed).
## Open / contract requests
- If a quarantine write keeps failing, that message is dropped (only its id is logged).
- A session with no session_egress row connects directly (dev); production should refuse.
- S3 is port 9000, not 8333. EngineEvent lacks "caught up" and chat names. outbox lacks quotedId/by.
- raw_proto/media_key/expires_at live in S1 tables. Changing chats.privacy must call PrivateChatList.invalidateIn.
- Worker incident: one used the shared git stash (list is empty now); the kit's "git push" flag was only "git stash push".
