import type { ActivityHour } from "@supahound/core/db/activity";
import { describe, expect, it } from "vitest";
import { activityView, agoText, durationText, monitoredSince, monitoredText } from "../lib/activity";

const NOW = new Date("2026-12-01T12:30:00Z");
const OLD = new Date("2026-11-01T00:00:00Z");
const at = (iso: string) => new Date(`2026-12-01T${iso}:00Z`);
const hour = (start: string, over: Partial<ActivityHour> = {}): ActivityHour => ({ start: at(start), checkedSeconds: 3600, requests: 0, spread: false, ...over });
const states = (hours: ActivityHour[], since = OLD) => activityView(hours, since, NOW).bars.map((b) => b.state);

describe("activityView", () => {
  it("never shows an unchecked hour as an hour with no requests", () => {
    const v = activityView([hour("09:00"), hour("10:00", { checkedSeconds: 0, requests: null }), hour("11:00", { checkedSeconds: 1800, requests: 40 })], OLD, NOW);
    expect(v.bars.map((b) => [b.state, b.value])).toEqual([
      ["checked", "0 requests"], ["unchecked", "not checked"], ["partly", "40 requests, 30 minutes not checked"],
    ]);
    expect(v).toMatchObject({ gaps: true, summary: "40 requests seen. 1.5 hours of logs not checked." });
  });

  it("does not call the last 15 minutes missing: they are still on their way", () => {
    expect(states([hour("12:00", { checkedSeconds: 15 * 60 })])).toEqual(["checked"]);
    expect(states([hour("12:00", { checkedSeconds: 13 * 60 })])).toEqual(["partly"]);
  });

  it("does not count the time before the project was added", () => {
    const none = { checkedSeconds: 0, requests: null };
    expect(states([hour("09:00", none), hour("10:00", { checkedSeconds: 1800 }), hour("11:00")], at("10:30"))).toEqual(["before", "checked", "checked"]);
    expect(activityView([hour("11:00", none), hour("12:00", none)], at("12:25"), NOW)).toMatchObject({ gaps: false, summary: "No logs checked yet." });
  });

  it("scales bars to the busiest hour", () => {
    expect(activityView([hour("09:00", { requests: 50 }), hour("10:00", { requests: 200 })], OLD, NOW).bars.map((b) => b.height)).toEqual([25, 100]);
  });

  it("says about when a catch-up was spread over hours, and says when nothing was counted", () => {
    expect(activityView([hour("09:00", { requests: 1200, spread: true })], OLD, NOW).bars[0]!.value).toBe("about 1,200 requests");
    const uncounted = activityView([hour("09:00", { requests: null })], OLD, NOW);
    expect(uncounted.bars[0]!.value).toBe("checked, requests not counted");
    expect(uncounted.summary).toBe("No requests counted yet. No gaps in the logs checked.");
  });
});

describe("times", () => {
  it.each([[60, "1 minute"], [1800, "30 minutes"], [3600, "1 hour"], [19_800, "5.5 hours"]])("%d s is %s", (s, text) => expect(durationText(s)).toBe(text));
  it.each([["12:29", "1 min ago"], ["09:00", "3 h ago"]])("%s is %s", (t, text) => expect(agoText(at(t), NOW)).toBe(text));
  it("never puts activity in the future", () => expect(agoText(new Date(NOW.getTime() + 5000), NOW)).toBe("just now"));
  it("counts days", () => expect(agoText(new Date("2026-11-29T12:00:00Z"), NOW)).toBe("2 days ago"));
});

describe("time monitored", () => {
  const now = new Date("2026-12-31T12:00:00Z");
  const DAY = 86_400;
  const ago = (days: number) => new Date(now.getTime() - days * DAY * 1000);
  // The newest 15 minutes are normally still on their way.
  const due = 30 * DAY - 900;

  it("starts 30 days ago, or when the project was added", () => {
    expect(monitoredSince(ago(90), 30, now)).toEqual(ago(30));
    expect(monitoredSince(ago(3), 30, now)).toEqual(ago(3));
  });

  it("says 100% only when nothing is missing", () => {
    expect(monitoredText(30 * DAY - 120, ago(30), now)).toEqual({ value: "100%", detail: "No gaps in the logs checked" });
    expect(monitoredText(due - 120, ago(30), now)).toEqual({ value: "99.9%", detail: "2 minutes of logs not checked" });
    expect(monitoredText(due - 3 * DAY, ago(30), now)).toEqual({ value: "89.9%", detail: "72 hours of logs not checked" });
    expect(monitoredText(0, ago(30), now).value).toBe("0%");
  });

  it("gives a new project time to start", () => {
    expect(monitoredText(0, new Date(now.getTime() - 5 * 60_000), now).value).toBe("Starting");
  });
});
