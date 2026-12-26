-- "I fixed this" on an incident (issue #211, decision 052).
--
-- incident_fixes: a person said an incident is fixed. One active row per incident; Undo sets
--   reopened_at. The incident row itself is not changed: only the poller writes incidents, and the
--   status a person sees is worked out from both. A mark silences nothing. `severity` is the
--   incident's severity when it was marked: a later rise ends the mark. returned_* record that the
--   same cause was seen again after the mark, and return_alerted_at that the email about it went out.
-- incident_fix_links: the one-incident link in an alert email. Only the hash of its token is stored.
--   A row is one person's link: it expires, works once, and can do nothing but mark that incident.
--
-- RLS on both: tenant_isolation and project_access (RESTRICTIVE SELECT, decision 036). The project's
-- owners, admins and editors mark and undo (RESTRICTIVE). Links are for the system only: no signed-in
-- user reads or writes one. The audit log gets a new action, incident_fix.
--
-- Decision 051's actor_scope policies are created when supahound.current_actor() exists. Where that
-- migration comes later, it covers these tables itself.
--
-- Production safety: additive. Apply BEFORE the code that comes with it. The CHECK on audit_log only
-- gets longer. Safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS supahound.incident_fixes (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  source text NOT NULL CHECK (source IN ('dashboard', 'email_link')),
  -- The signed-in user, or for email_link the person whose link was used. No foreign key: the mark
  -- stays when that person leaves the workspace.
  marked_by uuid,
  marked_at timestamptz NOT NULL DEFAULT now(),
  reopened_at timestamptz,
  reopened_by uuid,
  returned_incident_id uuid,
  returned_at timestamptz,
  return_alerted_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES supahound.projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, incident_id) REFERENCES supahound.incidents (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, returned_incident_id) REFERENCES supahound.incidents (tenant_id, id) ON DELETE SET NULL (returned_incident_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS incident_fixes_one_active_idx ON supahound.incident_fixes (tenant_id, incident_id) WHERE reopened_at IS NULL;
CREATE INDEX IF NOT EXISTS incident_fixes_project_idx ON supahound.incident_fixes (tenant_id, project_id, marked_at DESC);
CREATE INDEX IF NOT EXISTS incident_fixes_returned_idx ON supahound.incident_fixes (tenant_id, returned_incident_id) WHERE returned_incident_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS supahound.incident_fix_links (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  user_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES supahound.projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, incident_id) REFERENCES supahound.incidents (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS incident_fix_links_incident_idx ON supahound.incident_fix_links (tenant_id, incident_id);

ALTER TABLE supahound.incident_fixes ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.incident_fixes FORCE ROW LEVEL SECURITY;
ALTER TABLE supahound.incident_fix_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.incident_fix_links FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  t text;
  cmd text;
  system constant text := '(SELECT supahound.current_user_id()) IS NULL';
  -- A mark names the person who made it.
  fixer constant text := '(SELECT supahound.current_user_id()) IS NULL OR supahound.project_role(project_id) IN (''owner'', ''admin'', ''editor'')';
BEGIN
  FOREACH t IN ARRAY ARRAY['incident_fixes', 'incident_fix_links'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON supahound.%I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON supahound.%I TO supahound_app
         USING (tenant_id = (SELECT supahound.current_tenant()))
         WITH CHECK (tenant_id = (SELECT supahound.current_tenant()))', t);
    -- The same project_access rule as decision 036's tables.
    EXECUTE format('DROP POLICY IF EXISTS project_access ON supahound.%I', t);
    EXECUTE format(
      'CREATE POLICY project_access ON supahound.%I AS RESTRICTIVE FOR SELECT TO supahound_app
         USING ((SELECT supahound.current_user_id()) IS NULL
                OR (SELECT supahound.current_workspace_role()) IN (''owner'', ''admin'')
                OR project_id IN (SELECT pm.project_id FROM supahound.project_members pm
                                  WHERE pm.tenant_id = (SELECT supahound.current_tenant())
                                    AND pm.user_id = (SELECT supahound.current_user_id())))', t);
    IF to_regprocedure('supahound.current_actor()') IS NOT NULL THEN
      FOREACH cmd IN ARRAY ARRAY['select', 'insert', 'update', 'delete'] LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.%I', 'actor_scope_' || cmd, t);
        EXECUTE format('CREATE POLICY %I ON supahound.%I AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
          'actor_scope_' || cmd, t, cmd, CASE WHEN cmd = 'insert' THEN 'WITH CHECK' ELSE 'USING' END,
          '(SELECT supahound.current_actor()) IN (''system'', ''user'')');
      END LOOP;
    END IF;
  END LOOP;

  DROP POLICY IF EXISTS incident_fix_insert ON supahound.incident_fixes;
  EXECUTE format('CREATE POLICY incident_fix_insert ON supahound.incident_fixes AS RESTRICTIVE FOR INSERT TO supahound_app
    WITH CHECK ((%s) AND ((SELECT supahound.current_user_id()) IS NULL OR (marked_by = (SELECT supahound.current_user_id()) AND source = ''dashboard'')))', fixer);
  DROP POLICY IF EXISTS incident_fix_update ON supahound.incident_fixes;
  EXECUTE format('CREATE POLICY incident_fix_update ON supahound.incident_fixes AS RESTRICTIVE FOR UPDATE TO supahound_app USING (%s)', fixer);
  DROP POLICY IF EXISTS system_only ON supahound.incident_fix_links;
  EXECUTE format('CREATE POLICY system_only ON supahound.incident_fix_links AS RESTRICTIVE TO supahound_app USING (%s) WITH CHECK (%s)', system, system);
END
$$;

GRANT SELECT, INSERT ON supahound.incident_fixes TO supahound_app;
GRANT UPDATE (reopened_at, reopened_by, returned_incident_id, returned_at, return_alerted_at) ON supahound.incident_fixes TO supahound_app;
GRANT SELECT, INSERT, DELETE ON supahound.incident_fix_links TO supahound_app;
GRANT UPDATE (used_at) ON supahound.incident_fix_links TO supahound_app;

ALTER TABLE supahound.audit_log
  DROP CONSTRAINT IF EXISTS audit_log_action_check,
  ADD CONSTRAINT audit_log_action_check
    CHECK (action IN ('logs_query', 'policies_query', 'model_call', 'alert_email', 'detection_setting', 'incident_fix'));

COMMIT;
