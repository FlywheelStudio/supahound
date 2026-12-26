import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runDataJob } from "../../src/datacontrols/flow.js";
import * as repo from "../../src/db/repo.js";
import { parseSignupAnswers, type SignupAnswers } from "../../src/db/signupAnswers.js";
import { withTenant } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import { verifiedUserId, type TenantId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

const ANSWERS: SignupAnswers = { role: "vibe_coder", businessType: "personal", companySize: "1" };
const user = () => verifiedUserId(randomUUID());

describe("parseSignupAnswers", () => {
  it("takes only values on the lists, and all three", () => {
    expect(parseSignupAnswers(ANSWERS)).toEqual(ANSWERS);
    for (const bad of [{ role: "ceo" }, { role: null }, { businessType: "" }, { companySize: "2-10" }, { companySize: 1 }]) {
      expect(parseSignupAnswers({ ...ANSWERS, ...bad }), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe.skipIf(pgInfo === null)("sign-up answers (decision 053)", () => {
  const db = useDb();
  const stored = async (tenant: TenantId) =>
    (await db.admin.query("SELECT answered_by, role, business_type, company_size FROM supahound.signup_answers WHERE tenant_id = $1", [tenant])).rows;

  it("saves the answers with the workspace, and no row when nothing was asked", async () => {
    const me = user();
    const asked = await createWorkspace(db.app, me, "Asked", "asked@example.com", ANSWERS);
    expect(await stored(asked)).toEqual([{ answered_by: me, role: "vibe_coder", business_type: "personal", company_size: "1" }]);
    expect(await stored(await createWorkspace(db.app, user(), "Not asked", null))).toEqual([]);
  });

  it("creates no workspace when an answer is refused by the database", async () => {
    const me = user();
    await expect(createWorkspace(db.app, me, "Bad", null, { ...ANSWERS, role: "ceo" as never })).rejects.toThrow(/check constraint/);
    expect((await db.admin.query("SELECT 1 FROM supahound.memberships WHERE user_id = $1", [me])).rows).toEqual([]);
  });

  it("shows the answers to the owner only; nobody signed in changes, deletes or forges them", async () => {
    const owner = user();
    const admin = user();
    const tenant = await createWorkspace(db.app, owner, "Roles", null, ANSWERS);
    await db.admin.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'admin')", [tenant, admin]);
    const as = <T>(u: typeof owner, sql: string, params: unknown[] = []) => withTenantForUser(db.app, u, tenant, (tx) => tx.query(sql, params)) as Promise<T[]>;
    expect(await as(owner, "SELECT role FROM supahound.signup_answers")).toEqual([{ role: "vibe_coder" }]);
    expect(await as(admin, "SELECT role FROM supahound.signup_answers")).toEqual([]);
    expect(await as(owner, "DELETE FROM supahound.signup_answers RETURNING tenant_id")).toEqual([]);
    await expect(as(owner, "UPDATE supahound.signup_answers SET role = 'sales'")).rejects.toThrow(/permission denied/);

    const empty = await createWorkspace(db.app, owner, "Empty", null);
    await expect(withTenantForUser(db.app, owner, empty, (tx) => tx.query(
      "INSERT INTO supahound.signup_answers (tenant_id, answered_by, role, business_type, company_size) VALUES ($1, $2, 'sales', 'software', '1')", [empty, admin],
    ))).rejects.toThrow(/row-level security/);
  });

  it("deletes the answers 12 months after sign-up only when the workspace watches no project", async () => {
    const make = async (name: string, answeredAt: string, watched: boolean) => {
      const tenant = await createWorkspace(db.app, user(), name, null, ANSWERS);
      await db.admin.query("UPDATE supahound.signup_answers SET answered_at = $2 WHERE tenant_id = $1", [tenant, answeredAt]);
      if (watched) {
        await withTenant(db.app, tenant, async (tx) => {
          const connectionId = await repo.createConnection(tx, db.vault, { label: "Supabase", token: "t" });
          await repo.createProject(tx, { connectionId, supabaseRef: "signupanswersref0001", name: "App" });
        });
      }
      return tenant;
    };
    const now = new Date("2027-12-26T00:00:00Z");
    const unused = await make("Unused", "2026-12-26T00:00:00Z", false);
    const recent = await make("Recent", "2026-12-26T00:00:01Z", false);
    const active = await make("Active", "2026-01-01T00:00:00Z", true);

    const listed = await repo.dataJobTenants(db.scheduler, now);
    expect([listed.includes(unused), listed.includes(recent)]).toEqual([true, false]);
    for (const t of [unused, recent, active]) await runDataJob(db.app, t, now);
    expect([(await stored(unused)).length, (await stored(recent)).length, (await stored(active)).length]).toEqual([0, 1, 1]);
    expect(await repo.dataJobTenants(db.scheduler, now)).not.toContain(unused);
  });
});
