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
