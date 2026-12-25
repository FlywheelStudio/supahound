import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { Severity } from "../detectors/finding.js";
import { tenantId, type ProjectId, type TenantId, type UserId } from "../tenancy/scope.js";
import { ACTIVE_FIX, NOT_FIXED, RANK, TARGET } from "./fixSql.js";
import { appendAudit } from "./repo.js";
import { withTenant, type TenantTx } from "./tenant.js";

// "I fixed this" (issue #211, decision 052). A mark closes one incident and silences nothing. The
// same cause seen again after the mark opens a new incident that says "came back" and emails, even
// inside the repeat window (decision 050).
//
// Only the poller writes incidents. A mark is its own row, and an incident reads as fixed while it
// has an active one (ACTIVE_FIX).

export const FIX_LINK_TTL_DAYS = 7;
// How long after a mark the same cause still counts as "came back".
export const RETURN_WINDOW_DAYS = 90;
export type FixSource = "dashboard" | "email_link";

export type MarkFixedOutcome = "fixed" | "already" | "missing";

// Marks one incident of this project fixed. The caller checks the role first; RLS checks it again for
// a signed-in user.
export async function markFixed(
  tx: TenantTx,
  input: { project: ProjectId; incident: string; by: string; source: FixSource; now: Date },
): Promise<MarkFixedOutcome> {
  const [found] = await tx.query("SELECT 1 FROM supahound.incidents WHERE tenant_id = $1 AND project_id = $2 AND id = $3::uuid", [
    tx.tenantId, input.project, input.incident,
  ]);
  if (!found) return "missing";
  // A mark the incident has outgrown (its severity rose) gives way to the new one.
  await tx.query(
    `UPDATE supahound.incident_fixes f SET reopened_at = $3
     FROM supahound.incidents i
     WHERE f.tenant_id = $1 AND f.incident_id = $2::uuid AND f.reopened_at IS NULL
       AND i.tenant_id = f.tenant_id AND i.id = f.incident_id AND ${RANK("i.severity")} > ${RANK("f.severity")}`,
    [tx.tenantId, input.incident, input.now],
  );
  const rows = await tx.query(
    `INSERT INTO supahound.incident_fixes (tenant_id, project_id, incident_id, severity, source, marked_by, marked_at)
     SELECT i.tenant_id, i.project_id, i.id, i.severity, $4, $5, $6 FROM supahound.incidents i
     WHERE i.tenant_id = $1 AND i.project_id = $2 AND i.id = $3::uuid
     ON CONFLICT (tenant_id, incident_id) WHERE reopened_at IS NULL DO NOTHING
     RETURNING id`,
    [tx.tenantId, input.project, input.incident, input.source, input.by, input.now],
  );
  if (rows.length === 0) return "already";
  await appendAudit(tx, {
    projectId: input.project, action: "incident_fix",
    detail: { change: "fixed", incident_id: input.incident, by: input.by, source: input.source },
  });
  return "fixed";
}

// Undo. A mark whose cause already came back stays: the new incident carries on from it.
export async function undoFixed(tx: TenantTx, input: { project: ProjectId; incident: string; by: UserId; now: Date }): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE supahound.incident_fixes SET reopened_at = $4, reopened_by = $5
     WHERE tenant_id = $1 AND project_id = $2 AND incident_id = $3::uuid AND reopened_at IS NULL AND returned_at IS NULL
     RETURNING id`,
    [tx.tenantId, input.project, input.incident, input.now, input.by],
  );
  if (rows.length === 0) return false;
  await appendAudit(tx, {
    projectId: input.project, action: "incident_fix",
    detail: { change: "reopened", incident_id: input.incident, by: input.by, source: "dashboard" },
  });
  return true;
}

// Poller, after it saved this run's findings for an incident: ties the incident to every active mark
// whose cause it repeats, in activity after the mark. The cause is the detector plus what was touched.
// For a signed-in user and for the service-role key it is also the same actor; for signed-out callers
// the actor says nothing, so the table, function or bucket is enough. A cross-tenant request that was
// refused or returned no rows is not a return: the fix held.
export async function linkReturnedFixes(
  tx: TenantTx, input: { project: ProjectId; incident: string; runId: string; now: Date },
): Promise<number> {
  const rows = await tx.query(
    `UPDATE supahound.incident_fixes x SET returned_incident_id = $3::uuid, returned_at = $5
     FROM supahound.incidents i
     WHERE x.project_id = $2 AND x.tenant_id = $1 AND x.returned_at IS NULL AND x.incident_id <> $3::uuid
       AND x.marked_at > $5::timestamptz - make_interval(days => ${RETURN_WINDOW_DAYS})
       AND ${ACTIVE_FIX("x")}
       AND EXISTS (
         SELECT 1 FROM supahound.findings o
         JOIN supahound.findings n ON n.tenant_id = o.tenant_id AND n.project_id = o.project_id AND n.detector = o.detector
         WHERE o.tenant_id = $1 AND o.incident_id = x.incident_id
           AND n.incident_id = $3::uuid AND n.poll_run_id = $4::uuid AND n.last_seen > x.marked_at
           AND (n.detector <> 'cross_tenant' OR coalesce(n.evidence->>'outcome', 'unknown') NOT IN ('rejected', 'empty'))
           AND (n.actor = o.actor OR n.detector IN ('exposed_read', 'rpc_exposure', 'storage_listing'))
           AND (n.detector = 'service_role_misuse' OR ${TARGET("n")} = ${TARGET("o")}))
     RETURNING x.id`,
    [tx.tenantId, input.project, input.incident, input.runId, input.now],
  );
  return rows.length;
}

// --- The link in the alert email --------------------------------------------------------------------
// "<tenant>.<43 chars base64url>", like an invite (decision 036): the tenant scopes the lookup, the
// random part is the secret, and only the hash is stored.

export const newFixToken = (tenant: TenantId): string => `${tenant}.${randomBytes(32).toString("base64url")}`;
export const fixTokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

function tenantFromFixToken(token: string): TenantId | null {
  const m = /^([0-9a-f-]{36})\.[A-Za-z0-9_-]{43}$/.exec(token);
  if (!m) return null;
  try {
    return tenantId(m[1]!);
  } catch {
    return null;
  }
}

// One link per person, for one incident. Returns the tokens by user ID.
export async function createFixLinks(
  tx: TenantTx, input: { project: ProjectId; incident: string; users: readonly string[]; now: Date },
): Promise<Map<string, string>> {
  const tokens = new Map(input.users.map((u) => [u, newFixToken(tx.tenantId)]));
  if (tokens.size === 0) return tokens;
  await tx.query(
    `INSERT INTO supahound.incident_fix_links (tenant_id, project_id, incident_id, user_id, token_hash, expires_at)
     SELECT $1, $2, $3::uuid, l.user_id, l.hash, $6 FROM unnest($4::uuid[], $5::text[]) AS l(user_id, hash)`,
    [tx.tenantId, input.project, input.incident, [...tokens.keys()], [...tokens.values()].map(fixTokenHash),
      new Date(input.now.getTime() + FIX_LINK_TTL_DAYS * 86_400_000)],
  );
  return tokens;
}

// Links whose email never went out.
export async function dropFixLinks(tx: TenantTx, tokens: Iterable<string>): Promise<void> {
  await tx.query("DELETE FROM supahound.incident_fix_links WHERE tenant_id = $1 AND token_hash = ANY($2::text[])", [
    tx.tenantId, [...tokens].map(fixTokenHash),
  ]);
}

// "done": the incident is marked fixed, by this link or by someone else.
export type FixLinkState = "open" | "done" | "used" | "expired" | "role" | "invalid";

export interface FixLinkView {
  state: FixLinkState;
  tenant: TenantId;
  project: ProjectId;
  projectName: string;
  incident: string;
  detectors: string[];
  severity: Severity;
}

async function readLink(tx: TenantTx, token: string, now: Date, lock: boolean): Promise<(FixLinkView & { linkId: string; user: string }) | null> {
  const [r] = await tx.query<{
    id: string; project_id: ProjectId; name: string; incident_id: string; user_id: string; expires_at: Date; used_at: Date | null;
    detectors: string[]; severity: Severity; fixed: boolean; may_fix: boolean;
  }>(
    `SELECT l.id, l.project_id, p.name, l.incident_id, l.user_id, l.expires_at, l.used_at, i.detectors, i.severity,
            NOT ${NOT_FIXED} AS fixed,
            EXISTS (SELECT 1 FROM supahound.memberships m
                    LEFT JOIN supahound.project_members pm ON pm.tenant_id = m.tenant_id AND pm.user_id = m.user_id AND pm.project_id = l.project_id
                    WHERE m.tenant_id = l.tenant_id AND m.user_id = l.user_id
                      AND (m.role IN ('owner', 'admin') OR pm.role IN ('owner', 'admin', 'editor'))) AS may_fix
     FROM supahound.incident_fix_links l
     JOIN supahound.projects p ON p.tenant_id = l.tenant_id AND p.id = l.project_id
     JOIN supahound.incidents i ON i.tenant_id = l.tenant_id AND i.id = l.incident_id
     WHERE l.tenant_id = $1 AND l.token_hash = $2 ${lock ? "FOR UPDATE OF l" : ""}`,
    [tx.tenantId, fixTokenHash(token)],
  );
  if (!r) return null;
  const state: FixLinkState = !r.may_fix ? "role" : r.expires_at <= now ? "expired" : r.fixed ? "done" : r.used_at ? "used" : "open";
  return {
    state, linkId: r.id, user: r.user_id, tenant: tx.tenantId, project: r.project_id, projectName: r.name,
    incident: r.incident_id, detectors: r.detectors, severity: r.severity,
  };
}

// What the page behind the link shows. Reads only: opening the link changes nothing.
export async function previewFixLink(pool: Pool, token: string, now: Date): Promise<FixLinkView | null> {
  const tenant = tenantFromFixToken(token);
  return tenant ? withTenant(pool, tenant, (tx) => readLink(tx, token, now, false)) : null;
}

// Confirm on that page. The token is the only credential, so everything is checked again here: the
// link is unused and unexpired, and the person it was sent to may still mark incidents fixed. Runs as
// the system, because nobody is signed in; the row says whose link it was, not who pressed the button.
export async function redeemFixLink(pool: Pool, token: string, now: Date): Promise<(FixLinkView & { changed: boolean; user: string }) | null> {
  const tenant = tenantFromFixToken(token);
  if (!tenant) return null;
  return withTenant(pool, tenant, async (tx) => {
    const link = await readLink(tx, token, now, true);
    if (!link || link.state !== "open") return link && { ...link, changed: false };
    const outcome = await markFixed(tx, { project: link.project, incident: link.incident, by: link.user, source: "email_link", now });
    await tx.query("UPDATE supahound.incident_fix_links SET used_at = $3 WHERE tenant_id = $1 AND id = $2", [tenant, link.linkId, now]);
    return { ...link, state: "done", changed: outcome === "fixed" };
  });
}
