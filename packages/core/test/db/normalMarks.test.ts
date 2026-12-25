import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { markFixed } from "../../src/db/incidentFixes.js";
import * as marks from "../../src/db/normalMarks.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import type { Finding, Severity } from "../../src/detectors/finding.js";
import { sendPendingAlerts, type OutgoingEmail, type PollDeps } from "../../src/poller/pollProject.js";
import { projectScope, verifiedUserId, type ProjectId, type ProjectScope, type TenantId, type UserId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// "This is normal for my app" (issue #223, decision 057) against real Postgres with forced RLS: which
// causes an incident offers, when it reads as normal, who may mark, and what the alert email says.

const NOW = new Date("2026-12-26T12:30:00Z");
const NET = "example telecom ag";
type F = Pick<Finding, "detector" | "signals" | "evidence">;
const net = (network: string | null = NET, signals = ["non_hosting_network"]): F => ({ detector: "service_role_misuse", signals, evidence: { network } });
const read = (table: string): F => ({ detector: "exposed_read", signals: ["exposed_table_read"], evidence: { table } });

describe.skipIf(pgInfo === null)("marked normal", () => {
  const db = useDb();
  let u: Record<"owner" | "admin" | "editor" | "viewer" | "other", UserId>;
  let A: TenantId;
  let B: TenantId;
  let scope: ProjectScope;
  let blog: ProjectId;

  const sys = <T>(t: TenantId, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db.app, t, fn);
  const as = <T>(who: UserId, fn: Parameters<typeof withTenantForUser<T>>[3], t = A) => withTenantForUser(db.app, who, t, fn);
  const project = (t: TenantId, name: string, ref: string) => sys(t, async (tx) =>
    repo.createProject(tx, { connectionId: await repo.createConnection(tx, db.vault, { label: name, token: randomUUID() }), supabaseRef: ref, name }));

  beforeEach(async () => {
    u = {
      owner: verifiedUserId(randomUUID()), admin: verifiedUserId(randomUUID()), editor: verifiedUserId(randomUUID()),
      viewer: verifiedUserId(randomUUID()), other: verifiedUserId(randomUUID()),
    };
    A = await createWorkspace(db.app, u.owner, "Agency", "owner@agency.test");
    B = await createWorkspace(db.app, u.other, "Other", "owner@other.test");
    scope = projectScope(A, await project(A, "Shop", "aaaaaaaaaaaaaaaaaaaa"));
    blog = await project(A, "Blog", "bbbbbbbbbbbbbbbbbbbb");
    for (const role of ["admin", "editor", "viewer"] as const) {
      await db.admin.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'member', $3)", [A, u[role], `${role}@agency.test`]);
      await db.admin.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, $4)", [A, scope.projectId, u[role], role]);
    }
  });

  async function incident(findings: F[], severity: Severity = "high", p = scope.projectId): Promise<string> {
    return sys(A, async (tx) => {
      const run = await repo.startPollRun(tx, p, { start: new Date(NOW.getTime() - 60_000), end: NOW });
      const id = await repo.upsertIncident(tx, p, {
        id: null, actor: `x:${randomUUID()}`, status: "open", severity, detectors: [...new Set(findings.map((f) => f.detector))],
        signals: [...new Set(findings.flatMap((f) => f.signals))], findingCount: Math.max(1, findings.length), hits: 5, openedAt: NOW, lastSeenAt: NOW,
      });
      await repo.insertFindings(tx, p, run, findings.map((f) => ({
        ...f, severity, actor: "x", hits: 1, firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), incidentId: id,
      })));
      return id;
    });
  }
  const causes = (id: string) => sys(A, (tx) => marks.incidentCauses(tx, scope.projectId, id));
  const status = (id: string) => sys(A, async (tx) => (await repo.getIncident(tx, scope.projectId, id, { now: NOW, days: 30 }))!.status);
  const mark = (kind: marks.CauseKind, name: string, by: UserId = u.owner, p = scope.projectId) =>
    as(by, (tx) => marks.markNormal(tx, p, { kind, name }, by));
  const remove = (kind: marks.CauseKind, name: string, by: UserId = u.owner) =>
    as(by, (tx) => marks.removeNormal(tx, scope.projectId, { kind, name }, by));

  async function send(): Promise<OutgoingEmail[]> {
    const sent: OutgoingEmail[] = [];
    await sendPendingAlerts(scope, {
      app: db.app, vault: db.vault, now: () => NOW,
      alerts: { from: { email: "alerts@supahound.test", name: "S" }, appUrl: "https://app.supahound.test", send: async (m) => { sent.push(m); } },
    } as PollDeps);
    return sent;
  }

  it("offers each named network and table once, without the marked ones and the unnamed", async () => {
    const id = await incident([net(), net(), net("railway"), net(null), read("prices"), read("orders")]);
    expect(await causes(id)).toEqual([
      { kind: "network", name: NET }, { kind: "network", name: "railway" }, { kind: "table", name: "orders" }, { kind: "table", name: "prices" },
    ]);
    await mark("network", NET);
    await mark("table", "prices");
    expect(await causes(id)).toEqual([{ kind: "network", name: "railway" }, { kind: "table", name: "orders" }]);
  });

  it("offers nothing for other detectors, or for a key signal that is not about the network", async () => {
    expect(await causes(await incident([{ detector: "cross_tenant", signals: ["other_owner"], evidence: { table: "notes" } }]))).toEqual([]);
    expect(await causes(await incident([net(NET, ["manual_tool"])]))).toEqual([]);
  });

  it("reads as normal only while marks cover every finding, and comes back when a mark is removed", async () => {
    const id = await incident([net(), read("prices")]);
    const open = () => sys(A, async (tx) => [
      (await repo.listOpenIncidents(tx)).length, (await repo.listProjects(tx)).find((p) => p.id === scope.projectId)!.openIncidents,
    ]);
    await mark("network", NET);
    expect(await status(id)).toBe("open");
    await mark("table", "prices");
    expect(await status(id)).toBe("normal");
    expect(await open()).toEqual([0, 0]);
    expect(await sys(A, async (tx) => (await repo.listIncidentHistory(tx, scope.projectId, { now: NOW, days: 30, limit: 5 })).incidents.map((i) => i.status))).toEqual(["normal"]);
    expect(await remove("table", "prices")).toBe(true);
    expect(await status(id)).toBe("open");
    expect(await open()).toEqual([1, 1]);
  });

  it("never covers a leaked key, another project's mark, or an incident without findings", async () => {
    await mark("network", NET);
    expect(await status(await incident([net(NET, ["non_hosting_network", "browser_caller"])]))).toBe("open");
    expect(await status(await incident([net(NET, ["manual_tool"])]))).toBe("open");
    expect(await status(await incident([net(null)]))).toBe("open");
    expect(await status(await incident([]))).toBe("open");
    await mark("table", "prices", u.owner, blog);
    expect(await status(await incident([read("prices")]))).toBe("open");
  });

  it("keeps a person's fix as the shown status", async () => {
    const id = await incident([net()]);
    await as(u.owner, (tx) => markFixed(tx, { project: scope.projectId, incident: id, by: u.owner, source: "dashboard", now: NOW }));
    await mark("network", NET);
    expect(await status(id)).toBe("fixed");
  });

  it("lists every mark with who made it, for this project only", async () => {
    await mark("network", NET, u.admin);
    await mark("table", "prices", u.owner);
    await mark("table", "posts", u.owner, blog);
    const list = (who: UserId, t = A) => as(who, (tx) => marks.listNormalMarks(tx, scope.projectId), t);
    expect((await list(u.viewer)).map((m) => [m.kind, m.name, m.by]).sort()).toEqual([["network", NET, "admin@agency.test"], ["table", "prices", "owner@agency.test"]]);
    // The owner can read the other project too, so only the query keeps its marks out.
    expect((await list(u.owner)).map((m) => m.name).sort()).toEqual([NET, "prices"]);
    expect(await sys(A, (tx) => marks.countNormalMarks(tx, scope.projectId))).toBe(2);
    expect(await list(u.other, B)).toEqual([]);
    expect(await sys(B, (tx) => marks.countNormalMarks(tx, scope.projectId))).toBe(0);
    await db.admin.query("DELETE FROM supahound.memberships WHERE user_id = $1", [u.admin]);
    expect((await list(u.owner)).find((m) => m.kind === "network")!.by).toBeNull();
  });

  it("refuses editors and viewers in the database, for both kinds", async () => {
    for (const who of [u.editor, u.viewer]) {
      for (const [kind, name] of [["network", NET], ["table", "prices"]] as const) {
        await expect(mark(kind, name, who)).rejects.toThrow(/row-level security/);
        await mark(kind, name);
        expect(await remove(kind, name, who)).toBe(false);
        expect(await remove(kind, name)).toBe(true);
      }
    }
  });

  describe("the alert email", () => {
    const link = (id: string) => `https://app.supahound.test/w/${A}/p/${scope.projectId}/incidents/${id}/normal`;

    it("links owners and admins to the confirm page; editors and viewers get none", async () => {
      const id = await incident([net()]);
      const mails = await send();
      expect(mails).toHaveLength(4);
      for (const m of mails) expect(m.text.includes(link(id)), m.to).toBe(["owner@agency.test", "admin@agency.test"].includes(m.to));
      expect(mails[0]!.text).not.toContain("marked normal on this project");
    });

    it("has no such link when the incident is critical, holds a leaked key, or names nothing to mark", async () => {
      await incident([read("prices")], "critical");
      await incident([net(NET, ["non_hosting_network", "browser_caller"])]);
      await incident([net(null)]);
      const mails = await send();
      expect(mails).toHaveLength(12);
      for (const m of mails) expect(m.text).not.toContain("This is normal for my app");
    });

    it("says how many marks there are, and is not sent for what they cover", async () => {
      await mark("table", "prices");
      await incident([read("prices")]);
      expect(await send()).toEqual([]);
      await incident([read("orders")]);
      const [m] = await send();
      expect(m!.text).toContain(`1 thing is marked normal on this project. Review: https://app.supahound.test/w/${A}/p/${scope.projectId}/settings/normal`);
    });
  });
});
