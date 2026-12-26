import { detectorLabel, type AlertLevel } from "@supahound/core/alerts/email";
import {
  ALL_CHECKS, monitoringStatus, type BlindReason, type MonitoringCause, type MonitoringFacts, type MonitoringState, type MonitoringStatus,
} from "@supahound/core/status/monitoring";
import { ALERT_LEVEL_LABEL } from "./alerts";
import { utc } from "./nav";

// How every page words a project's monitoring status (issue #212). The state and its cause come
// from core; this file only turns them into text. It says what Supahound can see, never that the
// app is safe.

export type StatusTone = "ok" | "warn" | "bad" | "idle";

// Where the reader goes to fix it: workspace settings (Supabase connections), Plan & billing, or
// the project's notification settings.
export type StatusAction = "connections" | "plan" | "notifications";

export interface StatusView {
  state: MonitoringState;
  label: string;
  tone: StatusTone;
  // Why, and what the reader can do about it. One or two sentences.
  text: string;
  action: StatusAction | null;
}

const LABEL: Record<MonitoringState, { label: string; tone: StatusTone }> = {
  monitoring: { label: "Monitoring", tone: "ok" },
  partial: { label: "Partly monitoring", tone: "warn" },
  no_traffic: { label: "No traffic seen", tone: "warn" },
  not_monitoring: { label: "Not monitoring", tone: "bad" },
  starting: { label: "Starting", tone: "idle" },
  stopped: { label: "Stopped", tone: "idle" },
};

const NOTHING_TO_DO = "There is nothing for you to do.";

const CAUSE: Record<Exclude<MonitoringCause, "checks_blind">, { text: string; action: StatusAction | null }> = {
  removed: { text: "This project was removed, so Supahound no longer reads its logs.", action: "plan" },
  disconnected: { text: "Supabase was disconnected, so Supahound cannot read this project's logs. An owner or admin can reconnect it.", action: "connections" },
  billing: { text: "This workspace has no active plan, so Supahound does not read this project's logs.", action: "plan" },
  access_revoked: { text: "Supahound's access was revoked in Supabase. An owner or admin needs to reconnect Supabase.", action: "connections" },
  access_refused: {
    text: "Supabase refused Supahound's access to this project. Check that the project still exists in Supabase. If it does, an owner or admin can disconnect Supabase and connect it again.",
    action: "connections",
  },
  rate_limited: { text: `Supabase is limiting how often Supahound may read these logs. Supahound keeps retrying. ${NOTHING_TO_DO}`, action: null },
  query_failed: { text: "Supabase could not return this project's logs. If the project is paused in Supabase, restore it there. Otherwise Supahound keeps retrying.", action: null },
  network_error: { text: `Supahound could not reach Supabase. It keeps retrying. ${NOTHING_TO_DO}`, action: null },
  too_much_traffic: { text: `This project sends more traffic than Supahound can read in one check, so it checks the busiest requests only. ${NOTHING_TO_DO}`, action: null },
  internal: { text: `The last check failed on Supahound's side. It keeps retrying. ${NOTHING_TO_DO}`, action: null },
  delayed: { text: "No check has finished lately. If you just reconnected Supabase, the first one takes a few minutes. Otherwise the delay is on Supahound's side and there is nothing for you to do.", action: null },
  traffic_stopped: {
    text: "Supahound saw no requests to this project for about an hour, after earlier traffic. If your app should be busy, its logs may have stopped reaching Supahound, and nothing can be detected until they return.",
    action: null,
  },
  no_traffic_yet: { text: "Supahound is reading this project's logs, but they hold no requests yet. Checks begin with the first request.", action: null },
};

const BLIND_TEXT: Record<BlindReason, string> = {
  ownership_not_loaded: "Supahound could not read this project's RLS policies. It retries every hour.",
  caller_not_in_logs: "The logs do not say who made the requests.",
  not_all_read: "There was more traffic than Supahound can read in one check, so it checked part of it.",
  posture_not_loaded: "Supahound has not read this project's database structure yet. It retries every hour.",
  posture_stale: "Supahound has not been able to read this project's database structure for two days.",
};

export function blindLines(s: Pick<MonitoringStatus, "blind">): string[] {
  const byReason = new Map<BlindReason, string[]>();
  for (const b of s.blind) byReason.set(b.reason, [...(byReason.get(b.reason) ?? []), detectorLabel(b.detector)]);
  return [...byReason].map(([reason, checks]) => `${checks.join(", ")}: unable to assess. ${BLIND_TEXT[reason]}`);
}

const working = (s: MonitoringStatus) => ALL_CHECKS.length - s.blind.length;
const checksText = (s: MonitoringStatus) => `${working(s)} of ${ALL_CHECKS.length} attack checks working`;

// Supabase logs older than the poller's largest window are not read again (nextWindow).
const CATCH_UP = "When checks resume, Supahound goes back over the time it missed, up to 24 hours.";

export function statusView(s: MonitoringStatus): StatusView {
  const base = { state: s.state, ...LABEL[s.state] };
  if (s.state === "monitoring") return { ...base, text: "Supahound is reading this project's logs and every attack check is working.", action: null };
  if (s.state === "starting") return { ...base, text: "The first check takes a few minutes.", action: null };
  if (s.cause === "checks_blind" || s.cause === null) {
    return { ...base, text: `Supahound is reading this project's logs, with ${checksText(s)}.`, action: null };
  }
  const c = CAUSE[s.cause];
  // Requests past the limit are recorded as a gap and never read again (decision 051).
  const catchesUp = s.state === "not_monitoring" && s.checkedThrough !== null && s.cause !== "too_much_traffic";
  return { ...base, text: catchesUp ? `${c.text} ${CATCH_UP}` : c.text, action: c.action };
}

export function checkedThroughText(s: Pick<MonitoringStatus, "checkedThrough">): string {
  return s.checkedThrough ? `Logs checked through ${utc(s.checkedThrough)}` : "No logs checked yet";
}

// The cause in a few words, where the reader can act on it.
const SHORT_CAUSE: Partial<Record<MonitoringCause, string>> = {
  removed: "project removed", disconnected: "Supabase disconnected", billing: "no active plan",
  access_revoked: "Supabase access revoked", access_refused: "Supabase refused access",
};

// One line for a list of projects.
export function statusLine(s: MonitoringStatus): string {
  const since = s.state === "not_monitoring" && s.checkedThrough ? ` since ${utc(s.checkedThrough)}` : "";
  const why = s.state === "partial" ? checksText(s) : s.cause && SHORT_CAUSE[s.cause];
  return `${LABEL[s.state].label}${since}${why ? `, ${why}` : ""}`;
}

export interface AlertFacts {
  level: AlertLevel;
  recipients: number;
  // An incident that should have emailed is still waiting.
  delayed: boolean;
}

// An alert goes out in the poll that opens the incident, so one still waiting after this long failed.
export const ALERT_DELAY_MS = 10 * 60_000;

export interface ChainLink {
  name: "Supabase connection" | "Logs" | "Attack checks" | "Alert emails";
  tone: StatusTone;
  value: string;
  action: StatusAction | null;
}

// The four links a detection passes through, in order. A broken link explains the ones after it.
export function statusChain(s: MonitoringStatus, alerts: AlertFacts): ChainLink[] {
  const connection: Pick<ChainLink, "tone" | "value" | "action"> =
    s.cause === "access_revoked" ? { tone: "bad", value: "Access revoked", action: "connections" }
      : s.cause === "access_refused" ? { tone: "bad", value: "Access refused", action: "connections" }
        : s.cause === "disconnected" ? { tone: "idle", value: "Disconnected", action: "connections" }
          : { tone: "ok", value: "Connected", action: null };
  const reading = s.state === "monitoring" || s.state === "partial" || s.state === "no_traffic";
  const logs: Pick<ChainLink, "tone" | "value"> = {
    tone: s.state === "not_monitoring" ? "bad" : s.state === "no_traffic" ? "warn" : reading ? "ok" : "idle",
    value: s.state === "no_traffic" ? "No requests in the last hour" : reading ? "Being read" : s.state === "starting" ? "First check pending" : "Not being read",
  };
  const checks: Pick<ChainLink, "tone" | "value"> = reading
    ? { tone: s.blind.length > 0 ? "warn" : "ok", value: `${working(s)} of ${ALL_CHECKS.length} working` }
    : { tone: "idle", value: s.state === "starting" ? "Waiting for the first logs" : "Waiting for logs" };
  const email: Pick<ChainLink, "tone" | "value"> =
    alerts.level === "off" ? { tone: "warn", value: "Off. Incidents show only here" }
      : alerts.recipients === 0 ? { tone: "warn", value: "Nobody has an email address on file yet" }
        : alerts.delayed ? { tone: "bad", value: "An alert email is delayed. Supahound keeps retrying" }
          : { tone: "ok", value: `${ALERT_LEVEL_LABEL[alerts.level]}, to ${alerts.recipients} ${alerts.recipients === 1 ? "person" : "people"}` };
  return [
    { name: "Supabase connection", ...connection },
    { name: "Logs", ...logs, action: null },
    { name: "Attack checks", ...checks, action: null },
    { name: "Alert emails", ...email, action: "notifications" },
  ];
}

export const projectStatus = (p: { monitoring: MonitoringFacts }, now: Date, billingOn: boolean): MonitoringStatus =>
  monitoringStatus(p.monitoring, now, billingOn);
