-- Creates the two database login users the Workers connect as, through Hyperdrive (decision 025,
-- docs/self-hosting.md). Run it once on your own Supahound database, after the migrations:
--
--   export SUPAHOUND_APP_PASSWORD="$(openssl rand -hex 32)" SUPAHOUND_SCHEDULER_PASSWORD="$(openssl rand -hex 32)"
--   psql "$SUPAHOUND_DB_URL" -f supabase/setup/login-users.sql
--
-- The passwords come from the environment, which other users of the machine cannot read; `-v
-- app_password=…` also works but shows in the process list. They reach the database as statement
-- text, so do not run this while the database logs every statement (`log_statement = 'all'`).
-- Keep both passwords for the two Hyperdrive configs. Running it again changes the passwords.
--
-- The migrations create supahound_app and supahound_scheduler as NOLOGIN roles that hold the
-- privileges. These users only log in and inherit them: no superuser, no BYPASSRLS, so forced
-- RLS applies to every query. This file is not a migration, because passwords never go in git.

\set ON_ERROR_STOP on
\if :{?app_password}
\else
  \getenv app_password SUPAHOUND_APP_PASSWORD
\endif
\if :{?scheduler_password}
\else
  \getenv scheduler_password SUPAHOUND_SCHEDULER_PASSWORD
\endif

SELECT set_config('supahound.app_password', :'app_password', false),
       set_config('supahound.scheduler_password', :'scheduler_password', false);

DO $$
DECLARE
  users constant text[][] := ARRAY[
    ARRAY['supahound_app_login', 'supahound_app', current_setting('supahound.app_password')],
    ARRAY['supahound_scheduler_login', 'supahound_scheduler', current_setting('supahound.scheduler_password')]
  ];
  u text[];
BEGIN
  FOREACH u SLICE 1 IN ARRAY users LOOP
    IF length(u[3]) < 24 THEN
      RAISE EXCEPTION 'The password for % must be at least 24 characters', u[1];
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = u[2]) THEN
      RAISE EXCEPTION 'Role % does not exist. Apply supabase/migrations first.', u[2];
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = u[1]) THEN
      -- On Supabase `postgres` is not a superuser and may not name SUPERUSER or BYPASSRLS in
      -- ALTER ROLE, even to turn them off. So check them instead, and change only the password.
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = u[1] AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreaterole OR rolcreatedb)) THEN
        RAISE EXCEPTION 'Role % exists with SUPERUSER, BYPASSRLS, REPLICATION, CREATEROLE or CREATEDB. Drop it, then run this file again.', u[1];
      END IF;
      IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = u[1]::regrole AND m.roleid <> u[2]::regrole) THEN
        RAISE EXCEPTION 'Role % is a member of other roles than %. Drop it, then run this file again.', u[1], u[2];
      END IF;
      EXECUTE format('ALTER ROLE %I LOGIN INHERIT PASSWORD %L', u[1], u[3]);
    ELSE
      EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION NOCREATEDB NOCREATEROLE INHERIT PASSWORD %L', u[1], u[3]);
    END IF;
    EXECUTE format('GRANT %I TO %I', u[2], u[1]);
  END LOOP;
END
$$;

SELECT set_config('supahound.app_password', '', false),
       set_config('supahound.scheduler_password', '', false);
