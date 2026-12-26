import { describe, expect, it } from "vitest";
import {
  detectReadVolume, EMPTY_HISTORY, hourKey, HOURLY_ROW_LIMITS, readersOf, type ReadHistory,
} from "../src/detectors/readVolume.js";
import { fingerprint } from "../src/detectors/finding.js";
import { buildFeatures } from "../src/explainer/features.js";
import { templateExplanation } from "../src/explainer/template.js";
import type { EdgeEvent } from "../src/logs/event.js";
import { projectScope } from "../src/tenancy/scope.js";
import { ALICE, BOB, event, serviceEvent } from "./helpers.js";

const HOUR = Date.parse("2026-10-27T12:00:00Z");
const PAGE = "0-999/*"; // 1,000 rows
const reads = (rows: number, over: Partial<EdgeEvent> = {}) => event({ contentRange: PAGE, hits: rows / 1000, ...over });
const serviceReads = (rows: number, over: Partial<EdgeEvent> = {}) => serviceEvent({ contentRange: PAGE, hits: rows / 1000, ...over });
const learned = (over: Partial<ReadHistory> = {}): ReadHistory => ({ ...EMPTY_HISTORY, learned: true, ...over });
const run = (events: EdgeEvent[], history: ReadHistory = EMPTY_HISTORY) => detectReadVolume(readersOf(events), history);
const SERVICE_KEY = fingerprint("service_role:asn:16509");

describe("detector 14: unusually large reads", () => {
  it("flags a service key that passes the first-days limit, on a network it always uses", () => {
    const { first } = HOURLY_ROW_LIMITS.service_role;
    expect(run([serviceReads(first - 1000)])).toEqual([]);
    expect(run([serviceReads(first)])).toMatchObject([{
      detector: "read_volume", severity: "high", actor: "service_role:asn:16509", signals: ["large_read"],
      evidence: { reader: "service_role", rowsInHour: first, hourlyLimit: first, typicalHour: null },
    }]);
  });

  it("uses the lower limit once the project is learned", () => {
    const { learned: limit } = HOURLY_ROW_LIMITS.service_role;
    expect(run([serviceReads(limit)])).toEqual([]);
    expect(run([serviceReads(limit)], learned())).toMatchObject([{ signals: ["unusual_read"], evidence: { typicalHour: 0 } }]);
  });

  it("allows up to three times a service key's own normal hour", () => {
    const history = learned({ typical: new Map([[SERVICE_KEY, 200_000]]) });
    expect(run([serviceReads(599_000)], history)).toEqual([]);
    expect(run([serviceReads(600_000)], history)).toMatchObject([{ evidence: { hourlyLimit: 600_000, typicalHour: 200_000 } }]);
    // Another network's normal level does not excuse this one.
    expect(run([serviceReads(150_000, { asn: 14061, asOrganization: "DigitalOcean, LLC" })], history)).toHaveLength(1);
  });

  it("compares a signed-in user with the busiest users, and rates them medium", () => {
    expect(run([reads(50_000)], learned())).toMatchObject([{ severity: "medium", actor: `user:${ALICE}` }]);
    expect(run([reads(50_000)], learned({ typical: new Map([["signed_in", 40_000]]) }))).toEqual([]);
  });

  it("adds what the caller already read this hour, and only this hour", () => {
    const key = fingerprint(`user:${ALICE}`);
    const at = (hour: number) => learned({ hours: new Map([[hourKey(key, hour), 45_000]]) });
    expect(run([reads(5000)], at(HOUR))).toMatchObject([{ evidence: { rowsInHour: 50_000 } }]);
    expect(run([reads(5000)], at(HOUR - 3_600_000))).toEqual([]);
  });

  it("never adds two users together", () => {
    expect(run([reads(30_000), reads(30_000, { jwtSubject: BOB })], learned())).toEqual([]);
  });

  it("raises one step at ten times the limit", () => {
    expect(run([serviceReads(1_000_000)], learned())).toMatchObject([{ severity: "critical", signals: ["unusual_read", "mass_read"] }]);
    expect(run([reads(500_000)], learned())).toMatchObject([{ severity: "high" }]);
  });

  it("counts only rows a response carried", () => {
    const big = { contentRange: "0-99999/*", hits: 5 };
    for (const over of [
      { status: 403 }, { method: "HEAD" }, { method: "PATCH" }, { path: "/auth/v1/admin/users" },
      { contentRange: null }, { contentRange: "*/500000" },
    ]) expect(run([serviceEvent({ ...big, ...over })], learned()), JSON.stringify(over)).toEqual([]);
    // A function call returns rows by POST too.
    expect(run([serviceEvent({ ...big, method: "POST", path: "/rest/v1/rpc/export_all" })], learned())).toHaveLength(1);
  });

  it("leaves anon reads to detector 11", () => {
    expect(readersOf([reads(500_000, { jwtSubject: null, jwtRole: "anon" })])).toEqual([]);
  });

  it("ignores a caller below the per-poll floor", () => {
    expect(readersOf([event({ contentRange: "0-99/*", hits: 9 })])).toEqual([]);
    expect(readersOf([event({ contentRange: "0-99/*", hits: 10 })])).toHaveLength(1);
  });

  it("spreads a long catch-up window over its hours", () => {
    const day = serviceReads(1_200_000, { firstSeen: "2026-10-27T00:10:00Z", lastSeen: "2026-10-27T11:50:00Z" });
    const [reader] = readersOf([day]);
    expect(reader!.hours.size).toBe(12);
    expect([...reader!.hours.values()].every((n) => n === 100_000)).toBe(true);
    expect(run([day])).toEqual([]);
  });

  it("fingerprints a subject that is not a plain ID", () => {
    const [f] = run([reads(500_000, { jwtSubject: "x y".repeat(200) })]);
    expect(f!.actor).toMatch(/^user:h:[0-9a-f]{12}$/);
  });

  it("gives the explainer counts only, never the user or network", () => {
    const findings = run([reads(60_000)], learned({ typical: new Map([["signed_in", 10_000]]) }));
    const at = new Date(HOUR);
    const features = buildFeatures({
      id: null, scope: projectScope("aaaaaaaa-0000-4000-8000-000000000001", "11111111-0000-4000-8000-0000000000aa"),
      actor: findings[0]!.actor, status: "open", severity: "medium", detectors: ["read_volume"], signals: findings[0]!.signals,
      findingCount: 1, hits: 60, openedAt: at, lastSeenAt: at,
    }, findings);
    expect(features.readVolume).toEqual({
      readers: ["signed_in"], rowsInHour: 60_000, hourlyLimit: 50_000, typicalHour: 10_000, networkTypes: ["other"],
    });
    expect(JSON.stringify(features)).not.toContain(ALICE);
    expect(templateExplanation(features).summary).toContain("read 60000 rows in one hour");
  });
});
