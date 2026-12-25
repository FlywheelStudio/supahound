-- Index for the alerts emailed count (issue #242).
--
-- audit_log has several rows per poll and is never deleted, and few of them are alert emails. The
-- dashboard counts one project's in the last 30 days, and the poller looks for a recent one before
-- it emails a repeat (decision 050).
--
-- Additive only. The code works without it, more slowly. Building it blocks writes to audit_log
-- until it is done, so polls wait for that moment.

BEGIN;

CREATE INDEX IF NOT EXISTS audit_log_alert_email_idx
  ON supahound.audit_log (tenant_id, project_id, created_at DESC) WHERE action = 'alert_email';

COMMIT;
