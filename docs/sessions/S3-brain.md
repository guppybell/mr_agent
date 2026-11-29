# S3 Brain + Autopilot (plan stage 3; sections 9, 4.10 autopilot, 4.6 item 5 groups, decisions D8 and D9)

1. `packages/brain`:
   - prompt builder: agent voice from `style_samples`, chat history, listing facts with dates; prompt caching with cache breakpoints;
   - one Claude client interface over both the Anthropic API and Bedrock (`BRAIN_PROVIDER`); models from plan R8 (Sonnet 5.5 for drafts, Haiku 5.5 for "draft needed?" and classification, Opus 5.5 for hard Arabic);
   - adaptive thinking with explicit effort, refusal handling, structured outputs for tags. Use the claude-api skill for exact SDK usage; never guess.
2. "Facts or silence" checker: every figure in a draft must match a `listing_facts` row; money rules; language and tone checks.
3. The autopilot gate (4.10), returning `GateResult` from `shared/brain.ts`:
   - routine messages only; money, discounts, payments, contracts, commitments, complaints and "wants the agent" are held;
   - groups use core `groupAutopilotDecision` (D9 rules) and `withGroupDisclosure`;
   - a holding reply plus a `promises` row plus a `promise-due` job; at most one holding reply per chat per hour;
   - the disclosure line on autopilot's first reply per conversation and on every group reply;
   - "human wins" pause through `chats.autopilot_paused_until`; pacing with core `autopilotDelayMs` → `enqueueSend(... notBefore)`.
4. `apps/brain`: internal HTTP `POST /internal/drafts` (`x-internal-token`); writes `drafts` with gate_result and verdict.
5. Test sets (plan 9, 13):
   - the autopilot gate set: at least 200 hand-labelled messages, including Arabic and the group cases. Merging is blocked unless zero money, commitment, complaint or wants-agent messages pass;
   - a draft quality harness.
   Tests use a recorded or fake model client: **no real API calls or spend without the owner's say-so.**

Migrations 300-399 (`drafts`, `promises`, `style_samples`, `autopilot_counters`). Reads `listing_facts` (owned by S4) through the columns in CONTRACTS section 4; use your own fixture rows in tests.

**Done when:** given a chat and facts in a test database, the brain returns a draft and the correct gate decision for every case in the gate set, and the HTTP service works with a fake model client.
