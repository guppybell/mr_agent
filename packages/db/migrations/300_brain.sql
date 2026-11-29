-- 300_brain (S3 Brain + Autopilot): drafts, promises, style samples, autopilot counters.
-- Same RLS pattern as 001: ENABLE + FORCE + one tenant policy with USING and WITH CHECK.

CREATE TABLE drafts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chat_id             uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id          uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,  -- the client message drafted for
  needed              boolean NOT NULL,
  text                text,                                 -- null when not needed
  facts_used          text[] NOT NULL DEFAULT '{}',          -- listing_facts ids (owned by S4, so no FK)
  model               text NOT NULL,
  latency_ms          int NOT NULL,
  tags                jsonb NOT NULL DEFAULT '{}'::jsonb,
  gate_passed         boolean NOT NULL DEFAULT false,
  gate_result         jsonb NOT NULL,                       -- GateResult (reasons, no message text)
  verdict             text NOT NULL DEFAULT 'pending'
                      CHECK (verdict IN ('pending', 'approved', 'edited', 'discarded', 'auto_sent', 'held',
                                         'unsent_by_agent', 'out_of_date', 'not_needed')),
  sent_message_id     uuid REFERENCES messages(id) ON DELETE SET NULL,   -- autopilot send (outbox message)
  holding_message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,   -- holding reply, if one was sent
  created_at          timestamptz NOT NULL DEFAULT now(),
  decided_at          timestamptz,
  UNIQUE (account_id, message_id)                            -- a retried draft job never makes a second draft
);
CREATE INDEX drafts_chat ON drafts (chat_id, created_at DESC);

CREATE TABLE promises (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chat_id             uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  draft_id            uuid REFERENCES drafts(id) ON DELETE SET NULL,
  trigger_message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  what                text NOT NULL,                        -- what the client is waiting for (no figures)
  holding_message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,
  due_at              timestamptz NOT NULL,
  resolved_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, trigger_message_id)
);
CREATE INDEX promises_open ON promises (account_id, due_at) WHERE resolved_at IS NULL;

CREATE TABLE style_samples (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  language    text NOT NULL CHECK (language IN ('en', 'ar', 'mixed')),
  text        text NOT NULL,                                -- masked; the agent's own lines only
  source      text NOT NULL DEFAULT 'history' CHECK (source IN ('history', 'export', 'edit', 'manual')),
  weight      int NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, text)
);

CREATE TABLE autopilot_counters (
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chat_id             uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  dubai_day           date NOT NULL,
  autopilot_replies   int NOT NULL DEFAULT 0,
  holding_replies     int NOT NULL DEFAULT 0,
  last_autopilot_at   timestamptz,
  last_holding_at     timestamptz,
  PRIMARY KEY (chat_id, dubai_day)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['drafts', 'promises', 'style_samples', 'autopilot_counters'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_user', t);
  END LOOP;
END $$;
