-- Test alerts (decision 056): one row per person per project, the newest test only. A person asks for
-- a test on the Setup check page; the project's next poll emails it to them, through the same path as
-- a real alert; they open the email and confirm that it arrived.
--
-- A signed-in user reaches only their own row, on a project they have a role on. The system (the
-- poller) reads them all and marks a test sent. No address is stored here.
--
-- Production safety: a new table; no existing table changes. Apply BEFORE the poller and web code
-- that come with it: every poll reads this table. Safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS supahound.alert_tests (
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  -- New for every test. Only the email holds it, so the page can tell that the email was opened.
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  requested_at timestamptz NOT NULL,
  sent_at timestamptz,
  confirmed_at timestamptz,
  PRIMARY KEY (tenant_id, project_id, user_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES supahound.projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES supahound.memberships (tenant_id, user_id) ON DELETE CASCADE,
  CHECK (confirmed_at IS NULL OR sent_at IS NOT NULL)
);

ALTER TABLE supahound.alert_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.alert_tests FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  r record;
  mine constant text := '(SELECT supahound.current_user_id()) IS NULL
    OR (user_id = (SELECT supahound.current_user_id()) AND supahound.project_role(project_id) IS NOT NULL)';
  known constant text := '(SELECT supahound.current_actor()) IN (''system'', ''user'')';
BEGIN
  DROP POLICY IF EXISTS tenant_isolation ON supahound.alert_tests;
  CREATE POLICY tenant_isolation ON supahound.alert_tests TO supahound_app
    USING (tenant_id = (SELECT supahound.current_tenant()))
    WITH CHECK (tenant_id = (SELECT supahound.current_tenant()));

  FOR r IN SELECT * FROM (VALUES
    ('project_access', 'SELECT', mine),
    ('own_test_insert', 'INSERT', mine),
    ('own_test_update', 'UPDATE', mine),
    -- Decision 051: only a named actor. The invite flow has no use for this table.
    ('actor_scope_select', 'SELECT', known),
    ('actor_scope_insert', 'INSERT', known),
    ('actor_scope_update', 'UPDATE', known),
    ('actor_scope_delete', 'DELETE', known)
  ) AS t(name, cmd, rule)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.alert_tests', r.name);
    EXECUTE format('CREATE POLICY %I ON supahound.alert_tests AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
                   r.name, r.cmd, CASE WHEN r.cmd = 'INSERT' THEN 'WITH CHECK' ELSE 'USING' END, r.rule);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON supahound.alert_tests TO supahound_app;

COMMIT;
