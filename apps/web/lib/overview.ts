import type { Severity } from "@supahound/core/detectors/finding";
import type { MonitoringStatus } from "@supahound/core/status/monitoring";
import type { StatusTone } from "./status";

// The order of the projects on the workspace overview: what nobody watches first, then what needs a
// look, then the rest. It sorts by what Supahound saw and never calls a project safe.

export type GroupId = "unmonitored" | "attention" | "quiet";

export interface OverviewProject {
  name: string;
  status: MonitoringStatus;
  openIncidents: number;
  // The worst open incident, when it is among those the page loaded (worst first).
  worst: Severity | null;
  // The posture line or the cross-tenant line warns.
  warns: boolean;
}

export interface ProjectGroup<T> {
  id: GroupId;
  title: string;
  projects: T[];
}

const TITLE: Record<GroupId, string> = { unmonitored: "Not monitored", attention: "Needs attention", quiet: "Nothing new" };
const RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

const watched = (s: MonitoringStatus) => s.state !== "not_monitoring" && s.state !== "stopped";

export function groupOf(p: OverviewProject): GroupId {
  if (!watched(p.status)) return "unmonitored";
  const partly = p.status.state === "partial" || p.status.state === "no_traffic";
  return p.openIncidents > 0 || partly || p.warns ? "attention" : "quiet";
}

// Groups in reading order, empty ones left out.
export function projectGroups<T extends OverviewProject>(projects: readonly T[]): ProjectGroup<T>[] {
  const order = (a: T, b: T) =>
    // A failure comes before a stop that someone chose.
    Number(b.status.state === "not_monitoring") - Number(a.status.state === "not_monitoring")
    || (b.worst ? RANK[b.worst] : 0) - (a.worst ? RANK[a.worst] : 0)
    || b.openIncidents - a.openIncidents
    || a.name.localeCompare(b.name, "en");
  return (Object.keys(TITLE) as GroupId[]).flatMap((id) => {
    const members = projects.filter((p) => groupOf(p) === id).sort(order);
    return members.length > 0 ? [{ id, title: TITLE[id], projects: members }] : [];
  });
}

// One line on how many projects are watched. Null without projects.
export function monitoredSummary(statuses: readonly MonitoringStatus[]): { tone: StatusTone; text: string } | null {
  const total = statuses.length;
  if (total === 0) return null;
  const out = statuses.filter((s) => !watched(s)).length;
  const starting = statuses.filter((s) => s.state === "starting").length;
  const partly = statuses.filter((s) => s.state === "partial" || s.state === "no_traffic").length;
  // "All" only for good news: "All 2 projects are not monitored" can be read two ways.
  const of = (n: number) => (total === 1 ? "Your project" : `${n} of ${total} projects`);
  const one = (n: number) => total === 1 || n === 1;
  const are = (n: number) => (one(n) ? "is" : "are");
  if (out > 0) return { tone: "bad", text: `${of(out)} ${are(out)} not monitored.` };
  if (partly > 0) return { tone: "warn", text: `${of(partly)} ${are(partly)} only partly monitored or ${one(partly) ? "sends" : "send"} no traffic.` };
  if (starting > 0) return { tone: "idle", text: `${of(starting)} ${are(starting)} starting.` };
  return { tone: "ok", text: total === 1 ? "Your project is monitored." : `All ${total} projects are monitored.` };
}
