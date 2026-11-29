# Mr. Agent: conventions for workers

- TypeScript, ESM, Node 22. Strict mode. No new dependencies unless the task says so.
- Run checks WITHOUT pnpm (pnpm fails in worktrees): `node scripts/check.mjs <test file>`. It links the installed packages into your copy, runs the test file, then the type check.
- Never create or edit `node_modules` yourself.
- Test files under `test/` are written by the lead and are the contract: never edit them. Make the code pass them.
- `packages/core` is pure logic: no I/O, no network, no imports from other packages, no `baileys` import.
- Export exactly the names and types the test file's header comment lists. Keep code small, readable and commented where a rule comes from the plan.
- Never log or print message text, phone numbers or secrets.
