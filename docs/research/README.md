# Research notes for Build Plan v4

Twenty notes (r01-r20) written by Cline workers (DeepSeek and GLM, through the cline-worker kit) on 2026-11-28. Each one was checked automatically for required sections, at least 4 source URLs, and VERIFIED/UNVERIFIED labels on its claims. `reviews/` holds four worker fact-check reviews of `../BUILD-PLAN.md` against these notes. `verify/` holds six worker reports (v1-v6) that re-checked the plan's load-bearing facts directly against original sources, told to try to refute each one (2026-11-28/29). They feed `../PLAN-REVIEW.md` and plan v4.1.

Paths inside the notes such as `vendor/baileys/...` and `context/...` refer to the research workspace the workers ran in (`D:/cw-projects/mr-agent-research` on the build machine). That workspace held:
- `vendor/baileys/`: the README and TypeScript type files of Baileys 7.0.0-rc14, copied from this repository's `node_modules`.
- `context/`: copies of plan v3, `apps/wa-connector/src/index.ts`, `docker-compose.yml`, `infra/postgres/init.sql` and `scripts/check-services.mjs` as they were on 2026-11-28.

Treat every UNVERIFIED claim as a hypothesis to test, and re-check prices, limits and WhatsApp rules before relying on them: they change.
