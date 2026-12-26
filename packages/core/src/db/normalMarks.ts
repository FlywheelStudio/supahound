import { fingerprint, safeIdentifier, userActor, type Severity } from "../detectors/finding.js";
import { neverNormal } from "../alerts/email.js";
import { safeName } from "../posture/catalog.js";
import type { ProjectId } from "../tenancy/scope.js";
import {
  expectedNetworkName, markExpectedNetwork, markPublicTable, publicTableName, unmarkExpectedNetwork, unmarkPublicTable, type MarkOutcome,
} from "./detectionSettings.js";
import { FUNCTION_KINDS, HAS_LOOKUP_BURST, LIVE_MARK, PERSON_LOOKUP, PERSON_NAME } from "./fixSql.js";
import { appendAudit } from "./repo.js";
import type { TenantTx } from "./tenant.js";

// "This is normal for my app" (issue #223, decision 061): one view over every kind of mark. Expected
// networks (decision 050) and intentionally public tables (decision 045) have their own tables, silence
// their detector and stay until removed. Functions and buckets (decision 062) are in normal_marks: they
// stop emails, not detection, and end after 90 days. A mark names one cause. There is no mark for a
// detector, an incident or a whole project.

// function: calls by anyone. user_function: calls by signed-in users only. person_table: one person
// looking up customers in one table (decision 063); its name is "<fingerprint>:<table>", never a user ID.
export type EndingKind = "function" | "user_function" | "bucket" | "person_table";
export type CauseKind = "network" | "table" | EndingKind;

export const MARK_DAYS = 90;
// The "Still normal?" email goes out this long before a mark ends.
export const REMIND_DAYS = 7;

const ENDING: ReadonlySet<unknown> = new Set<EndingKind>(["function", "user_function", "bucket", "person_table"]);
export const isEndingKind = (kind: unknown): kind is EndingKind => ENDING.has(kind);

export interface Cause {
  kind: CauseKind;
  name: string;
}

// How a cause is named wherever a person reads it.
export function markLabel(cause: Cause): string {
  if (cause.kind === "network") return cause.name;
  if (cause.kind === "table") return `public.${cause.name}`;
  if (cause.kind === "bucket") return `the bucket ${cause.name}`;
  if (cause.kind === "person_table") return `User ${cause.name.slice(0, 8)} reading ${personTable(cause)}`;
  return `public.${cause.name}()${cause.kind === "user_function" ? " by signed-in users" : ""}`;
}

// The table of a person_table cause.
export const personTable = (cause: Cause): string => `public.${cause.name.slice(13)}`;
const PERSON_RE = /^[0-9a-f]{12}:[a-z_][a-z0-9_]{0,62}$/;

// True when this Supabase user ID is the person a person_table cause names. The person marking must know
// who it is: Supahound shows an alias only.
export function isPerson(cause: Cause, userId: unknown): boolean {
  if (cause.kind !== "person_table" || typeof userId !== "string" || userId.trim() === "") return false;
  // As typed, for other sign-in providers' IDs, or in lower case, as Supabase writes a UUID.
  const id = userId.trim();
  return [id, id.toLowerCase()].some((x) => cause.name.startsWith(`${fingerprint(userActor(x))}:`));
}

// What an incident may offer. A leaked key: nothing. A critical one: only a person's lookups, which are
// nearly always critical and are marked by an Owner who names the person (decisions 061 and 063).
export function offered(incident: { severity: Severity; signals: readonly string[] }, causes: Cause[]): Cause[] {
  const never = neverNormal(incident);
  if (never === "leaked_key") return [];
  return never === "critical" ? causes.filter((c) => c.kind === "person_table") : causes;
}

// A cause from a form or a URL, or null. The name must already be in the form the detectors store.
export function parseCause(kind: unknown, name: unknown): Cause | null {
  const clean = kind === "network" ? expectedNetworkName(name)
    : kind === "table" ? publicTableName(name)
    : kind === "bucket" ? safeName(name)
    : kind === "person_table" ? (typeof name === "string" && PERSON_RE.test(name) ? name : null)
    : kind === "function" || kind === "user_function" ? safeIdentifier(typeof name === "string" ? name : null)
    : null;
  return clean === null ? null : { kind: kind as CauseKind, name: clean };
}

export interface NormalMark extends Cause {
  markedAt: Date;
  // The person's address while they are in the workspace; null otherwise.
  by: string | null;
  // Null for a mark that stays until someone removes it.
  endsAt: Date | null;
}

// Every live mark of this project, newest first.
export async function listNormalMarks(tx: TenantTx, project: ProjectId): Promise<NormalMark[]> {
  const rows = await tx.query<{ kind: CauseKind; name: string; marked_at: Date; by: string | null; ends_at: Date | null }>(
    `SELECT x.kind, x.name, x.marked_at, x.ends_at, m.email AS by
     FROM (SELECT 'network' AS kind, network AS name, marked_at, marked_by, NULL::timestamptz AS ends_at FROM supahound.expected_networks WHERE tenant_id = $1 AND project_id = $2
           UNION ALL
           SELECT 'table', table_name, marked_at, marked_by, NULL FROM supahound.public_tables WHERE tenant_id = $1 AND project_id = $2
           UNION ALL
           SELECT kind, name, marked_at, marked_by, ends_at FROM supahound.normal_marks WHERE tenant_id = $1 AND project_id = $2 AND ends_at > now()) x
     LEFT JOIN supahound.memberships m ON m.tenant_id = $1 AND m.user_id = x.marked_by
     ORDER BY x.marked_at DESC, x.kind, x.name`,
    [tx.tenantId, project],
  );
  return rows.map((r) => ({ kind: r.kind, name: r.name, markedAt: r.marked_at, by: r.by, endsAt: r.ends_at }));
}

export async function countNormalMarks(tx: TenantTx, project: ProjectId): Promise<number> {
  const [r] = await tx.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM supahound.expected_networks WHERE tenant_id = $1 AND project_id = $2)
           + (SELECT count(*) FROM supahound.public_tables WHERE tenant_id = $1 AND project_id = $2)
           + (SELECT count(*) FROM supahound.normal_marks WHERE tenant_id = $1 AND project_id = $2 AND ends_at > now()))::int AS n`,
    [tx.tenantId, project],
  );
  return r?.n ?? 0;
}

// The causes of one incident that can be marked normal and are not yet. A finding whose network the log
// did not name has none: unrelated callers share that gap. Nor has a burst of function calls or listings.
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
     UNION
     SELECT DISTINCT CASE WHEN f.evidence->>'role' = 'authenticated' THEN 'user_function' ELSE 'function' END, f.evidence->>'function'
     FROM supahound.findings f
     WHERE f.tenant_id = $1 AND f.project_id = $2 AND f.incident_id = $3::uuid AND f.detector = 'rpc_exposure'
       AND f.evidence->>'function' IS NOT NULL AND NOT 'rpc_burst' = ANY (f.signals)
       AND NOT ${LIVE_MARK("f", FUNCTION_KINDS("f"), "f.evidence->>'function'")}
     UNION
     SELECT DISTINCT 'bucket', f.evidence->>'bucket' FROM supahound.findings f
     WHERE f.tenant_id = $1 AND f.project_id = $2 AND f.incident_id = $3::uuid AND f.detector = 'storage_listing'
       AND f.evidence->>'bucket' IS NOT NULL AND NOT 'list_burst' = ANY (f.signals)
       AND NOT ${LIVE_MARK("f", "'bucket'", "f.evidence->>'bucket'")}
     UNION
     SELECT DISTINCT 'person_table', ${PERSON_NAME("f")} FROM supahound.findings f
     WHERE f.tenant_id = $1 AND f.project_id = $2 AND f.incident_id = $3::uuid AND ${PERSON_LOOKUP("f")}
       AND NOT ${HAS_LOOKUP_BURST("$1", "$3::uuid")} AND NOT ${LIVE_MARK("f", "'person_table'", PERSON_NAME("f"))}
     ORDER BY 1, 2 LIMIT 20`,
    [tx.tenantId, project, incident],
  );
  return rows.flatMap((r) => parseCause(r.kind, r.name) ?? []);
}

// Marks and removes. The caller checks the role; RLS checks it again; each writes an audit row.
export function markNormal(tx: TenantTx, project: ProjectId, cause: Cause, by: string | null): Promise<MarkOutcome> {
  if (isEndingKind(cause.kind)) return markEnding(tx, project, cause.kind, cause.name, by);
  return cause.kind === "network" ? markExpectedNetwork(tx, project, cause.name, by) : markPublicTable(tx, project, cause.name, by);
}

export function removeNormal(tx: TenantTx, project: ProjectId, cause: Cause, by: string | null): Promise<boolean> {
  if (isEndingKind(cause.kind)) return removeEnding(tx, project, cause.kind, cause.name, by);
  return cause.kind === "network" ? unmarkExpectedNetwork(tx, project, cause.name, by) : unmarkPublicTable(tx, project, cause.name, by);
}

// --- Marks that end (decision 062) --------------------------------------------------------------------

const auditMark = (tx: TenantTx, project: ProjectId, change: "mark" | "renew" | "unmark", kind: EndingKind, name: string, by: string | null) =>
  appendAudit(tx, { projectId: project, action: "detection_setting", detail: { setting: "normal_mark", change, kind, name, by } });

// A mark that has ended but is not deleted yet gives way to the new one.
async function markEnding(tx: TenantTx, project: ProjectId, kind: EndingKind, name: string, by: string | null): Promise<MarkOutcome> {
  const rows = await tx.query(
    `INSERT INTO supahound.normal_marks (tenant_id, project_id, kind, name, marked_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, project_id, kind, name) DO UPDATE
       SET marked_by = excluded.marked_by, marked_at = excluded.marked_at, ends_at = excluded.ends_at, reminded_at = NULL
       WHERE normal_marks.ends_at <= now()
     RETURNING id`,
    [tx.tenantId, project, kind, name, by],
  );
  if (rows.length === 0) return "already";
  await auditMark(tx, project, "mark", kind, name, by);
  return "marked";
}

// Keeps a live mark for 90 more days from now. False when there is none: an ended one must be marked
// again from an incident, where the page says what goes quiet.
export async function renewNormal(tx: TenantTx, project: ProjectId, cause: Cause, by: string | null): Promise<boolean> {
  if (!isEndingKind(cause.kind)) return false;
  const rows = await tx.query(
    `UPDATE supahound.normal_marks
     SET marked_by = $5, marked_at = now(), ends_at = now() + interval '2160 hours', reminded_at = NULL
     WHERE tenant_id = $1 AND project_id = $2 AND kind = $3 AND name = $4 AND ends_at > now() RETURNING id`,
    [tx.tenantId, project, cause.kind, cause.name, by],
  );
  if (rows.length === 0) return false;
  await auditMark(tx, project, "renew", cause.kind, cause.name, by);
  return true;
}

async function removeEnding(tx: TenantTx, project: ProjectId, kind: EndingKind, name: string, by: string | null): Promise<boolean> {
  const rows = await tx.query(
    "DELETE FROM supahound.normal_marks WHERE tenant_id = $1 AND project_id = $2 AND kind = $3 AND name = $4 RETURNING id",
    [tx.tenantId, project, kind, name],
  );
  if (rows.length === 0) return false;
  await auditMark(tx, project, "unmark", kind, name, by);
  return true;
}

export interface EndingMarks {
  project: ProjectId;
  projectName: string;
  marks: { id: string; kind: EndingKind; name: string; endsAt: Date }[];
}

// Claims every mark that ends within REMIND_DAYS and has had no reminder, by project. Only for projects
// still being checked: a paused or unpaid one gets no email about alerts it does not receive.
export async function claimEndingMarks(tx: TenantTx): Promise<EndingMarks[]> {
  const rows = await tx.query<{ id: string; project_id: string; project_name: string; kind: EndingKind; name: string; ends_at: Date }>(
    `UPDATE supahound.normal_marks k SET reminded_at = now()
     FROM supahound.projects p
     WHERE k.tenant_id = $1 AND p.tenant_id = k.tenant_id AND p.id = k.project_id
       AND k.reminded_at IS NULL AND k.ends_at > now() AND k.ends_at <= now() + make_interval(days => ${REMIND_DAYS})
       AND NOT p.paused AND p.email_alerts <> 'off' AND p.last_polled_at > now() - interval '1 day'
     RETURNING k.id, k.project_id, p.name AS project_name, k.kind, k.name, k.ends_at`,
    [tx.tenantId],
  );
  const out = new Map<string, EndingMarks>();
  for (const r of rows.sort((a, b) => a.ends_at.getTime() - b.ends_at.getTime() || a.name.localeCompare(b.name))) {
    const e = out.get(r.project_id) ?? { project: r.project_id as ProjectId, projectName: r.project_name, marks: [] };
    e.marks.push({ id: r.id, kind: r.kind, name: r.name, endsAt: r.ends_at });
    out.set(r.project_id, e);
  }
  return [...out.values()];
}

// No email went out: the next daily job tries again.
export async function releaseEndingMarks(tx: TenantTx, ids: string[]): Promise<void> {
  await tx.query("UPDATE supahound.normal_marks SET reminded_at = NULL WHERE tenant_id = $1 AND id = ANY ($2::uuid[])", [tx.tenantId, ids]);
}
