# S6 Meta Cloud API: notes (2026-11-30). Branch claude/infallible-golick-f5dbe0
## Done (packages/meta-adapter, migration 600_meta.sql)
Signature check, webhook mapping, Graph client, switch state machine, 24h window, 20/s limiter, store,
webhook plugin + processor, Embedded Signup steps (2 review bugs fixed: assumed checklist; code-less 400 counted as synced),
CloudApiAdapter, index.ts, dual-channel tests T1-T8 (on fakes).
## Test result
`node scripts/check.mjs --tsc=packages/meta-adapter packages/meta-adapter/test packages/db/test/rls.test.ts`: 172/172 pass, tsc (src) clean.
## Not done
- Job F: dedicated store/RLS tests (failed twice). Webhook tests use the store, and rls.test.ts passes; the SECURITY DEFINER lookups,
  append-only channel_switches and concurrent applySwitchEvent have no dedicated tests. Needs a fix job.
## Faked
No real Meta calls (fake fetch/GraphApi, fixtures). T1-T8 do not replace real-number tests.
## Open issues
- processEvent takes no lock: two processors could run the same event twice.
- Embedded Signup progress holds the short-lived signup code until exchange: persist encrypted or not at all.
- Token exchange, subscribed_apps and typing-indicator shapes not confirmed in Meta's docs.
- Media-asset history webhooks reuse the placeholder id: pipeline dedupe may drop the media.
- cloud_webhook_events.payload holds message text (RLS + disk encryption only); needs retention rule.
- Owner lookups need a function owner that bypasses forced RLS (same as accounts_with_due_work).
## Contract requests
1. queues.ts: `metaWebhook: 'meta-webhook'`, `{accountId,eventId}`, jobId `meta-<eventId>`.
2. config.ts ENV: META_VERIFY_TOKEN, META_APP_ID.
3. engine.ts: take CloudOnlyEvent into EngineEvent, or keep the adapter's onCloud() side channel.
4. Pipeline must accept `<BSUID>@bsuid` chat jids.
