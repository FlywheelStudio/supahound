import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as marks from "../../src/db/normalMarks.js";
import { sendMarkReminders } from "../../src/alerts/markReminder.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import { fingerprint, userActor, type Finding, type Severity } from "../../src/detectors/finding.js";
import { sendPendingAlerts, type OutgoingEmail, type PollDeps } from "../../src/poller/pollProject.js";
import { projectScope, verifiedUserId, type ProjectScope, type TenantId, type UserId } from "../../src/tenancy/scope.js";
import { ALICE, BOB } from "../helpers.js";
import { pgInfo, useDb } from "./harness.js";

// One person's customer lookups on one table (issue #246, decision 063) against real Postgres with
// forced RLS. This is the only mark a critical incident offers, so most tests here are about what it
// must not cover.

const NOW = new Date();

describe.skipIf(pgInfo === null)("a person's lookups", () => {
  const db = useDb();
  let u: Record<"owner" | "admin" | "projectOwner", UserId>;
  let A: TenantId;
  let scope: ProjectScope;
  const support = { kind: "person_table", name: `${fingerprint(`user:${ALICE}`)}:orders` } as const;

  const sys = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db.app, A, fn);
  const as = <T>(who: UserId, fn: Parameters<typeof withTenantForUser<T>>[3]) => withTenantForUser(db.app, who, A, fn);
  const mark = (by: UserId, cause: marks.Cause = support) => as(by, (tx) => marks.markNormal(tx, scope.projectId, cause, by));

  beforeEach(async () => {
    u = { owner: verifiedUserId(randomUUID()), admin: verifiedUserId(randomUUID()), projectOwner: verifiedUserId(randomUUID()) };
    A = await createWorkspace(db.app, u.owner, "Agency", "owner@agency.test");
    scope = projectScope(A, await sys(async (tx) =>
      repo.createProject(tx, { connectionId: await repo.createConnection(tx, db.vault, { label: "s", token: "t" }), supabaseRef: "aaaaaaaaaaaaaaaaaaaa", name: "Shop" })));
    await db.admin.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'admin', 'admin@agency.test'), ($1, $3, 'member', 'lead@agency.test')", [A, u.admin, u.projectOwner]);
    await db.admin.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, 'owner')", [A, scope.projectId, u.projectOwner]);
  });

  interface Lookup { person?: string; signals?: string[]; evidence?: Finding["evidence"]; hits?: number }
  const incident = (lookups: Lookup[], severity: Severity = "critical") => sys(async (tx) => {
    const run = await repo.startPollRun(tx, scope.projectId, { start: new Date(NOW.getTime() - 60_000), end: NOW });
    const actor = `user:${lookups[0]!.person ?? ALICE}`;
    const signals = [...new Set(lookups.flatMap((l) => l.signals ?? ["other_owner"]))];
    await tx.query("UPDATE supahound.incidents SET status = 'resolved' WHERE tenant_id = $1", [A]);
    const id = await repo.upsertIncident(tx, scope.projectId, {
      id: null, actor, status: "open", severity, detectors: ["cross_tenant"], signals, findingCount: lookups.length, hits: 5, openedAt: NOW, lastSeenAt: NOW,
    });
    await repo.insertFindings(tx, scope.projectId, run, lookups.map((l) => ({
      detector: "cross_tenant" as const, severity, actor: `user:${l.person ?? ALICE}`, signals: l.signals ?? ["other_owner"], hits: l.hits ?? 1,
      firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), incidentId: id,
      evidence: { table: "orders", method: "GET", foreignIdCount: 1, otherTables: 0, unparsedFilters: 0, ...l.evidence },
    })));
    return id;
  });
  const status = (id: string) => sys(async (tx) => (await repo.getIncident(tx, scope.projectId, id, { now: NOW, days: 30 }))!.status);
  const causes = (id: string) => sys((tx) => marks.incidentCauses(tx, scope.projectId, id));

  it("offers the person and the table, and covers them once marked, even when critical", async () => {
    const id = await incident([{}, {}]);
    expect(await causes(id)).toEqual([support]);
    expect(marks.offered({ severity: "critical", signals: ["other_owner"] }, [support, { kind: "table", name: "orders" }])).toEqual([support]);
    expect(marks.offered({ severity: "critical", signals: ["browser_caller"] }, [support])).toEqual([]);
    expect(await mark(u.owner)).toBe("marked");
    expect(await status(id)).toBe("normal");
    expect(await causes(id)).toEqual([]);
  });

  it("never covers or offers another person, another table, or anything wider than a lookup", async () => {
    await mark(u.owner);
    const wide: [string, Lookup, boolean][] = [
      ["another person", { person: BOB }, true],
      ["another table", { evidence: { table: "invoices" } }, true],
      ["a second kind of filter", { signals: ["other_owner", "range"] }, false],
      ["everyone but themselves", { signals: ["all_but_self"] }, false],
      ["an exposed table", { signals: ["other_owner", "posture_exposed"] }, false],
      ["a change", { evidence: { method: "PATCH" } }, false],
      ["a delete", { evidence: { method: "DELETE" } }, false],
      ["two people in one request", { evidence: { foreignIdCount: 2 } }, false],
      ["a second table", { evidence: { otherTables: 1 } }, false],
      ["a filter Supahound could not read", { evidence: { unparsedFilters: 1 } }, false],
      ["a finding from before the evidence existed", { evidence: { otherTables: null } }, false],
    ];
    for (const [what, lookup, offers] of wide) {
      const id = await incident([lookup]);
      expect(await status(id), what).toBe("open");
      expect((await causes(id)).length, what).toBe(offers ? 1 : 0);
      if (what.startsWith("another")) continue;
      expect(await status(await incident([{}, lookup])), `${what}, beside a lookup`).toBe("open");
    }
  });

  it("still alerts on 100 lookups in one check, and does not offer them", async () => {
    await mark(u.owner);
    expect(await status(await incident(Array(99).fill({})))).toBe("normal");
    const many = await incident(Array(100).fill({}));
    expect(await status(many)).toBe("open");
    expect(await status(await incident([{ hits: 100 }]))).toBe("open");
    await as(u.owner, (tx) => marks.removeNormal(tx, scope.projectId, support, u.owner));
    expect(await causes(many)).toEqual([]);
  });

  it("only an Owner makes or keeps one, in the database too; an Admin may remove it", async () => {
    await expect(mark(u.admin)).rejects.toThrow(/row-level security/);
    expect(await mark(u.projectOwner)).toBe("marked");
    expect(await as(u.admin, (tx) => marks.renewNormal(tx, scope.projectId, support, u.admin))).toBe(false);
    expect(await as(u.owner, (tx) => marks.renewNormal(tx, scope.projectId, support, u.owner))).toBe(true);
    expect(await as(u.admin, (tx) => marks.removeNormal(tx, scope.projectId, support, u.admin))).toBe(true);
    // An Admin's other marks still work.
    expect(await mark(u.admin, { kind: "function", name: "total" })).toBe("marked");
  });

  it("stores no user ID, and takes only names in the stored form", async () => {
    await mark(u.owner);
    const stored = JSON.stringify((await db.admin.query("SELECT * FROM supahound.normal_marks WHERE tenant_id = $1", [A])).rows)
      + JSON.stringify((await db.admin.query("SELECT detail FROM supahound.audit_log WHERE tenant_id = $1", [A])).rows);
    expect(stored).not.toContain(ALICE);
    expect(marks.parseCause("person_table", support.name)).toEqual(support);
    for (const bad of [ALICE, `user:${ALICE}:orders`, ":orders", `${"g".repeat(12)}:orders`, `${"a".repeat(12)}:Orders`, null]) {
      expect(marks.parseCause("person_table", bad), String(bad)).toBeNull();
    }
    await expect(sys((tx) => tx.query("INSERT INTO supahound.normal_marks (tenant_id, project_id, kind, name) VALUES ($1, $2, 'person_table', $3)", [A, scope.projectId, `${ALICE}:orders`]))).rejects.toThrow(/name_check/);
    for (const id of ["auth0|Ab12", "jo smith@example.com"]) {
      expect(marks.isPerson({ kind: "person_table", name: `${fingerprint(userActor(id))}:orders` }, ` ${id} `), id).toBe(true);
    }
    expect([marks.isPerson(support, ALICE), marks.isPerson(support, BOB), marks.isPerson(support, "")]).toEqual([true, false, false]);
  });

  it("asks only Owners whether it is still normal, and asks again when none was reached", async () => {
    await mark(u.owner);
    await mark(u.admin, { kind: "function", name: "total" });
    await db.admin.query("UPDATE supahound.projects SET last_polled_at = now() WHERE id = $1", [scope.projectId]);
    await db.admin.query("UPDATE supahound.normal_marks SET marked_at = now() - interval '85 days', ends_at = now() + interval '5 days' WHERE tenant_id = $1", [A]);
    const remind = async (reach: (to: string) => boolean) => {
      const got: Record<string, boolean[]> = {};
      await sendMarkReminders(db.app, A, {
        from: { email: "a@supahound.test", name: "S" }, appUrl: "https://app.supahound.test",
        send: async (m) => {
          if (!reach(m.to)) throw new Error("mail down");
          got[m.to] = [m.text.includes("reading public.orders"), m.text.includes("total")];
        },
      });
      return got;
    };
    expect(await remind((to) => to === "admin@agency.test")).toEqual({ "admin@agency.test": [false, true] });
    expect(await remind(() => true)).toEqual({ "lead@agency.test": [true, false], "owner@agency.test": [true, false] });
    expect(await remind(() => true)).toEqual({});
  });

  it("puts the link in Owners' emails only, and sends nothing once marked", async () => {
    const send = async () => {
      const sent: OutgoingEmail[] = [];
      await sendPendingAlerts(scope, {
        app: db.app, vault: db.vault, now: () => NOW,
        alerts: { from: { email: "a@supahound.test", name: "S" }, appUrl: "https://app.supahound.test", send: async (m) => { sent.push(m); } },
      } as PollDeps);
      return sent;
    };
    await incident([{}]);
    const linked = (await send()).filter((m) => m.text.includes("This is normal for my app")).map((m) => m.to);
    expect(linked.sort()).toEqual(["lead@agency.test", "owner@agency.test"]);
    await mark(u.owner);
    await incident([{}]);
    expect(await send()).toEqual([]);
  });
});
