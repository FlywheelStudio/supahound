import { effectiveRole, rowsReturned, type EdgeEvent } from "../logs/event.js";
import { classifyNetwork, type NetworkType } from "../network/classify.js";
import { rpcFunctionFromPath, tableFromPath } from "../postgrest/query.js";
import { fingerprint, userActor, type Finding, type Severity } from "./finding.js";
import { serviceRoleActor } from "./serviceRole.js";

// Detector 14: one caller reads far more rows in an hour than the project normally serves. It asks
// how much, not who: a valid key or account on a familiar network can still copy a database.
//
// Rows come from the Content-Range of the REST responses the rollup already holds, so it costs no
// logs query. Callers are service-key networks and signed-in users; anon bulk reads are detector 11.
// The hour's total is kept in Postgres (db/readVolume.ts), so a copy spread over many polls adds up.

export type ReaderKind = "service_role" | "signed_in";

const HOUR_MS = 3_600_000;

// Rows an hour. `learned` applies once the project has LEARNING_DAYS of history, together with
// TYPICAL_FACTOR times its normal level. Until then nothing is known about it, so only `first` does.
export const HOURLY_ROW_LIMITS: Record<ReaderKind, { first: number; learned: number }> = {
  service_role: { first: 1_000_000, learned: 100_000 },
  signed_in: { first: 250_000, learned: 50_000 },
};
export const LEARNING_DAYS = 3;
export const TYPICAL_FACTOR = 3;
// This many times the limit raises the severity one step.
export const MASS_FACTOR = 10;
// A caller that read fewer rows than this in one poll is neither stored nor checked, so a normal
// app's users leave no rows behind.
export const MIN_POLL_ROWS = 1_000;

export const READ_VOLUME_SIGNALS = ["large_read", "unusual_read", "mass_read"] as const;
export type ReadVolumeSignal = (typeof READ_VOLUME_SIGNALS)[number];

const BASE_SEVERITY: Record<ReaderKind, Severity> = { service_role: "high", signed_in: "medium" };
const RAISED: Record<ReaderKind, Severity> = { service_role: "critical", signed_in: "high" };

export interface Reader {
  kind: ReaderKind;
  actor: string;
  // What the history stores instead of the actor, which can hold a user ID.
  key: string;
  // Rows read in this poll, per hour (epoch milliseconds of the hour's start).
  hours: Map<number, number>;
  hits: number;
  firstSeen: string;
  lastSeen: string;
  asn: number | null;
  networkType: NetworkType;
}

export interface ReadHistory {
  // The project has been counted for LEARNING_DAYS.
  learned: boolean;
  // Rows already counted this hour, before this poll: `${key}|${hour}`.
  hours: ReadonlyMap<string, number>;
  // The normal busiest hour: per key for a service-key network, one figure for all signed-in users.
  typical: ReadonlyMap<string, number>;
}

export const EMPTY_HISTORY: ReadHistory = { learned: false, hours: new Map(), typical: new Map() };

export const hourKey = (key: string, hour: number): string => `${key}|${hour}`;
// The `typical` key: users come and go, so they share one level.
export const typicalKey = (r: Pick<Reader, "kind" | "key">): string => (r.kind === "signed_in" ? "signed_in" : r.key);

// Rows the response carried. HEAD carries none whatever its range says, and a write is not a read;
// a function call returns rows whatever its method.
function rowsRead(event: EdgeEvent): number {
  if (event.status !== null && event.status >= 400) return 0;
  const isRead = rpcFunctionFromPath(event.path) !== null
    ? event.method !== "HEAD"
    : event.method === "GET" && tableFromPath(event.path) !== null;
  return isRead ? (rowsReturned(event.contentRange) ?? 0) * event.hits : 0;
}

// Splits a template's rows evenly over the hours it spans, so a poll that catches up after an outage
// does not pile a day of normal reads into one hour.
function spread(event: EdgeEvent, rows: number): [hour: number, rows: number][] {
  const last = Date.parse(event.lastSeen);
  const first = Math.min(Date.parse(event.firstSeen), last);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return [];
  const from = Math.floor(first / HOUR_MS);
  const n = Math.min(Math.floor(last / HOUR_MS) - from + 1, event.hits);
  return Array.from({ length: n }, (_, i) => [(from + i) * HOUR_MS, Math.round(rows / n)]);
}

// The poll's readers worth counting.
export function readersOf(events: EdgeEvent[]): Reader[] {
  const readers = new Map<string, Reader>();
  for (const event of events) {
    const role = effectiveRole(event);
    let kind: ReaderKind;
    let actor: string;
    if (role === "service_role") {
      kind = "service_role";
      actor = serviceRoleActor(event.asn, event.asOrganization);
    } else if (event.jwtSubject !== null && role !== "anon") {
      kind = "signed_in";
      actor = userActor(event.jwtSubject);
    } else continue;
    const rows = rowsRead(event);
    if (rows <= 0) continue;

    let r = readers.get(actor);
    if (!r) {
      r = {
        kind, actor, key: fingerprint(actor), hours: new Map(), hits: 0, firstSeen: event.firstSeen, lastSeen: event.lastSeen,
        asn: event.asn, networkType: classifyNetwork(event.asn, event.asOrganization),
      };
      readers.set(actor, r);
    }
    r.hits += event.hits;
    if (event.firstSeen < r.firstSeen) r.firstSeen = event.firstSeen;
    if (event.lastSeen > r.lastSeen) r.lastSeen = event.lastSeen;
    for (const [hour, n] of spread(event, rows)) r.hours.set(hour, (r.hours.get(hour) ?? 0) + n);
  }
  return [...readers.values()].filter((r) => [...r.hours.values()].reduce((a, b) => a + b, 0) >= MIN_POLL_ROWS);
}

// One finding per reader whose busiest hour, this poll included, passes its limit.
export function detectReadVolume(readers: Reader[], history: ReadHistory): Finding[] {
  const findings: Finding[] = [];
  for (const r of readers) {
    const total = Math.max(...[...r.hours].map(([hour, rows]) => rows + (history.hours.get(hourKey(r.key, hour)) ?? 0)));
    const typical = history.learned ? (history.typical.get(typicalKey(r)) ?? 0) : null;
    const limits = HOURLY_ROW_LIMITS[r.kind];
    const limit = typical === null ? limits.first : Math.max(limits.learned, typical * TYPICAL_FACTOR);
    if (total < limit) continue;
    const mass = total >= limit * MASS_FACTOR;
    const signals: ReadVolumeSignal[] = [typical === null ? "large_read" : "unusual_read"];
    if (mass) signals.push("mass_read");
    findings.push({
      detector: "read_volume",
      severity: mass ? RAISED[r.kind] : BASE_SEVERITY[r.kind],
      actor: r.actor,
      signals,
      firstSeen: r.firstSeen,
      lastSeen: r.lastSeen,
      hits: r.hits,
      evidence: {
        reader: r.kind,
        rowsInHour: total,
        hourlyLimit: limit,
        // Null while the project is still being learned.
        typicalHour: typical,
        asn: r.asn,
        networkType: r.networkType,
      },
    });
  }
  return findings;
}
