-- S6 Meta Cloud API channel (plan 5, 8.3). Lead-written: tenant tables with forced RLS.
-- Owner: packages/meta-adapter. Range 600-699.

-- One row per agent number that is switching to, or running on, the Cloud API.
-- Created when the agent starts the switch (state lives here from then on).
CREATE TABLE cloud_numbers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id       uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  waba_id          text,
  phone_number_id  text UNIQUE,              -- Meta's id for the number; set when Embedded Signup finishes
  display_phone    text,                     -- digits only
  token_ref        text,                     -- reference to the encrypted access token (never the token itself)
  switch_state     jsonb NOT NULL,           -- SwitchSnapshot (packages/meta-adapter/src/types.ts)
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id)
);
CREATE INDEX cloud_numbers_waba ON cloud_numbers (waba_id);

-- Every webhook change, stored before we answer 200 (history arrives once only, plan 5.3 step 4).
-- event_key makes Meta's retries and duplicates idempotent.
CREATE TABLE cloud_webhook_events (
  id               bigserial PRIMARY KEY,
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone_number_id  text,
  waba_id          text,
  field            text NOT NULL,
  event_key        text NOT NULL,            -- sha256 hex of field + ids + raw change value
  payload          jsonb NOT NULL,           -- the WebhookChange; contains message text, so RLS + disk encryption apply
  received_at      timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz,
  attempts         int NOT NULL DEFAULT 0,
  last_error       text,                     -- error class/code only, never content
  UNIQUE (account_id, event_key)
);
CREATE INDEX cloud_webhook_events_pending ON cloud_webhook_events (account_id, id) WHERE processed_at IS NULL;

-- Append-only log of every switch state change (audit, plan 5.3).
CREATE TABLE channel_switches (
  id           bigserial PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id   uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  from_state   text NOT NULL,
  to_state     text NOT NULL,
  event        text NOT NULL,
  effects      text[] NOT NULL DEFAULT '{}',
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX channel_switches_session ON channel_switches (session_id, at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cloud_numbers', 'cloud_webhook_events', 'channel_switches'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
  END LOOP;
END $$;

-- A webhook arrives before we know the tenant. These return ids only (no content), like
-- accounts_with_due_work(), so the handler can then store the event inside withTenant.
CREATE OR REPLACE FUNCTION cloud_number_owner(p_phone_number_id text)
RETURNS TABLE (account_id uuid, session_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.account_id, c.session_id FROM cloud_numbers c WHERE c.phone_number_id = p_phone_number_id
$$;
CREATE OR REPLACE FUNCTION cloud_waba_owners(p_waba_id text)
RETURNS TABLE (account_id uuid, session_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.account_id, c.session_id FROM cloud_numbers c WHERE c.waba_id = p_waba_id
$$;
REVOKE ALL ON FUNCTION cloud_number_owner(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION cloud_waba_owners(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_number_owner(text) TO app_user;
GRANT EXECUTE ON FUNCTION cloud_waba_owners(text) TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_numbers, cloud_webhook_events TO app_user;
GRANT SELECT, INSERT ON channel_switches TO app_user;   -- append-only
GRANT USAGE, SELECT ON SEQUENCE cloud_webhook_events_id_seq, channel_switches_id_seq TO app_user;
