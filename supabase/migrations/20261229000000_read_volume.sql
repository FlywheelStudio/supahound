-- Unusually large reads (detector 14, decision 064).
--
-- read_volume_hours: rows read through the REST API per caller and hour. `caller` is a 12-character
--   fingerprint of a service-key network or a signed-in user, never the network or the user ID.
--   Only callers that read 1,000 rows or more in one poll are stored. The poller deletes rows after 29 days.
-- projects.read_volume_since: when counting began. NULL: not yet. The detector uses the project's own
--   normal level only after 3 days.
-- findings.detector gains read_volume.
--
-- RLS: tenant_isolation, project_access (RESTRICTIVE SELECT, decision 036) and poller_write: only
-- transactions without a signed-in user write. Decision 051's actor_scope policies are created when
-- supahound.current_actor() exists. Where that migration comes later, it covers this table itself.
--
-- Production safety: additive. One new table, one nullable column, and a detector list that only
-- grows. Apply BEFORE the poller that comes with it. Safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS supahound.read_volume_hours (
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('service_role', 'signed_in')),
  caller text NOT NULL CHECK (caller ~ '^[0-9a-f]{12}$'),
  hour timestamptz NOT NULL,
  rows_read bigint NOT NULL CHECK (rows_read >= 0),
  PRIMARY KEY (tenant_id, project_id, caller, hour),
  FOREIGN KEY (tenant_id, project_id) REFERENCES supahound.projects (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE supahound.read_volume_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.read_volume_hours FORCE ROW LEVEL SECURITY;

ALTER TABLE supahound.projects ADD COLUMN IF NOT EXISTS read_volume_since timestamptz;

DO $$
DECLARE
  cmd text;
  system constant text := '(SELECT supahound.current_user_id()) IS NULL';
BEGIN
  DROP POLICY IF EXISTS tenant_isolation ON supahound.read_volume_hours;
  CREATE POLICY tenant_isolation ON supahound.read_volume_hours TO supahound_app
    USING (tenant_id = (SELECT supahound.current_tenant()))
    WITH CHECK (tenant_id = (SELECT supahound.current_tenant()));
  -- The same project_access rule as decision 036's tables.
  DROP POLICY IF EXISTS project_access ON supahound.read_volume_hours;
  CREATE POLICY project_access ON supahound.read_volume_hours AS RESTRICTIVE FOR SELECT TO supahound_app
    USING ((SELECT supahound.current_user_id()) IS NULL
           OR (SELECT supahound.current_workspace_role()) IN ('owner', 'admin')
           OR project_id IN (SELECT pm.project_id FROM supahound.project_members pm
                             WHERE pm.tenant_id = (SELECT supahound.current_tenant())
                               AND pm.user_id = (SELECT supahound.current_user_id())));
  FOREACH cmd IN ARRAY ARRAY['insert', 'update', 'delete'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.read_volume_hours', 'poller_' || cmd);
    EXECUTE format('CREATE POLICY %I ON supahound.read_volume_hours AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
      'poller_' || cmd, cmd, CASE WHEN cmd = 'insert' THEN 'WITH CHECK' ELSE 'USING' END, system);
  END LOOP;
  IF to_regprocedure('supahound.current_actor()') IS NOT NULL THEN
    FOREACH cmd IN ARRAY ARRAY['select', 'insert', 'update', 'delete'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.read_volume_hours', 'actor_scope_' || cmd);
      EXECUTE format('CREATE POLICY %I ON supahound.read_volume_hours AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
        'actor_scope_' || cmd, cmd, CASE WHEN cmd = 'insert' THEN 'WITH CHECK' ELSE 'USING' END,
        '(SELECT supahound.current_actor()) IN (''system'', ''user'')');
    END LOOP;
  END IF;
END
$$;

GRANT SELECT, INSERT, DELETE ON supahound.read_volume_hours TO supahound_app;
GRANT UPDATE (rows_read) ON supahound.read_volume_hours TO supahound_app;

ALTER TABLE supahound.findings
  DROP CONSTRAINT IF EXISTS findings_detector_check,
  ADD CONSTRAINT findings_detector_check
    CHECK (detector IN ('cross_tenant', 'service_role_misuse', 'exposed_read', 'rpc_exposure', 'storage_listing', 'read_volume'));

COMMIT;
