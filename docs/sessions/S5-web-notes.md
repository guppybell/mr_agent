# S5 Web screens: notes (2026-11-30)
Branch `claude/zealous-gates-0c312b`.
**Done:** sign-in, connect + privacy picker, inbox, chat, autopilot activity, settings + kill switch, health, admin placeholder, PWA + web push, live updates with catch-up, offline queue, mock API + Socket.IO (`apps/web/mock`).
**Tests:** 199/199 (vitest, 10 files) + type check pass; Playwright 13/13 against the mock; `next build` passes.
**Run** (in `apps/web`, after `pnpm install`): `pnpm mock` and `pnpm dev:mock` (two terminals). Real API: `pnpm dev`, or set `NEXT_PUBLIC_API_URL`; push needs `NEXT_PUBLIC_VAPID_PUBLIC_KEY`.
**Tests:** from repo root `node scripts/check.mjs --tsc=apps/web --config=apps/web/vitest.config.ts apps/web/test`; from `apps/web`, `pnpm e2e`.

**Not done / open**
- Never run against the real API (S2). Passkey, web push and PWA install not tried on a real device.
- QR is shown as raw text, not a picture. Admin is a placeholder.
- Worker-written code was checked by tests; the lead did not review most of it line by line.
- Running Next rewrites `tsconfig.json` and `next-env.d.ts`; those edits were not committed.
- `pnpm-lock.yaml` left uncommitted (master regenerates). New dev deps: jsdom, testing-library.
- Kit: the scope gate misreads `[id]` folders and flags allowed files.

**Contract requests** (shapes in `apps/web/src/lib/extras.ts`; the mock serves them)
1. Login response and verify body (code or passkey); `GET /v1/me` shape.
2. `POST /v1/sessions` also returns `pairingCode` / `qr`; a way to refresh a rotating QR.
3. Privacy picker: accept chat ids, or add `jid` to `ChatSummary`.
4. `GET/PATCH /v1/settings`.
5. `POST /v1/messages/:id/cancel` for queued sends (a cancelled draft goes back to pending).
6. Error codes: `large_group_confirm_required` 409, `kill_switch` 423, `too_late` 409, `not_pending` 409.
7. Catch-up replays as normal `ui` events; held drafts appear in autopilot activity with `status: 'held'`.
8. `Api.with()` was added to the web client for tests (web-only, no API change).
