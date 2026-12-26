import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as fixes from "../../src/db/incidentFixes.js";
import * as repo from "../../src/db/repo.js";
import { applyRetention } from "../../src/db/retention.js";
import { withTenant } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import type { Severity } from "../../src/detectors/finding.js";
import { templateExplanation } from "../../src/explainer/template.js";
import { ownershipFromColumns } from "../../src/ownership/ownership.js";
import { pollProject, sendPendingAlerts, type OutgoingEmail, type PollDeps } from "../../src/poller/pollProject.js";
import { projectScope, verifiedUserId, type ProjectId, type ProjectScope, type TenantId, type UserId } from "../../src/tenancy/scope.js";
import { ALICE, BOB } from "../helpers.js";
import { pgInfo, useDb } from "./harness.js";

// "I fixed this" (issue #211, decision 052) against real Postgres with forced RLS: who may mark, what
// the email link can and cannot do, and when a fixed problem counts as back.

const NOW = new Date("2026-12-26T12:30:00Z");
const DAY = 86_400_000;
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe.skipIf(pgInfo === null)("incident fixes", () => {
  const db = useDb();
  let u: Record<"owner" | "admin" | "editor" | "viewer" | "stranger" | "other", UserId>;
  let A: TenantId;
  let B: TenantId;
  let scope: ProjectScope;
  let blog: ProjectId;
  let sent: OutgoingEmail[];
  let failing: boolean;

  const sys = <T>(t: TenantId, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db.app, t, fn);
  const as = <T>(who: UserId, fn: Parameters<typeof withTenantForUser<T>>[3], t = A) => withTenantForUser(db.app, who, t, fn);

  async function addProject(t: TenantId, name: string, ref: string): Promise<ProjectId> {
    return sys(t, async (tx) => {
      const conn = await repo.createConnection(tx, db.vault, { label: name, token: `token-${randomUUID()}` });
      const p = await repo.createProject(tx, { connectionId: conn, supabaseRef: ref, name });
      await repo.setOwnership(tx, p, ownershipFromColumns({ notes: ["user_id"], invoices: ["user_id"] }));
      return p;
    });
  }

  beforeEach(async () => {
    sent = [];
    failing = false;
    u = {
      owner: verifiedUserId(randomUUID()), admin: verifiedUserId(randomUUID()), editor: verifiedUserId(randomUUID()),
      viewer: verifiedUserId(randomUUID()), stranger: verifiedUserId(randomUUID()), other: verifiedUserId(randomUUID()),
    };
    A = await createWorkspace(db.app, u.owner, "Agency", "owner@agency.test");
    B = await createWorkspace(db.app, u.other, "Other", "owner@other.test");
    const p = await addProject(A, "Shop", "aaaaaaaaaaaaaaaaaaaa");
    blog = await addProject(A, "Blog", "bbbbbbbbbbbbbbbbbbbb");
    scope = projectScope(A, p);
    for (const role of ["admin", "editor", "viewer"] as const) {
      await db.admin.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'member', $3)", [A, u[role], `${role}@agency.test`]);
      await db.admin.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, $4)", [A, p, u[role], role]);
    }
  });

  // Alice reads Bob's rows of a table. `range` "*/0" is an empty answer.
  const row = (at: Date, table = "notes", range = "0-49/*") => ({
    method: "GET", path: `/rest/v1/${table}`, search: `?user_id=eq.${BOB}`, status: "200", contentRange: range,
    userAgent: "python-httpx/0.28.1", asn: "14061", asOrganization: "DigitalOcean, LLC",
    jwtSubject: ALICE, jwtRole: "authenticated", apiKeyRole: "anon", hits: "37",
    first_seen: at.toISOString(), last_seen: at.toISOString(),
  });

  function deps(now: Date, rows: ReturnType<typeof row>[] = []): PollDeps {
    return {
      app: db.app, vault: db.vault, now: () => now,
      queryLogs: async () => rows,
      queryPolicies: async () => { throw new Error("ownership was hand-set"); },
      explain: async (f) => ({ explanation: templateExplanation(f), source: "template", model: null, zdrConfirmed: null, attempts: [] }),
      alerts: {
        from: { email: "alerts@supahound.test", name: "Supahound alerts" }, appUrl: "https://app.supahound.test",
        send: async (m) => { if (failing) throw new Error("send failed"); sent.push(m); },
      },
    };
  }
  // One poll that sees Alice's reads two minutes before `now`.
  const poll = async (now: Date, table?: string, range?: string) => {
    sent = [];
    const r = await pollProject(scope, deps(now, [row(new Date(now.getTime() - 2 * 60_000), table, range)]));
    expect(r.status).toBe("ok");
    return sent;
  };
  const list = (t = A, p = scope.projectId) => sys(t, (tx) => repo.listIncidentHistory(tx, p, { now: later(60), days: 30, limit: 25 })).then((r) => r.incidents);
  const detail = (id: string) => sys(A, (tx) => repo.getIncident(tx, scope.projectId, id, { now: later(60), days: 30 }));
  const mark = (incident: string, now: Date, by: UserId = u.owner) =>
    as(by, (tx) => fixes.markFixed(tx, { project: scope.projectId, incident, by, source: "dashboard", now }));
  const audits = () => db.admin.query<{ detail: Record<string, unknown> }>(
    "SELECT detail FROM supahound.audit_log WHERE tenant_id = $1 AND action = 'incident_fix' ORDER BY created_at, id", [A]).then((r) => r.rows.map((x) => x.detail));
  const tokenFor = (to: string): string | null => {
    const m = /\/fixed\?token=([^\s"]+)/.exec(sent.find((x) => x.to === to)!.text);
    return m ? decodeURIComponent(m[1]!) : null;
  };
  async function seedIncident(severity: Severity = "high", project = scope.projectId): Promise<string> {
    return sys(A, (tx) => repo.upsertIncident(tx, project, {
      id: null, actor: `user:${randomUUID()}`, status: "open", severity, detectors: ["cross_tenant"], signals: ["other_owner"],
      findingCount: 1, hits: 5, openedAt: NOW, lastSeenAt: NOW,
    }));
  }

  describe("who may mark and undo", () => {
    it("lets owners, admins and editors mark and undo, with an audit row each", async () => {
      for (const who of ["owner", "admin", "editor"] as const) {
        const id = await seedIncident();
        expect(await mark(id, later(1), u[who])).toBe("fixed");
        expect(await mark(id, later(2), u[who])).toBe("already");
        expect((await detail(id))).toMatchObject({ status: "fixed", fix: { by: `${who}@agency.test`, source: "dashboard", returned: null } });
        const undo = () => as(u[who], (tx) => fixes.undoFixed(tx, { project: scope.projectId, incident: id, by: u[who], now: later(3) }));
        expect(await undo()).toBe(true);
        expect(await undo()).toBe(false);
        expect(await detail(id)).toMatchObject({ status: "open", fix: null });
      }
      expect((await audits()).map((a) => a.change)).toEqual(["fixed", "reopened", "fixed", "reopened", "fixed", "reopened"]);
    });

    it("refuses a viewer in the database, for marking and for undoing", async () => {
      const id = await seedIncident();
      await expect(mark(id, later(1), u.viewer)).rejects.toThrow(/row-level security/);
      await mark(id, later(1));
      expect(await as(u.viewer, (tx) => fixes.undoFixed(tx, { project: scope.projectId, incident: id, by: u.viewer, now: later(2) }))).toBe(false);
      expect((await detail(id))!.status).toBe("fixed");
    });

    it("refuses a mark in another person's name, or posing as an email link", async () => {
      const id = await seedIncident();
      for (const [by, source] of [[u.owner, "dashboard"], [u.editor, "email_link"]] as const) {
        await expect(as(u.editor, (tx) => fixes.markFixed(tx, { project: scope.projectId, incident: id, by, source, now: NOW }))).rejects.toThrow(/row-level security/);
      }
    });

    it("never reaches another workspace's or another project's incident", async () => {
      const id = await seedIncident();
      const blogIncident = await seedIncident("high", blog);
      expect(await as(u.other, (tx) => fixes.markFixed(tx, { project: scope.projectId, incident: id, by: u.other, source: "dashboard", now: NOW }), B)).toBe("missing");
      expect(await as(u.owner, (tx) => fixes.markFixed(tx, { project: scope.projectId, incident: blogIncident, by: u.owner, source: "dashboard", now: NOW }))).toBe("missing");
      // The editor has no role on Blog, so its incident does not exist for them.
      expect(await as(u.editor, (tx) => fixes.markFixed(tx, { project: blog, incident: blogIncident, by: u.editor, source: "dashboard", now: NOW }))).toBe("missing");
      await mark(id, NOW);
      expect(await sys(B, (tx) => tx.query("SELECT 1 FROM supahound.incident_fixes"))).toEqual([]);
    });

    it("shows no email link to any signed-in user, not even the owner", async () => {
      await poll(NOW);
      expect(await sys(A, (tx) => tx.query("SELECT 1 FROM supahound.incident_fix_links"))).toHaveLength(3);
      expect(await as(u.owner, (tx) => tx.query("SELECT 1 FROM supahound.incident_fix_links"))).toEqual([]);
      await expect(as(u.owner, (tx) => fixes.createFixLinks(tx, { project: scope.projectId, incident: randomUUID(), users: [u.owner], now: NOW }))).rejects.toThrow();
    });
  });

  describe("status and counts", () => {
    it("takes a fixed incident off the open lists and counts, and undo puts it back", async () => {
      const id = await seedIncident();
      const open = () => sys(A, async (tx) => [
        (await repo.listOpenIncidents(tx)).length, (await repo.listProjects(tx)).find((p) => p.id === scope.projectId)!.openIncidents,
      ]);
      expect(await open()).toEqual([1, 1]);
      await mark(id, later(1));
      expect(await open()).toEqual([0, 0]);
      await as(u.owner, (tx) => fixes.undoFixed(tx, { project: scope.projectId, incident: id, by: u.owner, now: later(2) }));
      expect(await open()).toEqual([1, 1]);
    });

    it("sends no email for an incident that was fixed before its email went out", async () => {
      const id = await seedIncident();
      await mark(id, NOW);
      expect(await sendPendingAlerts(scope, deps(NOW))).toBe(0);
    });

    it("ends the mark when the incident's severity rises, and allows a new one", async () => {
      const id = await seedIncident("medium");
      await mark(id, later(1));
      await db.admin.query("UPDATE supahound.incidents SET severity = 'critical' WHERE id = $1", [id]);
      expect(await detail(id)).toMatchObject({ status: "open", fix: null });
      expect(await mark(id, later(2))).toBe("fixed");
      expect(await detail(id)).toMatchObject({ status: "fixed" });
    });
  });

  describe("when it comes back", () => {
    it("opens a new incident and emails inside the 7-day repeat window, once", async () => {
      expect(await poll(NOW)).toHaveLength(4);
      const [first] = await list();
      await mark(first!.id, later(1));

      const mails = await poll(later(10));
      expect(mails).toHaveLength(4);
      expect(mails[0]!.subject).toContain("Came back: Cross-tenant data access");
      const [second] = await list();
      expect(second).toMatchObject({ cameBack: true, status: "open" });
      expect(second!.id).not.toBe(first!.id);
      expect(await detail(second!.id)).toMatchObject({ cameBackFrom: first!.id });
      expect((await detail(first!.id))!.fix!.returned).toEqual({ incidentId: second!.id });

      // More of the same on the new incident: no third email. And the old mark cannot be undone now.
      expect(await poll(later(12))).toEqual([]);
      expect(await as(u.owner, (tx) => fixes.undoFixed(tx, { project: scope.projectId, incident: first!.id, by: u.owner, now: later(13) }))).toBe(false);
    });

    it("emails a suppressible (not critical) return that the repeat rule alone would hold back", async () => {
      await poll(NOW);
      const [first] = await list();
      await db.admin.query("UPDATE supahound.incidents SET severity = 'high', status = 'resolved' WHERE id = $1", [first!.id]);
      await mark(first!.id, later(1));
      const id = await sys(A, async (tx) => repo.upsertIncident(tx, scope.projectId, {
        id: null, actor: first!.actor, status: "open", severity: "high", detectors: first!.detectors, signals: first!.signals,
        findingCount: 1, hits: 5, openedAt: later(5), lastSeenAt: later(5),
      }));
      expect(await sendPendingAlerts(scope, deps(later(5)))).toBe(0);
      sent = [];
      await db.admin.query("UPDATE supahound.incidents SET alerted_severity = NULL WHERE id = $1", [id]);
      await db.admin.query("UPDATE supahound.incident_fixes SET returned_incident_id = $2, returned_at = now() WHERE incident_id = $1", [first!.id, id]);
      expect(await sendPendingAlerts(scope, deps(later(6)))).toBe(1);
      expect(sent[0]!.subject).toContain("Came back");
    });

    it("keeps to the project's email setting", async () => {
      await poll(NOW);
      const [first] = await list();
      await mark(first!.id, later(1));
      await sys(A, (tx) => repo.setEmailAlerts(tx, scope.projectId, "off"));
      expect(await poll(later(10))).toEqual([]);
      expect((await list())[0]).toMatchObject({ cameBack: true });
    });

    it("does not count activity from before the mark, seen late", async () => {
      await poll(NOW);
      const [first] = await list();
      await mark(first!.id, later(1));
      sent = [];
      await pollProject(scope, deps(later(2), [row(new Date(NOW.getTime() - 60_000))]));
      expect(sent).toEqual([]);
      expect(await list()).toHaveLength(1);
      expect((await list())[0]).toMatchObject({ status: "fixed", cameBack: false });

      // The same when the old incident had already gone quiet, so the late rows open a new one.
      await db.admin.query("UPDATE supahound.incidents SET status = 'resolved' WHERE id = $1", [first!.id]);
      await pollProject(scope, deps(later(3), [row(new Date(NOW.getTime() - 30_000))]));
      const after = await list();
      expect(after).toHaveLength(2);
      expect(after.every((i) => !i.cameBack)).toBe(true);
    });

    it("does not count a request that came back empty: the fix held", async () => {
      await poll(NOW);
      const [first] = await list();
      await mark(first!.id, later(1));
      await poll(later(10), "notes", "*/0");
      const after = await list();
      expect(after.every((i) => !i.cameBack)).toBe(true);
      expect((await detail(first!.id))!.fix!.returned).toBeNull();
    });

    it("does not count another table as the same cause", async () => {
      await poll(NOW);
      const [first] = await list();
      await mark(first!.id, later(1));
      await poll(later(10), "invoices");
      expect((await list())[0]).toMatchObject({ cameBack: false });
    });

    it("counts nothing after an undo, or 90 days after the mark", async () => {
      await poll(NOW);
      const [first] = await list();
      await mark(first!.id, later(1));
      await as(u.owner, (tx) => fixes.undoFixed(tx, { project: scope.projectId, incident: first!.id, by: u.owner, now: later(2) }));
      await poll(later(40));
      expect((await list()).some((i) => i.cameBack)).toBe(false);

      await mark(first!.id, later(41));
      await db.admin.query("UPDATE supahound.incident_fixes SET marked_at = $2 WHERE incident_id = $1", [first!.id, new Date(NOW.getTime() - 91 * DAY)]);
      await poll(later(80));
      expect((await list()).some((i) => i.cameBack)).toBe(false);
    });
  });

  it("emails about a table that no earlier email covered, though caller and signals repeat", async () => {
    await poll(NOW);
    await db.admin.query("UPDATE supahound.incidents SET severity = 'high', status = 'resolved' WHERE tenant_id = $1", [A]);
    await db.admin.query("UPDATE supahound.audit_log SET detail = detail || '{\"severity\":\"high\"}' WHERE tenant_id = $1 AND action = 'alert_email'", [A]);
    const [first] = await list();
    const repeat = async (table: string) => {
      await db.admin.query("UPDATE supahound.incidents SET status = 'resolved' WHERE tenant_id = $1", [A]);
      const id = await sys(A, (tx) => repo.upsertIncident(tx, scope.projectId, {
        id: null, actor: first!.actor, status: "open", severity: "high", detectors: first!.detectors, signals: first!.signals,
        findingCount: 1, hits: 5, openedAt: later(5), lastSeenAt: later(5),
      }));
      await db.admin.query(
        `INSERT INTO supahound.findings (tenant_id, project_id, poll_run_id, incident_id, detector, severity, actor, signals, evidence, hits, first_seen, last_seen)
         SELECT tenant_id, project_id, poll_run_id, $2, detector, severity, actor, signals, evidence || jsonb_build_object('table', $3::text), hits, first_seen, last_seen
         FROM supahound.findings WHERE incident_id = $1 LIMIT 1`, [first!.id, id, table]);
      sent = [];
      await sendPendingAlerts(scope, deps(later(6)));
      return sent.length;
    };
    expect(await repeat("notes")).toBe(0);
    expect(await repeat("invoices")).toBe(4);
  });

  describe("the email link", () => {
    it("goes to owners, admins and editors, one each; a viewer's email has none", async () => {
      await poll(NOW);
      const tokens = ["owner", "admin", "editor"].map((r) => tokenFor(`${r}@agency.test`));
      expect(new Set(tokens).size).toBe(3);
      expect(tokens).not.toContain(null);
      expect(tokenFor("viewer@agency.test")).toBeNull();
      // Only hashes are stored.
      const stored = await db.admin.query("SELECT * FROM supahound.incident_fix_links WHERE tenant_id = $1", [A]);
      for (const t of tokens) expect(JSON.stringify(stored.rows)).not.toContain(t!.split(".")[1]);
    });

    it("changes nothing when opened, marks one incident on Confirm, and works once", async () => {
      await poll(NOW);
      const other = await seedIncident();
      const [incident] = (await list()).filter((i) => i.id !== other);
      const token = tokenFor("editor@agency.test")!;
      for (let n = 0; n < 3; n++) {
        expect(await fixes.previewFixLink(db.app, token, later(1))).toMatchObject({ state: "open", projectName: "Shop", incident: incident!.id });
      }
      expect((await detail(incident!.id))!.status).toBe("open");

      expect(await fixes.redeemFixLink(db.app, token, later(2))).toMatchObject({ state: "done", changed: true, user: u.editor });
      expect(await detail(incident!.id)).toMatchObject({ status: "fixed", fix: { source: "email_link", by: "editor@agency.test" } });
      expect((await detail(other))!.status).toBe("open");
      expect(await audits()).toMatchObject([{ change: "fixed", source: "email_link", by: u.editor }]);

      // Used: after an undo the same link cannot close it again.
      expect(await fixes.redeemFixLink(db.app, token, later(3))).toMatchObject({ state: "done", changed: false });
      await as(u.owner, (tx) => fixes.undoFixed(tx, { project: scope.projectId, incident: incident!.id, by: u.owner, now: later(4) }));
      expect(await fixes.redeemFixLink(db.app, token, later(5))).toMatchObject({ state: "used", changed: false });
      expect((await detail(incident!.id))!.status).toBe("open");
    });

    it("lets only one of two simultaneous Confirm presses through", async () => {
      await poll(NOW);
      const token = tokenFor("owner@agency.test")!;
      const both = await Promise.all([1, 2].map(() => fixes.redeemFixLink(db.app, token, later(1))));
      expect(both.filter((r) => r!.changed)).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    });

    it("stops after 7 days", async () => {
      await poll(NOW);
      const token = tokenFor("owner@agency.test")!;
      const expired = new Date(NOW.getTime() + 7 * DAY);
      expect(await fixes.previewFixLink(db.app, token, new Date(expired.getTime() - 1))).toMatchObject({ state: "open" });
      expect(await fixes.redeemFixLink(db.app, token, expired)).toMatchObject({ state: "expired", changed: false });
      expect(await audits()).toEqual([]);
    });

    it("stops when its person loses the role or leaves", async () => {
      await poll(NOW);
      const editor = tokenFor("editor@agency.test")!;
      const admin = tokenFor("admin@agency.test")!;
      await db.admin.query("UPDATE supahound.project_members SET role = 'viewer' WHERE user_id = $1", [u.editor]);
      await db.admin.query("DELETE FROM supahound.memberships WHERE user_id = $1", [u.admin]);
      for (const t of [editor, admin]) expect(await fixes.redeemFixLink(db.app, t, later(1))).toMatchObject({ state: "role", changed: false });
      expect(await audits()).toEqual([]);
    });

    it("answers a wrong, malformed or cross-workspace token with nothing", async () => {
      await poll(NOW);
      const token = tokenFor("owner@agency.test")!;
      const secret = token.split(".")[1]!;
      for (const bad of ["", "x", `${B}.${secret}`, `${A}.${"A".repeat(43)}`, `${token}x`, `${A}.${secret}' OR 1=1`]) {
        expect(await fixes.previewFixLink(db.app, bad, NOW), bad).toBeNull();
        expect(await fixes.redeemFixLink(db.app, bad, NOW), bad).toBeNull();
      }
    });

    it("leaves no link behind when no email went out, and retention removes expired ones", async () => {
      failing = true;
      await poll(NOW);
      const links = () => db.admin.query("SELECT 1 FROM supahound.incident_fix_links WHERE tenant_id = $1", [A]).then((r) => r.rows.length);
      expect(await links()).toBe(0);
      failing = false;
      await sendPendingAlerts(scope, deps(later(1)));
      expect(await links()).toBe(3);
      await sys(A, (tx) => applyRetention(tx, new Date(NOW.getTime() + 6 * DAY), { deleteHistory: false, historyDays: 30 }));
      expect(await links()).toBe(3);
      await sys(A, (tx) => applyRetention(tx, new Date(NOW.getTime() + 8 * DAY), { deleteHistory: false, historyDays: 30 }));
      expect(await links()).toBe(0);
    });
  });
});
