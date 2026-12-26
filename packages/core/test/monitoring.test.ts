import { describe, expect, it } from "vitest";
import { ALL_CHECKS, blindChecks, causeOf, monitoringStatus, type MonitoringFacts } from "../src/status/monitoring.js";

// Issue #212: one status per project. Each case changes one fact of a healthy project.

const NOW = new Date("2026-12-01T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const healthy: MonitoringFacts = {
  createdAt: ago(60 * 24 * 30), paused: false, disconnectReason: null, activeUntil: null, pollable: true,
  checkedThrough: ago(3), lastFinished: { status: "ok", errorCode: null, at: ago(1) }, quiet: null,
  ownershipLoaded: true, callerBlind: [], notAllRead: [], postureLoadedAt: ago(60),
};
const status = (over: Partial<MonitoringFacts>, billingOn = true) => monitoringStatus({ ...healthy, ...over }, NOW, billingOn);
const short = (over: Partial<MonitoringFacts>, billingOn = true) => {
  const s = status(over, billingOn);
  return [s.state, s.cause];
};
const failed = (errorCode: string | null, minutes = 1): MonitoringFacts["lastFinished"] => ({ status: "unable_to_assess", errorCode, at: ago(minutes) });

describe("monitoringStatus", () => {
  it("is Monitoring only when logs are fresh and every check has its input", () => {
    expect(status({})).toEqual({ state: "monitoring", cause: null, checkedThrough: ago(3), blind: [] });
  });

  it("expires: 15 minutes without a checked window is Not monitoring, whatever the last poll said", () => {
    expect(short({ checkedThrough: ago(15) })).toEqual(["monitoring", null]);
    expect(short({ checkedThrough: ago(16) })).toEqual(["not_monitoring", "delayed"]);
  });

  it("names the cause from the newest failed poll, unless that failure is itself old", () => {
    expect(short({ checkedThrough: ago(20), lastFinished: failed("rate_limited") })).toEqual(["not_monitoring", "rate_limited"]);
    expect(short({ checkedThrough: ago(90), lastFinished: failed("rate_limited", 60) })).toEqual(["not_monitoring", "delayed"]);
  });

  it("does not raise an alarm for one failed poll while the logs are still fresh", () => {
    expect(short({ lastFinished: failed("network_error") })).toEqual(["monitoring", null]);
  });

  it("is Starting for a new project, for 15 minutes only", () => {
    const fresh = { checkedThrough: null, lastFinished: null };
    expect(short({ ...fresh, createdAt: ago(5) })).toEqual(["starting", null]);
    expect(short({ ...fresh, createdAt: ago(16) })).toEqual(["not_monitoring", "delayed"]);
    expect(short({ ...fresh, createdAt: ago(16), lastFinished: failed("unauthorized") })).toEqual(["not_monitoring", "access_refused"]);
  });

  it("tells a person's disconnect from access lost at Supabase", () => {
    expect(short({ paused: true, disconnectReason: "user" })).toEqual(["stopped", "disconnected"]);
    expect(short({ paused: true, disconnectReason: "revoked" })).toEqual(["not_monitoring", "access_revoked"]);
  });

  it("is Stopped after a removal takes effect, not before", () => {
    expect(short({ activeUntil: NOW })).toEqual(["stopped", "removed"]);
    expect(short({ activeUntil: new Date(NOW.getTime() + 1) })).toEqual(["monitoring", null]);
  });

  it("is Stopped without a plan the poller may visit, unless billing is off", () => {
    expect(short({ pollable: false })).toEqual(["stopped", "billing"]);
    expect(short({ pollable: false }, false)).toEqual(["monitoring", null]);
  });

  it("says when no traffic was seen, before it says checks are blind", () => {
    expect(short({ quiet: "stopped", ownershipLoaded: false })).toEqual(["no_traffic", "traffic_stopped"]);
    expect(short({ quiet: "never" })).toEqual(["no_traffic", "no_traffic_yet"]);
    // Zero counts from polls that stopped long ago are not news about traffic.
    expect(short({ quiet: "stopped", checkedThrough: ago(60) })).toEqual(["not_monitoring", "delayed"]);
  });

  it("is Partly monitoring when a check lacks its input", () => {
    expect(short({ ownershipLoaded: false })).toEqual(["partial", "checks_blind"]);
  });
});

describe("blindChecks", () => {
  const blind = (over: Partial<MonitoringFacts>) => blindChecks({ ...healthy, ...over }, NOW).map((b) => `${b.detector}:${b.reason}`);

  it("lists each check once, with why", () => {
    expect(blind({ ownershipLoaded: false, callerBlind: ["cross_tenant", "service_role_misuse"] }))
      .toEqual(["cross_tenant:ownership_not_loaded", "service_role_misuse:caller_not_in_logs"]);
  });

  it("marks the three checks that need the posture scan when it never loaded or is two days old", () => {
    expect(blind({ postureLoadedAt: null })).toEqual(["exposed_read", "rpc_exposure", "storage_listing"].map((d) => `${d}:posture_not_loaded`));
    expect(blind({ postureLoadedAt: ago(48 * 60) })).toEqual([]);
    expect(blind({ postureLoadedAt: ago(48 * 60 + 1) })).toEqual(["exposed_read", "rpc_exposure", "storage_listing"].map((d) => `${d}:posture_stale`));
  });

  it("names a check that could not read all the traffic, after the more basic reasons", () => {
    expect(blind({ notAllRead: ["exposed_read"] })).toEqual(["exposed_read:not_all_read"]);
    expect(blind({ ownershipLoaded: false, notAllRead: ["cross_tenant"] })).toEqual(["cross_tenant:ownership_not_loaded"]);
  });

  it("covers every detector", () => {
    expect(ALL_CHECKS).toHaveLength(5);
    expect(blind({ ownershipLoaded: false, callerBlind: ["service_role_misuse"], postureLoadedAt: null })).toHaveLength(ALL_CHECKS.length);
  });
});

describe("causeOf", () => {
  it.each([
    ["grant_revoked", "access_revoked"], ["unauthorized", "access_refused"], ["token_refresh_failed", "network_error"],
    ["rate_limited", "rate_limited"], ["query_failed", "query_failed"], ["network_error", "network_error"],
    ["rollup_saturated", "too_much_traffic"], ["rollup_partial", "too_much_traffic"], ["poll_crashed", "internal"], ["window_skipped", "internal"], ["worker_lost", "internal"], ["token_unavailable", "internal"],
    // A code this version does not know, a name from Object.prototype, and no code.
    ["added_later", "internal"], ["constructor", "internal"], [null, "internal"],
  ] as const)("maps %s to %s", (code, cause) => expect(causeOf(code)).toBe(cause));
});
