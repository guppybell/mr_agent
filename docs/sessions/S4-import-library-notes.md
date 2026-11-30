# S4 Import + Library: notes

## Built
- `core/export-parser` (exported from core). Migration `400`: exports, export_rows, export_mask_maps, library_docs, listing_facts (forced RLS).
- `packages/importer`: .txt/.zip reader with size caps, chat identification, masking, AES-GCM mask-map vault, dedupe fingerprints, pipeline (createExport, analyzeExport, stageExport, listGaps, confirmImport, sweepRawFiles), style samples.
- `packages/library`: chunking, fact extraction, embedder interface (fake + HTTP), doc-parser client, storage + hybrid search.
- `apps/doc-parser`: Python HTTP service, Docling engine, Dockerfile.

## For S3 (brain)
- Style: `collectStyleSamples(pool, accountId, opts?)` from `@mr-agent/importer`; returns masked samples of the agent's own lines. S3 writes `style_samples`.
- Facts: use `searchFacts(pool, accountId, query, embedder, opts?)` from `@mr-agent/library`: excludes expired and `internal` rows by default.
- Warning: `getFacts` INCLUDES `internal` rows. Filter them before drafting.
- Reading `listing_facts` directly: kind 'fact', filter `privacy_level='normal'` and `valid_until IS NULL OR valid_until >= today (Dubai)`.

## Run and test
`MR_AGENT_ROOT=<worktree> node scripts/check.mjs --tsc=packages/importer,packages/library,packages/core packages/importer/test packages/library/test packages/core/test packages/db/test/rls.test.ts`
Doc parser: `cd apps/doc-parser && python -m unittest discover -s tests -t .` (service options: see its README).
Result: 280/280 TypeScript tests and type checks pass. Python: 37 run, OK, 3 skipped.

## Faked or not verified
- Embeddings: fake only (model undecided). Docling is not installed: real PDF parsing never ran, Docker image never built.
- Raw export storage: interface + in-memory only. No S3 store and no S3 72-hour lifecycle rule yet.
- Vault: local key only (no AWS KMS). All fixtures synthetic; masking is untested on real messy exports.

## Open issues / contract requests
- Needs an owner (S2/master): API upload routes and `export-import` / `library-parse` queue consumers, scheduled sweepRawFiles, S3 RawStore.
- Request: add env names `DOC_PARSER_URL`, `EMBEDDINGS_URL` to shared config; add `export_mask_maps` to the CONTRACTS S4 table.
- Process: most contracts and many tests were lead-written before the owner's "workers write everything" rule; later code and fixes were worker-written.
- Plan run: several worker jobs failed first time and were rerun; one of my tests had a bug (worker fixed it). A privacy bug (unmasked system/deleted lines) was found in review and fixed.
