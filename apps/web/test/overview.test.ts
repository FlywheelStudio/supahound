import type { MonitoringState, MonitoringStatus } from "@supahound/core/status/monitoring";
import { describe, expect, it } from "vitest";
import { monitoredSummary, projectGroups, type OverviewProject } from "../lib/overview";

const status = (state: MonitoringState): MonitoringStatus => ({ state, cause: null, checkedThrough: null, blind: [] });
const p = (name: string, state: MonitoringState = "monitoring", over: Partial<OverviewProject> = {}): OverviewProject =>
  ({ name, status: status(state), openIncidents: 0, worst: null, warns: false, ...over });
const names = (list: OverviewProject[]) => projectGroups(list).map((g) => [g.title, g.projects.map((x) => x.name)]);

describe("projectGroups", () => {
  it("puts unmonitored projects first, then those that need a look, then the rest", () => {
    expect(names([
      p("Quiet"), p("New", "starting"), p("Posture", "monitoring", { warns: true }), p("Partly", "partial"), p("Silent", "no_traffic"),
      p("Attacked", "monitoring", { openIncidents: 1, worst: "low" }), p("Stopped", "stopped"), p("Unreadable", "not_monitoring"),
    ])).toEqual([
      ["Not monitored", ["Unreadable", "Stopped"]],
      ["Needs attention", ["Attacked", "Partly", "Posture", "Silent"]],
      ["Nothing new", ["New", "Quiet"]],
    ]);
  });

  it("keeps an unmonitored project with incidents in the first group", () => {
    expect(names([p("A", "stopped", { openIncidents: 3, worst: "critical" })])).toEqual([["Not monitored", ["A"]]]);
  });

  it("sorts by the worst incident, then by how many, then by name", () => {
    expect(names([
      p("Many low", "monitoring", { openIncidents: 9, worst: "low" }), p("B", "monitoring", { openIncidents: 1, worst: "critical" }),
      p("A", "monitoring", { openIncidents: 1, worst: "critical" }), p("Two", "monitoring", { openIncidents: 2, worst: "critical" }),
    ])).toEqual([["Needs attention", ["Two", "A", "B", "Many low"]]]);
  });
});

describe("monitoredSummary", () => {
  const line = (...s: MonitoringState[]) => monitoredSummary(s.map(status));
  it("leads with the worst news", () => {
    expect(line()).toBeNull();
    expect(line("monitoring")).toEqual({ tone: "ok", text: "Your project is monitored." });
    expect(line("monitoring", "monitoring")).toEqual({ tone: "ok", text: "All 2 projects are monitored." });
    expect(line("monitoring", "not_monitoring", "partial")).toEqual({ tone: "bad", text: "1 of 3 projects is not monitored." });
    expect(line("stopped", "not_monitoring", "partial")).toEqual({ tone: "bad", text: "2 of 3 projects are not monitored." });
    expect(line("stopped", "stopped")).toEqual({ tone: "bad", text: "2 of 2 projects are not monitored." });
    expect(line("partial", "starting")).toEqual({ tone: "warn", text: "1 of 2 projects is only partly monitored or sends no traffic." });
    expect(line("starting", "monitoring")).toEqual({ tone: "idle", text: "1 of 2 projects is starting." });
  });
});
