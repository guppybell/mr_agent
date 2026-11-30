# apps/doc-parser

Turns an uploaded PDF, Word, Excel, PowerPoint, HTML or image into plain text, tables and a page
count for the library (`@mr-agent/library` `ParsedDoc`). It exists because Docling is a Python
library and our code is TypeScript (build plan section 9, "Reading PDFs and price lists"; S4 brief
item 3).

| | |
|---|---|
| Port | `PORT` (default `4500`, `PORTS.docParser`) |
| Bind | `HOST` (default `127.0.0.1`; the Docker image sets `0.0.0.0` for the compose network) |
| Secret | `INTERNAL_TOKEN` — **required**, the service exits with code 2 without it |
| Limits | `MAX_BYTES` (default 50 MB), `PARSE_TIMEOUT` seconds (default 120) per parse, `READ_TIMEOUT` seconds of socket read (default 30), `MAX_CONCURRENT` parses at once (default 2) |
| Engine | `DOC_PARSER_ENGINE` = `docling` (default) or `fake` (dev/tests only, and only with `DOC_PARSER_ALLOW_FAKE=1`) |

## API

`GET /health` → `200 {"ok": true, "engine": "docling"}`. `engine` is `docling`, `fake` or
`unavailable`; `unavailable` means Docling could not be imported, and `/parse` then answers 503.

`POST /parse` — raw body bytes, no multipart. Headers:

- `x-internal-token` — must equal `INTERNAL_TOKEN` (constant-time compare, checked first);
- `x-file-name` — URI-encoded, used **only** to pick the type; never used as a path;
- `Content-Length` — required; `Transfer-Encoding: chunked` is refused.

Responses: `200 {text, tables: [{headers, rows, page?}], pages, title}`; `401` bad token, `411` no
length, `413` over `MAX_BYTES`, `415` unsupported type, `422` parse failed, `503` engine
unavailable, `503 {"error": "busy"}` when `MAX_CONCURRENT` parses are already running, `504` parse
timeout, `408` a client that stalled mid-upload past `READ_TIMEOUT`. Errors are
`{"error": "<code>"}`.

```bash
curl -s localhost:4500/health
curl -s -X POST localhost:4500/parse \
  -H "x-internal-token: $INTERNAL_TOKEN" \
  -H "x-file-name: price%20list.pdf" \
  --data-binary @price-list.pdf
```

Accepted types: `.pdf .docx .xlsx .pptx .html .png .jpg`. The body must match: PDF is decided by the
`%PDF-` magic bytes (a `.pdf` name over other bytes is 415), docx/xlsx/pptx by their zip magic plus
the name, images by their magic. Anything else is 415.

## Safety rules (contracts 1 and 5)

- The token is compared with `hmac.compare_digest`; there is no "auth off" mode.
- The upload goes into a fresh `tempfile.mkdtemp()` directory under a random name (`upload.<ext>`)
  and the directory is removed in a `finally`, on every path including timeout and bugs.
- Logs are one JSON line per event with an id, byte count, type, status and page/table counts only.
  The default access log is switched off: never file names, never content, never the token.
- The engine runs in a daemon thread so a slow document becomes a 504 instead of hanging a worker.
  The handler socket has a read timeout (`READ_TIMEOUT`, default 30 s), so a stalled upload cannot
  hold a thread forever.
- At most `MAX_CONCURRENT` (default 2) engine threads run at once; further requests get `503
  {"error": "busy"}`. A slot is released only when the engine thread really ends — including the
  late end of a thread that already answered 504 — so abandoned work is never double-counted.

## Engines

- `docling_engine.py` — the real engine. Docling is imported lazily inside `DoclingEngine`; text is
  `export_to_markdown()`, tables come from `DoclingDocument.tables` (first grid row = headers).
- `server.FakeEngine` — used by the tests: fixed preview text and one table, and can be told to
  sleep (504) or fail (422). It is only reachable in tests and through `python server.py --fake`,
  and both need `DOC_PARSER_ALLOW_FAKE=1` explicitly; without it a `fake` engine choice (env or
  flag) is refused (the server exits with code 2 for `--fake`).

## Tests

```bash
cd apps/doc-parser
python -m unittest discover -s tests -t . -v
```

Standard library only, no network. Each test class starts the server on a free port
(`server.free_port()` / port 0). `tests/make_pdf.py` builds valid one-page PDFs by hand (Flate
compressed content stream, Helvetica, a paragraph and a price table) — real bytes, never a file
name. The two real-engine tests run the same PDFs through Docling and are **skipped** when
`docling` cannot be imported (as on the build machine); they run inside the Docker image.

## Docker

The image is `python:3.11-slim` (Docling's floor), the same Python version the README and
`requirements.txt` assume.

```bash
docker build -t mr-agent-doc-parser apps/doc-parser
docker run --rm -p 4500:4500 -e INTERNAL_TOKEN=... mr-agent-doc-parser
```

`docker-compose.yml` is master-owned; add this service there (ports `4500:4500`, same network as
`apps/api`) when integrating.
