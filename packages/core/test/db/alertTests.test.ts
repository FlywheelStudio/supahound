import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as t from "../../src/db/alertTests.js";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { withTenantForUser } from "../../src/db/user.js";
import { sendAlertTests } from "../../src/poller/alertTests.js";
import type { OutgoingEmail } from "../../src/poller/pollProject.js";
import { projectScope, tenantId, verifiedUserId, type ProjectScope, type UserId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// Test alerts (decision 056), through real RLS: asked for and confirmed as the user, sent as the system.

const NOW = new Date("2026-12-25T12:00:00Z");
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

describe.skipIf(pgInfo === null)("test alerts", () => {
  const db = useDb();
  let scope: ProjectScope;
  let owner: UserId;
  let viewer: UserId;
  let outsider: UserId;
  let sent: OutgoingEmail[];
  let fail: boolean;

  beforeEach(async () => {
    sent = [];
    fail = false;
    const tenant = tenantId(randomUUID());
    [owner, viewer, outsider] = [randomUUID(), randomUUID(), randomUUID()].map((u) => verifiedUserId(u)) as [UserId, UserId, UserId];
    scope = await withTenant(db.app, tenant, async (tx) => {
      await repo.createTenant(tx, "Acme");
      const connection = await repo.createConnection(tx, db.vault, { label: "Supabase", token: "token" });
      const project = await repo.createProject(tx, { connectionId: connection, supabaseRef: "abcdefghijklmnopqrst", name: "Shop" });
      // `outsider` is a workspace member with no role on this project.
      for (const [u, role, email] of [[owner, "owner", "Owner@acme.test"], [viewer, "member", "viewer@acme.test"], [outsider, "member", "outsider@acme.test"]]) {
        await tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, $3, $4)", [tenant, u, role, email]);
      }
      await tx.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, 'viewer')", [tenant, project, viewer]);
      return projectScope(tenant, project);
    });
  });

  const as = <T>(user: UserId, fn: Parameters<typeof withTenantForUser<T>>[3]) => withTenantForUser(db.app, user, scope.tenantId, fn);
  const request = (user: UserId, now = NOW) => as(user, (tx) => t.requestAlertTest(tx, scope.projectId, user, now));
  const read = (user: UserId) => as(user, (tx) => t.getAlertTest(tx, scope.projectId, user));
  const confirm = (user: UserId, id: string, now = NOW) => as(user, (tx) => t.confirmAlertTest(tx, scope.projectId, user, id, now));
  const poll = (now = NOW) => sendAlertTests(scope, {
    app: db.app, now: () => now,
    alerts: {
      from: { email: "alerts@supahound.test", name: "Supahound alerts" }, appUrl: "https://app.supahound.test",
      send: async (m) => { if (fail) throw new Error("send failed"); sent.push(m); },
    },
  });

  it("sends one labelled email to the person who asked, from the alert sender, and confirms it with the ID in the email", async () => {
    expect(await request(viewer)).toBe(true);
    const { id } = (await read(viewer))!;
    expect(await confirm(viewer, id)).toBe(false); // not sent yet

    expect(await poll()).toBe(1);
    expect(sent.map((m) => [m.to, m.from.email, m.subject])).toEqual([["viewer@acme.test", "alerts@supahound.test", "[Test] Supahound alert for Shop"]]);
    expect(sent[0]!.text).toContain(`https://app.supahound.test/w/${scope.tenantId}/p/${scope.projectId}/setup?test=${id}`);
    expect(await poll()).toBe(0);

    expect(await confirm(viewer, id, later(60))).toBe(true);
    expect(await confirm(viewer, id, later(90))).toBe(true);
    expect((await read(viewer))!.confirmedAt).toEqual(later(60));
  });

  it("limits a person to one test every 5 minutes; a new test ends the old link", async () => {
    await request(owner);
    await poll();
    const old = (await read(owner))!.id;
    expect(await request(owner, later(299))).toBe(false);
    expect(await request(viewer, later(299))).toBe(true); // each person has their own limit
    expect(await request(owner, later(300))).toBe(true);
    expect(await read(owner)).toMatchObject({ sentAt: null, confirmedAt: null });
    await poll(later(301));
    expect(await confirm(owner, old)).toBe(false);
  });

  it("retries a failed send on the next poll, and drops a test after an hour", async () => {
    await request(owner);
    fail = true;
    expect(await poll()).toBe(0);
    expect((await read(owner))!.sentAt).toBeNull();
    fail = false;
    expect(await poll(later(3600))).toBe(0);
    expect(await poll(later(3599))).toBe(1);
  });

  it("does not send to someone who lost their role on the project", async () => {
    await request(viewer);
    await withTenant(db.app, scope.tenantId, (tx) => tx.query("DELETE FROM supahound.project_members WHERE user_id = $1", [viewer]));
    expect(await poll()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("RLS: nobody asks for, reads or confirms a test for someone else, or without a role on the project", async () => {
    await request(owner);
    await poll();
    const { id } = (await read(owner))!;
    await expect(as(viewer, (tx) => t.requestAlertTest(tx, scope.projectId, owner, later(900)))).rejects.toThrow(/row-level security/);
    expect(await as(viewer, (tx) => t.getAlertTest(tx, scope.projectId, owner))).toBeNull();
    expect(await as(viewer, (tx) => t.confirmAlertTest(tx, scope.projectId, owner, id, NOW))).toBe(false);
    await expect(request(outsider)).rejects.toThrow(/row-level security/);
  });
});
