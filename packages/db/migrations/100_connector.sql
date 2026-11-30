-- 100_connector: tables owned by the Connector session (S1), plan 4.4-4.8, 4.14, 4.16, 8.3.
-- Same pattern as 001: account_id on every tenant table, ENABLE + FORCE row-level security, one
-- `tenant` policy with USING and WITH CHECK, grants to app_user. Lead-written (security).

-- Per-account data keys (envelope encryption, plan 4.4). The data key (DEK) is wrapped by the KMS
-- master key with encryption context {accountId, sessionId}; only the wrapped form is stored.
CREATE TABLE tenant_keys (
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id   uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  version      int  NOT NULL,
  kms_mode     text NOT NULL CHECK (kms_mode IN ('local', 'aws')),
  kms_key_ref  text,                        -- KMS key id / alias for 'aws'; null for 'local'
  wrapped_dek  bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  retired_at   timestamptz,
  PRIMARY KEY (session_id, version)
);

-- Baileys login: credentials (one row) and the signal key store (many rows). Values are AES-256-GCM
-- ciphertexts bound (AAD) to account, session, type and key id, so rows cannot be swapped.
CREATE TABLE wa_auth_creds (
  session_id   uuid PRIMARY KEY REFERENCES wa_sessions(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ciphertext   bytea NOT NULL,
  dek_version  int NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE wa_signal_keys (
  session_id   uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  type         text NOT NULL,
  key_id       text NOT NULL,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ciphertext   bytea NOT NULL,
  dek_version  int NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, type, key_id)
);

-- Ownership log mirroring the Redis lease (audit only; Redis is the lock).
CREATE TABLE session_leases (
  id           bigserial PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id   uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  owner        text NOT NULL,
  acquired_at  timestamptz NOT NULL DEFAULT now(),
  released_at  timestamptz,
  reason       text
);
CREATE INDEX session_leases_session ON session_leases (session_id, acquired_at DESC);

-- One stable egress address per number (plan 4.14). Proxy credentials live in a secret store;
-- only a reference is kept here.
CREATE TABLE session_egress (
  session_id   uuid PRIMARY KEY REFERENCES wa_sessions(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  proxy_type   text NOT NULL CHECK (proxy_type IN ('http', 'https', 'socks5')),
  host         text NOT NULL,
  port         int  NOT NULL,
  secret_ref   text,
  country      text,
  pinned_ip    inet,
  assigned_at  timestamptz NOT NULL DEFAULT now()
);

-- Groups and members (plan 4.6). Invite codes are secrets: stored encrypted only.
CREATE TABLE groups (
  session_id       uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  jid              text NOT NULL,
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  subject          text,
  size             int NOT NULL DEFAULT 0,
  announce         boolean NOT NULL DEFAULT false,
  agent_is_admin   boolean NOT NULL DEFAULT false,
  ephemeral_sec    int,
  parent_jid       text,
  invite_code_enc  bytea,
  left_at          timestamptz,               -- set by reconciliation when the agent is no longer in it
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, jid)
);

CREATE TABLE group_members (
  session_id   uuid NOT NULL,
  group_jid    text NOT NULL,
  member_jid   text NOT NULL,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  alt_jid      text,
  admin        text CHECK (admin IN ('admin', 'superadmin')),
  joined_at    timestamptz NOT NULL DEFAULT now(),
  left_at      timestamptz,
  PRIMARY KEY (session_id, group_jid, member_jid),
  FOREIGN KEY (session_id, group_jid) REFERENCES groups(session_id, jid) ON DELETE CASCADE
);

-- Quarantine index (plan 4.5): the payload is an encrypted object in S3 bucket `quarantine`;
-- here only chat ids and names, never message text.
CREATE TABLE quarantine_batches (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id    uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  batch         int NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('history', 'live')),
  s3_key        text NOT NULL,
  dek_version   int NOT NULL,
  chats         jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{jid, name, kind, lastTs}] names only
  msg_count     int NOT NULL DEFAULT 0,
  received_at   timestamptz NOT NULL DEFAULT now(),
  delete_after  timestamptz NOT NULL DEFAULT now() + interval '72 hours',
  released_at   timestamptz,
  UNIQUE (session_id, batch)
);

-- Media pointers (plan 4.8): content-addressed S3 keys.
CREATE TABLE media_objects (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id   uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  message_id   uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  s3_key       text NOT NULL,
  sha256       text NOT NULL,
  mimetype     text,
  size_bytes   bigint,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id)
);

-- Encrypted raw messages for Baileys' getMessage (resend support, plan 4.3). The raw proto holds
-- media keys, so it is app-encrypted. (Contract request: plan 8.3 puts raw_proto on messages.)
CREATE TABLE wa_raw_messages (
  session_id     uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  wa_message_id  text NOT NULL,
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ciphertext     bytea NOT NULL,
  dek_version    int NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, wa_message_id)
);

-- Disappearing messages (plan 4.16): per-chat timer and per-message expiry.
CREATE TABLE wa_chat_timers (
  chat_id        uuid PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ephemeral_sec  int NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE message_expiry (
  message_id  uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL
);
CREATE INDEX message_expiry_due ON message_expiry (expires_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_keys', 'wa_auth_creds', 'wa_signal_keys', 'session_leases', 'session_egress',
    'groups', 'group_members', 'quarantine_batches', 'media_objects', 'wa_raw_messages', 'wa_chat_timers',
    'message_expiry'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
  END LOOP;
END $$;

-- The supervisor serves every tenant but must still go through RLS: it asks which sessions should
-- run (ids and state only, no content), then does everything else inside withTenant.
CREATE OR REPLACE FUNCTION wa_sessions_to_run() RETURNS TABLE (session_id uuid, account_id uuid, state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id, account_id, state FROM wa_sessions
  WHERE engine = 'baileys' AND state IN ('linking', 'connecting', 'connected')
$$;
REVOKE ALL ON FUNCTION wa_sessions_to_run() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa_sessions_to_run() TO app_user;

-- Sweeper for disappearing messages across tenants: ids only.
CREATE OR REPLACE FUNCTION accounts_with_expired_messages(now_ts timestamptz) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT account_id FROM message_expiry WHERE expires_at <= now_ts
$$;
REVOKE ALL ON FUNCTION accounts_with_expired_messages(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts_with_expired_messages(timestamptz) TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_keys, wa_auth_creds, wa_signal_keys, session_leases, session_egress,
  groups, group_members, quarantine_batches, media_objects, wa_raw_messages, wa_chat_timers, message_expiry TO app_user;
GRANT USAGE, SELECT ON SEQUENCE session_leases_id_seq TO app_user;
