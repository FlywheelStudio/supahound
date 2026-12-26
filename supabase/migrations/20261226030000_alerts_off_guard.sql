-- Only a project's Owners and Admins may turn its alert emails off (issue #237, decision 059).
--
-- The UPDATE policy project_settings lets Editors update a project, and a policy cannot tell which
-- value a column changes to, so a trigger refuses the change to 'off' from anyone else. Turning
-- emails back on, and every other level, stay as they were. A session with no user (the poller, the
-- CLI) passes. SECURITY INVOKER: project_role reads through the caller's RLS.
--
-- Production safety: additive. No row changes: a project already 'off' stays off. Safe before or after
-- the code that comes with it, and safe to run twice.

BEGIN;

CREATE OR REPLACE FUNCTION supahound.alerts_off_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.email_alerts = 'off' AND OLD.email_alerts IS DISTINCT FROM 'off'
     AND supahound.current_user_id() IS NOT NULL
     AND coalesce(supahound.project_role(OLD.id) NOT IN ('owner', 'admin'), true) THEN
    RAISE EXCEPTION 'only the project''s Owners and Admins may turn alert emails off' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

-- A trigger function needs no grant (decision 051).
REVOKE ALL ON FUNCTION supahound.alerts_off_guard() FROM PUBLIC;

CREATE OR REPLACE TRIGGER alerts_off_guard
  BEFORE UPDATE ON supahound.projects
  FOR EACH ROW EXECUTE FUNCTION supahound.alerts_off_guard();

COMMIT;
