import type { AlertTest } from "@supahound/core/db/alertTests";
import { describe, expect, it } from "vitest";
import { allSet, canTest, parseTestId, stillStarting, testState } from "../lib/setupCheck";

const NOW = new Date("2026-12-25T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const test = (over: Partial<AlertTest> = {}): AlertTest => ({ id: "x", requestedAt: ago(1), sentAt: null, confirmedAt: null, ...over });

describe("setup check", () => {
  it("names each state of a test alert", () => {
    expect(testState(null, NOW)).toBe("none");
    expect(testState(test(), NOW)).toBe("sending");
    expect(testState(test({ requestedAt: ago(61) }), NOW)).toBe("failed");
    expect(testState(test({ requestedAt: ago(61), sentAt: ago(60) }), NOW)).toBe("sent");
    expect(testState(test({ sentAt: ago(1), confirmedAt: ago(0) }), NOW)).toBe("confirmed");
  });

  it("says all set only when every check works and the alert arrived", () => {
    expect(allSet("monitoring", "confirmed")).toBe(true);
    expect(allSet("monitoring", "sent")).toBe(false);
    for (const s of ["partial", "no_traffic", "not_monitoring", "starting", "stopped"] as const) expect(allSet(s, "confirmed"), s).toBe(false);
  });

  it("refreshes only while a first result is on its way", () => {
    expect(stillStarting("starting", "scanned", "none")).toBe(true);
    expect(stillStarting("monitoring", "waiting", "none")).toBe(true);
    expect(stillStarting("monitoring", "scanned", "sending")).toBe(true);
    expect(stillStarting("monitoring", "scanned", "sent")).toBe(false);
    expect(stillStarting("stopped", "waiting", "sending")).toBe(false);
  });

  it("offers no test for a project that is not polled", () => {
    expect(canTest("stopped")).toBe(false);
    expect(canTest("not_monitoring")).toBe(true);
  });

  it("accepts only a UUID as a test ID", () => {
    expect(parseTestId("aaaaaaaa-0000-4000-8000-000000000001")).toBe("aaaaaaaa-0000-4000-8000-000000000001");
    for (const v of [undefined, "", "1", "'; --", ["a"]]) expect(parseTestId(v)).toBeNull();
  });
});
