-- Follow-up emails (decision 057): the first security scan, setup left unfinished, and the end of the
-- free trial. One row per workspace per kind, written before the email goes out, so no kind is ever
-- sent twice. System only: no signed-in user reads or writes it. It holds no address.
--
-- The scheduler finds the workspaces to look at. It may now also read a workspace's ID and creation
-- date and the end of its trial, and nothing else about them.
--
-- Production safety: a new table, one policy and two column grants. Workspaces whose projects were
-- scanned before this get no "first scan" email. Apply BEFORE the poller code that comes with it.
-- Safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS supahound.onboarding_emails (
  tenant_id uuid NOT NULL REFERENCES supahound.tenants (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('first_scan', 'setup_unfinished', 'trial_ending')),
  -- claimed: a job is sending it, or stopped while it did; never tried again.
  -- failed: nobody got it; tried again up to 3 times.
  state text NOT NULL DEFAULT 'claimed' CHECK (state IN ('claimed', 'sent', 'failed', 'skipped')),
  attempts smallint NOT NULL DEFAULT 1,
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, kind)
);

ALTER TABLE supahound.onboarding_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE supahound.onboarding_emails FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  cmd text;
BEGIN
  DROP POLICY IF EXISTS tenant_isolation ON supahound.onboarding_emails;
  CREATE POLICY tenant_isolation ON supahound.onboarding_emails TO supahound_app
    USING (tenant_id = (SELECT supahound.current_tenant()))
    WITH CHECK (tenant_id = (SELECT supahound.current_tenant()));
  -- Decision 051, and narrower: the system only.
  FOREACH cmd IN ARRAY ARRAY['select', 'insert', 'update', 'delete'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON supahound.onboarding_emails', 'actor_scope_' || cmd);
    EXECUTE format('CREATE POLICY %I ON supahound.onboarding_emails AS RESTRICTIVE FOR %s TO supahound_app %s ((SELECT supahound.current_actor()) = ''system'')',
                   'actor_scope_' || cmd, cmd, CASE WHEN cmd = 'insert' THEN 'WITH CHECK' ELSE 'USING' END);
  END LOOP;

  DROP POLICY IF EXISTS scheduler_read ON supahound.tenants;
  CREATE POLICY scheduler_read ON supahound.tenants FOR SELECT TO supahound_scheduler USING (true);
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON supahound.onboarding_emails TO supahound_app;
GRANT SELECT (id, created_at) ON supahound.tenants TO supahound_scheduler;
GRANT SELECT (trial_end) ON supahound.billing_accounts TO supahound_scheduler;

INSERT INTO supahound.onboarding_emails (tenant_id, kind, state, claimed_at)
SELECT DISTINCT tenant_id, 'first_scan', 'skipped', now() FROM supahound.posture_scans
ON CONFLICT (tenant_id, kind) DO NOTHING;

COMMIT;
