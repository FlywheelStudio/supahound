-- Email when monitoring stops and recovers (issue #225, decision 054).
--
-- projects.outage_since: the logs were checked through this time when the "monitoring stopped"
-- email went out. NULL: no such email is waiting for its "checking again" email.
-- projects.outage_notified_at: when the last "monitoring stopped" email went out. It outlives the
-- outage, because it limits how often a project that fails on and off can email.
--
-- Additive only: two nullable columns and a check. No new policy or grant: the poller already
-- updates this table inside its tenant.

BEGIN;

ALTER TABLE supahound.projects
  ADD COLUMN IF NOT EXISTS outage_since timestamptz,
  ADD COLUMN IF NOT EXISTS outage_notified_at timestamptz;

ALTER TABLE supahound.projects
  DROP CONSTRAINT IF EXISTS projects_outage_check,
  ADD CONSTRAINT projects_outage_check CHECK (outage_since IS NULL OR outage_notified_at IS NOT NULL);

COMMIT;
