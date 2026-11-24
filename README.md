# mr_agent — AI Sales Assistant

Source of truth for the product: `AI-Sales-Assistant-Detailed.xmind` (sheets 01–16).

## Layout

```
apps/wa-connector   WhatsApp Web connector (test spike, Baileys)
infra/              Postgres init, S3 config
scripts/            service checks
docker-compose.yml  Postgres + pgvector, Redis, S3 (SeaweedFS)
```

## Local services

```bash
pnpm install
pnpm services:up
pnpm services:check
```

## WhatsApp Web connector test

```bash
pnpm wa                              # shows a QR to scan (also saved to apps/wa-connector/data/qr.png)
PAIR_PHONE=9715XXXXXXXX pnpm wa      # or: 8-character pairing code, typed on the phone
```

On the phone: WhatsApp > Linked devices > Link a device (> Link with phone number instead, for the code).

Local control API (127.0.0.1:3001):

```bash
curl localhost:3001/status
curl localhost:3001/labels
curl -X POST localhost:3001/send  -H 'content-type: application/json' -d '{"to":"9715XXXXXXXX","text":"test"}'
curl -X POST localhost:3001/label -H 'content-type: application/json' -d '{"chat":"9715XXXXXXXX","labelId":"1","action":"add"}'
```

Every event (incoming, echoes from the phone, delivery/read status, label changes,
disconnects) is appended to `apps/wa-connector/data/events.jsonl`. The connector
never sends anything on its own. Session credentials live in
`apps/wa-connector/.wa-auth/` and are git-ignored.
