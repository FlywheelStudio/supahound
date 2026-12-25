import type { ProjectId } from "../tenancy/scope.js";
import {
  expectedNetworkName, markExpectedNetwork, markPublicTable, publicTableName, unmarkExpectedNetwork, unmarkPublicTable, type MarkOutcome,
} from "./detectionSettings.js";
import type { TenantTx } from "./tenant.js";

// "This is normal for my app" (issue #223, decision 061): one view over the marks that already exist,
// expected networks (decision 050) and intentionally public tables (decision 045). A mark names one
// cause. There is no mark for a detector, an incident or a whole project.

export type CauseKind = "network" | "table";

export interface Cause {
  kind: CauseKind;
  name: string;
}

// A cause from a form or a URL, or null. The name must already be in the form the detectors store.
export function parseCause(kind: unknown, name: unknown): Cause | null {
  const clean = kind === "network" ? expectedNetworkName(name) : kind === "table" ? publicTableName(name) : null;
  return clean === null ? null : { kind: kind as CauseKind, name: clean };
}

export interface NormalMark extends Cause {
  markedAt: Date;
  // The person's address while they are in the workspace; null otherwise.
  by: string | null;
}

// Every mark of this project, newest first.
export async function listNormalMarks(tx: TenantTx, project: ProjectId): Promise<NormalMark[]> {
  const rows = await tx.query<{ kind: CauseKind; name: string; marked_at: Date; by: string | null }>(
    `SELECT x.kind, x.name, x.marked_at, m.email AS by
     FROM (SELECT 'network' AS kind, network AS name, marked_at, marked_by FROM supahound.expected_networks WHERE tenant_id = $1 AND project_id = $2
           UNION ALL
           SELECT 'table', table_name, marked_at, marked_by FROM supahound.public_tables WHERE tenant_id = $1 AND project_id = $2) x
     LEFT JOIN supahound.memberships m ON m.tenant_id = $1 AND m.user_id = x.marked_by
     ORDER BY x.marked_at DESC, x.kind, x.name`,
    [tx.tenantId, project],
  );
  return rows.map((r) => ({ kind: r.kind, name: r.name, markedAt: r.marked_at, by: r.by }));
}

export async function countNormalMarks(tx: TenantTx, project: ProjectId): Promise<number> {
  const [r] = await tx.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM supahound.expected_networks WHERE tenant_id = $1 AND project_id = $2)
           + (SELECT count(*) FROM supahound.public_tables WHERE tenant_id = $1 AND project_id = $2))::int AS n`,
    [tx.tenantId, project],
  );
  return r?.n ?? 0;
}

// The causes of one incident that can be marked normal and are not yet. A finding whose network the log
// did not name has none: unrelated callers share that gap.
export async function incidentCauses(tx: TenantTx, project: ProjectId, incident: string): Promise<Cause[]> {
  const rows = await tx.query<Cause>(
    `SELECT DISTINCT 'network' AS kind, f.evidence->>'network' AS name FROM supahound.findings f
     WHERE f.tenant_id = $1 AND f.project_id = $2 AND f.incident_id = $3::uuid AND f.detector = 'service_role_misuse'
       AND f.signals && ARRAY['non_hosting_network', 'new_network'] AND f.evidence->>'network' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM supahound.expected_networks e WHERE e.tenant_id = $1 AND e.project_id = $2 AND e.network = f.evidence->>'network')
     UNION
     SELECT DISTINCT 'table', f.evidence->>'table' FROM supahound.findings f
     WHERE f.tenant_id = $1 AND f.project_id = $2 AND f.incident_id = $3::uuid AND f.detector = 'exposed_read' AND f.evidence->>'table' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM supahound.public_tables t WHERE t.tenant_id = $1 AND t.project_id = $2 AND t.table_name = f.evidence->>'table')
     ORDER BY 1, 2 LIMIT 20`,
    [tx.tenantId, project, incident],
  );
  return rows.flatMap((r) => parseCause(r.kind, r.name) ?? []);
}

// Marks and removes. The caller checks the role; RLS checks it again; each writes an audit row.
export function markNormal(tx: TenantTx, project: ProjectId, cause: Cause, by: string | null): Promise<MarkOutcome> {
  return cause.kind === "network" ? markExpectedNetwork(tx, project, cause.name, by) : markPublicTable(tx, project, cause.name, by);
}

export function removeNormal(tx: TenantTx, project: ProjectId, cause: Cause, by: string | null): Promise<boolean> {
  return cause.kind === "network" ? unmarkExpectedNetwork(tx, project, cause.name, by) : unmarkPublicTable(tx, project, cause.name, by);
}
