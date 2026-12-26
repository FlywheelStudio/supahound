import { hourKey, LEARNING_DAYS, type ReadHistory, type Reader } from "../detectors/readVolume.js";
import type { ProjectId } from "../tenancy/scope.js";
import type { TenantTx } from "./tenant.js";

// Detector 14's memory (decision 064): rows read per caller and hour. Callers are fingerprints.

export const READ_HISTORY_DAYS = 28;
// The normal level is a caller's busiest hour on its Nth busiest day. One or two days of theft never
// become normal; a job that runs on three days does.
const TYPICAL_RANK = 3;

const DAY_START = "date_trunc('day', $3::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";

export async function loadReadHistory(tx: TenantTx, id: ProjectId, readers: Reader[], now: Date): Promise<ReadHistory> {
  const [project] = await tx.query<{ learned: boolean | null }>(
    `SELECT read_volume_since <= $3::timestamptz - make_interval(days => $4) AS learned
     FROM supahound.projects WHERE tenant_id = $1 AND id = $2`,
    [tx.tenantId, id, now, LEARNING_DAYS],
  );
  const hours = await tx.query<{ caller: string; hour: Date; rows_read: string }>(
    `SELECT caller, hour, rows_read FROM supahound.read_volume_hours
     WHERE tenant_id = $1 AND project_id = $2 AND caller = ANY($3::text[]) AND hour = ANY($4::timestamptz[])`,
    [tx.tenantId, id, readers.map((r) => r.key), [...new Set(readers.flatMap((r) => [...r.hours.keys()]))].map((h) => new Date(h))],
  );
  // Whole days before today only, so today's reads never excuse themselves.
  const typical = await tx.query<{ who: string; rows_read: string }>(
    `WITH days AS (
       SELECT CASE WHEN kind = 'signed_in' THEN 'signed_in' ELSE caller END AS who,
              date_trunc('day', hour AT TIME ZONE 'UTC') AS day, max(rows_read) AS rows_read
       FROM supahound.read_volume_hours
       WHERE tenant_id = $1 AND project_id = $2
         AND hour < ${DAY_START} AND hour >= ${DAY_START} - make_interval(days => ${READ_HISTORY_DAYS})
         AND (kind = 'signed_in' OR caller = ANY($4::text[]))
       GROUP BY 1, 2
     ), ranked AS (
       SELECT who, rows_read, row_number() OVER (PARTITION BY who ORDER BY rows_read DESC) AS rank FROM days
     )
     SELECT who, rows_read FROM ranked WHERE rank = ${TYPICAL_RANK}`,
    [tx.tenantId, id, now, readers.map((r) => r.key)],
  );
  return {
    learned: project?.learned === true,
    hours: new Map(hours.map((r) => [hourKey(r.caller, r.hour.getTime()), Number(r.rows_read)])),
    typical: new Map(typical.map((r) => [r.who, Number(r.rows_read)])),
  };
}

// Adds one poll's rows, in the poll's own save transaction: a poll that fails and runs again never
// counts twice. Every poll, readers or not, drops hours past the window; the first one also starts the
// project's learning period.
export async function saveReadVolume(tx: TenantTx, id: ProjectId, readers: Reader[], now: Date): Promise<void> {
  await tx.query(
    `WITH expired AS (
       DELETE FROM supahound.read_volume_hours
       WHERE tenant_id = $1 AND project_id = $2 AND hour < $3::timestamptz - make_interval(days => ${READ_HISTORY_DAYS + 1})
     )
     UPDATE supahound.projects SET read_volume_since = $3 WHERE tenant_id = $1 AND id = $2 AND read_volume_since IS NULL`,
    [tx.tenantId, id, now],
  );
  if (readers.length === 0) return;
  const rows = readers.flatMap((r) => [...r.hours].map(([hour, n]) => ({ kind: r.kind, caller: r.key, hour: new Date(hour), n })));
  await tx.query(
    `INSERT INTO supahound.read_volume_hours AS v (tenant_id, project_id, kind, caller, hour, rows_read)
     SELECT $1, $2, * FROM unnest($3::text[], $4::text[], $5::timestamptz[], $6::bigint[])
     ON CONFLICT (tenant_id, project_id, caller, hour) DO UPDATE SET rows_read = v.rows_read + excluded.rows_read`,
    [tx.tenantId, id, rows.map((r) => r.kind), rows.map((r) => r.caller), rows.map((r) => r.hour), rows.map((r) => r.n)],
  );
}
