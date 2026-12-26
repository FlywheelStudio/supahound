import type { ProjectId } from "../tenancy/scope.js";
import type { TenantTx } from "./tenant.js";

// The state behind the "monitoring stopped" and "checking again" emails (issue #225, decision 054).
// Times compare against window_end, which carries the poller's clock, as nextWindow does.

export interface OutageFacts {
  projectName: string;
  emailsOff: boolean;
  createdAt: Date;
  // Set while a "monitoring stopped" email waits for its "checking again" email.
  outageSince: Date | null;
  notifiedAt: Date | null;
  // End of the newest window that was read; null when none ever was. A window with too many templates
  // to read them all (`rollup_partial`) counts: its busiest requests were checked and can alert.
  checkedThrough: Date | null;
  // Failed polls since then, within the last `lookbackMs`.
  failures: number;
  firstFailure: Date | null;
}

export async function outageFacts(tx: TenantTx, id: ProjectId, now: Date, lookbackMs: number): Promise<OutageFacts | null> {
  const [r] = await tx.query<{
    name: string; off: boolean; created_at: Date; outage_since: Date | null; outage_notified_at: Date | null;
    checked_through: Date | null; failures: number; first_failure: Date | null;
  }>(
    `SELECT p.name, p.email_alerts = 'off' AS off, p.created_at, p.outage_since, p.outage_notified_at,
            ok.until AS checked_through, f.failures, f.first_failure
     FROM supahound.projects p
     CROSS JOIN LATERAL (
       SELECT max(window_end) AS until FROM supahound.poll_runs
       WHERE tenant_id = p.tenant_id AND project_id = p.id AND (status = 'ok' OR error_code = 'rollup_partial')
     ) ok
     CROSS JOIN LATERAL (
       SELECT count(*)::int AS failures, min(window_end) AS first_failure FROM supahound.poll_runs
       WHERE tenant_id = p.tenant_id AND project_id = p.id AND status = 'unable_to_assess'
         AND window_end > $3 AND (ok.until IS NULL OR window_end > ok.until)
     ) f
     WHERE p.tenant_id = $1 AND p.id = $2`,
    [tx.tenantId, id, new Date(now.getTime() - lookbackMs)],
  );
  if (!r) return null;
  return {
    projectName: r.name, emailsOff: r.off, createdAt: r.created_at, outageSince: r.outage_since, notifiedAt: r.outage_notified_at,
    checkedThrough: r.checked_through, failures: r.failures, firstFailure: r.first_failure,
  };
}

// Opens the outage before its email goes out, so two polls at once cannot both send. False: another
// poll opened it first.
export async function openOutage(tx: TenantTx, id: ProjectId, since: Date, now: Date): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE supahound.projects SET outage_since = $3, outage_notified_at = $4
     WHERE tenant_id = $1 AND id = $2 AND outage_since IS NULL RETURNING id`,
    [tx.tenantId, id, since, now],
  );
  return rows.length > 0;
}

// Closes the outage, for the same reason before its email. False: it was closed already.
export async function closeOutage(tx: TenantTx, id: ProjectId): Promise<boolean> {
  const rows = await tx.query(
    "UPDATE supahound.projects SET outage_since = NULL WHERE tenant_id = $1 AND id = $2 AND outage_since IS NOT NULL RETURNING id",
    [tx.tenantId, id],
  );
  return rows.length > 0;
}

// Puts the state back when no email went out, so the next poll tries again.
export async function restoreOutage(tx: TenantTx, id: ProjectId, was: Pick<OutageFacts, "outageSince" | "notifiedAt">): Promise<void> {
  await tx.query(
    "UPDATE supahound.projects SET outage_since = $3, outage_notified_at = $4 WHERE tenant_id = $1 AND id = $2",
    [tx.tenantId, id, was.outageSince, was.notifiedAt],
  );
}

export interface Span {
  from: Date;
  to: Date;
}

// Logs after `since` that no window covered: nextWindow reads at most the newest 24 hours, and a
// project's first poll only the last few minutes.
export async function uncheckedSpans(tx: TenantTx, id: ProjectId, since: Date): Promise<Span[]> {
  const rows = await tx.query<{ window_start: Date; window_end: Date }>(
    `SELECT window_start, window_end FROM supahound.poll_runs
     WHERE tenant_id = $1 AND project_id = $2 AND status = 'ok' AND window_end > $3
     ORDER BY window_start`,
    [tx.tenantId, id, since],
  );
  const spans: Span[] = [];
  let covered = since;
  for (const r of rows) {
    if (r.window_start > covered) spans.push({ from: covered, to: r.window_start });
    if (r.window_end > covered) covered = r.window_end;
  }
  return spans;
}
