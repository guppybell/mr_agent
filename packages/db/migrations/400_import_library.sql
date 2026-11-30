-- 400_import_library: chat-export import (plan 10) and the listing library (plan 9).
-- Owner: S4 Import + Library. Same row-level security pattern as 001: ENABLE + FORCE + one tenant
-- policy with USING and WITH CHECK, then grants to app_user.

CREATE EXTENSION IF NOT EXISTS vector;

-- One uploaded export file. The raw file lives in S3 (BUCKETS.exports) only until the agent confirms
-- the import, and never longer than delete_raw_after (72 hours after upload).
CREATE TABLE exports (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id        uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  chat_id           uuid REFERENCES chats(id) ON DELETE SET NULL,      -- set when the agent picks the chat
  file_name         text NOT NULL,
  file_sha256       text NOT NULL,
  raw_key           text,                                             -- S3 key of the raw upload; null once deleted
  status            text NOT NULL DEFAULT 'uploaded'
                    CHECK (status IN ('uploaded', 'parsed', 'staged', 'imported', 'failed')),
  date_order        text CHECK (date_order IN ('DMY', 'MDY', 'YMD')),
  me_name           text,                                             -- which sender is the agent (confirmed by the agent)
  report            jsonb NOT NULL DEFAULT '{}'::jsonb,               -- parse report, senders, counts; never message text
  error             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  delete_raw_after  timestamptz NOT NULL DEFAULT now() + interval '72 hours',
  raw_deleted_at    timestamptz,
  UNIQUE (account_id, file_sha256)
);
CREATE INDEX exports_raw_due ON exports (delete_raw_after) WHERE raw_key IS NOT NULL;

-- One parsed message of an export, masked. status:
--   live_dup   the same message already arrived through the linked device (the live copy wins)
--   dup        an earlier export already holds it
--   gap        in the export but not in our history: shown to the agent, never dropped silently
--   imported   the agent accepted it; message_id points at the messages row (source 'export')
--   rejected   the agent declined it
--   skipped    system lines and deleted messages (kept for the report, never imported)
CREATE TABLE export_rows (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  export_id    uuid NOT NULL REFERENCES exports(id) ON DELETE CASCADE,
  chat_id      uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  idx          int NOT NULL,                                          -- position in the file
  wa_ts        timestamptz NOT NULL,                                  -- wall-clock time converted with the file's zone (Dubai default)
  sender_name  text,                                                  -- masked; null for system lines
  from_me      boolean NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('text', 'media', 'system', 'deleted')),
  text_masked  text NOT NULL,
  attachment   text,
  fingerprint  text NOT NULL,
  status       text NOT NULL CHECK (status IN ('live_dup', 'dup', 'gap', 'imported', 'rejected', 'skipped')),
  message_id   uuid REFERENCES messages(id) ON DELETE SET NULL,
  UNIQUE (export_id, idx)
);
CREATE INDEX export_rows_fp ON export_rows (chat_id, fingerprint);
CREATE INDEX export_rows_gap ON export_rows (export_id) WHERE status = 'gap';

-- The reversible mask map of one export (token -> original value), encrypted by the app with a key
-- that is separate from message keys (plan 10 step 6). Never logged, never sent to the AI.
CREATE TABLE export_mask_maps (
  export_id    uuid PRIMARY KEY REFERENCES exports(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key_version  int NOT NULL,
  ciphertext   bytea NOT NULL,                                        -- iv(12) || tag(16) || AES-256-GCM data
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- One uploaded library document: a brochure, price list, availability sheet or typed note.
CREATE TABLE library_docs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title          text NOT NULL,
  file_name      text,
  mime           text,
  file_sha256    text,
  s3_key         text,                                                -- BUCKETS.library
  status         text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'parsed', 'indexed', 'failed')),
  privacy_level  text NOT NULL DEFAULT 'normal' CHECK (privacy_level IN ('normal', 'internal')),
  as_of          date NOT NULL DEFAULT current_date,                  -- date the document's facts were true
  valid_until    date,                                                -- null = use the per-fact default
  pages          int,
  error          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  indexed_at     timestamptz
);
CREATE UNIQUE INDEX library_docs_hash ON library_docs (account_id, file_sha256) WHERE file_sha256 IS NOT NULL;

-- Everything the brain may retrieve. kind 'chunk' = a passage of a document (field and value null);
-- kind 'fact' = one extracted fact (field + value) about one listing. Both carry dates: a row whose
-- valid_until has passed must never back a figure in a draft ("facts or silence", plan 9).
CREATE TABLE listing_facts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  doc_id         uuid REFERENCES library_docs(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('chunk', 'fact')),
  chunk_index    int,
  listing        text,                                                -- project / building / unit key, e.g. "Marina Gate 2 - 1204"
  field          text CHECK (field IN ('price', 'rent', 'size', 'bedrooms', 'location', 'availability', 'service_charge', 'handover', 'payment_plan')),
  value_text     text,                                                -- as written, e.g. "AED 1,250,000"
  value_num      numeric,                                             -- normalised number, e.g. 1250000
  unit           text,                                                -- 'AED', 'sqft', 'sqm', 'br', ...
  text           text NOT NULL,                                       -- the searchable passage (for a fact: its source line)
  privacy_level  text NOT NULL DEFAULT 'normal' CHECK (privacy_level IN ('normal', 'internal')),
  as_of          date NOT NULL,
  valid_until    date,                                                -- null = no expiry stated (descriptions)
  embedding      vector(1024),
  tsv            tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(listing, '') || ' ' || text)) STORED,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'fact') = (field IS NOT NULL))
);
CREATE INDEX listing_facts_tsv ON listing_facts USING gin (tsv);
CREATE INDEX listing_facts_embedding ON listing_facts USING hnsw (embedding vector_cosine_ops);
CREATE INDEX listing_facts_doc ON listing_facts (doc_id);
CREATE INDEX listing_facts_field ON listing_facts (account_id, field, listing) WHERE kind = 'fact';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['exports', 'export_rows', 'export_mask_maps', 'library_docs', 'listing_facts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_user', t);
  END LOOP;
END $$;

-- The 72-hour raw-file sweeper runs across tenants but sees ids only, then deletes inside withTenant.
CREATE OR REPLACE FUNCTION exports_with_raw_due(now_ts timestamptz) RETURNS TABLE (account_id uuid, export_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT account_id, id FROM exports WHERE raw_key IS NOT NULL AND delete_raw_after <= now_ts
$$;
REVOKE ALL ON FUNCTION exports_with_raw_due(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION exports_with_raw_due(timestamptz) TO app_user;
