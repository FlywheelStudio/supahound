import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { countDailyUsage } from "../../src/billing/usage.js";
import * as billing from "../../src/db/billing.js";
import * as repo from "../../src/db/repo.js";
import { withInvite, withTenant, type TenantTx } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import { verifiedUserId, type ProjectId, type TenantId, type UserId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// Decision 051: what the database refuses by role, whatever the app code does, and what an invite
// token reaches. Raw SQL through the same entry points the app uses.

const user = () => verifiedUserId(randomUUID());
const DENIED = /row-level security|permission denied|only a workspace owner|at least one owner|for themselves/;

describe.skipIf(pgInfo === null)("role-gated writes", () => {
  const db = useDb();
  const u = { owner: user(), admin: user(), editor: user() };
  let t: TenantId;
  let p: ProjectId;
  let connection: string;

  // Rows changed as this person, rolled back; "denied" when Postgres refuses.
  const attempt = async (who: UserId | null, sql: string, params: unknown[] = []): Promise<number | "denied"> => {
    let n = 0;
    const undo = new Error("undo");
    const fn = async (tx: TenantTx) => {
      n = (await tx.query(sql, params)).length;
      throw undo;
    };
    try {
      await (who ? withTenantForUser(db.app, who, t, fn) : withTenant(db.app, t, fn));
    } catch (err) {
      if (err === undo) return n;
      if (DENIED.test((err as Error).message)) return "denied";
      throw err;
    }
    return n;
  };
  const byRole = async (sql: string, params: unknown[] = []) => ({
    owner: await attempt(u.owner, sql, params), admin: await attempt(u.admin, sql, params), member: await attempt(u.editor, sql, params), system: await attempt(null, sql, params),
  });

  beforeAll(async () => {
    t = await createWorkspace(db.app, u.owner, "Roles");
    await withTenant(db.app, t, async (tx) => {
      connection = await repo.createConnection(tx, db.vault, { label: "org", token: "tok" });
      p = await repo.createProject(tx, { connectionId: connection as never, supabaseRef: "rolewritesaaaaaaaaaa", name: "App" });
      await tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [t, u.admin, u.editor]);
      await tx.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, 'editor')", [t, p, u.editor]);
      await billing.acceptBillingTerms(tx, "v1", new Date());
      await repo.startPollRun(tx, p, { start: new Date(Date.now() - 60_000), end: new Date() });
      await billing.saveDailyUsage(tx, p, "2026-11-01", 5);
    });
  });

  it("memberships: owners add people and change roles; others only their own address", async () => {
    expect(await byRole("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member') RETURNING 1", [t, randomUUID()]))
      .toEqual({ owner: 1, admin: "denied", member: "denied", system: 1 });
    expect(await byRole("UPDATE supahound.memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2 RETURNING 1", [t, u.editor]))
      .toEqual({ owner: 1, admin: 0, member: "denied", system: 1 });
    expect(await attempt(u.admin, "UPDATE supahound.memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = $2 RETURNING 1", [t, u.admin])).toBe("denied");
    expect(await attempt(u.editor, "UPDATE supahound.memberships SET email = 'me@app.test' WHERE tenant_id = $1 AND user_id = $2 RETURNING 1", [t, u.editor])).toBe(1);
  });

  it("memberships: the last owner stays, and a member with a project role is not removed directly", async () => {
    expect(await attempt(u.owner, "DELETE FROM supahound.memberships WHERE tenant_id = $1 AND user_id = $2 RETURNING 1", [t, u.owner])).toBe("denied");
    expect(await attempt(u.owner, "UPDATE supahound.memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2 RETURNING 1", [t, u.owner])).toBe("denied");
    expect(await byRole("DELETE FROM supahound.memberships WHERE tenant_id = $1 AND user_id = $2 RETURNING 1", [t, u.editor]))
      .toEqual({ owner: 1, admin: 0, member: 0, system: 1 });
  });

  it("nobody adds themselves to a workspace that has members", async () => {
    const outsider = user();
    const client = await db.app.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [t, outsider]);
      await expect(client.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')", [t, outsider])).rejects.toThrow(/row-level security/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("workspace settings, billing, connections and projects: owners and admins", async () => {
    const admins = { owner: 1, admin: 1, member: "denied", system: 1 };
    const adminsUpdate = { owner: 1, admin: 1, member: 0, system: 1 };
    expect(await byRole("UPDATE supahound.tenants SET name = 'New' WHERE id = $1 RETURNING 1", [t])).toEqual(adminsUpdate);
    expect(await byRole("UPDATE supahound.billing_accounts SET terms_version = 'v2' WHERE tenant_id = $1 RETURNING 1", [t])).toEqual(adminsUpdate);
    expect(await byRole("INSERT INTO supahound.projects (tenant_id, connection_id, supabase_ref, name) VALUES ($1, $2, 'anotherrefaaaaaaaaaa', 'x') RETURNING 1", [t, connection])).toEqual(admins);
    expect(await byRole(
      `INSERT INTO supahound.scan_domains (tenant_id, apex, verification_token, token_expires_at) VALUES ($1, 'acme-roles.com', $2, now() + interval '1 day') RETURNING 1`,
      [t, "a".repeat(32)])).toEqual(admins);
  });

  it("billing: nobody in the app sets Enterprise, and an exemption is an owner's own", async () => {
    expect(await byRole("UPDATE supahound.billing_accounts SET enterprise_at = now() WHERE tenant_id = $1 RETURNING 1", [t]))
      .toEqual({ owner: "denied", admin: "denied", member: "denied", system: "denied" });
    const exempt = "UPDATE supahound.billing_accounts SET exempt_owner = $2, exempt_at = now() WHERE tenant_id = $1 RETURNING 1";
    expect(await attempt(u.owner, exempt, [t, u.owner])).toBe(1);
    expect(await attempt(u.admin, exempt, [t, u.admin])).toBe("denied");
    expect(await attempt(u.admin, exempt, [t, u.owner])).toBe("denied");
  });

  it("detection data is written by the system only", async () => {
    const system = { owner: 0, admin: 0, member: 0, system: 1 };
    expect(await byRole("UPDATE supahound.poll_runs SET error_code = 'x' WHERE tenant_id = $1 RETURNING 1", [t])).toEqual(system);
    expect(await byRole("DELETE FROM supahound.poll_runs WHERE tenant_id = $1 RETURNING 1", [t])).toEqual(system);
    expect(await byRole("UPDATE supahound.project_usage SET requests = 0 WHERE tenant_id = $1 RETURNING 1", [t])).toEqual(system);
    expect(await byRole(
      `INSERT INTO supahound.incidents (tenant_id, project_id, actor, severity, status, detectors, signals, finding_count, hits, opened_at, last_seen_at)
       VALUES ($1, $2, 'user:x', 'low', 'open', '{}', '{}', 1, 1, now(), now()) RETURNING 1`, [t, p])).toEqual({ owner: "denied", admin: "denied", member: "denied", system: 1 });
  });

  it("keeps the record of a scan authorization, and the identity of its domain", async () => {
    const id = await withTenant(db.app, t, async (tx) => {
      const [d] = await tx.query<{ id: string }>(
        "INSERT INTO supahound.scan_domains (tenant_id, apex, verification_token, token_expires_at) VALUES ($1, 'acme-kept.com', $2, now() + interval '1 day') RETURNING id", [t, "b".repeat(32)]);
      await tx.query("INSERT INTO supahound.scan_authorizations (tenant_id, domain_id, tos_version, email) VALUES ($1, $2, 'v1', 'a@acme-kept.com')", [t, d!.id]);
      return d!.id;
    });
    await expect(withTenant(db.app, t, (tx) => tx.query("DELETE FROM supahound.scan_domains WHERE id = $1", [id]))).rejects.toThrow(/foreign key/);
    expect(await attempt(null, "UPDATE supahound.scan_domains SET apex = 'other.com' WHERE id = $1 RETURNING 1", [id])).toBe("denied");
    expect(await attempt(null, "UPDATE supahound.scan_domains SET verified_at = now() WHERE id = $1 RETURNING 1", [id])).toBe(1);
  });

  it("an invite token reaches its invite and project, and writes only for the person accepting", async () => {
    const guest = user();
    const hash = "d".repeat(64);
    await withTenant(db.app, t, (tx) => tx.query(
      `INSERT INTO supahound.project_invites (tenant_id, project_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, 'g@new.test', 'viewer', $3, $4, now() + interval '1 day'), ($1, $2, 'h@new.test', 'viewer', $5, $4, now() + interval '1 day')`,
      [t, p, hash, u.owner, "e".repeat(64)]));
    const invite = <T>(tokenHash: string, fn: (tx: TenantTx) => Promise<T>) => withInvite(db.app, t, { tokenHash, user: guest }, fn);
    const count = (tx: TenantTx, table: string) => tx.query(`SELECT 1 FROM supahound.${table}`).then((r) => r.length);

    await invite(hash, async (tx) => {
      expect([await count(tx, "project_invites"), await count(tx, "projects"), await count(tx, "memberships")]).toEqual([1, 1, 1]);
      for (const table of ["connections", "poll_runs", "billing_accounts", "tenants", "audit_log", "project_usage"]) expect(await count(tx, table), table).toBe(0);
      expect(await tx.query("UPDATE supahound.projects SET name = 'x' RETURNING 1")).toEqual([]);
    });
    await invite("f".repeat(64), async (tx) => {
      for (const table of ["project_invites", "projects", "memberships", "project_members"]) expect(await count(tx, table), table).toBe(0);
    });
    const add = (who: string, role: string) => invite(hash, (tx) =>
      tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)", [t, who, role]));
    await expect(add(guest, "owner")).rejects.toThrow(/row-level security/);
    await expect(add(randomUUID(), "member")).rejects.toThrow(/row-level security/);
  });
});

describe.skipIf(pgInfo === null)("usage and tiers with missing days", () => {
  const db = useDb();
  const day = (back: number) => new Date(Date.UTC(2026, 10, 30 - back)).toISOString().slice(0, 10);

  async function project(refs: string[]) {
    const t = await createWorkspace(db.app, user(), "Usage");
    const ids = await withTenant(db.app, t, async (tx) => {
      const c = await repo.createConnection(tx, db.vault, { label: "org", token: "tok" });
      const out: ProjectId[] = [];
      for (const r of refs) out.push(await repo.createProject(tx, { connectionId: c, supabaseRef: r, name: r }));
      return out;
    });
    return { t, ids };
  }

  it("lowers a tier only when the counted days show it", async () => {
    const { t, ids: [p] } = await project(["usagetieraaaaaaaaaaa"]);
    const set = async (days: number, each: number) => {
      await db.admin.query("DELETE FROM supahound.project_usage WHERE tenant_id = $1", [t]);
      return withTenant(db.app, t, async (tx) => {
        for (let i = 0; i < days; i++) await billing.saveDailyUsage(tx, p!, day(i), each);
        return (await billing.refreshProjectTiers(tx, day(0)))[0]!.tier;
      });
    };
    expect(await set(30, 40_000)).toBe("pro");
    expect(await set(10, 40_000)).toBe("pro"); // 400,000 counted; the pace is still above the line.
    expect(await set(0, 0)).toBe("pro");
    expect(await set(10, 1_000)).toBe("starter");
    expect(await set(10, 40_000)).toBe("starter"); // Never raised on an estimate.
  });

  it("counts a project whose removal is scheduled until it stops", async () => {
    const { t, ids } = await project(["usageactiveaaaaaaaaa", "usageendedaaaaaaaaaa"]);
    const now = new Date("2026-11-30T00:20:00Z");
    const schedule = (id: ProjectId, days: number) => db.admin.query(
      `UPDATE supahound.projects SET removal_requested_at = $2::timestamptz - interval '10 days', active_until = $2::timestamptz + make_interval(days => $3),
         delete_after = $2::timestamptz + make_interval(days => $3) + interval '168 hours', removal_source = 'user' WHERE id = $1`, [id, now, days]);
    await schedule(ids[0]!, 5);
    await schedule(ids[1]!, -1);
    const asked: string[] = [];
    await countDailyUsage(t, { app: db.app, vault: db.vault, now: () => now, queryLogs: async (q) => { asked.push(q.projectRef); return [{ requests: "7" }]; } });
    expect(asked).toEqual(["usageactiveaaaaaaaaa"]);
  });
});
