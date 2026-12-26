import { describe, expect, it } from "vitest";
import { detectCrossTenant } from "../src/detectors/crossTenant.js";
import { userActor } from "../src/detectors/finding.js";
import { detectServiceRoleMisuse, ServiceRoleNetworks, serviceKeyAccepted } from "../src/detectors/serviceRole.js";
import { buildFeatures } from "../src/explainer/features.js";
import type { Incident } from "../src/incidents/incident.js";
import { normalizeRow, type EdgeEvent } from "../src/logs/event.js";
import { edgeRollupSql, MAX_FIELD_BYTES } from "../src/logs/sql.js";
import { classifyCaller } from "../src/network/classify.js";
import { MAX_GROUP_DEPTH, parseRequest } from "../src/postgrest/query.js";
import { MAX_PARSED_CHARS, scanAll } from "../src/scan.js";
import { projectScope } from "../src/tenancy/scope.js";

// Limits that keep one poll's work and output bounded, whatever its log rows hold.

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const SCOPE = projectScope("33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444");
const OWNERSHIP = { notes: { SELECT: ["user_id"] } };

const event = (over: Record<string, unknown> = {}): EdgeEvent => normalizeRow({
  method: "GET", path: "/rest/v1/notes", search: `?user_id=eq.${BOB}`, status: "200", jwtSubject: ALICE, jwtRole: "authenticated",
  hits: "1", first_seen: "2026-10-27T12:00:00Z", last_seen: "2026-10-27T12:00:00Z", ...over,
});
const serviceEvent = (over: Record<string, unknown> = {}) => event({ jwtSubject: "", jwtRole: "service_role", userAgent: "curl/8", asn: "7922", asOrganization: "Comcast", ...over });
const ctx = () => ({ scope: SCOPE, networks: new ServiceRoleNetworks(), ownership: OWNERSHIP });

describe("query parsing", () => {
  const nested = (depth: number) => `?or=${"(and".repeat(depth - 1)}(user_id.eq.${BOB})${")".repeat(depth - 1)}`;

  it("reads groups up to the depth limit and keeps deeper ones as unparsed", () => {
    expect(parseRequest("/rest/v1/notes", nested(MAX_GROUP_DEPTH))).toMatchObject({ conditions: [{ column: "user_id" }], unparsed: [] });
    const deeper = parseRequest("/rest/v1/notes", nested(MAX_GROUP_DEPTH + 1));
    expect(deeper.conditions).toEqual([]);
    expect(deeper.unparsed).toHaveLength(1);
  });

  it("reads a very long, very deep query without failing", () => {
    expect(() => parseRequest("/rest/v1/notes", nested(100_000))).not.toThrow();
  });

  it("splits quoted values with separators and escapes as before", () => {
    expect(parseRequest("/rest/v1/notes", '?or=(name.eq."a,\\"b)",id.in.(1,"2,3"))').conditions.map((c) => c.values)).toEqual([['a,"b)'], ["1", "2,3"]]);
  });
});

describe("scanAll", () => {
  it("keeps the other events and detectors when one fails, and says which", () => {
    const broken = event();
    Object.defineProperty(broken, "path", { get: () => { throw new Error("bad row"); } });
    const out = scanAll([broken, event()], ctx());
    expect(out.findings).toHaveLength(1);
    expect(out.unassessed).toContain("cross_tenant");
  });

  it("reports a query string that the rollup cut short, and a poll over the parse budget", () => {
    const long = `?user_id=in.(${"a,".repeat(MAX_FIELD_BYTES.search!)})`;
    expect(scanAll([event({ search: long })], ctx()).unassessed).toEqual(["cross_tenant"]);
    const huge = { ...event(), search: "x".repeat(MAX_PARSED_CHARS + 1) };
    expect(scanAll([event(), huge, event()], ctx())).toMatchObject({ unassessed: ["cross_tenant"], findings: [{}] });
    expect(scanAll([event()], ctx()).unassessed).toEqual([]);
  });
});

describe("rollup", () => {
  const sql = edgeRollupSql({ env: {} });
  it("bounds free-text fields and drops an anon call's query string", () => {
    expect(sql).toMatch(/if\(\(.*\), '', substring\(log_attributes\['request.search'\], 1, 8192\)\) AS search/);
    expect(sql).toMatch(/substring\(log_attributes\[[^\]]+\], 1, 512\) AS userAgent/);
  });
  it("drops anon rows first when the answer is full", () => {
    expect(sql).toMatch(/ORDER BY multiIf\([\s\S]*apiKeyKind = 'secret', 0,[\s\S]*'publishable'\)\)\), 2,\s+1\), hits DESC\nLIMIT/);
  });
});

describe("service-key findings need an accepted key", () => {
  it.each([[200, true], [null, true], [401, false], [403, false], [404, false], [500, false]])("status %s: %s", (status, accepted) => {
    expect(serviceKeyAccepted({ status, path: "/rest/v1/notes" })).toBe(accepted);
    expect(detectServiceRoleMisuse([serviceEvent({ status: status ?? "" })], ctx())).toHaveLength(accepted ? 1 : 0);
  });
  it.each(["/storage/v1/object/public/a/b.png", "/auth/v1/verify", "/auth/v1/.well-known/jwks.json"])("ignores %s, which checks no key", (path) => {
    expect(serviceKeyAccepted({ status: 200, path })).toBe(false);
  });
  it("does not learn a network from a rejected call", () => {
    const c = ctx();
    detectServiceRoleMisuse([serviceEvent({ status: "401", userAgent: "node", asn: "16509", asOrganization: "Amazon" })], c);
    expect(c.networks.known(SCOPE)).toEqual([]);
  });
  it("a signed-in finding needs an accepted token too", () => {
    expect(detectCrossTenant(event({ status: "401" }), OWNERSHIP)).toBeNull();
    expect(detectCrossTenant(event({ status: "403" }), OWNERSHIP)).not.toBeNull();
  });
});

describe("actors and model input", () => {
  it("keeps plain IDs and fingerprints anything else, within the column's limit", () => {
    expect(userActor(ALICE)).toBe(`user:${ALICE}`);
    expect(userActor("auth0|abc")).toBe("user:auth0|abc");
    for (const odd of ["x".repeat(500), "a b", "a@b.example", ""]) expect(userActor(odd)).toMatch(/^user:h:[0-9a-f]{12}$/);
  });

  it("names only known SDKs", () => {
    expect(classifyCaller(null, "supabase-js-node/2").sdk).toBe("supabase-js-node");
    expect(classifyCaller(null, "made-up-name/2").sdk).toBe("other");
    expect(classifyCaller(null, "constructor/2")).toEqual({ callerClass: "unknown", sdk: "other" });
  });

  it("passes a service-key finding's table only when the schema has it", () => {
    const findings = detectServiceRoleMisuse([serviceEvent({ path: "/rest/v1/notes" }), serviceEvent({ path: "/rest/v1/made_up_table" })], ctx());
    const incident = {
      actor: findings[0]!.actor, severity: "high", detectors: ["service_role_misuse"], signals: ["manual_tool"], findingCount: 2, hits: 2,
      openedAt: new Date(0), lastSeenAt: new Date(0),
    } as unknown as Incident;
    expect(buildFeatures(incident, findings, new Set(["notes"])).serviceRole!.tables).toEqual(["notes"]);
    expect(buildFeatures(incident, findings).serviceRole!.tables).toEqual([]);
  });
});
