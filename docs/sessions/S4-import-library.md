# S4 Import + Library (plan sections 10, 9 library, 4.5 masking)

1. Finish `packages/core/src/export-parser.ts` so `packages/core/test/export-parser.test.ts` passes. The contract is that test file's header. A first worker attempt failed only because it could not run the tests. Then add `export * from './export-parser';` to `packages/core/src/index.ts` (the one line you may change there).
2. `packages/importer`:
   - .txt and .zip exports (a zip carries media files); chat identification;
   - masking of phone numbers, emails and IDs in stored text (plan 10); fingerprint dedupe against already-synced messages, so an export never duplicates history;
   - `exports` / `export_rows` writes and a parse report;
   - style-sample extraction for the brain. `style_samples` belongs to S3, so expose a function S3 can call and document it in your notes.
3. `apps/doc-parser`: a small Python service (Docling) that turns PDFs and price lists into text and tables over HTTP on `PORTS.docParser`. Include a Dockerfile, and tests with sample PDFs you generate.
4. `packages/library`:
   - chunking, and an embedding interface (the model is still open; bge-m3 is the candidate, 1024 dimensions; provide a fake);
   - hybrid search (pgvector + tsvector); `library_docs` / `listing_facts` with `as_of` / `valid_until`;
   - fact extraction from parsed text (price, size, bedrooms, location, availability) with dates.

Migrations 400-499.

**Done when:** an export file and a PDF go in, and facts plus masked rows come out, all tested offline.
