-- One person's customer lookups on one table, marked normal (issue #246, decision 063).
--
-- normal_marks gets a kind, person_table. Its name is '<fingerprint>:<table>': the first 12 hex digits
--   of the SHA-256 of the finding's actor, so the mark stores no user ID. The 90-day cap, the forced
--   RLS and the daily clean-up of the table apply as they are.
-- Only a project's Owner makes or renews one (RESTRICTIVE). An Admin may still remove it: that only
-- brings alerts back.
--
-- Production safety: the CHECKs only accept more. No row changes. Apply after 20261226020000 and BEFORE
-- the code that comes with it. Safe to run twice.

BEGIN;

ALTER TABLE supahound.normal_marks
  DROP CONSTRAINT IF EXISTS normal_marks_kind_check,
  DROP CONSTRAINT IF EXISTS normal_marks_check,
  DROP CONSTRAINT IF EXISTS normal_marks_name_check,
  ADD CONSTRAINT normal_marks_kind_check CHECK (kind IN ('function', 'user_function', 'bucket', 'person_table')),
  ADD CONSTRAINT normal_marks_name_check CHECK (
    CASE kind
      WHEN 'bucket' THEN length(name) BETWEEN 1 AND 63 AND name !~ '[[:cntrl:]]'
      WHEN 'person_table' THEN name ~ '^[0-9a-f]{12}:[a-z_][a-z0-9_]{0,62}$'
      ELSE name ~ '^[a-z_][a-z0-9_]{0,62}$'
    END);

DO $$
DECLARE
  cond constant text := 'kind <> ''person_table'' OR (SELECT supahound.current_user_id()) IS NULL OR supahound.project_role(project_id) = ''owner''';
BEGIN
  DROP POLICY IF EXISTS person_mark_insert ON supahound.normal_marks;
  EXECUTE format('CREATE POLICY person_mark_insert ON supahound.normal_marks AS RESTRICTIVE FOR INSERT TO supahound_app WITH CHECK (%s)', cond);
  DROP POLICY IF EXISTS person_mark_update ON supahound.normal_marks;
  EXECUTE format('CREATE POLICY person_mark_update ON supahound.normal_marks AS RESTRICTIVE FOR UPDATE TO supahound_app USING (%s)', cond);
END
$$;

COMMIT;
