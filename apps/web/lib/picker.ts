import type { ProjectRole } from "@supahound/core/db/people";
import type { Role } from "@supahound/core/db/user";
import { projectPath } from "./nav";
import { canRemoveProject } from "./people";
import { isPickable, ManagementApiError, PROJECT_REF, type SupabaseProject } from "@supahound/core/supabase/management";
import { OAuthError } from "@supahound/core/supabase/oauth";
import type { ConnectionId, ProjectId, TenantId } from "@supahound/core/tenancy/scope";

// The project picker (issue #9) as pure functions, so every branch is testable. The form is never
// trusted: the server lists the connection's projects again and inserts only refs Supabase
// returned, with Supabase's name. Owners and admins only, checked in each transaction.

export const MAX_PICK = 100;

export type PickerNotice =
  | "added" | "removed" | "kept" | "none" | "role" | "connection" | "reconnect" | "supabase" | "mismatch" | "missing";

export const picksPath = (tenant: TenantId, notice: PickerNotice, n?: number) =>
  `/w/${tenant}/projects?${notice === "added" ? `added=${n ?? 0}` : notice === "removed" || notice === "kept" ? `${notice}=1` : `error=${notice}`}`;

export function submittedRefs(values: unknown[]): Set<string> {
  const refs = new Set<string>();
  for (const v of values) {
    if (typeof v === "string" && PROJECT_REF.test(v)) refs.add(v);
    if (refs.size >= MAX_PICK) break;
  }
  return refs;
}

export interface WatchDeps {
  // Inside paidTenant (lib/billing.ts): the role, and the connection's token (null if the connection is not
  // in this tenant). Never fetches a token for a member. Throws OAuthError if a refresh fails.
  prepare: (connection: ConnectionId) => Promise<{ role: Role; token: string | null }>;
  list: (token: string) => Promise<SupabaseProject[]>;
  // Inside a second paidTenant: re-checks the role, then inserts. The new projects' IDs; null if no longer allowed.
  insert: (connection: ConnectionId, projects: { ref: string; name: string }[]) => Promise<ProjectId[] | null>;
}

export async function handleWatch(tenant: TenantId, connection: ConnectionId, values: unknown[], deps: WatchDeps): Promise<string> {
  const wanted = submittedRefs(values);
  if (wanted.size === 0) return picksPath(tenant, "none");
  let prepared: { role: Role; token: string | null };
  try {
    prepared = await deps.prepare(connection);
  } catch (err) {
    // A failed token refresh: the grant was revoked or expired. Nothing was written.
    if (err instanceof OAuthError) return picksPath(tenant, "reconnect");
    throw err;
  }
  const { role, token } = prepared;
  if (role === "member") return picksPath(tenant, "role");
  if (token === null) return picksPath(tenant, "connection");

  let available: SupabaseProject[];
  try {
    available = await deps.list(token);
  } catch (err) {
    if (err instanceof ManagementApiError && err.needsReconnect) return picksPath(tenant, "reconnect");
    return picksPath(tenant, "supabase");
  }
  const chosen = available.filter((p) => wanted.has(p.ref) && isPickable(p)).map((p) => ({ ref: p.ref, name: p.name }));
  if (chosen.length === 0) return picksPath(tenant, "none");

  const added = await deps.insert(connection, chosen);
  if (added === null) return picksPath(tenant, "role");
  // The setup check of the first one shows that monitoring works (decision 056).
  return added[0] ? `${projectPath(tenant, added[0], "setup")}?added=${added.length}` : picksPath(tenant, "added", 0);
}

// Remove needs the exact project name typed back (surrounding spaces ignored). Allowed for the
// project's Owner and for workspace owners and admins (decision 036). `project` carries the
// user's project role; a project hidden from the user (no role) is null.
export function removalOutcome(
  role: Role,
  project: { name: string; role: ProjectRole | null } | null,
  typed: string,
): "removed" | "role" | "missing" | "mismatch" {
  if (!project) return role === "member" ? "role" : "missing";
  if (!canRemoveProject(project.role, role)) return "role";
  if (typed.trim() !== project.name) return "mismatch";
  return "removed";
}

// "Keep project" (decision 042): the same people who may remove the project, and only while its
// removal is scheduled.
export function keepOutcome(
  role: Role,
  project: { role: ProjectRole | null; removal: unknown } | null,
): "kept" | "role" | "missing" {
  if (!project) return role === "member" ? "role" : "missing";
  if (!canRemoveProject(project.role, role)) return "role";
  return project.removal ? "kept" : "missing";
}
