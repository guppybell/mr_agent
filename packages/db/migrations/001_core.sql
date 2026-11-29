-- 001_core: tenants, sessions, people, chats, messages, the pipeline tables and the live-update cursor.
-- Lead-written (plan 8.2, 8.3). Every tenant table has account_id, ENABLE + FORCE row-level security,
-- and one policy with USING and WITH CHECK on app.account_id, which the app sets with SET LOCAL per
-- transaction (see src/tenant.ts). The app role (app_user) never bypasses RLS.
-- Decision Q12 is still open; this version assumes the plan's recommendation: rows are scoped to the
-- account (one agent = one account at beta). Brokerage-level sharing will add policies, not loosen these.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE OR REPLACE FUNCTION app_account_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.account_id', true), '')::uuid
$$;

CREATE TABLE accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email       citext NOT NULL UNIQUE,
  name        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner', 'agent', 'viewer')),
  PRIMARY KEY (account_id, user_id)
);

CREATE TABLE wa_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone              text,
  state              text NOT NULL DEFAULT 'new'
                     CHECK (state IN ('new', 'linking', 'connecting', 'connected', 'needs_relink', 'restricted', 'stopped')),
  engine             text NOT NULL DEFAULT 'baileys',
  restriction_state  text NOT NULL DEFAULT 'none'
                     CHECK (restriction_state IN ('none', 'timelock', 'first_warning', 'second_warning', 'capped', 'restricted')),
  kill_switch        text NOT NULL DEFAULT 'off' CHECK (kill_switch IN ('off', 'approve_only', 'view_only')),
  privacy_done       boolean NOT NULL DEFAULT false,  -- privacy picker finished; until then live messages are quarantined
  linked_at          timestamptz,
  last_inbound_at    timestamptz,
  next_ui_seq        bigint NOT NULL DEFAULT 1,       -- live-update cursor counter, one per agent number (8.4)
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE persons (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE person_identities (
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id  uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  jid         text NOT NULL,                 -- '...@lid' or '...@s.whatsapp.net'
  kind        text NOT NULL CHECK (kind IN ('lid', 'pn')),
  person_id   uuid NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  PRIMARY KEY (session_id, jid)
);

CREATE TABLE chats (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id              uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id              uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  jid                     text NOT NULL,     -- canonical chat jid (resolved once, plan 8.2 step 2)
  kind                    text NOT NULL CHECK (kind IN ('dm', 'group')),
  title                   text,
  privacy                 text NOT NULL DEFAULT 'normal' CHECK (privacy IN ('normal', 'private', 'ai_off')),
  watched                 boolean NOT NULL DEFAULT true,   -- groups: per-group opt-in (4.6)
  reply_mode              text NOT NULL DEFAULT 'approve' CHECK (reply_mode IN ('approve', 'autopilot')),
  autopilot_paused_until  timestamptz,
  disclosure_sent         boolean NOT NULL DEFAULT false,
  next_seq                bigint NOT NULL DEFAULT 1,
  last_inbound_at         timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, jid)
);

CREATE TABLE messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id       uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  chat_id          uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  wa_message_id    text,                       -- null until a queued send is sent
  seq              bigint,                     -- live messages only: processing order within the chat
  sender_jid       text,
  from_me          boolean NOT NULL,
  sent_by_us       boolean NOT NULL DEFAULT false,
  source           text NOT NULL CHECK (source IN ('live', 'history', 'export', 'outbox')),
  type             text NOT NULL,
  text             text,
  status           text NOT NULL DEFAULT 'received'
                   CHECK (status IN ('received', 'queued', 'sent', 'delivered', 'read', 'played', 'failed', 'cancelled', 'deleted')),
  edited           boolean NOT NULL DEFAULT false,
  wa_ts            timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chat_id, seq)
);
CREATE INDEX messages_chat_ts ON messages (chat_id, wa_ts DESC);

-- The single duplicate check (8.2 step 3). Never partitioned.
CREATE TABLE message_keys (
  session_id     uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  wa_message_id  text NOT NULL,
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Deferred so the key can be claimed first (INSERT ... ON CONFLICT DO NOTHING) and the message row
  -- written second, in the same transaction.
  message_id     uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  PRIMARY KEY (session_id, wa_message_id)
);

CREATE TABLE inbox_work (
  message_id       uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chat_id          uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  seq              bigint NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       text
);
CREATE INDEX inbox_work_pending ON inbox_work (chat_id, seq) WHERE status = 'pending';

CREATE TABLE inbox_dead_letters (
  message_id  uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chat_id     uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  attempts    int NOT NULL,
  last_error  text,
  dead_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox (
  message_id       uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id       uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  idempotency_key  text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  attempts         int NOT NULL DEFAULT 0,
  not_before       timestamptz NOT NULL DEFAULT now(),
  guard_result     jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key)
);
CREATE INDEX outbox_pending ON outbox (session_id, not_before) WHERE status = 'pending';

CREATE TABLE ui_events (
  session_id   uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  seq          bigint NOT NULL,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type         text NOT NULL,
  payload_ref  jsonb NOT NULL DEFAULT '{}'::jsonb,  -- ids only, never message text
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  actor       text NOT NULL,
  action      text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);

-- Row-level security on every tenant table.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['users', 'memberships', 'wa_sessions', 'persons', 'person_identities', 'chats',
    'messages', 'message_keys', 'inbox_work', 'inbox_dead_letters', 'outbox', 'ui_events', 'audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
  END LOOP;
END $$;
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON accounts USING (id = app_account_id()) WITH CHECK (id = app_account_id());

-- Pipeline workers serve every tenant but must still go through RLS: they ask which accounts have
-- due work (ids only, no content), then claim inside withTenant for each account.
CREATE OR REPLACE FUNCTION accounts_with_due_work(now_ts timestamptz) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT account_id FROM inbox_work WHERE status = 'pending' AND next_attempt_at <= now_ts
$$;
REVOKE ALL ON FUNCTION accounts_with_due_work(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_with_due_work(timestamptz) TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
GRANT EXECUTE ON FUNCTION app_account_id() TO app_user;
