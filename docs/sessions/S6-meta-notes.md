# S6 Meta Cloud API: session notes (PARTIAL, stopped at the usage limit, 2026-11-29)

Branch: `claude/infallible-golick-f5dbe0`. Package: `packages/meta-adapter`. Migration: `packages/db/migrations/600_meta.sql`.

## Built and verified
| File | Who | Tests |
|---|---|---|
| `src/types.ts` | lead | contract for the whole package (Graph v27.0, error codes, CloudEvent, switch types) |
| `src/signature.ts` | lead | `test/signature.test.ts` 8/8 pass |
| `test/fixtures/*.json` (20) + `_generate.mjs` | lead | webhook and Graph shapes checked against Meta's docs on 2026-11-29 |
| `src/map.ts` | worker | `test/map.test.ts` 18/18 pass |
| `src/graph-client.ts` | worker | `test/graph-client.test.ts` 14/14 pass |
| `600_meta.sql`, `src/store.ts` | lead | **not yet tested** (written, committed) |

## Still running when the session stopped (workers merge themselves if their check passes)
- `src/switch-machine.ts` against `test/switch-machine.test.ts`.
- `src/window.ts` + `src/rate-limit.ts` against `test/window.test.ts`.
Check `git log` for "Merge do" commits. Risk: `store.ts` imports `./switch-machine`, so the window worker's merge check fails if it lands before the switch machine; then rerun it.

## Not done yet
1. `src/embedded-signup.ts` (exchange code, subscribe app, contacts sync, then history sync, each once; verify number).
2. `src/adapter.ts`: `CloudApiAdapter implements ChannelAdapter` (window check before send, rate limiter, typing needs the last inbound wamid, groups/delete/pairing/logout throw `CapabilityError`).
3. `src/webhook-plugin.ts` (lead must write): plain Fastify plugin, NOT wrapped in fastify-plugin (so the prefix and raw-body parser stay scoped). GET hub.challenge check; POST raw buffer, `verifySignature`, 401 on bad, `splitWebhook`, `ownersOfChange`, `storeChange`, callback, 200. Drop the `fastify-plugin` dependency.
4. Processor: load event, `mapChange`, hand events on, `markProcessed`.
5. DB test for store + RLS (also run `packages/db/test/rls.test.ts`), dual-channel tests T1-T8 on fakes, `src/index.ts`.

## How to run
`pnpm install`, then `node scripts/check.mjs --tsc=packages/meta-adapter packages/meta-adapter/test/<file>.test.ts`. Type check covers `src` only.

## Faked
No real Meta calls: Graph uses an injected `fetch`; webhooks come from fixtures.

## Open issues
- Token exchange and `subscribed_apps` shapes come from the standard Graph calls; not re-read in Meta's docs this session.
- Typing indicator body (`typing_indicator: {type:'text'}`) not confirmed in the docs.
- Media-asset history webhooks reuse the placeholder's id, so pipeline dedupe may drop the media; needs a rule.
- `cloud_webhook_events.payload` holds message text in plain jsonb (RLS plus disk encryption only). Needs a retention rule.
- The SECURITY DEFINER owner lookups only bypass forced RLS if the function owner is a superuser or has BYPASSRLS. That is the same as `accounts_with_due_work`.

## Contract requests
1. `queues.ts`: add `metaWebhook: 'meta-webhook'`, payload `{ accountId, eventId }`, jobId `meta-<eventId>`.
2. `config.ts` ENV: add `META_VERIFY_TOKEN`, `META_APP_ID`.
3. `engine.ts`: cloud-only events (account_update, history_declined, contact_sync, unsupported_notice, send_failed, sent) are in `CloudOnlyEvent` locally. Add them to `EngineEvent`, or give them a side channel.
4. Contacts with a hidden phone number use the jid `<BSUID>@bsuid`; the pipeline must accept it.
