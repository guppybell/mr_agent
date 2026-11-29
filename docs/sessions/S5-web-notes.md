# S5 Web screens: notes (UNFINISHED, stopped at the usage limit, 2026-11-29)

Branch: `claude/zealous-gates-0c312b`. Status: about 30% done. No screens exist yet.

## Built (by the lead)
- `apps/web/package.json`, `tsconfig.json`, `next.config.mjs` (Next 15.5.29, React 19.1, socket.io-client 4.8.1, Playwright 1.62.0, which matches the Chromium already installed, revision 1234).
- `src/lib/api.ts`: typed REST client built only from `ROUTES` plus `EXTRA_ROUTES`. Refreshes once after a 401. The base URL is the only switch.
- `src/lib/extras.ts`: shapes missing from the contract (see Contract requests).
- `src/lib/client.ts`: browser singletons. `NEXT_PUBLIC_API_URL` picks mock or real API, so switching needs no code change.
- `src/lib/hooks.ts`: useSignedIn, useLiveEvents, useLiveStatus, useLoad, useNow.
- `mock/data.ts`: realistic seed data (8 chats including Arabic, a 250-member group, drafts, autopilot rows, a held draft).
- Specs (tests written first): `test/mock-server.test.ts` (about 50 cases), `test/format-queue.test.ts`, `test/live.test.ts`.

## Worker jobs started at the cut-off (may have merged on their own; check `git log`)
- A: `mock/server.ts` against `test/mock-server.test.ts`. Brief is in the lead's scratchpad (`taskA.md`).
- B: `src/lib/format.ts` and `src/lib/offline-queue.ts` against `test/format-queue.test.ts`.

## Left to do
1. `src/lib/live.ts` (worker; spec `test/live.test.ts`). It must export `createLive` and type `Live` with subscribe, onStatus, connected, lastSeq, track, receive and close. Catch-up seq is stored under `mr-agent.live.seq`.
2. `src/app/layout.tsx`, globals.css (black and white, system font, `dir="auto"`), `public/sw.js` + manifest, web push subscribe button (VAPID key from `NEXT_PUBLIC_VAPID_PUBLIC_KEY`).
3. Screens (two worker jobs, check = `node scripts/check.mjs --tsc=apps/web`, because workers must not start Next): sign-in, connect + privacy picker, settings, health, admin placeholder; inbox, chat (draft Approve / Edit / Discard, "sending in N s" + cancel, mode switch, large-group confirmation), autopilot activity (delete for everyone).
4. Playwright e2e against the mock, run by the lead from this worktree (Next breaks on cross-drive junctions).
5. Fill in test results here.

## Test results
None run yet: the worker jobs were still going at the cut-off.

## Contract requests (for the master)
1. `POST /v1/auth/login` response: `{ methods: ('code'|'passkey')[], passkeyOptions? }`. `verify` body is a code or a passkey assertion (see `LoginResult` and `VerifyBody` in `apps/web/src/lib/extras.ts`).
2. `GET /v1/me` shape: `Me`.
3. `POST /v1/sessions` should return `pairingCode` / `qr` as well as `sessionId`; the screen cannot show a code otherwise. QR rotation needs an event or polling route.
4. Privacy picker: `privateChatJids` / `aiOffChatJids` but `ChatSummary` has no jid. Either accept chat ids, or add `jid` to ChatSummary. The mock accepts chat ids for now.
5. Settings routes: `GET/PATCH /v1/settings` with `Settings` (default mode, night replies, typing, pause minutes, disclosure line).
6. Cancel a queued send: `POST /v1/messages/:id/cancel` (409 `too_late` once sent; a draft goes back to pending).
7. Error codes: `large_group_confirm_required` (409), `kill_switch` (423), `too_late` (409), `not_pending` (409).
8. Catch-up: missed envelopes come back as normal `ui` events (not an ack). Please confirm.
9. Autopilot activity: held drafts appear as rows with `status: 'held'`.

The root `pnpm-lock.yaml` is changed locally and deliberately not committed (the master regenerates it).
