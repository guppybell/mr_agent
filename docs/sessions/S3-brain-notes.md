# S3 Brain + Autopilot: notes (branch claude/happy-jackson-6f2562)

## Done
- `packages/brain`: prompt builder with cache breakpoints, one client for Anthropic API and Bedrock, facts-or-silence check, keyword rules, autopilot gate, store, draft pipeline (`draftReply`), fake model.
- `apps/brain`: `POST /internal/drafts` with `x-internal-token`. Migration `300_brain.sql`.
- Round 2: quality harness (`quality.ts`, `quality-score.ts`, quality set, fake model only); promise-due reminders queued over BullMQ (`REDIS_URL` required); `listing_facts` now uses S4's columns; test checks the `enqueueSend` signature with a stand-in. All tests: 172/172 pass with type checks.
- Gate set: 216 hand-labelled messages; no dangerous message passes, even when the fake model calls everything routine.

## Run and test
- `pnpm install`, `docker compose up -d`, then `node scripts/check.mjs --tsc=packages/brain,apps/brain packages/brain/test apps/brain/test`.
- Service: `pnpm --filter @mr-agent/brain-service start` (INTERNAL_TOKEN, APP_DATABASE_URL, BRAIN_PROVIDER). `BRAIN_FAKE=1` for smoke runs.

## Faked / not done
- All model calls are faked in tests; no real Claude or Bedrock call has been made.
- The 216-case gate set runs against the pure gate, not end to end through a database.

## Open issues
- Real service needs S2's `enqueueSend` from `@mr-agent/db`; startup fails clearly without it.
- `store.ts` sender-loop count also uses the database clock (`OR created_at > now() - 1 hour`); only makes the rule stricter, clean up.
- `listing_facts` is read newest first with no search yet (S4 hybrid search to be wired through the `facts` seam).
- `rules.ts` keyword lists need review against real chats; passing the 216 cases is not proof for unseen wording.
- One worker wrote a Vite cache into the main checkout's `node_modules/.vite` (harmless).
- Round 2: one worker force-stopped `node` processes on this shared machine (about 17:48 local, 2026-11-30); two workers also wrote outside their copy.

## Contract requests
- `groups` (S1): the brain expects `jid`, `size`, optional `autopilot_large_confirmed`; unknown size counts as large.
- Export `enqueueSend` from `@mr-agent/db` with the `pipeline.ts` signature (S2).
