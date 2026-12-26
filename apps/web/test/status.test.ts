import type { MonitoringCause, MonitoringState, MonitoringStatus } from "@supahound/core/status/monitoring";
import { describe, expect, it } from "vitest";
import { blindLines, checkedThroughText, statusChain, statusLine, statusView, type AlertFacts } from "../lib/status";

const AT = new Date("2026-12-01T11:57:00Z");
const s = (state: MonitoringState, cause: MonitoringCause | null = null, over: Partial<MonitoringStatus> = {}): MonitoringStatus =>
  ({ state, cause, checkedThrough: AT, blind: [], ...over });
const alerts: AlertFacts = { level: "low", recipients: 2, delayed: false };
const link = (status: MonitoringStatus, name: string, a = alerts) => statusChain(status, a).find((l) => l.name === name)!;

const ALL: MonitoringStatus[] = [
  s("monitoring"), s("starting", null, { checkedThrough: null }), s("partial", "checks_blind", { blind: [{ detector: "cross_tenant", reason: "ownership_not_loaded" }] }),
  ...(["removed", "disconnected", "billing"] as const).map((c) => s("stopped", c)),
  ...(["traffic_stopped", "no_traffic_yet"] as const).map((c) => s("no_traffic", c)),
  ...(["access_revoked", "access_refused", "rate_limited", "query_failed", "network_error", "too_much_traffic", "internal", "delayed"] as const).map((c) => s("not_monitoring", c)),
];

describe("statusView", () => {
  it("gives every state and cause a label and a sentence, and never calls the app safe", () => {
    for (const status of ALL) {
      const v = statusView(status);
      const words = [v.label, v.text, statusLine(status), ...statusChain(status, alerts).map((l) => l.value)].join(" ");
      expect(v.text, `${status.state}/${status.cause}`).toMatch(/\.$/);
      expect(words).not.toMatch(/\b(safe|secure|protected|undefined)\b/i);
    }
  });

  it("only Monitoring is green", () => {
    expect(ALL.filter((x) => statusView(x).tone === "ok").map((x) => x.state)).toEqual(["monitoring"]);
  });

  it("sends lost access to Supabase connections, and says what happens to the missed time", () => {
    const v = statusView(s("not_monitoring", "access_revoked"));
    expect(v).toMatchObject({ label: "Not monitoring", tone: "bad", action: "connections" });
    expect(v.text).toContain("up to 24 hours");
    expect(statusView(s("not_monitoring", "delayed", { checkedThrough: null })).text).not.toContain("24 hours");
    expect(statusView(s("not_monitoring", "too_much_traffic")).text).not.toContain("24 hours");
  });

  it("offers no action when the reader cannot fix it", () => {
    for (const c of ["rate_limited", "network_error", "too_much_traffic", "internal"] as const) {
      expect(statusView(s("not_monitoring", c))).toMatchObject({ action: null, text: expect.stringContaining("nothing for you to do") });
    }
  });
});

describe("lines", () => {
  it("shows how far the logs are checked", () => {
    expect(checkedThroughText({ checkedThrough: AT })).toBe("Logs checked through 2026-12-01 11:57 UTC");
    expect(checkedThroughText({ checkedThrough: null })).toBe("No logs checked yet");
    expect(statusLine(s("not_monitoring", "delayed"))).toBe("Not monitoring since 2026-12-01 11:57 UTC");
    expect(statusLine(s("not_monitoring", "access_revoked"))).toBe("Not monitoring since 2026-12-01 11:57 UTC, Supabase access revoked");
    expect(statusLine(s("stopped", "disconnected"))).toBe("Stopped, Supabase disconnected");
  });

  it("groups blind checks by reason and counts the rest", () => {
    const status = s("partial", "checks_blind", { blind: [
      { detector: "cross_tenant", reason: "ownership_not_loaded" },
      { detector: "exposed_read", reason: "posture_stale" }, { detector: "storage_listing", reason: "posture_stale" },
    ] });
    expect(blindLines(status)).toEqual([
      "Cross-tenant data access: unable to assess. Supahound could not read this project's RLS policies. It retries every hour.",
      expect.stringMatching(/^Anon reads of an exposed table, Anon listing of a Storage bucket: unable to assess\./),
    ]);
    expect(statusLine(status)).toBe("Partly monitoring, 2 of 5 attack checks working");
    expect(link(status, "Attack checks")).toMatchObject({ tone: "warn", value: "2 of 5 working" });
  });
});

describe("statusChain", () => {
  it("breaks at the connection when access is lost, and claims nothing for the checks after it", () => {
    const status = s("not_monitoring", "access_revoked");
    expect(statusChain(status, alerts).map((l) => l.tone)).toEqual(["bad", "bad", "idle", "ok"]);
    expect(link(status, "Supabase connection").action).toBe("connections");
  });

  it("reports alert emails: off, nobody to send to, delayed, working", () => {
    const value = (a: Partial<AlertFacts>) => link(s("monitoring"), "Alert emails", { ...alerts, ...a });
    expect(value({ level: "off", delayed: true })).toMatchObject({ tone: "warn", value: expect.stringMatching(/^Off/) });
    expect(value({ recipients: 0 })).toMatchObject({ tone: "warn" });
    expect(value({ delayed: true })).toMatchObject({ tone: "bad", value: expect.stringContaining("delayed") });
    expect(value({ recipients: 1, level: "high" })).toMatchObject({ tone: "ok", value: "High and above, to 1 person" });
  });
});
