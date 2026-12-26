-- Poll coverage for every detector.
--
-- poll_runs.unassessed_detectors may now name any detector, not only cross_tenant and
-- service_role_misuse: a run says which detectors could not read every event.
--
-- Production safety: the new constraint allows everything the old one did. Safe to run twice.

BEGIN;

ALTER TABLE supahound.poll_runs
  DROP CONSTRAINT IF EXISTS poll_runs_unassessed_detectors_check,
  ADD CONSTRAINT poll_runs_unassessed_detectors_check
    CHECK (unassessed_detectors <@ ARRAY['cross_tenant', 'service_role_misuse', 'exposed_read', 'rpc_exposure', 'storage_listing']::text[]);

COMMIT;
