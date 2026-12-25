import type { ActivityHour } from "@supahound/core/db/activity";
import { STALE_AFTER_MS } from "@supahound/core/status/monitoring";

// The dashboard's 24-hour chart (issue #219) as numbers and words. An hour nobody checked must
// never look like an hour with no requests, so it has its own state.

export interface ActivityBar {
  key: string;
  // "15:00"
  hour: string;
  // Share of the busiest hour, 0 to 100.
  height: number;
  state: "checked" | "partly" | "unchecked" | "before";
  value: string;
}

export interface ActivityView {
  bars: ActivityBar[];
  summary: string;
  // Some hour was not fully checked, so the legend explains the marking.
  gaps: boolean;
}

// Windows are whole minutes, so anything shorter is rounding.
const MIN_GAP_SECONDS = 60;
const HOUR_MS = 60 * 60_000;

const count = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "request" : "requests"}`;
const hhmm = (d: Date) => d.toISOString().slice(11, 16);

export function durationText(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 6) / 10;
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

// `since`: when the project was added. Hours before it were nobody's to check.
export function activityView(hours: ActivityHour[], since: Date, now: Date): ActivityView {
  const busiest = Math.max(1, ...hours.map((h) => h.requests ?? 0));
  // The newest minutes are normally still on their way; the status panel uses the same limit.
  const due = now.getTime() - STALE_AFTER_MS;
  let missing = 0;
  let total = 0;
  let counted = false;
  const bars = hours.map((h): ActivityBar => {
    const start = h.start.getTime();
    const expected = Math.max(0, (Math.min(start + HOUR_MS, due) - Math.max(start, since.getTime())) / 1000);
    const gap = Math.max(0, expected - h.checkedSeconds);
    const has = h.checkedSeconds > 0;
    if (gap >= MIN_GAP_SECONDS) missing += gap;
    if (h.requests !== null) { total += h.requests; counted = true; }
    const state = gap >= MIN_GAP_SECONDS ? (has ? "partly" : "unchecked") : has ? "checked" : start + HOUR_MS <= since.getTime() ? "before" : "checked";
    const seen = h.requests === null ? "checked, requests not counted" : `${h.spread ? "about " : ""}${count(h.requests)}`;
    const value = state === "before" ? "before this project was added"
      : state === "unchecked" ? "not checked"
        : state === "partly" ? `${seen}, ${durationText(gap)} not checked`
          : has ? seen : "first results on their way";
    return { key: h.start.toISOString(), hour: hhmm(h.start), height: Math.round(((h.requests ?? 0) / busiest) * 100), state, value };
  });
  const gaps = missing > 0;
  const seen = counted ? `${count(total)} seen.` : "No requests counted yet.";
  if (!gaps && hours.every((h) => h.checkedSeconds === 0)) return { bars, gaps, summary: "No logs checked yet." };
  return { bars, gaps, summary: `${seen} ${gaps ? `${durationText(missing)} of logs not checked.` : "No gaps in the logs checked."}` };
}

// "6 minutes ago". For recent activity; older times read better as a date.
export function agoText(d: Date, now: Date): string {
  const s = Math.max(0, (now.getTime() - d.getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  const days = Math.floor(s / 86_400);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

// Where the time monitored starts: 30 days ago, or when the project was added.
export function monitoredSince(created: Date, days: number, now: Date): Date {
  return new Date(Math.max(created.getTime(), now.getTime() - days * 24 * HOUR_MS));
}

// "99.8%" with the time nobody checked. Rounds down, so it says 100% only when nothing is missing.
export function monitoredText(checkedSeconds: number, since: Date, now: Date): { value: string; detail: string } {
  const due = (now.getTime() - STALE_AFTER_MS - since.getTime()) / 1000;
  if (due < MIN_GAP_SECONDS) return { value: "Starting", detail: "The first check takes a few minutes" };
  const gap = Math.max(0, due - checkedSeconds);
  if (gap < MIN_GAP_SECONDS) return { value: "100%", detail: "No gaps in the logs checked" };
  return { value: `${Math.min(99.9, Math.floor(((due - gap) / due) * 1000) / 10)}%`, detail: `${durationText(gap)} of logs not checked` };
}
