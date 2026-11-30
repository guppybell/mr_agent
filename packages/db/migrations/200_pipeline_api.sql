-- 200_pipeline_api: sign-in (devices, authenticator codes, refresh tokens), push devices, labels,
-- per-person receipts, and send_details (who queued a send, quoted message, linked draft).
-- Owner: Pipeline+API session (S2). Same RLS pattern as 001: ENABLE + FORCE + one tenant policy.

-- Passkeys (WebAuthn credentials) and other signed-in devices. Revocable (plan 7, 11).
CREATE TABLE user_devices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('passkey', 'session')),
  name             text,
  credential_id    text UNIQUE,              -- base64url WebAuthn credential id (passkeys only)
  public_key       bytea,                    -- COSE public key (passkeys only)
  sign_count       bigint NOT NULL DEFAULT 0,
  transports       text[],
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz,
  revoked_at       timestamptz
);
CREATE INDEX user_devices_user ON user_devices (user_id) WHERE revoked_at IS NULL;

-- Authenticator-app (TOTP) secret, encrypted by the API (AES-256-GCM). last_step blocks code replay.
CREATE TABLE user_mfa (
  user_id          uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  totp_secret_enc  bytea NOT NULL,
  last_step        bigint NOT NULL DEFAULT 0,
  failed_count     int NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Refresh tokens: only a SHA-256 hash is stored. Rotated on every use; reuse of a used token
-- revokes the whole family (stolen-token detection).
CREATE TABLE refresh_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id    uuid NOT NULL,
  device_id    uuid REFERENCES user_devices(id) ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);

CREATE TABLE push_devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform     text NOT NULL CHECK (platform IN ('web', 'expo')),
  endpoint     text NOT NULL,              -- web push endpoint or Expo token
  p256dh       text,
  auth         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, endpoint)
);

CREATE TABLE labels (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id   uuid NOT NULL REFERENCES wa_sessions(id) ON DELETE CASCADE,
  name         text NOT NULL,
  color        int,
  wa_label_id  text,                       -- set once synced with a WhatsApp Business label (4.9)
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, wa_label_id)
);

CREATE TABLE chat_labels (
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chat_id      uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  label_id     uuid NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  PRIMARY KEY (chat_id, label_id)
);

CREATE TABLE message_receipts (
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  message_id   uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  person_jid   text NOT NULL,
  status       text NOT NULL CHECK (status IN ('delivered', 'read', 'played')),
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, person_jid)
);

-- Details of a queued send that 001's outbox has no column for (OutboxItem.by / quotedId,
-- MessageView.by, the autopilot activity log's draftId).
CREATE TABLE send_details (
  message_id   uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  sent_by      text NOT NULL CHECK (sent_by IN ('agent', 'autopilot')),
  quoted_id    text,
  draft_id     uuid
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_devices', 'user_mfa', 'refresh_tokens', 'push_devices', 'labels',
    'chat_labels', 'message_receipts', 'send_details'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
  END LOOP;
END $$;

-- Sign-in has to find the account before a tenant is known. These two SECURITY DEFINER lookups are
-- the only RLS-free reads: each returns ids for one exact key and nothing else. All further work
-- (secrets, devices, rotation) runs inside withTenant for the returned account.
CREATE OR REPLACE FUNCTION auth_find_user(p_email citext)
RETURNS TABLE (user_id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.account_id FROM users u WHERE u.email = p_email
$$;

CREATE OR REPLACE FUNCTION auth_find_refresh(p_hash bytea)
RETURNS TABLE (token_id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.id, r.account_id FROM refresh_tokens r WHERE r.token_hash = p_hash
$$;

CREATE OR REPLACE FUNCTION auth_find_passkey(p_credential_id text)
RETURNS TABLE (device_id uuid, user_id uuid, account_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT d.id, d.user_id, d.account_id FROM user_devices d
  WHERE d.credential_id = p_credential_id AND d.kind = 'passkey' AND d.revoked_at IS NULL
$$;

REVOKE ALL ON FUNCTION auth_find_user(citext) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_find_refresh(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_find_passkey(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_user(citext) TO app_user;
GRANT EXECUTE ON FUNCTION auth_find_refresh(bytea) TO app_user;
GRANT EXECUTE ON FUNCTION auth_find_passkey(text) TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE ON user_devices, user_mfa, refresh_tokens, push_devices, labels,
  chat_labels, message_receipts, send_details TO app_user;
