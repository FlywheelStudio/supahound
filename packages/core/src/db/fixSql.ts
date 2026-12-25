// SQL fragments for "I fixed this" (decision 052), shared by repo.ts and incidentFixes.ts. Each takes a
// table alias written in this codebase, never input.

export const RANK = (col: string) => `CASE ${col} WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END`;

// The active mark on incident alias `i`: not undone, and the incident has not got worse since.
export const ACTIVE_FIX = (f: string) =>
  `${f}.tenant_id = i.tenant_id AND ${f}.incident_id = i.id AND ${f}.reopened_at IS NULL AND ${RANK("i.severity")} <= ${RANK(`${f}.severity`)}`;
export const NOT_FIXED = `NOT EXISTS (SELECT 1 FROM supahound.incident_fixes fx WHERE ${ACTIVE_FIX("fx")})`;

// What a finding is about, for the detectors whose actor alone does not say: a table, a function (per
// role) or a bucket. Null for the service-role key, whose actor is the network that used it.
export const TARGET = (f: string) =>
  `CASE ${f}.detector
     WHEN 'cross_tenant' THEN ${f}.evidence->>'table'
     WHEN 'exposed_read' THEN ${f}.evidence->>'table'
     WHEN 'rpc_exposure' THEN (${f}.evidence->>'function') || ':' || coalesce(${f}.evidence->>'role', '')
     WHEN 'storage_listing' THEN ${f}.evidence->>'bucketFingerprint' END`;

// One person's lookups on one table (decision 063), named as the mark names it: '<fingerprint>:<table>'.
// Only a read of one other person's rows at a time, that crossed no second table and that Supahound
// understood in full. Anything wider, a change, or a table posture shows exposed is never covered.
export const PERSON_NAME = (f: string) => `left(encode(sha256(convert_to(${f}.actor, 'UTF8')), 'hex'), 12) || ':' || (${f}.evidence->>'table')`;
export const PERSON_LOOKUP = (f: string) =>
  `(${f}.detector = 'cross_tenant' AND ${f}.signals = ARRAY['other_owner'] AND coalesce(${f}.evidence->>'method' IN ('GET', 'HEAD'), false)
    AND coalesce(${f}.evidence->>'foreignIdCount' = '1', false) AND coalesce(${f}.evidence->>'otherTables' = '0', false) AND coalesce(${f}.evidence->>'unparsedFilters' = '0', false))`;
// This many lookups in one check read as copying customer data, not as support work.
export const LOOKUP_BURST = 100;
export const HAS_LOOKUP_BURST = (tenant: string, incident: string) =>
  `EXISTS (SELECT 1 FROM supahound.findings b WHERE b.tenant_id = ${tenant} AND b.incident_id = ${incident} AND b.detector = 'cross_tenant'
     GROUP BY b.poll_run_id HAVING sum(b.hits) >= ${LOOKUP_BURST})`;

// Every finding of incident alias `i` is something this project's Owners or Admins marked normal
// (decision 061): a read of a table marked public, or the service-role key on an expected network with
// no signal beyond the network. Or, until the mark ends, a call to a marked function or a listing of a
// marked bucket, unless it was a burst (decision 062). One finding outside the marks, and the incident
// is not normal.
export const LIVE_MARK = (f: string, kinds: string, name: string) =>
  `EXISTS (SELECT 1 FROM supahound.normal_marks k WHERE k.tenant_id = ${f}.tenant_id AND k.project_id = ${f}.project_id
     AND k.kind IN (${kinds}) AND k.name = ${name} AND k.ends_at > now())`;
// A signed-out mark covers signed-in calls too; a signed-in mark never covers signed-out ones.
export const FUNCTION_KINDS = (f: string) => `'function', CASE WHEN ${f}.evidence->>'role' = 'authenticated' THEN 'user_function' END`;
const MARKED_FINDING = (f: string) =>
  `CASE ${f}.detector
     WHEN 'exposed_read' THEN EXISTS (SELECT 1 FROM supahound.public_tables t
       WHERE t.tenant_id = ${f}.tenant_id AND t.project_id = ${f}.project_id AND t.table_name = ${f}.evidence->>'table')
     WHEN 'service_role_misuse' THEN ${f}.signals <@ ARRAY['non_hosting_network', 'new_network'] AND EXISTS (SELECT 1 FROM supahound.expected_networks e
       WHERE e.tenant_id = ${f}.tenant_id AND e.project_id = ${f}.project_id AND e.network = ${f}.evidence->>'network')
     WHEN 'rpc_exposure' THEN NOT 'rpc_burst' = ANY (${f}.signals) AND ${LIVE_MARK(f, FUNCTION_KINDS(f), `${f}.evidence->>'function'`)}
     WHEN 'cross_tenant' THEN ${PERSON_LOOKUP(f)} AND ${LIVE_MARK(f, "'person_table'", PERSON_NAME(f))}
     WHEN 'storage_listing' THEN NOT 'list_burst' = ANY (${f}.signals) AND ${LIVE_MARK(f, "'bucket'", `${f}.evidence->>'bucket'`)}
     ELSE false END`;
export const IS_NORMAL =
  `(EXISTS (SELECT 1 FROM supahound.findings nf WHERE nf.tenant_id = i.tenant_id AND nf.incident_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM supahound.findings nf WHERE nf.tenant_id = i.tenant_id AND nf.incident_id = i.id AND NOT ${MARKED_FINDING("nf")})
    AND NOT ${HAS_LOOKUP_BURST("i.tenant_id", "i.id")})`;
// Nobody answered it: not marked fixed, not covered by marks.
export const UNANSWERED = `${NOT_FIXED} AND NOT ${IS_NORMAL}`;
