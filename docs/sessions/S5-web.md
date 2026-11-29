# S5 Web screens (plan section 7; decision D3: plain black and white, functional only)

`apps/web`: a Next.js app plus installable PWA. Black and white, system font, no design work.

Screens from plan 7:
- **Sign-in:** authenticator code; passkey button.
- **Connect:** pairing code or QR, consent ticks, privacy picker.
- **Inbox:** chat list with Approve / Autopilot markers and pending drafts.
- **Chat:** messages; draft with Approve / Edit / Discard; "sending in 40 s" with cancel; mode switch per chat; group autopilot switch with the over-100-members confirmation.
- **Autopilot activity:** with delete for everyone.
- **Settings:** default mode, night replies, typing, kill switch.
- **Health**, and an **Admin** break-glass placeholder.

Build only against `packages/shared/src/api.ts` and `events.ts`. Write a mock API and a mock Socket.IO server in `apps/web/mock/` that serve realistic fake data, so the app is fully usable before S2 lands. Add web push subscription per plan 6, and Playwright tests for the main flows against the mock.

**Done when:** every screen works against the mock, the tests pass, and switching the base URL to the real API needs no code change.
