-- Role-gated writes in the database, and the columns the same change needs (decision 051).
--
-- Decision 036 put the role rules on project tables. This adds the workspace tables, as a second
-- check behind the server actions. "System" is a transaction without app.user_id.
--   memberships       a new workspace's first owner adds themselves; a workspace owner adds and
--                     changes members; anyone updates their own row, but only an owner changes a
--                     role; the last owner stays; a project's owners and admins remove a member who
--                     has no project role left.
--   tenants           update: workspace owner or admin.
--   billing_accounts  insert and update: workspace owner or admin. A signed-in user may set the
--                     staff exemption only for themselves, as an owner. enterprise_at is set by an
--                     operator only: the app role loses the column grant.
--   connections, projects  insert: workspace owner or admin.
--   findings, incidents, poll_runs, project_usage  written by the system only.
--   scan_domains, scan_authorizations  insert, update and delete: workspace owner or admin. The app
--                     updates only the verification columns. A domain with an authorization record
--                     cannot be deleted: the record of consent stays.
--
-- New columns: oauth_states.browser_hash (the connect flow ends in the browser that started it) and
-- project_invites.send_count (a cap on resends). stripe_events also records finished card-check
-- sessions, so each counts once.
--
-- Production safety: apply BEFORE the code that comes with it. Columns are nullable or have a
-- constant default. Nothing the previous code does as an allowed role is refused. No table is
-- rewritten. A BILLING NOTE for later migrations: a new billing_accounts column needs its own
-- GRANT INSERT/UPDATE to supahound_app.

BEGIN;

-- --- Columns -----------------------------------------------------------------------------------------

ALTER TABLE supahound.oauth_states
  ADD COLUMN IF NOT EXISTS browser_hash text CHECK (browser_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE supahound.project_invites
  ADD COLUMN IF NOT EXISTS send_count integer NOT NULL DEFAULT 1 CHECK (send_count >= 1);

ALTER TABLE supahound.stripe_events DROP CONSTRAINT IF EXISTS stripe_events_event_id_check;
ALTER TABLE supahound.stripe_events ADD CONSTRAINT stripe_events_event_id_check
  CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,64}$' OR event_id ~ '^cs_[A-Za-z0-9_]{1,200}$');

-- --- memberships ---------------------------------------------------------------------------------------

-- SECURITY INVOKER, as project_role: they read through the caller's RLS, inside the caller's tenant.
CREATE OR REPLACE FUNCTION supahound.tenant_has_members() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM supahound.memberships m WHERE m.tenant_id = supahound.current_tenant())
$$;
CREATE OR REPLACE FUNCTION supahound.manages_people() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT COALESCE(supahound.current_workspace_role() IN ('owner', 'admin'), false)
      OR EXISTS (SELECT 1 FROM supahound.project_members pm
                 WHERE pm.tenant_id = supahound.current_tenant() AND pm.user_id = supahound.current_user_id()
                   AND pm.role IN ('owner', 'admin'))
$$;
REVOKE ALL ON FUNCTION supahound.tenant_has_members(), supahound.manages_people() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION supahound.tenant_has_members(), supahound.manages_people() TO supahound_app;

DROP POLICY IF EXISTS member_insert ON supahound.memberships;
CREATE POLICY member_insert ON supahound.memberships AS RESTRICTIVE FOR INSERT TO supahound_app
  WITH CHECK ((SELECT supahound.current_user_id()) IS NULL
              OR (SELECT supahound.current_workspace_role()) = 'owner'
              OR (user_id = (SELECT supahound.current_user_id()) AND role = 'owner' AND NOT (SELECT supahound.tenant_has_members())));
DROP POLICY IF EXISTS member_update ON supahound.memberships;
CREATE POLICY member_update ON supahound.memberships AS RESTRICTIVE FOR UPDATE TO supahound_app
  USING ((SELECT supahound.current_user_id()) IS NULL
         OR user_id = (SELECT supahound.current_user_id())
         OR (SELECT supahound.current_workspace_role()) = 'owner');
DROP POLICY IF EXISTS member_delete ON supahound.memberships;
CREATE POLICY member_delete ON supahound.memberships AS RESTRICTIVE FOR DELETE TO supahound_app
  USING ((SELECT supahound.current_user_id()) IS NULL
         OR (SELECT supahound.current_workspace_role()) = 'owner'
         OR (role = 'member' AND (SELECT supahound.manages_people())
             AND NOT EXISTS (SELECT 1 FROM supahound.project_members pm
                             WHERE pm.tenant_id = memberships.tenant_id AND pm.user_id = memberships.user_id)));

-- What a policy cannot see: which columns change, and whether another owner is left.
CREATE OR REPLACE FUNCTION supahound.membership_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF supahound.current_user_id() IS NOT NULL THEN
    IF TG_OP = 'UPDATE'
       AND (NEW.tenant_id, NEW.user_id, NEW.role) IS DISTINCT FROM (OLD.tenant_id, OLD.user_id, OLD.role)
       AND supahound.current_workspace_role() IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'only a workspace owner may change a role' USING ERRCODE = '42501';
    END IF;
    IF OLD.role = 'owner' AND (TG_OP = 'DELETE' OR NEW.role <> 'owner')
       AND NOT EXISTS (SELECT 1 FROM supahound.memberships m
                       WHERE m.tenant_id = OLD.tenant_id AND m.role = 'owner' AND m.user_id <> OLD.user_id) THEN
      RAISE EXCEPTION 'a workspace keeps at least one owner' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
REVOKE ALL ON FUNCTION supahound.membership_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER membership_guard BEFORE UPDATE OR DELETE ON supahound.memberships
  FOR EACH ROW EXECUTE FUNCTION supahound.membership_guard();

-- --- tenants, connections, projects, billing_accounts ---------------------------------------------

DO $$
DECLARE
  r record;
  admins constant text := '(SELECT supahound.current_user_id()) IS NULL OR (SELECT supahound.current_workspace_role()) IN (''owner'', ''admin'')';
  system constant text := '(SELECT supahound.current_user_id()) IS NULL';
  cols text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('tenants', 'tenant_update', 'UPDATE', admins),
    ('connections', 'connection_insert', 'INSERT', admins),
    ('projects', 'project_insert', 'INSERT', admins),
    ('billing_accounts', 'billing_insert', 'INSERT', admins),
    ('billing_accounts', 'billing_update', 'UPDATE', admins),
    ('scan_domains', 'scan_domain_insert', 'INSERT', admins),
    ('scan_domains', 'scan_domain_update', 'UPDATE', admins),
    ('scan_domains', 'scan_domain_delete', 'DELETE', admins),
    ('scan_authorizations', 'scan_authorization_insert', 'INSERT', admins),
    ('findings', 'system_insert', 'INSERT', system),
    ('findings', 'system_update', 'UPDATE', system),
    ('findings', 'system_delete', 'DELETE', system),
    ('incidents', 'system_insert', 'INSERT', system),
    ('incidents', 'system_update', 'UPDATE', system),
    ('incidents', 'system_delete', 'DELETE', system),
    ('poll_runs', 'system_insert', 'INSERT', system),
    ('poll_runs', 'system_update', 'UPDATE', system),
    ('poll_runs', 'system_delete', 'DELETE', system),
    ('project_usage', 'system_insert', 'INSERT', system),
    ('project_usage', 'system_update', 'UPDATE', system)
  ) AS t(tbl, name, cmd, rule)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.%I', r.name, r.tbl);
    EXECUTE format('CREATE POLICY %I ON supahound.%I AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
                   r.name, r.tbl, r.cmd, CASE WHEN r.cmd = 'INSERT' THEN 'WITH CHECK' ELSE 'USING' END, r.rule);
  END LOOP;

  -- Every column but enterprise_at.
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'supahound.billing_accounts'::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'enterprise_at';
  REVOKE INSERT, UPDATE ON supahound.billing_accounts FROM supahound_app;
  EXECUTE format('GRANT INSERT (%s), UPDATE (%s) ON supahound.billing_accounts TO supahound_app', cols, cols);
END
$$;

CREATE OR REPLACE FUNCTION supahound.billing_exemption_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF supahound.current_user_id() IS NOT NULL AND NEW.exempt_owner IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.exempt_owner IS DISTINCT FROM OLD.exempt_owner)
     AND (NEW.exempt_owner <> supahound.current_user_id() OR supahound.current_workspace_role() IS DISTINCT FROM 'owner') THEN
    RAISE EXCEPTION 'only an owner may be exempt, for themselves' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION supahound.billing_exemption_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER billing_exemption_guard BEFORE INSERT OR UPDATE ON supahound.billing_accounts
  FOR EACH ROW EXECUTE FUNCTION supahound.billing_exemption_guard();

-- The three privilege roles must be plain: an install where one existed before the migrations may
-- have kept its earlier attributes or memberships.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(r.rolname, ', ') INTO bad FROM pg_roles r
  WHERE r.rolname IN ('supahound_app', 'supahound_scheduler', 'supahound_notifier')
    AND (r.rolsuper OR r.rolbypassrls OR r.rolreplication OR r.rolcreaterole OR r.rolcreatedb
         OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Role(s) % hold more than the migrations grant. Remove the extra attributes and memberships, then apply again.', bad;
  END IF;
END
$$;

-- Two older trigger functions kept Postgres's default grant. A trigger needs none.
REVOKE ALL ON FUNCTION supahound.end_stale_billing_exemption(), supahound.project_removal_guard() FROM PUBLIC;

-- --- Scan funnel ---------------------------------------------------------------------------------------

REVOKE UPDATE ON supahound.scan_domains FROM supahound_app;
GRANT UPDATE (verification_token, token_expires_at, verified_at, verifying_ip) ON supahound.scan_domains TO supahound_app;

DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_catalog.pg_constraint
  WHERE conrelid = 'supahound.scan_authorizations'::regclass AND contype = 'f'
    AND confrelid = 'supahound.scan_domains'::regclass AND confdeltype = 'c';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE supahound.scan_authorizations DROP CONSTRAINT %I', c);
    ALTER TABLE supahound.scan_authorizations ADD CONSTRAINT scan_authorizations_domain_keep
      FOREIGN KEY (tenant_id, domain_id) REFERENCES supahound.scan_domains (tenant_id, id) ON DELETE RESTRICT;
  END IF;
END
$$;

COMMIT;
