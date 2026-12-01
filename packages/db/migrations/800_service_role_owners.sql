-- 800_service_role_owners (wave 3.1, "RLS on RDS"): the SECURITY DEFINER functions that must see every
-- tenant are owned by a dedicated NOLOGIN role with BYPASSRLS, so they keep working when the table owner
-- is not a superuser (RDS) and FORCE ROW LEVEL SECURITY applies to the owner too (S7 finding, docs
-- BACKEND-REMAINING 3.1). Runs after every other migration, so all of the functions exist.
-- Re-runnable: the role is created only when missing, and the ALTERs and GRANTs are idempotent.
--
-- The five functions here are exactly the SECURITY DEFINER ones in the three files named by the plan:
--   001_core.sql  accounts_with_due_work(timestamptz)                       ids of accounts with due inbox work
--   600_meta.sql  cloud_number_owner(text), cloud_waba_owners(text)         owner lookups for webhook routing
--   700_ops.sql   record_system_alert(text, text, text, jsonb),
--                 resolve_system_alert(text)                                system-scope alert write/resolve
-- The other SECURITY DEFINER functions (100_connector, 200_pipeline_api, 400_import_library) are out of
-- scope for this migration (part 1 of 2).

-- The service role: NOLOGIN (nothing authenticates as it; functions only run as it via SECURITY DEFINER)
-- and BYPASSRLS (it must see all tenants). It owns nothing but these functions and gets no other rights.
-- The role lives cluster-wide while this file runs once per database, and two databases can migrate at the
-- same time (vitest runs test files in parallel, each with its own fresh database). So the role is only
-- ever created, never re-altered: the loser of a create race gets duplicate_object, which is the same
-- role with the same attributes, while two concurrent ALTER ROLEs would abort one runner with
-- "tuple concurrently updated".
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mr_agent_service') THEN
    BEGIN
      CREATE ROLE mr_agent_service NOLOGIN BYPASSRLS;
    EXCEPTION WHEN duplicate_object THEN NULL;  -- another runner created it a moment ago
    END;
  END IF;
END $$;

-- Pipeline due-work lookup: reads inbox_work only.
ALTER FUNCTION accounts_with_due_work(timestamptz) OWNER TO mr_agent_service;
ALTER FUNCTION accounts_with_due_work(timestamptz) SET search_path = public, pg_temp;

-- Meta webhook routing: reads cloud_numbers only.
ALTER FUNCTION cloud_number_owner(text) OWNER TO mr_agent_service;
ALTER FUNCTION cloud_number_owner(text) SET search_path = public, pg_temp;
ALTER FUNCTION cloud_waba_owners(text) OWNER TO mr_agent_service;
ALTER FUNCTION cloud_waba_owners(text) SET search_path = public, pg_temp;

-- System alerts: record_system_alert inserts and re-reads the firing row; resolve_system_alert updates
-- it. No deletes anywhere.
ALTER FUNCTION record_system_alert(text, text, text, jsonb) OWNER TO mr_agent_service;
ALTER FUNCTION record_system_alert(text, text, text, jsonb) SET search_path = public, pg_temp;
ALTER FUNCTION resolve_system_alert(text) OWNER TO mr_agent_service;
ALTER FUNCTION resolve_system_alert(text) SET search_path = public, pg_temp;

-- Grants: only the tables the five functions touch, only the operations they perform.
GRANT SELECT ON inbox_work TO mr_agent_service;     -- accounts_with_due_work
GRANT SELECT ON cloud_numbers TO mr_agent_service;  -- cloud_number_owner, cloud_waba_owners
GRANT SELECT, INSERT ON alerts TO mr_agent_service; -- record_system_alert (insert + re-read firing row)
GRANT UPDATE ON alerts TO mr_agent_service;         -- resolve_system_alert (mark firing rows resolved)
