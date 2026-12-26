import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { claimEmail, onboardingEmailTenants } from "../../src/db/onboardingEmails.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { withTenantForUser } from "../../src/db/user.js";
import { runOnboardingEmails, sendFirstScan, type OnboardingDeps } from "../../src/onboarding/flow.js";
import type { OutgoingEmail } from "../../src/poller/pollProject.js";
import { projectScope, tenantId, verifiedUserId, type TenantId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// Follow-up emails (decision 057): what is due, to whom, and never twice.

const NOW = new Date("2026-12-25T12:10:00Z");
const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000);

describe.skipIf(pgInfo === null)("follow-up emails", () => {
  const db = useDb();
  let tenant: TenantId;
  let owner: string;
  let sent: OutgoingEmail[];
  let fail: (to: string) => boolean;
  const deps = (): OnboardingDeps => ({
    app: db.app,
    alerts: {
      from: { email: "alerts@supahound.test", name: "Supahound alerts" }, appUrl: "https://app.supahound.test",
      send: async (m) => { if (fail(m.to)) throw new Error("send failed"); sent.push(m); },
    },
  });
  const run = (now = NOW) => runOnboardingEmails(deps(), tenant, now);
  const sql = (q: string, params: unknown[] = []) => db.admin.query(q, [tenant, ...params]);
  const billing = (cardAt: Date | null, trialEnd: Date | null) => sql(
    `INSERT INTO supahound.billing_accounts (tenant_id, billing_model, status, card_verified_at, trial_end) VALUES ($1, 'project', 'none', $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE SET billing_model = 'project', card_verified_at = $2, trial_end = $3`, [cardAt, trialEnd]);
  const connect = () => withTenant(db.app, tenant, (tx) => repo.createConnection(tx, db.vault, { label: "Supabase", token: "t" }));
  const addProject = async (tier = "starter") => {
    const connection = await connect();
    const ref = randomUUID().replace(/-/g, "").slice(0, 20);
    const id = await withTenant(db.app, tenant, (tx) => repo.createProject(tx, { connectionId: connection, supabaseRef: ref, name: "Shop" }));
    await sql("UPDATE supahound.projects SET billing_tier = $3 WHERE tenant_id = $1 AND id = $2", [id, tier]);
    return id;
  };

  beforeEach(async () => {
    sent = [];
    fail = () => false;
    tenant = tenantId(randomUUID());
    owner = randomUUID();
    await withTenant(db.app, tenant, async (tx) => {
      await repo.createTenant(tx, "Acme");
      for (const [u, role] of [[owner, "owner"], [randomUUID(), "admin"], [randomUUID(), "member"]]) {
        await tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, $3, $4)", [tenant, u, role, `${role}@acme.test`]);
      }
    });
    await sql("UPDATE supahound.tenants SET created_at = $2 WHERE id = $1", [hours(-25)]);
  });

  describe("setup unfinished", () => {
    it("reminds the owner once, with a link to the step they stopped at", async () => {
      await run();
      expect(sent.map((m) => m.to)).toEqual(["owner@acme.test"]);
      expect(sent[0]!.text).toContain(`Add a card: https://app.supahound.test/w/${tenant}/billing\n`);
      await run(hours(1));
      await run(hours(30));
      expect(sent).toHaveLength(1);
    });

    it("links to Connect Supabase, then to the project picker", async () => {
      await billing(hours(-24), hours(24 * 36));
      await run();
      expect(sent[0]!.text).toContain(`Connect Supabase: https://app.supahound.test/w/${tenant}\n`);
      await sql("DELETE FROM supahound.onboarding_emails WHERE tenant_id = $1");
      await connect();
      await run();
      expect(sent[1]!.text).toContain(`Choose projects: https://app.supahound.test/w/${tenant}/projects\n`);
    });

    it("says nothing before 24 hours, after 72, once a project is watched, or when the workspace closed", async () => {
      await run(hours(-2)); // 23 hours old
      await run(hours(47)); // 72 hours old
      await billing(hours(-24), hours(24 * 6));
      await addProject();
      await run();
      expect(sent).toEqual([]);
      await sql("DELETE FROM supahound.projects WHERE tenant_id = $1");
      await sql(`INSERT INTO supahound.account_closures (tenant_id, closed_at, closed_by, access_ends_at, purge_after) VALUES ($1, now(), $2, now(), now() + interval '30 days')`, [owner]);
      await run();
      expect(sent).toEqual([]);
    });
  });

  describe("trial ending", () => {
    beforeEach(() => sql("UPDATE supahound.tenants SET created_at = $2 WHERE id = $1", [hours(-24 * 10)]));

    it("tells owners and admins the date and price once, 2 days before", async () => {
      await billing(hours(-24 * 5), hours(48));
      await addProject();
      await addProject("pro");
      await run(hours(-1));
      expect(sent).toEqual([]);
      await run();
      expect(sent.map((m) => m.to)).toEqual(["admin@acme.test", "owner@acme.test"]);
      expect(sent[0]!.subject).toBe("Your Supahound trial ends on 2026-12-27");
      expect(sent[0]!.text).toContain("$118.99 a month");
      await run(hours(1));
      expect(sent).toHaveLength(2);
    });

    it("says nothing when nothing will be charged: no watched project, a staff workspace, or a trial already over", async () => {
      await billing(hours(-24 * 5), hours(40));
      await run();
      await addProject();
      await billing(hours(-24 * 8), hours(-1));
      await run();
      await billing(hours(-24 * 5), hours(40));
      await sql("DELETE FROM supahound.memberships WHERE tenant_id = $1 AND user_id <> $2", [owner]);
      await sql("UPDATE supahound.billing_accounts SET exempt_owner = $2, exempt_at = now() WHERE tenant_id = $1", [owner]);
      await run();
      expect(sent).toEqual([]);
    });
  });

  it("sends the first finished scan to the project's people, once per workspace", async () => {
    const project = await addProject();
    const scope = projectScope(tenant, project);
    expect(await sendFirstScan(scope, deps(), NOW)).toBe(0); // no scan yet
    const scanned = (id: string) => sql(
      `INSERT INTO supahound.posture_scans (tenant_id, project_id, attempted_at, finished_at, catalog_status, catalog_scanned_at, advisor_status)
       VALUES ($1, $2, $3, $3, 'ok', $3, 'unauthorized')`, [id, NOW]);
    await scanned(project);
    expect(await sendFirstScan(scope, deps(), NOW)).toBe(2);
    expect(sent.map((m) => m.to)).toEqual(["admin@acme.test", "owner@acme.test"]);
    expect(sent[0]!.text).toContain(`/w/${tenant}/p/${project}/posture`);
    expect(sent[0]!.text).toContain("Security Advisor did not answer");
    const second = await addProject();
    await scanned(second);
    expect(await sendFirstScan(projectScope(tenant, second), deps(), hours(1))).toBe(0);
  });

  it("retries at most twice when nobody got it, never when someone did", async () => {
    fail = () => true;
    let tries = 0;
    const counting = deps();
    counting.alerts.send = async () => { tries += 1; throw new Error("down"); };
    for (const h of [0, 0.1, 1, 2, 3, 4]) await runOnboardingEmails(counting, tenant, hours(h));
    expect(tries).toBe(3);

    await sql("DELETE FROM supahound.onboarding_emails WHERE tenant_id = $1");
    await sql("UPDATE supahound.tenants SET created_at = $2 WHERE id = $1", [hours(-24 * 10)]);
    await billing(hours(-24 * 5), hours(40));
    await addProject();
    fail = (to) => to.startsWith("admin");
    await run();
    await run(hours(2));
    expect(sent.map((m) => m.to)).toEqual(["owner@acme.test"]);
  });

  it("never sends one that another job claimed, even at the same moment", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => run()));
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1);
    await sql("UPDATE supahound.onboarding_emails SET state = 'claimed' WHERE tenant_id = $1"); // a crash after the claim
    await run(hours(5));
    expect(sent).toHaveLength(1);
  });

  it("RLS: a signed-in owner can neither read nor claim one", async () => {
    await run();
    const as = verifiedUserId(owner);
    expect(await withTenantForUser(db.app, as, tenant, (tx) => tx.query("SELECT 1 FROM supahound.onboarding_emails"))).toEqual([]);
    await expect(withTenantForUser(db.app, as, tenant, (tx) => claimEmail(tx, "trial_ending", NOW))).rejects.toThrow(/row-level security/);
  });

  it("the scheduler lists only workspaces of the right age or with a trial about to end", async () => {
    const listed = async () => (await onboardingEmailTenants(db.scheduler, NOW)).includes(tenant);
    expect(await listed()).toBe(true);
    await sql("UPDATE supahound.tenants SET created_at = $2 WHERE id = $1", [hours(-73)]);
    expect(await listed()).toBe(false);
    await billing(hours(-24 * 5), hours(47));
    expect(await listed()).toBe(true);
    await billing(hours(-24 * 5), hours(49));
    expect(await listed()).toBe(false);
  });
});
