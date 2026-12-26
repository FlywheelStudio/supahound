-- Workspace admin invites (decision 058, amends 036): an owner invites someone to the workspace itself,
-- before there is a card, a Supabase connection or a project. The role is always admin.
--
-- Owners write invites; owners and admins read them. The person holding a token (actor 'invite',
-- decision 051) reaches that one invite, the workspace's name, the inviter's row and their own
-- membership, which they may add as admin or raise from member to admin. Never owner.
--
-- Production safety: a new table; four policies replaced with longer versions of themselves. Nothing that
-- was allowed is refused. Apply BEFORE the web code that comes with it. Safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS supahound.workspace_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES supahound.tenants (id) ON DELETE CASCADE,
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 320 AND email ~ '^[^\s@<>,;"]+@[^\s@<>,;"]+$' AND email = lower(email)),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  invited_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  send_count integer NOT NULL DEFAULT 1 CHECK (send_count >= 1),
  accepted_at timestamptz,
  accepted_by uuid,
  canceled_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL)),
  CHECK (accepted_at IS NULL OR canceled_at IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_invites_open_idx
  ON supahound.workspace_invites (tenant_id, email) WHERE accepted_at IS NULL AND canceled_at IS NULL;

ALTER TABLE supahound.workspace_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.workspace_invites FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  r record;
  system constant text := '(SELECT supahound.current_user_id()) IS NULL';
  known constant text := '(SELECT supahound.current_actor()) IN (''system'', ''user'')';
  held constant text := 'token_hash = (SELECT supahound.invite_hash())';
  me constant text := 'user_id = (SELECT supahound.invite_user())';
  -- The workspace invite, or the project invite, with this token.
  ws constant text := '(SELECT %s FROM supahound.workspace_invites i WHERE i.token_hash = (SELECT supahound.invite_hash()))';
  inv constant text := '(SELECT i.invited_by FROM supahound.project_invites i WHERE i.token_hash = (SELECT supahound.invite_hash()))';
  open_ws constant text := 'EXISTS (SELECT 1 FROM supahound.workspace_invites i WHERE i.token_hash = (SELECT supahound.invite_hash()) AND i.accepted_at IS NULL AND i.canceled_at IS NULL)';
BEGIN
  DROP POLICY IF EXISTS tenant_isolation ON supahound.workspace_invites;
  CREATE POLICY tenant_isolation ON supahound.workspace_invites TO supahound_app
    USING (tenant_id = (SELECT supahound.current_tenant()))
    WITH CHECK (tenant_id = (SELECT supahound.current_tenant()));

  FOR r IN SELECT * FROM (VALUES
    ('workspace_invites', 'invites_read', 'SELECT', system || ' OR (SELECT supahound.current_workspace_role()) IN (''owner'', ''admin'')'),
    ('workspace_invites', 'invites_insert', 'INSERT', system || ' OR (SELECT supahound.current_workspace_role()) = ''owner'''),
    ('workspace_invites', 'invites_update', 'UPDATE', system || ' OR (SELECT supahound.current_workspace_role()) = ''owner'''),
    ('workspace_invites', 'invites_delete', 'DELETE', system),
    ('workspace_invites', 'actor_scope_select', 'SELECT', known || ' OR ' || held),
    ('workspace_invites', 'actor_scope_insert', 'INSERT', known),
    ('workspace_invites', 'actor_scope_update', 'UPDATE', known || ' OR ' || held),
    ('workspace_invites', 'actor_scope_delete', 'DELETE', known),
    -- Decision 051's policies, with the workspace invite added.
    ('tenants', 'actor_scope_select', 'SELECT', known || ' OR id = ' || format(ws, 'i.tenant_id')),
    ('memberships', 'actor_scope_select', 'SELECT', known || ' OR ' || me || ' OR user_id = ' || inv || ' OR user_id = ' || format(ws, 'i.invited_by')),
    ('memberships', 'actor_scope_insert', 'INSERT', known || ' OR (' || me || ' AND role = ''member'') OR (' || me || ' AND role = ''admin'' AND ' || open_ws || ')'),
    ('memberships', 'actor_scope_update', 'UPDATE', known || ' OR (' || me || ' AND role IN (''member'', ''admin'') AND ' || open_ws || ')')
  ) AS t(tbl, name, cmd, rule)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.%I', r.name, r.tbl);
    EXECUTE format('CREATE POLICY %I ON supahound.%I AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
                   r.name, r.tbl, r.cmd, CASE WHEN r.cmd = 'INSERT' THEN 'WITH CHECK' ELSE 'USING' END, r.rule);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON supahound.workspace_invites TO supahound_app;

COMMIT;
