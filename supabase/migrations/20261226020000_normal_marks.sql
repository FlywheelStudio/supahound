-- "This is normal for my app" for functions and storage buckets, with an end date (decision 058).
--
-- normal_marks: one named cause a project's Owners or Admins marked normal. Unlike public_tables and
--   expected_networks, a mark here silences no detector: findings are still stored, and the incident
--   reads as marked normal while every finding in it is covered. It stops counting at ends_at, and
--   the daily data job deletes it. reminded_at: the "Still normal?" email about its end went out.
--   kind `function`: calls to an exposed function, by anyone. `user_function`: by signed-in users
--   only. `bucket`: signed-out listings of a storage bucket posture named.
--
-- RLS: tenant_isolation and project_access (RESTRICTIVE SELECT, decision 036). The project's owners
-- and admins insert, renew and delete (RESTRICTIVE), and only in their own name. Transactions without
-- app.user_id (the poller) keep the whole tenant. The audit action detection_setting already exists.
-- The CHECK caps a mark at 90 days, whatever the code asks for.
--
-- Decision 051's actor_scope policies are created when supahound.current_actor() exists. Where that
-- migration comes later, it covers this table itself.
--
-- Production safety: additive, one new table. Apply BEFORE the code that comes with it. Safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS supahound.normal_marks (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('function', 'user_function', 'bucket')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 63 AND name !~ '[[:cntrl:]]'
                            AND (kind = 'bucket' OR name ~ '^[a-z_][a-z0-9_]{0,62}$')),
  -- The signed-in user who made or last renewed it (NULL for a system write). No foreign key: the
  -- mark stays when that person leaves the workspace.
  marked_by uuid,
  marked_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL DEFAULT now() + interval '2160 hours',
  reminded_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, project_id, kind, name),
  CONSTRAINT normal_marks_90_days CHECK (ends_at <= marked_at + interval '2160 hours'),
  FOREIGN KEY (tenant_id, project_id) REFERENCES supahound.projects (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE supahound.normal_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.normal_marks FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  cmd text;
  marker constant text := '(SELECT supahound.current_user_id()) IS NULL OR supahound.project_role(project_id) IN (''owner'', ''admin'')';
  own constant text := '(SELECT supahound.current_user_id()) IS NULL OR marked_by = (SELECT supahound.current_user_id())';
BEGIN
  DROP POLICY IF EXISTS tenant_isolation ON supahound.normal_marks;
  CREATE POLICY tenant_isolation ON supahound.normal_marks TO supahound_app
    USING (tenant_id = (SELECT supahound.current_tenant()))
    WITH CHECK (tenant_id = (SELECT supahound.current_tenant()));
  -- The same project_access rule as decision 036's tables.
  DROP POLICY IF EXISTS project_access ON supahound.normal_marks;
  CREATE POLICY project_access ON supahound.normal_marks AS RESTRICTIVE FOR SELECT TO supahound_app
    USING ((SELECT supahound.current_user_id()) IS NULL
           OR (SELECT supahound.current_workspace_role()) IN ('owner', 'admin')
           OR project_id IN (SELECT pm.project_id FROM supahound.project_members pm
                             WHERE pm.tenant_id = (SELECT supahound.current_tenant())
                               AND pm.user_id = (SELECT supahound.current_user_id())));
  IF to_regprocedure('supahound.current_actor()') IS NOT NULL THEN
    FOREACH cmd IN ARRAY ARRAY['select', 'insert', 'update', 'delete'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.normal_marks', 'actor_scope_' || cmd);
      EXECUTE format('CREATE POLICY %I ON supahound.normal_marks AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
        'actor_scope_' || cmd, cmd, CASE WHEN cmd = 'insert' THEN 'WITH CHECK' ELSE 'USING' END,
        '(SELECT supahound.current_actor()) IN (''system'', ''user'')');
    END LOOP;
  END IF;

  DROP POLICY IF EXISTS normal_mark_insert ON supahound.normal_marks;
  EXECUTE format('CREATE POLICY normal_mark_insert ON supahound.normal_marks AS RESTRICTIVE FOR INSERT TO supahound_app WITH CHECK ((%s) AND (%s))', marker, own);
  DROP POLICY IF EXISTS normal_mark_update ON supahound.normal_marks;
  EXECUTE format('CREATE POLICY normal_mark_update ON supahound.normal_marks AS RESTRICTIVE FOR UPDATE TO supahound_app USING (%s) WITH CHECK (%s)', marker, own);
  DROP POLICY IF EXISTS normal_mark_delete ON supahound.normal_marks;
  EXECUTE format('CREATE POLICY normal_mark_delete ON supahound.normal_marks AS RESTRICTIVE FOR DELETE TO supahound_app USING (%s)', marker);
END
$$;

GRANT SELECT, INSERT, DELETE ON supahound.normal_marks TO supahound_app;
GRANT UPDATE (marked_by, marked_at, ends_at, reminded_at) ON supahound.normal_marks TO supahound_app;

COMMIT;
