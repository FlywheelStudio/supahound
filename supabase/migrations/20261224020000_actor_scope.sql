-- Every transaction says who acts (decision 051).
--
-- Until now a transaction with no app.user_id was the system by default. From here on it must say so:
-- app.actor = 'system' (withTenant) or 'invite' (withInvite), or a signed-in user in app.user_id.
-- A transaction that says nothing reads and writes nothing, in every table.
--
-- 'invite' is a person holding an invite token, before they have a role. They reach only: the one
-- invite with that token's hash (app.invite_hash); its project's row; the membership and project role
-- of the person accepting (app.invite_user) and, read only, of the person who sent it; the closure row;
-- and a security event about themselves.
--
-- actor_scope* are RESTRICTIVE, so they narrow the policies before them and grant nothing.
-- A new table needs them too: the isolation test fails otherwise.
--
-- DEPLOY ORDER: apply AFTER the code that sets app.actor is live in both Workers. The code runs with
-- or without this migration; the code before it does not run with it. To undo, drop the policies.

BEGIN;

CREATE OR REPLACE FUNCTION supahound.current_actor() RETURNS text
  LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN supahound.current_user_id() IS NOT NULL THEN 'user'
              WHEN current_setting('app.actor', true) IN ('system', 'invite') THEN current_setting('app.actor', true) END
$$;
CREATE OR REPLACE FUNCTION supahound.invite_hash() RETURNS text
  LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN supahound.current_actor() = 'invite' THEN nullif(current_setting('app.invite_hash', true), '') END
$$;
CREATE OR REPLACE FUNCTION supahound.invite_user() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN supahound.current_actor() = 'invite' THEN nullif(current_setting('app.invite_user', true), '')::uuid END
$$;
REVOKE ALL ON FUNCTION supahound.current_actor(), supahound.invite_hash(), supahound.invite_user() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION supahound.current_actor(), supahound.invite_hash(), supahound.invite_user() TO supahound_app;

DO $$
DECLARE
  t text;
  cmd text;
  extra text;
  -- The invite with this token, through project_invites' own policies.
  inv constant text := '(SELECT %s FROM supahound.project_invites i WHERE i.token_hash = (SELECT supahound.invite_hash()))';
  known constant text := '(SELECT supahound.current_actor()) IN (''system'', ''user'')';
  me constant text := 'user_id = (SELECT supahound.invite_user())';
BEGIN
  FOR t IN SELECT c.relname FROM pg_catalog.pg_class c
           WHERE c.relnamespace = 'supahound'::regnamespace AND c.relkind = 'r' ORDER BY 1 LOOP
    FOREACH cmd IN ARRAY ARRAY['select', 'insert', 'update', 'delete'] LOOP
      extra := CASE
        WHEN t = 'project_invites' AND cmd IN ('select', 'update') THEN 'token_hash = (SELECT supahound.invite_hash())'
        WHEN t = 'projects' AND cmd = 'select' THEN 'id = ' || format(inv, 'i.project_id')
        WHEN t = 'memberships' AND cmd = 'select' THEN me || ' OR user_id = ' || format(inv, 'i.invited_by')
        WHEN t = 'memberships' AND cmd = 'insert' THEN '(' || me || ' AND role = ''member'')'
        WHEN t = 'project_members' AND cmd = 'select' THEN
          '(project_id = ' || format(inv, 'i.project_id') || ' AND (' || me || ' OR user_id = ' || format(inv, 'i.invited_by') || '))'
        WHEN t = 'project_members' AND cmd IN ('insert', 'update') THEN '(project_id = ' || format(inv, 'i.project_id') || ' AND ' || me || ')'
        WHEN t = 'account_closures' AND cmd = 'select' THEN '(SELECT supahound.invite_hash()) IS NOT NULL'
        WHEN t = 'security_events' AND cmd = 'insert' THEN 'actor_user_id = (SELECT supahound.invite_user())'
      END;
      EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.%I', 'actor_scope_' || cmd, t);
      EXECUTE format('CREATE POLICY %I ON supahound.%I AS RESTRICTIVE FOR %s TO supahound_app %s (%s)',
        'actor_scope_' || cmd, t, cmd, CASE WHEN cmd = 'insert' THEN 'WITH CHECK' ELSE 'USING' END, concat_ws(' OR ', known, extra));
    END LOOP;
  END LOOP;
END
$$;

COMMIT;
