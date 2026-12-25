-- A new project's first day of alerts (issue #243, decision 060).
--
-- projects.quiet_until: set 24 hours ahead when a project is added. Until then its medium and low
--   incidents are held; the first poll after it sends them in one summary email and clears the
--   column. NULL, as on every existing project: alerts work as before.
--
-- Production safety: additive, one nullable column with no default, so no row changes. The existing
-- policies on projects cover it. Apply BEFORE the code that comes with it. Safe to run twice.

ALTER TABLE supahound.projects ADD COLUMN IF NOT EXISTS quiet_until timestamptz;
