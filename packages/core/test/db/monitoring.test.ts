import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as repo from "../../src/db/repo.js";
import { markDisconnected } from "../../src/db/connections.js";
import { withTenant } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import { ownershipFromColumns } from "../../src/ownership/ownership.js";
import { monitoringStatus } from "../../src/status/monitoring.js";
import { projectScope, verifiedUserId, type ConnectionId, type ProjectScope } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// Issue #212: the stored facts behind a project's monitoring status.

const NOW = new Date("2026-12-01T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

describe.skipIf(pgInfo === null)("monitoring facts", () => {
  const db = useDb();
  const owner = verifiedUserId(randomUUID());
  let a: ProjectScope;
  let b: ProjectScope;
  let connection: ConnectionId;

  async function onboard(name: string): Promise<{ scope: ProjectScope; connection: ConnectionId }> {
    const t = await createWorkspace(db.app, owner, name);
    return withTenant(db.app, t, async (tx) => {
      const conn = await repo.createConnection(tx, db.vault, { label: name, token: `token-${randomUUID()}` });
      const p = await repo.createProject(tx, { connectionId: conn, supabaseRef: "abcdefghijklmnopqrst", name });
      await repo.setOwnership(tx, p, ownershipFromColumns({ notes: ["user_id"] }));
      return { scope: projectScope(t, p), connection: conn };
    });
  }

  // A run written as the admin so tests can place it in time. `minutes`: how long ago it started.
  async function run(s: ProjectScope, minutes: number, r: { status?: string; error?: string; templates?: number; blind?: string[] } = {}) {
    const status = r.status ?? "ok";
    await db.admin.query(
      `INSERT INTO supahound.poll_runs (tenant_id, project_id, window_start, window_end, status, started_at, finished_at, error_code, templates, unassessed_detectors)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [s.tenantId, s.projectId, ago(minutes + 3), ago(minutes + 2), status, ago(minutes), status === "running" ? null : ago(minutes),
        r.error ?? null, r.templates ?? 0, r.blind ?? []],
    );
  }

  // Read as the signed-in owner, the way the pages do.
  const facts = async (s: ProjectScope) =>
    withTenantForUser(db.app, owner, s.tenantId, async (tx) => (await repo.listProjects(tx)).find((p) => p.id === s.projectId)!.monitoring);

  beforeEach(async () => {
    ({ scope: a, connection } = await onboard("Agency"));
    ({ scope: b } = await onboard("Client"));
  });

  it("keeps the last checked window and the failure behind a poll that is still running", async () => {
    await run(a, 30);
    await run(a, 2, { status: "unable_to_assess", error: "rate_limited" });
    await run(a, 0, { status: "running" });
    const f = await facts(a);
    expect(f).toMatchObject({ checkedThrough: ago(32), lastFinished: { status: "unable_to_assess", errorCode: "rate_limited", at: ago(2) } });
    expect(monitoringStatus(f, NOW, false)).toMatchObject({ state: "not_monitoring", cause: "rate_limited" });
    // The other tenant's project is untouched.
    expect(await facts(b)).toMatchObject({ checkedThrough: null, lastFinished: null });
  });

  it("carries why the connection stopped", async () => {
    const disconnect = (reason: "user" | "revoked") =>
      withTenant(db.app, a.tenantId, (tx) => markDisconnected(tx, connection, NOW, reason, null));
    await disconnect("revoked");
    expect(await facts(a)).toMatchObject({ paused: true, disconnectReason: "revoked" });
    expect(await facts(b)).toMatchObject({ paused: false, disconnectReason: null });
  });

  it("calls a caller field blind after 3 flagged windows, and not once a caller was seen", async () => {
    await run(a, 5, { blind: ["cross_tenant", "service_role_misuse"] });
    await run(a, 4, { blind: ["cross_tenant"] });
    expect((await facts(a)).callerBlind).toEqual([]);
    await run(a, 3, { blind: ["cross_tenant"] });
    expect((await facts(a)).callerBlind).toEqual(["cross_tenant"]);
    await run(a, 2, { templates: 4 });
    expect((await facts(a)).callerBlind).toEqual([]);
  });

  it("says when several of the latest polls could not check all the traffic, and clears soon after", async () => {
    await run(a, 30, { templates: 4, blind: ["exposed_read"] });
    await run(a, 29, { templates: 4, blind: ["exposed_read", "cross_tenant"] });
    expect((await facts(a)).notAllRead).toEqual([]);
    await run(a, 28, { templates: 4, blind: ["exposed_read"] });
    expect((await facts(a)).notAllRead).toEqual(["exposed_read"]);
    expect((await facts(a)).callerBlind).toEqual([]);
    for (let m = 27; m > 19; m--) await run(a, m, { templates: 4 });
    expect((await facts(a)).notAllRead).toEqual([]);
  });

  it("reads billing as the scheduler does: a pollable status or a staff exemption", async () => {
    const set = (sql: string) => db.admin.query(`INSERT INTO supahound.billing_accounts (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING`, [a.tenantId])
      .then(() => db.admin.query(`UPDATE supahound.billing_accounts SET ${sql} WHERE tenant_id = $1`, [a.tenantId]));
    expect((await facts(a)).pollable).toBe(false);
    await set("status = 'trialing'");
    expect((await facts(a)).pollable).toBe(true);
    await set("status = 'canceled'");
    expect((await facts(a)).pollable).toBe(false);
    await set(`exempt_owner = '${owner}', exempt_at = now()`);
    expect((await facts(a)).pollable).toBe(true);
    expect((await facts(b)).pollable).toBe(false);
  });

  it("knows whether ownership and posture ever loaded", async () => {
    expect(await facts(a)).toMatchObject({ ownershipLoaded: true, postureLoadedAt: null });
    await db.admin.query("INSERT INTO supahound.posture_scans (tenant_id, project_id, catalog_scanned_at) VALUES ($1, $2, $3)", [a.tenantId, a.projectId, ago(60)]);
    expect((await facts(a)).postureLoadedAt).toEqual(ago(60));
  });
});
