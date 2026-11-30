-- 700_ops (S7 Ops + Hardening, range 700-799): soak-test runs and alerts (plan 13).
-- Same row-level security pattern as 001: ENABLE + FORCE + one tenant policy with USING and WITH CHECK.
--
-- alerts has two scopes (plan 13 alert routing):
--   'agent'  : one agent's problem (disconnect, needs re-link, silent session). account_id is set; the agent sees it.
--   'system' : fleet-wide problems that wake a person on our side. account_id is NULL, so no tenant ever sees
--              these rows through app_user; they are written through record_system_alert() and read by ops tooling
--              as the owner role. A NULL account_id never matches the tenant policy, so RLS stays closed.

CREATE TABLE soak_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id    uuid REFERENCES wa_sessions(id) ON DELETE SET NULL,
  kind          text NOT NULL CHECK (kind IN ('fake', 'real')),
  profile       text NOT NULL,                          -- quiet / busy / group / custom
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  sent          int NOT NULL DEFAULT 0,
  stored        int NOT NULL DEFAULT 0,
  missed        int NOT NULL DEFAULT 0,
  duplicated    int NOT NULL DEFAULT 0,
  out_of_order  int NOT NULL DEFAULT 0,
  p95_latency_ms int,
  reconnects_planned   int NOT NULL DEFAULT 0,
  reconnects_unplanned int NOT NULL DEFAULT 0,
  longest_outage_ms    int NOT NULL DEFAULT 0,
  max_rss_bytes bigint,
  pass          boolean,
  report        jsonb NOT NULL DEFAULT '{}'::jsonb    -- the full SoakReport; ids only, never message text
);
CREATE INDEX soak_runs_account ON soak_runs (account_id, started_at DESC);

CREATE TABLE alerts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid REFERENCES accounts(id) ON DELETE CASCADE,
  session_id   uuid REFERENCES wa_sessions(id) ON DELETE CASCADE,
  scope        text NOT NULL CHECK (scope IN ('agent', 'system')),
  kind         text NOT NULL,                          -- e.g. session_disconnected, needs_relink, silent_session, pipeline_stalled
  severity     text NOT NULL CHECK (severity IN ('info', 'warning', 'page')),
  status       text NOT NULL DEFAULT 'firing' CHECK (status IN ('firing', 'resolved')),
  fingerprint  text NOT NULL,                          -- dedupe key from the alert router (Alertmanager)
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,     -- ids and numbers only
  fired_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  CHECK ((scope = 'agent') = (account_id IS NOT NULL))
);
CREATE UNIQUE INDEX alerts_open_fingerprint ON alerts (fingerprint) WHERE status = 'firing';
CREATE INDEX alerts_account ON alerts (account_id, fired_at DESC) WHERE account_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['soak_runs', 'alerts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_user', t);
  END LOOP;
END $$;

-- System rows (account_id NULL) are visible only to roles other than app_user, i.e. the table owner inside the
-- SECURITY DEFINER functions below and ops tooling. This also works where the owner is not a superuser (RDS),
-- because FORCE ROW LEVEL SECURITY applies the policies to the owner too.
CREATE POLICY system_rows ON alerts
  USING (account_id IS NULL AND scope = 'system' AND current_user <> 'app_user')
  WITH CHECK (account_id IS NULL AND scope = 'system' AND current_user <> 'app_user');

-- System-scope alerts: the only way app_user can write a row with no account. Ids and numbers only.
-- Idempotent per fingerprint while firing. Returns the alert id.
CREATE OR REPLACE FUNCTION record_system_alert(p_kind text, p_severity text, p_fingerprint text, p_detail jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO alerts (scope, kind, severity, fingerprint, detail)
  VALUES ('system', p_kind, p_severity, p_fingerprint, COALESCE(p_detail, '{}'::jsonb))
  ON CONFLICT (fingerprint) WHERE status = 'firing' DO NOTHING
  RETURNING id INTO v;
  IF v IS NULL THEN
    SELECT id INTO v FROM alerts WHERE fingerprint = p_fingerprint AND status = 'firing';
  END IF;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION record_system_alert(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_system_alert(text, text, text, jsonb) TO app_user;

CREATE OR REPLACE FUNCTION resolve_system_alert(p_fingerprint text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH u AS (UPDATE alerts SET status = 'resolved', resolved_at = now()
             WHERE scope = 'system' AND fingerprint = p_fingerprint AND status = 'firing' RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM u)
$$;
REVOKE ALL ON FUNCTION resolve_system_alert(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_system_alert(text) TO app_user;
