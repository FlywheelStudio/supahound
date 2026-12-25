import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { sendMarkReminders } from "../../src/alerts/markReminder.js";
import { runDataJob } from "../../src/datacontrols/flow.js";
import * as marks from "../../src/db/normalMarks.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import type { Finding } from "../../src/detectors/finding.js";
import { projectScope, verifiedUserId, type ProjectScope, type TenantId, type UserId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// Marks that end (issue #230, decision 058) against real Postgres with forced RLS: functions and
// buckets, the 90-day end, Keep, and the "Still normal?" email.

const NOW = new Date();
const DAY = 86_400_000;
type F = Pick<Finding, "detector" | "signals" | "evidence">;
const call = (fn: string, role: "anon" | "authenticated" = "anon", burst = false): F => ({
  detector: "rpc_exposure", signals: [role === "anon" ? "definer_rpc_call" : "authenticated_definer_call", ...(burst ? ["rpc_burst"] : [])],
  evidence: { function: fn, role },
});
const list = (bucket: string | null, burst = false): F => ({
  detector: "storage_listing", signals: ["anon_bucket_list", ...(burst ? ["list_burst"] : [])], evidence: { bucket, bucketFingerprint: "f" },
});

describe.skipIf(pgInfo === null)("marks that end", () => {
  const db = useDb();
  let u: Record<"owner" | "admin" | "editor" | "viewer" | "other", UserId>;
  let A: TenantId;
  let B: TenantId;
  let scope: ProjectScope;

  const sys = <T>(fn: Parameters<typeof withTenant<T>>[2], t = A) => withTenant(db.app, t, fn);
  const as = <T>(who: UserId, fn: Parameters<typeof withTenantForUser<T>>[3]) => withTenantForUser(db.app, who, A, fn);

  beforeEach(async () => {
    u = {
      owner: verifiedUserId(randomUUID()), admin: verifiedUserId(randomUUID()), editor: verifiedUserId(randomUUID()),
      viewer: verifiedUserId(randomUUID()), other: verifiedUserId(randomUUID()),
    };
    A = await createWorkspace(db.app, u.owner, "Agency", "owner@agency.test");
    B = await createWorkspace(db.app, u.other, "Other", "owner@other.test");
    scope = projectScope(A, await sys(async (tx) =>
      repo.createProject(tx, { connectionId: await repo.createConnection(tx, db.vault, { label: "s", token: "t" }), supabaseRef: "aaaaaaaaaaaaaaaaaaaa", name: "Shop" })));
    await db.admin.query("UPDATE supahound.projects SET last_polled_at = now() WHERE tenant_id = $1", [A]);
    for (const role of ["admin", "editor", "viewer"] as const) {
      await db.admin.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'member', $3)", [A, u[role], `${role}@agency.test`]);
      await db.admin.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, $4)", [A, scope.projectId, u[role], role]);
    }
  });

  async function incident(...findings: F[]): Promise<string> {
    return sys(async (tx) => {
      const run = await repo.startPollRun(tx, scope.projectId, { start: new Date(NOW.getTime() - 60_000), end: NOW });
      const id = await repo.upsertIncident(tx, scope.projectId, {
        id: null, actor: `x:${randomUUID()}`, status: "open", severity: "medium", detectors: [...new Set(findings.map((f) => f.detector))],
        signals: [...new Set(findings.flatMap((f) => f.signals))], findingCount: findings.length, hits: 5, openedAt: NOW, lastSeenAt: NOW,
      });
      await repo.insertFindings(tx, scope.projectId, run, findings.map((f) => ({
        ...f, severity: "medium" as const, actor: "x", hits: 1, firstSeen: NOW.toISOString(), lastSeen: NOW.toISOString(), incidentId: id,
      })));
      return id;
    });
  }
  const status = (id: string) => sys(async (tx) => (await repo.getIncident(tx, scope.projectId, id, { now: NOW, days: 30 }))!.status);
  const causes = (id: string) => sys((tx) => marks.incidentCauses(tx, scope.projectId, id));
  const mark = (kind: marks.CauseKind, name: string, by = u.owner) => as(by, (tx) => marks.markNormal(tx, scope.projectId, { kind, name }, by));
  const keep = (kind: marks.CauseKind, name: string, by = u.owner) => as(by, (tx) => marks.renewNormal(tx, scope.projectId, { kind, name }, by));
  const listed = (who = u.owner) => as(who, (tx) => marks.listNormalMarks(tx, scope.projectId));
  // Moves a mark so that it ends `days` from now.
  const endsIn = (days: number) => db.admin.query(
    "UPDATE supahound.normal_marks SET marked_at = now() + make_interval(days => $2) - interval '2160 hours', ends_at = now() + make_interval(days => $2) WHERE tenant_id = $1", [A, days]);

  it("covers calls to a marked function; a signed-in mark never covers signed-out calls", async () => {
    const anon = await incident(call("total"));
    const user = await incident(call("total", "authenticated"));
    expect(await causes(anon)).toEqual([{ kind: "function", name: "total" }]);
    expect(await causes(user)).toEqual([{ kind: "user_function", name: "total" }]);
    await mark("user_function", "total");
    expect([await status(anon), await status(user)]).toEqual(["open", "normal"]);
    await as(u.owner, (tx) => marks.removeNormal(tx, scope.projectId, { kind: "user_function", name: "total" }, u.owner));
    await mark("function", "total");
    expect([await status(anon), await status(user)]).toEqual(["normal", "normal"]);
    expect([await causes(anon), await causes(user)]).toEqual([[], []]);
    expect(await status(await incident(call("other")))).toBe("open");
  });

  it("covers listings of a marked bucket, never of one the posture scan did not name", async () => {
    const id = await incident(list("Public files"));
    expect(await causes(id)).toEqual([{ kind: "bucket", name: "Public files" }]);
    await mark("bucket", "Public files");
    expect(await status(id)).toBe("normal");
    expect(await status(await incident(list("other")))).toBe("open");
    const unnamed = await incident(list(null));
    expect([await causes(unnamed), await status(unnamed)]).toEqual([[], "open"]);
  });

  it("still alerts on a burst, and does not offer to mark one", async () => {
    await mark("function", "total");
    await mark("bucket", "files");
    for (const f of [call("total", "anon", true), list("files", true)]) expect(await status(await incident(f))).toBe("open");
    for (const f of [call("new_one", "anon", true), list("new", true)]) expect(await causes(await incident(f))).toEqual([]);
  });

  it("ends after 90 days: the incident opens again, the list and count drop it, and it can be marked again", async () => {
    const id = await incident(call("total"));
    await mark("function", "total");
    const [m] = await listed();
    expect(Math.round((m!.endsAt!.getTime() - Date.now()) / DAY)).toBe(90);
    expect(await mark("function", "total")).toBe("already");
    await endsIn(0);
    expect(await status(id)).toBe("open");
    expect(await listed()).toEqual([]);
    expect(await sys((tx) => marks.countNormalMarks(tx, scope.projectId))).toBe(0);
    expect(await causes(id)).toHaveLength(1);
    expect(await keep("function", "total")).toBe(false);
    expect(await mark("function", "total", u.admin)).toBe("marked");
    expect(await status(id)).toBe("normal");
    expect(await listed()).toMatchObject([{ by: "admin@agency.test" }]);
  });

  it("keeps a mark for 90 more days from now, in the name of the person who kept it", async () => {
    await mark("function", "total");
    await endsIn(5);
    expect(await keep("function", "total", u.admin)).toBe(true);
    const [m] = await listed();
    expect([Math.round((m!.endsAt!.getTime() - Date.now()) / DAY), m!.by]).toEqual([90, "admin@agency.test"]);
    await mark("table", "prices");
    expect(await keep("table", "prices")).toBe(false);
    const audit = await db.admin.query("SELECT detail FROM supahound.audit_log WHERE tenant_id = $1 AND action = 'detection_setting' AND detail->>'setting' = 'normal_mark' ORDER BY created_at", [A]);
    expect(audit.rows.map((r) => r.detail.change)).toEqual(["mark", "renew"]);
  });

  it("the database refuses other roles, another person's name, a longer mark and another tenant", async () => {
    await mark("function", "total");
    for (const who of [u.editor, u.viewer]) {
      await expect(mark("function", "more", who)).rejects.toThrow(/row-level security/);
      expect(await keep("function", "total", who)).toBe(false);
      expect(await as(who, (tx) => marks.removeNormal(tx, scope.projectId, { kind: "function", name: "total" }, who))).toBe(false);
    }
    const insert = (extra: string, by: string) => as(u.owner, (tx) => tx.query(
      `INSERT INTO supahound.normal_marks (tenant_id, project_id, kind, name, marked_by, ends_at) VALUES ($1, $2, 'function', 'x', $3, now() + ${extra})`, [A, scope.projectId, by]));
    await expect(insert("interval '1 day'", u.admin)).rejects.toThrow(/row-level security/);
    await expect(insert("interval '91 days'", u.owner)).rejects.toThrow(/normal_marks_90_days/);
    await expect(as(u.owner, (tx) => tx.query("UPDATE supahound.normal_marks SET marked_by = $2 WHERE tenant_id = $1", [A, u.admin]))).rejects.toThrow(/row-level security/);
    expect(await sys((tx) => tx.query("SELECT 1 FROM supahound.normal_marks"), B)).toEqual([]);
  });

  it("accepts only names the detectors store", () => {
    expect(marks.parseCause("function", "total")).toEqual({ kind: "function", name: "total" });
    expect(marks.parseCause("bucket", "Public files")).toEqual({ kind: "bucket", name: "Public files" });
    for (const [k, n] of [["function", "Total()"], ["user_function", ""], ["function", null], ["bucket", "a\nb"], ["bucket", ""], ["bucket", "a".repeat(64)]]) {
      expect(marks.parseCause(k, n), `${k} ${n}`).toBeNull();
    }
  });

  describe("the Still normal? email", () => {
    const run = async (fail: (to: string) => boolean = () => false) => {
      const sent: { to: string; subject: string; text: string; html: string }[] = [];
      const n = await sendMarkReminders(db.app, A, {
        from: { email: "alerts@supahound.test", name: "S" }, appUrl: "https://app.supahound.test",
        send: async (m) => { if (fail(m.to)) throw new Error("down"); sent.push(m); },
      });
      expect(n).toBe(sent.length);
      return sent;
    };

    it("goes once, in the last week, to the owners and admins, listing every mark that ends", async () => {
      await mark("function", "total");
      await mark("bucket", "<b>files");
      await mark("table", "prices");
      await endsIn(8);
      expect(await run()).toEqual([]);
      await endsIn(6);
      const sent = await run();
      expect(sent.map((m) => m.to).sort()).toEqual(["admin@agency.test", "owner@agency.test"]);
      expect(sent[0]!.subject).toBe("Still normal? 2 marks end soon on Shop");
      expect(sent[0]!.text).toContain("public.total(): ends ");
      expect(sent[0]!.text).not.toContain("prices");
      expect(sent[0]!.text).toContain(`https://app.supahound.test/w/${A}/p/${scope.projectId}/settings/normal`);
      expect(sent[0]!.html).not.toContain("<b>files");
      expect(await run()).toEqual([]);
      // Kept, then near its new end: a new reminder.
      await keep("function", "total");
      await db.admin.query("DELETE FROM supahound.normal_marks WHERE kind = 'bucket'");
      await endsIn(3);
      expect((await run())[0]!.subject).toBe("Still normal? A mark ends soon on Shop");
    });

    it("tries again the next day only when no email went out", async () => {
      await mark("function", "total");
      await endsIn(6);
      expect(await run(() => true)).toEqual([]);
      expect(await run((to) => to.startsWith("admin"))).toHaveLength(1);
      expect(await run()).toEqual([]);
    });

    it("is not sent for a project that is paused, not checked, or has alert emails off", async () => {
      await mark("function", "total");
      await endsIn(6);
      const set = (sql: string) => db.admin.query(`UPDATE supahound.projects SET ${sql} WHERE tenant_id = $1`, [A]);
      for (const [off, on] of [["paused = true", "paused = false"], ["email_alerts = 'off'", "email_alerts = 'low'"], ["last_polled_at = now() - interval '2 days'", "last_polled_at = now()"]]) {
        await set(off!);
        expect(await run(), off).toEqual([]);
        await set(on!);
      }
      expect(await run()).toHaveLength(2);
    });

    it("the daily data job deletes ended marks and keeps live ones", async () => {
      await mark("function", "total");
      await endsIn(1);
      await runDataJob(db.app, A, new Date());
      expect(await listed()).toHaveLength(1);
      await endsIn(-1);
      await runDataJob(db.app, A, new Date());
      expect((await db.admin.query("SELECT 1 FROM supahound.normal_marks WHERE tenant_id = $1", [A])).rows).toEqual([]);
    });
  });
});
