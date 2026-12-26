import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { renderFirstDayEmail } from "../../src/alerts/firstDay.js";
import { markNormal } from "../../src/db/normalMarks.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { createWorkspace } from "../../src/db/user.js";
import type { Severity } from "../../src/detectors/finding.js";
import { sendPendingAlerts, type OutgoingEmail, type PollDeps } from "../../src/poller/pollProject.js";
import { projectId, projectScope, verifiedUserId, type ConnectionId, type ProjectScope, type TenantId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// A new project's quiet first day (issue #243, decision 060) against real Postgres with forced RLS.

describe.skipIf(pgInfo === null)("a new project's first day", () => {
  const db = useDb();
  let tenant: TenantId;
  let connection: ConnectionId;
  let scope: ProjectScope;
  let start: Date;
  let sent: OutgoingEmail[];
  let failing: (m: OutgoingEmail) => boolean;

  const sys = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db.app, tenant, fn);

  beforeEach(async () => {
    const owner = verifiedUserId(randomUUID());
    tenant = await createWorkspace(db.app, owner, "Agency", "owner@agency.test");
    sent = [];
    failing = () => false;
    start = new Date();
    const id = await sys(async (tx) => {
      connection = await repo.createConnection(tx, db.vault, { label: "s", token: "t" });
      await repo.watchProjects(tx, connection, [{ ref: "aaaaaaaaaaaaaaaaaaaa", name: "Shop" }]);
      return (await repo.listProjects(tx))[0]!.id;
    });
    scope = projectScope(tenant, projectId(id));
    await db.admin.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'admin', 'admin@agency.test')", [tenant, randomUUID()]);
  });

  const open = (severity: Severity, input: { actor?: string; table?: string; status?: "open" | "resolved"; signals?: string[] } = {}) => sys(async (tx) => {
    const run = await repo.startPollRun(tx, scope.projectId, { start: new Date(start.getTime() - 60_000), end: start });
    const signals = input.signals ?? ["exposed_table_read"];
    const id = await repo.upsertIncident(tx, scope.projectId, {
      id: null, actor: input.actor ?? `x:${randomUUID()}`, status: "open", severity, detectors: ["exposed_read"], signals,
      findingCount: 1, hits: 5, openedAt: start, lastSeenAt: start,
    });
    await repo.insertFindings(tx, scope.projectId, run, [{
      detector: "exposed_read", severity, actor: "x", signals, hits: 1, firstSeen: start.toISOString(), lastSeen: start.toISOString(),
      evidence: { table: input.table ?? "prices" }, incidentId: id,
    }]);
    if (input.status === "resolved") await tx.query("UPDATE supahound.incidents SET status = 'resolved' WHERE tenant_id = $1 AND id = $2", [tenant, id]);
    return id;
  });
  // One poll's alert step, `hours` after the project was added.
  async function poll(hours: number): Promise<string[]> {
    sent = [];
    await sendPendingAlerts(scope, {
      app: db.app, vault: db.vault, now: () => new Date(start.getTime() + hours * 3_600_000),
      alerts: { from: { email: "a@supahound.test", name: "S" }, appUrl: "https://app.supahound.test", send: async (m) => { if (failing(m)) throw new Error("down"); sent.push(m); } },
    } as PollDeps);
    return sent.map((m) => m.subject);
  }

  it("emails critical and high at once, holds medium and low, then sends one summary per person", async () => {
    await open("critical");
    await open("high");
    await open("medium");
    await open("medium");
    await open("low", { status: "resolved" });
    expect((await poll(1)).filter((s) => /^\[(Critical|High)\]/.test(s))).toHaveLength(4);
    expect(sent).toHaveLength(4);
    expect(await poll(23)).toEqual([]);
    expect(await poll(25)).toEqual(Array(2).fill("First day on Shop: 3 incidents to review"));
    expect(sent.map((m) => m.to).sort()).toEqual(["admin@agency.test", "owner@agency.test"]);
    expect(sent[0]!.text).toContain("(2 incidents)");
    expect(sent[0]!.text).toContain(`https://app.supahound.test/w/${tenant}/p/${scope.projectId}/incidents`);
    expect(await poll(26)).toEqual([]);
    // The day is over: a new one emails on its own.
    await open("medium", { table: "orders" });
    expect((await poll(27))[0]).toMatch(/^\[Medium\]/);
  });

  it("does not hold a rise to high, or an incident that came back after a fix", async () => {
    const id = await open("medium");
    const back = await open("low");
    const old = await open("low", { status: "resolved" });
    await db.admin.query(
      `INSERT INTO supahound.incident_fixes (tenant_id, project_id, incident_id, severity, source, returned_incident_id, returned_at)
       VALUES ($1, $2, $3, 'low', 'dashboard', $4, now())`, [tenant, scope.projectId, old, back]);
    expect(await poll(1)).toHaveLength(2);
    await db.admin.query("UPDATE supahound.incidents SET severity = 'high' WHERE id = $1", [id]);
    expect((await poll(2))[0]).toMatch(/^\[High\]/);
  });

  it("leaves out what the project's level, a mark or the dashboard-only rule keeps quiet; nothing held, no email", async () => {
    await open("low", { signals: ["anon_bucket_list"], table: "unmarked" });
    await open("medium");
    await sys((tx) => markNormal(tx, scope.projectId, { kind: "table", name: "prices" }, null));
    expect(await poll(25)).toEqual([]);
    await open("low", { table: "other" });
    expect((await poll(26))[0]).toMatch(/^\[Low\]/);
  });

  it("respects a raised level", async () => {
    await sys((tx) => repo.setEmailAlerts(tx, scope.projectId, "medium"));
    await open("low");
    await open("medium");
    expect((await poll(25))[0]).toBe("First day on Shop: 1 incident to review");
  });

  it("keeps holding when no email goes out, still sends high alerts, and tries again", async () => {
    await open("medium");
    failing = (m) => m.subject.startsWith("First day");
    await open("high");
    expect((await poll(25)).every((s) => s.startsWith("[High]"))).toBe(true);
    expect(sent).toHaveLength(2);
    failing = () => false;
    expect(await poll(26)).toEqual(Array(2).fill("First day on Shop: 1 incident to review"));
  });

  it("counts as an email for the 7-day repeat rule", async () => {
    await open("medium", { actor: "x:same", status: "resolved" });
    await poll(25);
    await open("medium", { actor: "x:same" });
    expect(await poll(26)).toEqual([]);
  });

  it("starts for a newly picked project only: not one already watched, nor one kept after a removal", async () => {
    const quiet = () => sys(async (tx) => (await repo.getProject(tx, scope.projectId))!.quietUntil);
    expect(Math.round(((await quiet())!.getTime() - start.getTime()) / 3_600_000)).toBe(24);
    await db.admin.query("UPDATE supahound.projects SET quiet_until = NULL, removal_requested_at = now(), active_until = now(), delete_after = now() + interval '168 hours', removal_source = 'user' WHERE tenant_id = $1", [tenant]);
    expect(await sys((tx) => repo.watchProjects(tx, connection, [{ ref: "aaaaaaaaaaaaaaaaaaaa", name: "Shop" }]))).toHaveLength(1);
    expect(await quiet()).toBeNull();
    await open("medium");
    expect((await poll(1))[0]).toMatch(/^\[Medium\]/);
  });
});

it("escapes the project's name and carries only our links", () => {
  const m = renderFirstDayEmail({
    projectName: "<b>Shop</b> http://evil.test", incidentsUrl: "https://app.supahound.test/i", settingsUrl: "https://app.supahound.test/s",
    incidents: [{ id: "1", severity: "low", detectors: ["exposed_read"], signals: [] }],
  });
  expect(m.html).not.toContain("<b>");
  expect(m.text + m.html).not.toContain("evil.test");
  expect(m.subject).toContain("1 incident to review");
});
