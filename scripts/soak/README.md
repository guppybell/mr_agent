# Soak harness (plan stage 4, section 13 item 1)

Leaves a session running against traffic and counts **missed**, **duplicated** and **out-of-order** messages,
reconnects and memory. The launch gate is a 7-day run with every count at 0, p95 latency under 5 s and no
unplanned outage over 2 min (`DEFAULT_TARGETS` in `src/ledger.ts`). Every run is written to `soak_runs`
(`packages/db/migrations/700_ops.sql`), one row per session, as `app_user` under row-level security.

Nothing that identifies a message is logged: the runner prints ids and counts only.

## Fake mode (now, no phone needed)

```sh
docker compose up -d                                   # local Postgres on 55432 (TEST_ADMIN_URL overrides it)
node_modules/.bin/tsx scripts/soak/run.ts --profiles quiet --sim-minutes 5 --speed 600
node_modules/.bin/tsx scripts/soak/run.ts              # quiet,busy,group for 120 simulated minutes at 120x
```

- `--profiles quiet,busy,group` - one throwaway account + session per profile.
- `--sim-minutes` - simulated duration; `--speed` - simulated seconds per real second.
- `--seed`, `--dup-rate` (default 0.05), `--reconnect-every-min` (default 50: the planned Baileys rc14 cycle,
  counted apart from real outages), `--keep` (keep the database for inspection).

It creates a throwaway database (migrated, dropped at the end), seeds traffic with `src/traffic.ts`, replays it
through `src/sink.ts` (`ingestMessage` once the pipeline exports it, else the documented stand-in), and prints one
JSON line per session plus a summary. Exit code: **0** all sessions passed, **1** a gate failed, **2** an error.

## Real mode (later, with a spare number)

```sh
APP_DATABASE_URL=postgres://app_user:...@host/db node_modules/.bin/tsx scripts/soak/run.ts --real \
  --account <uuid> --session <uuid> --profile busy --sent-log sent.jsonl \
  [--reconnect-log reconnects.jsonl] [--memory-log memory.jsonl]
```

`sent.jsonl` is written on the *other* side of each test conversation, one line per message:
`{"chatKey":"9715...@s.whatsapp.net","waId":"3EB0...","order":1,"sentAtMs":1764400000000}`.
`reconnects.jsonl` (`{sessionKey,atMs,planned,downMs}`) and `memory.jsonl` (`{sessionKey,atMs,rssBytes}`) come from
the session host's health log. The stored side is read from the real database; nothing is replayed.

## Tests

```sh
node scripts/check.mjs --tsc=scripts/soak scripts/soak/test
```

`test/run.test.ts` covers `parseArgs`, `recordRun` (RLS: another tenant sees nothing and cannot write the row) and a
short end-to-end fake run that must exit 0 with `missed=0 duplicated=0 outOfOrder=0`.
