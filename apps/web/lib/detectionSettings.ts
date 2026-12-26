import type { ProjectRole } from "@supahound/core/db/people";
import { isRpcBurstHits, RPC_BURST_MAX, RPC_BURST_MIN } from "@supahound/core/detectors/rpcExposure";
import { acceptedAsPublic } from "@supahound/core/posture/findings";
import type { PostureFinding } from "@supahound/core/posture/types";
import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { projectPath, workspacePath } from "./nav";
import { can } from "./people";

// Per-project detection settings (issue #160, decision 045) as pure functions, so every branch is
// testable. The server actions check the role in the same transaction as the write; RLS refuses
// the same writes again (migration 20261122150000_project_detection_settings.sql).

// --- Intentionally public tables (Posture page). Marking them: lib/normal.ts --------------------------

export const ACCEPTED_LABEL = "Accepted (intentionally public)";
export const WRITES_OPEN_TEXT =
  "This table is marked intentionally public, but this finding also lets the Data API change it, so it stays open.";

// How a finding reads on the Posture page: accepted by the mark; on a marked table but about
// writes (still open, with a note); or plainly open.
export function publicStatus(f: PostureFinding, publicTables: ReadonlySet<string>): "accepted" | "writes_open" | "open" {
  if (acceptedAsPublic(f, publicTables)) return "accepted";
  const onMarkedTable = f.schema === "public" && f.objectType === "table" && f.object !== null && publicTables.has(f.object);
  return onMarkedTable && (f.check === "rls_disabled" || f.check === "permissive_policy") ? "writes_open" : "open";
}

// --- RPC burst threshold (Notifications page, next to the email alert threshold) --------------------

// Owners, admins and editors change it, as they change the email alert threshold (decision 030).
export const canSetBurst = (role: ProjectRole | null): boolean => can(role, "edit_settings");

export const BURST_RANGE_TEXT = `${RPC_BURST_MIN.toLocaleString("en-US")} to ${RPC_BURST_MAX.toLocaleString("en-US")}`;

// A whole number typed into the form: digits only (a thousands separator is allowed), in range.
export function parseBurstHits(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const digits = value.trim().replace(/,/g, "");
  if (!/^\d{1,6}$/.test(digits)) return null;
  const n = Number(digits);
  return isRpcBurstHits(n) ? n : null;
}

export type BurstNotice = "saved" | "role" | "range" | "missing";

export function burstPath(tenant: TenantId, project: ProjectId, notice: BurstNotice, hits?: number): string {
  if (notice === "missing") return `${workspacePath(tenant, "projects")}?error=burst_missing`;
  return `${projectPath(tenant, project, "notifications")}?${notice === "saved" ? `burst=${hits}` : `error=burst_${notice}`}#rpc-burst`;
}

export interface BurstDeps {
  // Inside the project transaction: whether the role may change it and, only then, whether the
  // project row was updated. Must not write when not allowed.
  apply: (hits: number) => Promise<{ allowed: boolean; updated: boolean }>;
}

export async function handleBurstSetting(tenant: TenantId, project: ProjectId, value: unknown, deps: BurstDeps): Promise<string> {
  const hits = parseBurstHits(value);
  if (hits === null) return burstPath(tenant, project, "range");
  const { allowed, updated } = await deps.apply(hits);
  if (!allowed) return burstPath(tenant, project, "role");
  if (!updated) return burstPath(tenant, project, "missing");
  return burstPath(tenant, project, "saved", hits);
}

// The saved notice reads the number back from the URL; only a value in range is shown.
export function savedBurstFrom(query: Record<string, string | undefined>): number | null {
  return parseBurstHits(query.burst);
}
