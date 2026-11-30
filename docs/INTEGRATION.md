# Integration checklist (master)

Owner's instruction (2026-11-30): merge everything once all seven sessions finish. Uploading to GitHub is a separate yes.

## Trial merge, 2026-11-30 (throwaway copy at `D:/cw-projects/mr-agent-trial`)
- All seven branches merge; the only conflict is `pnpm-lock.yaml` (regenerate it, never hand-merge).
- No session edited master-owned files. S4's edits to `packages/core/src/{export-parser,index}.ts` were allowed. Migrations stay in their ranges (100, 200, 300, 400, 600, 700).
- Tests on the trial: 887 passed, 6 failed, 12 skipped.
  - `packages/brain/test/store.test.ts`: S3's fixture `listing_facts` collides with S4's real table → fix sent to S3.
  - `packages/importer/test/style-source.test.ts`: asserts S3's `style_samples` table is absent → fix sent to S4.
  - `apps/brain/test/server.test.ts`, `apps/api/test/wiring.test.ts`: fail in the full run, pass alone (S2 and S3 still building there) → re-check at merge.

## Merge steps
1. Merge in order: S4 export parser is in already → S1 → S2 → S3 → S4 → S6 → S7 → S5 (`git merge --no-ff claude/<branch>`), taking either side of `pnpm-lock.yaml` and then running `pnpm install` to regenerate it.
2. Master wiring (contract work only):
   - `packages/db/src/index.ts`: add `export * from './inbox'; export * from './outbox'; export * from './ui-events';` (S2's contract request).
   - Check S1's session host and S7's soak sink switch from their stand-ins to the real `ingestMessage` / `claimOutbox` / `markSent`.
   - Check S3's brain calls the real `enqueueSend`, and S2's workers call the brain at `PORTS.brain`.
   - Check apps/api mounts S6's webhook plugin at `/v1/webhooks/meta`.
   - Apply each session's "Contract requests" from `docs/sessions/*-notes.md`, or record why not.
3. Run every test file plus `packages/db/test/rls.test.ts` (forced RLS on every table from every migration) and all type checks.
4. End-to-end on `FakeEngine`: message in → stored once → draft → approve or autopilot → outbox → sent → echo deduped → socket event → screen.
5. Fix failures through worker jobs (not by hand), then commit. Remove the trial worktree (`git worktree remove D:/cw-projects/mr-agent-trial`).
