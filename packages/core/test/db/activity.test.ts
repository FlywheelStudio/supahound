import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { ACTIVITY_HOURS, alertsEmailed, checkedSeconds, hourlyActivity, incidentStats } from "../../src/db/activity.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { projectScope, tenantId, type ProjectScope } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// Issue #219: the dashboard's hourly activity and 30-day incident numbers.

const NOW = new Date("2026-12-01T12:30:00Z");
const at = (iso: string) => new Date(`2026-12-01T${iso}:00Z`);

describe.skipIf(pgInfo === null)("dashboard activity", () => {
  const db = useDb();
  let a: ProjectScope;
  let b: ProjectScope;

  async function onboard(name: string): Promise<ProjectScope> {
    const t = tenantId(randomUUID());
    return withTenant(db.app, t, async (tx) => {
      await repo.createTenant(tx, name);
      const conn = await repo.createConnection(tx, db.vault, { label: name, token: `token-${randomUUID()}` });
      return projectScope(t, await repo.createProject(tx, { connectionId: conn, supabaseRef: "abcdefghijklmnopqrst", name }));
    });
  }
  // A run starts two minutes after its window ends, as a real poll does.
  const run = (s: ProjectScope, start: Date, end: Date, requests: number | null, status = "ok") => db.admin.query(
    `INSERT INTO supahound.poll_runs (tenant_id, project_id, window_start, window_end, status, started_at, finished_at, edge_requests)
     VALUES ($1, $2, $3, $4, $5, $4::timestamptz + interval '2 minutes', $4::timestamptz + interval '2 minutes', $6)`,
    [s.tenantId, s.projectId, start, end, status, requests],
  );
  const hours = (s: ProjectScope) => withTenant(db.app, s.tenantId, (tx) => hourlyActivity(tx, s.projectId, NOW));
  const hour = async (s: ProjectScope, start: string) => (await hours(s)).find((h) => h.start.getTime() === at(start).getTime())!;

  beforeEach(async () => {
    a = await onboard("Agency");
    b = await onboard("Client");
  });

  it("returns 24 clock hours, the newest in progress, with unchecked hours empty", async () => {
    const h = await hours(a);
    expect(h).toHaveLength(ACTIVITY_HOURS);
    expect([h[0]!.start, h[23]!.start]).toEqual([new Date("2026-11-30T13:00:00Z"), at("12:00")]);
    expect(h.every((x) => x.checkedSeconds === 0 && x.requests === null && !x.spread)).toBe(true);
  });

  it("adds up a project's ok windows, and nobody else's", async () => {
    await run(a, at("10:00"), at("10:01"), 5);
    await run(a, at("10:01"), at("10:02"), 7);
    await run(a, at("10:02"), at("10:03"), 100, "unable_to_assess");
    await run(b, at("10:02"), at("10:03"), 1000);
    // RLS hides the other tenant; the query itself must keep to the project within a tenant.
    const sibling = await withTenant(db.app, a.tenantId, async (tx) => {
      const conn = await repo.createConnection(tx, db.vault, { label: "Second", token: "token-second" });
      return projectScope(a.tenantId, await repo.createProject(tx, { connectionId: conn, supabaseRef: "secondrefsecondref02", name: "Second" }));
    });
    await run(sibling, at("10:02"), at("10:03"), 1000);
    expect(await hour(a, "10:00")).toMatchObject({ checkedSeconds: 120, requests: 12, spread: false });
  });

  it("splits a window at the hour, and marks a long catch-up as spread", async () => {
    await run(a, at("08:59"), at("09:01"), 10);
    expect([(await hour(a, "08:00")).requests, (await hour(a, "09:00")).requests]).toEqual([5, 5]);
    await run(a, at("09:01"), at("11:01"), 1200);
    expect(await hour(a, "10:00")).toMatchObject({ checkedSeconds: 3600, requests: 600, spread: true });
    expect((await hour(a, "08:00")).spread).toBe(false);
  });

  it("keeps an uncounted window apart from a window with no requests", async () => {
    await run(a, at("07:00"), at("07:01"), null);
    await run(a, at("08:00"), at("08:01"), 0);
    expect(await hour(a, "07:00")).toMatchObject({ checkedSeconds: 60, requests: null });
    expect(await hour(a, "08:00")).toMatchObject({ checkedSeconds: 60, requests: 0 });
  });

  it("counts incidents opened in the period, and the last activity in it", async () => {
    const incident = (s: ProjectScope, opened: Date, last: Date) => withTenant(db.app, s.tenantId, (tx) => repo.upsertIncident(tx, s.projectId, {
      id: null, actor: randomUUID(), status: "open", severity: "low", detectors: ["cross_tenant"], signals: ["other_owner"], findingCount: 1, hits: 1, openedAt: opened, lastSeenAt: last,
    }));
    const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
    const stats = (s: ProjectScope) => withTenant(db.app, s.tenantId, (tx) => incidentStats(tx, s.projectId, 30, NOW));
    expect(await stats(a)).toEqual({ opened: 0, lastSeenAt: null });
    await incident(a, daysAgo(60), daysAgo(45));
    expect(await stats(a)).toEqual({ opened: 0, lastSeenAt: null });
    await incident(a, daysAgo(40), daysAgo(5)); // opened before the period, still active in it
    await incident(a, daysAgo(10), daysAgo(9));
    await incident(b, daysAgo(1), daysAgo(1));
    expect(await stats(a)).toEqual({ opened: 1, lastSeenAt: daysAgo(5) });
  });

  // A second project of the same tenant: RLS does not hide it, so the query itself must.
  const secondProject = () => withTenant(db.app, a.tenantId, async (tx) => {
    const conn = await repo.createConnection(tx, db.vault, { label: "Second", token: "token-second" });
    return projectScope(a.tenantId, await repo.createProject(tx, { connectionId: conn, supabaseRef: "secondrefsecondref02", name: "Second" }));
  });

  it("adds up the checked time inside the span, for this project's ok polls only", async () => {
    const checked = (since: Date) => withTenant(db.app, a.tenantId, (tx) => checkedSeconds(tx, a.projectId, since, NOW));
    expect(await checked(at("08:00"))).toBe(0);
    await run(a, at("07:00"), at("08:10"), 5); // 10 minutes of it inside
    await run(a, at("09:00"), at("09:05"), null);
    await run(a, at("09:05"), at("09:30"), 5, "unable_to_assess");
    await run(await secondProject(), at("10:00"), at("11:00"), 5);
    expect(await checked(at("08:00"))).toBe(15 * 60);
    expect(await checked(at("08:30"))).toBe(5 * 60);
  });

  it("counts incident alerts that reached someone, not other emails, failures or other projects", async () => {
    const audit = (s: ProjectScope, detail: Record<string, unknown>, when = NOW, action = "alert_email") => db.admin.query(
      "INSERT INTO supahound.audit_log (tenant_id, project_id, action, detail, created_at) VALUES ($1, $2, $3, $4, $5)",
      [s.tenantId, s.projectId, action, JSON.stringify(detail), when],
    );
    const incident = { incident_id: randomUUID() };
    await audit(a, { ...incident, outcome: "sent" });
    await audit(a, { ...incident, outcome: "partial" });
    for (const outcome of ["failed", "no_recipients", "repeat_suppressed"]) await audit(a, { ...incident, outcome });
    await audit(a, { kind: "monitoring_stopped", outcome: "sent" });
    await audit(a, { ...incident, outcome: "sent" }, NOW, "logs_query");
    await audit(a, { ...incident, outcome: "sent" }, new Date("2026-10-31T12:00:00Z"));
    await audit(await secondProject(), { ...incident, outcome: "sent" });
    expect(await withTenant(db.app, a.tenantId, (tx) => alertsEmailed(tx, a.projectId, 30, NOW))).toBe(2);
  });
});
