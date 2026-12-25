import type { ProjectId } from "../tenancy/scope.js";
import type { TenantTx } from "./tenant.js";

// What the project dashboard shows over time (issue #219). Aggregates of poll_runs and incidents;
// no new data is collected.

export const ACTIVITY_HOURS = 24;
const HOUR_MS = 60 * 60_000;

export interface ActivityHour {
  start: Date;
  // Seconds of the hour whose logs were read and checked.
  checkedSeconds: number;
  // Edge-log requests seen; null when no window of the hour was counted.
  requests: number | null;
  // Part of the count comes from a window longer than the hour (a catch-up after an outage), so how
  // it falls across the hours is not known. It is spread evenly.
  spread: boolean;
}

// The last 24 clock hours (UTC), oldest first; the newest is the hour in progress. Only `ok` runs
// count: windows never overlap (nextWindow), so their seconds and requests add up.
export async function hourlyActivity(tx: TenantTx, project: ProjectId, now: Date): Promise<ActivityHour[]> {
  const first = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - (ACTIVITY_HOURS - 1) * HOUR_MS);
  const rows = await tx.query<{ start: Date; checked: number; requests: number | null; spread: boolean }>(
    `SELECT h.start,
            coalesce(sum(o.seconds), 0)::float8 AS checked,
            round(sum(r.edge_requests * o.seconds / extract(epoch FROM r.window_end - r.window_start)))::float8 AS requests,
            coalesce(bool_or(r.edge_requests > 0 AND r.window_end - r.window_start > interval '1 hour'), false) AS spread
     FROM (SELECT $3::timestamptz + make_interval(hours => n) AS start FROM generate_series(0, ${ACTIVITY_HOURS - 1}) n) h
     LEFT JOIN supahound.poll_runs r
       ON r.tenant_id = $1 AND r.project_id = $2 AND r.status = 'ok'
      -- A run starts after its window ends, so this bound (which the index serves) drops nothing.
      AND r.started_at >= $3::timestamptz
      AND r.window_start < h.start + interval '1 hour' AND r.window_end > h.start
     LEFT JOIN LATERAL (
       -- least and greatest ignore NULL, so without this an hour with no run reads as fully checked.
       SELECT extract(epoch FROM least(r.window_end, h.start + interval '1 hour') - greatest(r.window_start, h.start)) AS seconds
       WHERE r.id IS NOT NULL
     ) o ON true
     GROUP BY h.start ORDER BY h.start`,
    [tx.tenantId, project, first],
  );
  return rows.map((r) => ({ start: r.start, checkedSeconds: r.checked, requests: r.requests, spread: r.spread }));
}

export interface IncidentStats {
  // Incidents opened in the last `days` days.
  opened: number;
  // When the newest of the incidents seen in those days was last active.
  lastSeenAt: Date | null;
}

export async function incidentStats(tx: TenantTx, project: ProjectId, days: number, now: Date): Promise<IncidentStats> {
  const [row] = await tx.query<{ opened: number; last_seen_at: Date | null }>(
    `SELECT (count(*) FILTER (WHERE opened_at >= $3::timestamptz - make_interval(days => $4)))::int AS opened,
            max(last_seen_at) AS last_seen_at
     FROM supahound.incidents
     WHERE tenant_id = $1 AND project_id = $2 AND last_seen_at >= $3::timestamptz - make_interval(days => $4)`,
    [tx.tenantId, project, now, days],
  );
  return { opened: row!.opened, lastSeenAt: row!.last_seen_at };
}

// Seconds of `since` to `now` whose logs were read and checked (issue #242). Windows of `ok` runs
// never overlap (nextWindow), so they add up.
export async function checkedSeconds(tx: TenantTx, project: ProjectId, since: Date, now: Date): Promise<number> {
  const [row] = await tx.query<{ seconds: number }>(
    `SELECT coalesce(sum(extract(epoch FROM least(window_end, $4::timestamptz) - greatest(window_start, $3::timestamptz))), 0)::float8 AS seconds
     FROM supahound.poll_runs
     -- A run starts after its window ends, so the started_at bound (which the index serves) drops nothing.
     WHERE tenant_id = $1 AND project_id = $2 AND status = 'ok' AND started_at >= $3 AND window_end > $3 AND window_start < $4`,
    [tx.tenantId, project, since, now],
  );
  return row!.seconds;
}

// Incident alerts in the last `days` days that reached at least one person. An alert that got worse
// and emailed again counts twice. The emails about monitoring itself (decision 054) name no incident.
export async function alertsEmailed(tx: TenantTx, project: ProjectId, days: number, now: Date): Promise<number> {
  const [row] = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM supahound.audit_log
     WHERE tenant_id = $1 AND project_id = $2 AND action = 'alert_email'
       AND created_at >= $3::timestamptz - make_interval(days => $4)
       AND detail ? 'incident_id' AND detail->>'outcome' IN ('sent', 'partial')`,
    [tx.tenantId, project, now, days],
  );
  return row!.n;
}
