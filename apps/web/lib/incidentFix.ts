import { dashboardOnly, detectorLabel, meetsThreshold, type AlertLevel } from "@supahound/core/alerts/email";
import type { FixLinkState, MarkFixedOutcome } from "@supahound/core/db/incidentFixes";
import type { ProjectRole } from "@supahound/core/db/people";
import type { IncidentFix } from "@supahound/core/db/repo";
import type { Severity } from "@supahound/core/detectors/finding";
import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { parseIncidentId } from "./incidents";
import { incidentPath, projectPath, utc } from "./nav";
import { can } from "./people";

// "I fixed this" (issue #211, decision 052) as pure functions, so every branch is testable. The server
// actions check the role in the same transaction as the write; RLS refuses the same writes again
// (migration 20261226010000_incident_fixes.sql).

export const canMarkFixed = (role: ProjectRole | null): boolean => can(role, "mark_fixed");

export type FixNotice = MarkFixedOutcome | "undone" | "not_fixed" | "role";

interface Notice {
  tone: "ok" | "error";
  text: string;
}

const NOTICES: Record<Exclude<FixNotice, "fixed" | "missing">, Notice> = {
  already: { tone: "ok", text: "This incident was already marked fixed." },
  undone: { tone: "ok", text: "Undone. This incident is no longer marked fixed." },
  not_fixed: { tone: "error", text: "There is no mark to undo. Someone may have undone it, or the problem came back." },
  role: { tone: "error", text: "Only the project's owners, admins and editors can mark an incident fixed." },
};

// Promise an email only when one would go out: the severity meets the project's setting and the
// incident is not a kind that only shows on the dashboard.
export function fixedNotice(incident: { severity: Severity; signals: readonly string[] }, level: AlertLevel): Notice {
  const emails = meetsThreshold(incident.severity, level) && !dashboardOnly(incident);
  return {
    tone: "ok",
    text: emails
      ? "Marked fixed. We'll email you if it comes back."
      : "Marked fixed. If it comes back, a new incident shows here. This project's settings send no email for it.",
  };
}

export function fixNoticeFrom(
  query: Record<string, string | undefined>, incident: { severity: Severity; signals: readonly string[] }, level: AlertLevel,
): Notice | null {
  const n = query.fix;
  if (n === "fixed") return fixedNotice(incident, level);
  return n && Object.hasOwn(NOTICES, n) ? NOTICES[n as keyof typeof NOTICES] : null;
}

// "Marked fixed by ann@example.com on 2026-12-26 10:00 UTC." An email link proves whose link was used,
// not who pressed the button, so the line says so.
export function fixedLine(fix: Pick<IncidentFix, "markedAt" | "by" | "source">): string {
  const who = fix.by ?? "someone no longer in this workspace";
  const how = fix.source === "email_link" ? `from the email link sent to ${who}` : `by ${who}`;
  return `Marked fixed ${how} on ${utc(fix.markedAt)}.`;
}

export interface FixDeps<T> {
  // Inside the project transaction: null when the role may not, else the outcome.
  apply: (incident: string) => Promise<T | null>;
}

const back = (tenant: TenantId, project: ProjectId, incident: string, notice: FixNotice) =>
  `${incidentPath(tenant, project, incident)}?fix=${notice}`;

export async function handleMarkFixed(tenant: TenantId, project: ProjectId, raw: unknown, deps: FixDeps<MarkFixedOutcome>): Promise<string> {
  const incident = typeof raw === "string" ? parseIncidentId(raw) : null;
  if (!incident) return projectPath(tenant, project, "incidents");
  const outcome = await deps.apply(incident);
  if (outcome === "missing") return projectPath(tenant, project, "incidents");
  return back(tenant, project, incident, outcome ?? "role");
}

export async function handleUndoFixed(tenant: TenantId, project: ProjectId, raw: unknown, deps: FixDeps<boolean>): Promise<string> {
  const incident = typeof raw === "string" ? parseIncidentId(raw) : null;
  if (!incident) return projectPath(tenant, project, "incidents");
  const undone = await deps.apply(incident);
  return back(tenant, project, incident, undone === null ? "role" : undone ? "undone" : "not_fixed");
}

// --- The page behind the email link -----------------------------------------------------------------

export const fixedPagePath = (token: string): string => `/fixed?token=${encodeURIComponent(token)}`;

export const incidentTitle = (detectors: readonly string[]): string => detectors.map(detectorLabel).join(" and ") || "Unusual activity";

// Every state but "open" and "done" gives no project name: the link no longer works.
export const LINK_ERRORS: Record<Exclude<FixLinkState, "open" | "done">, string> = {
  used: "This link was already used. Sign in to mark the incident fixed again.",
  expired: "This link has expired. Sign in to mark the incident fixed.",
  role: "This link no longer works. Sign in to see what you can do on this project.",
  invalid: "This link is not valid. Copy the whole link from the email, or sign in.",
};
