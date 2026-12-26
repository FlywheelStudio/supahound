-- The three sign-up questions (decision 053): role, kind of business, company size. One row per
-- workspace, written once in the transaction that creates it, by the person who creates it.
--
-- Read: a workspace owner, or the system. Insert: the first owner, for themselves. Never updated.
-- Delete: the system only (the purge of a closed workspace, and the data job 12 months after
-- sign-up when the workspace has no project). The scheduler reads the tenant and the date, never an
-- answer, so the data job can find workspaces that have no project.
--
-- Production safety: a new table; no existing table changes. Apply BEFORE the poller and web code
-- that come with it: the data job reads this table.

BEGIN;

CREATE TABLE IF NOT EXISTS supahound.signup_answers (
  tenant_id uuid PRIMARY KEY REFERENCES supahound.tenants (id) ON DELETE CASCADE,
  answered_by uuid NOT NULL,
  role text NOT NULL CHECK (role IN (
    'founder', 'engineering', 'product_design', 'marketing', 'sales', 'vibe_coder', 'agency', 'other')),
  business_type text NOT NULL CHECK (business_type IN ('software', 'agency', 'ecommerce', 'other_business', 'personal')),
  company_size text NOT NULL CHECK (company_size IN ('1', '2_10', '11_50', '51_200', '201_plus')),
  answered_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE supahound.signup_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.signup_answers FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  r record;
  system constant text := '(SELECT supahound.current_user_id()) IS NULL';
BEGIN
  DROP POLICY IF EXISTS tenant_isolation ON supahound.signup_answers;
  CREATE POLICY tenant_isolation ON supahound.signup_answers TO supahound_app
    USING (tenant_id = (SELECT supahound.current_tenant()))
    WITH CHECK (tenant_id = (SELECT supahound.current_tenant()));
  DROP POLICY IF EXISTS scheduler_read ON supahound.signup_answers;
  CREATE POLICY scheduler_read ON supahound.signup_answers FOR SELECT TO supahound_scheduler USING (true);

  FOR r IN SELECT * FROM (VALUES
    ('answers_select', 'SELECT', system || ' OR (SELECT supahound.current_workspace_role()) = ''owner'''),
    ('answers_insert', 'INSERT', system || ' OR ((SELECT supahound.current_workspace_role()) = ''owner'' AND answered_by = (SELECT supahound.current_user_id()))'),
    ('answers_delete', 'DELETE', system),
    -- Decision 051: only a named actor. The invite flow has no use for this table.
    ('actor_scope_select', 'SELECT', '(SELECT supahound.current_actor()) IN (''system'', ''user'')'),
    ('actor_scope_insert', 'INSERT', '(SELECT supahound.current_actor()) IN (''system'', ''user'')'),
    ('actor_scope_update', 'UPDATE', '(SELECT supahound.current_actor()) IN (''system'', ''user'')'),
    ('actor_scope_delete', 'DELETE', '(SELECT supahound.current_actor()) IN (''system'', ''user'')')
  ) AS t(name, cmd, rule)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.signup_answers', r.name);
    EXECUTE format('CREATE POLICY %I ON supahound.signup_answers AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
                   r.name, r.cmd, CASE WHEN r.cmd = 'INSERT' THEN 'WITH CHECK' ELSE 'USING' END, r.rule);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, DELETE ON supahound.signup_answers TO supahound_app;
GRANT SELECT (tenant_id, answered_at) ON supahound.signup_answers TO supahound_scheduler;

COMMIT;
