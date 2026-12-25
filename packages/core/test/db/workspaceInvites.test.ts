import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { recordClosure } from "../../src/db/closure.js";
import { acceptInvite, inviteTokenHash, MAX_SENDS_PER_INVITE, newInviteToken } from "../../src/db/people.js";
import * as repo from "../../src/db/repo.js";
import { withInvite, withTenant, type TenantTx } from "../../src/db/tenant.js";
import { createWorkspace, withTenantForUser } from "../../src/db/user.js";
import * as invites from "../../src/db/workspaceInvites.js";
import { verifiedUserId, type TenantId, type UserId } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// Workspace admin invites (decision 058): who may send, read and accept one, and what its token reaches.

const user = () => verifiedUserId(randomUUID());
const NOW = new Date();
const later = (ms: number) => new Date(NOW.getTime() + ms);
const DAY = 86_400_000;
const GUEST = "guest@new.test";
const REFUSED = /row-level security|permission denied|only a workspace owner|for themselves/;

describe.skipIf(pgInfo === null)("workspace admin invites", () => {
  const db = useDb();
  let t: TenantId;
  let u: { owner: UserId; admin: UserId; member: UserId; guest: UserId };

  const as = <T>(who: UserId, fn: (tx: TenantTx) => Promise<T>) => withTenantForUser(db.app, who, t, fn);
  const roles = async () => Object.fromEntries(
    (await db.admin.query("SELECT user_id, role FROM supahound.memberships WHERE tenant_id = $1", [t])).rows.map((r) => [r.user_id, r.role]));
  const send = async (email = GUEST, now = NOW, by = u.owner) => {
    const token = newInviteToken(t);
    return { token, result: await as(by, (tx) => invites.createAdminInvite(tx, { email, invitedBy: by, tokenHash: inviteTokenHash(token), now })) };
  };
  const accept = (token: string, over: Partial<{ user: UserId; email: string | null; now: Date }> = {}) =>
    invites.acceptAdminInvite(db.app, { token, user: u.guest, email: GUEST, now: NOW, ...over });

  beforeEach(async () => {
    u = { owner: user(), admin: user(), member: user(), guest: user() };
    t = await createWorkspace(db.app, u.owner, "Handoff", "owner@new.test");
    await withTenant(db.app, t, (tx) =>
      tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'admin', 'admin@new.test'), ($1, $3, 'member', 'member@new.test')", [t, u.admin, u.member]));
  });

  it("makes the invited person an admin, once, with no card and no project", async () => {
    const { token, result } = await send(" Guest@New.test ");
    expect(result.status).toBe("created");
    expect(await invites.previewAdminInvite(db.app, token, NOW)).toEqual({ workspaceName: "Handoff", email: GUEST, state: "open" });
    expect(await accept(token)).toEqual({ status: "accepted", tenant: t });
    expect((await roles())[u.guest]).toBe("admin");
    expect(await accept(token)).toEqual({ status: "used" });
    expect(await accept(token, { user: user() })).toEqual({ status: "used" });
    const events = (await db.admin.query("SELECT result, detail FROM supahound.security_events WHERE tenant_id = $1 AND action = 'invite_accepted' ORDER BY id", [t])).rows;
    expect(events).toHaveLength(3);
    expect(events).toContainEqual({ result: "success", detail: { role: "admin", kind: "workspace" } });
  });

  it("raises a member to admin, and never lowers an owner", async () => {
    const m = await send("member@new.test");
    expect((await accept(m.token, { user: u.member, email: "member@new.test" })).status).toBe("accepted");
    // The owner's account can hold another address than the one on file.
    const o = await send("second@new.test");
    expect((await accept(o.token, { user: u.owner, email: "second@new.test" })).status).toBe("accepted");
    expect(await roles()).toEqual({ [u.owner]: "owner", [u.admin]: "admin", [u.member]: "admin" });
  });

  it("refuses another address, an expired, canceled or renewed link, and a made-up one", async () => {
    const { token, result } = await send();
    expect(await accept(token, { email: "else@new.test" })).toEqual({ status: "wrong_email" });
    expect(await accept(token, { email: null })).toEqual({ status: "wrong_email" });
    expect(await accept(token, { now: later(7 * DAY) })).toEqual({ status: "expired" });
    const again = await send(GUEST, later(61_000));
    expect(again.result.status).toBe("renewed");
    expect(await accept(token)).toEqual({ status: "invalid" });
    expect(await as(u.owner, (tx) => invites.cancelAdminInvite(tx, (result as { id: string }).id, NOW))).toBe(true);
    expect(await accept(again.token)).toEqual({ status: "canceled" });
    expect(await accept(newInviteToken(t))).toEqual({ status: "invalid" });
    expect(await accept("nonsense")).toEqual({ status: "invalid" });
    expect((await roles())[u.guest]).toBeUndefined();
  });

  it("stops working when the inviter is no longer an owner, and when the workspace closes", async () => {
    const { token } = await send();
    await db.admin.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')", [t, user()]);
    await db.admin.query("UPDATE supahound.memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2", [t, u.owner]);
    expect((await invites.previewAdminInvite(db.app, token, NOW))?.state).toBe("canceled");
    expect(await accept(token)).toEqual({ status: "canceled" });
    await db.admin.query("UPDATE supahound.memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = $2", [t, u.owner]);

    await withTenant(db.app, t, (tx) => recordClosure(tx, u.owner, NOW, NOW));
    expect((await db.admin.query("SELECT 1 FROM supahound.workspace_invites WHERE tenant_id = $1 AND canceled_at IS NULL", [t])).rowCount).toBe(0);
    // Even an invite the closing missed.
    await db.admin.query("UPDATE supahound.workspace_invites SET canceled_at = NULL WHERE tenant_id = $1", [t]);
    expect(await accept(token)).toEqual({ status: "canceled" });
    expect((await send("late@new.test")).result).toEqual({ status: "closed" });
  });

  it("limits how many invites one workspace sends", async () => {
    expect((await send("admin@new.test")).result).toEqual({ status: "member" });
    expect((await send("not an address")).result).toEqual({ status: "invalid" });
    for (let i = 0; i < invites.MAX_OPEN_ADMIN_INVITES; i++) expect((await send(`g${i}@new.test`)).result.status).toBe("created");
    expect((await send("g0@new.test")).result).toEqual({ status: "cooldown" });
    expect((await send("more@new.test", later(2 * DAY))).result).toEqual({ status: "limit" }); // too many open
    await db.admin.query("UPDATE supahound.workspace_invites SET canceled_at = now() WHERE tenant_id = $1", [t]);
    expect((await send("more@new.test", later(DAY / 2))).result).toEqual({ status: "limit" }); // too many today
    for (let i = 0; i < MAX_SENDS_PER_INVITE; i++) expect((await send("more@new.test", later(2 * DAY + i * 61_000))).result.status).toBe(i === 0 ? "created" : "renewed");
    expect((await send("more@new.test", later(3 * DAY))).result).toEqual({ status: "limit" });
  });

  it("lets only an owner send, cancel or remove, in the database too; admins read, members see nothing", async () => {
    await expect(send(GUEST, NOW, u.admin)).rejects.toThrow(REFUSED);
    await expect(send(GUEST, NOW, u.member)).rejects.toThrow(REFUSED);
    const { result } = await send();
    const id = (result as { id: string }).id;
    const list = (who: UserId) => as(who, (tx) => invites.listAdminInvites(tx, NOW)).then((r) => r.length);
    expect([await list(u.owner), await list(u.admin), await list(u.member)]).toEqual([1, 1, 0]);
    for (const who of [u.admin, u.member]) expect(await as(who, (tx) => invites.cancelAdminInvite(tx, id, NOW)).catch(() => false)).toBe(false);
    expect(await as(u.admin, (tx) => invites.removeAdmin(tx, u.admin)).catch(() => false)).toBe(false);
    expect(await list(u.owner)).toBe(1);
    expect((await roles())[u.admin]).toBe("admin");
  });

  it("removes an admin with the project roles they had, and never an owner or a member", async () => {
    await withTenant(db.app, t, async (tx) => {
      const c = await repo.createConnection(tx, db.vault, { label: "org", token: "tok" });
      const p = await repo.createProject(tx, { connectionId: c, supabaseRef: "handoffaaaaaaaaaaaaa", name: "App" });
      await tx.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, 'viewer')", [t, p, u.admin]);
    });
    expect(await as(u.owner, (tx) => invites.removeAdmin(tx, u.owner))).toBe(false);
    expect(await as(u.owner, (tx) => invites.removeAdmin(tx, u.member))).toBe(false);
    expect(await as(u.owner, (tx) => invites.removeAdmin(tx, u.admin))).toBe(true);
    expect(await roles()).toEqual({ [u.owner]: "owner", [u.member]: "member" });
    expect((await db.admin.query("SELECT 1 FROM supahound.project_members WHERE tenant_id = $1", [t])).rowCount).toBe(0);
  });

  it("a token reaches its own invite, the workspace's name and the inviter, and makes only its holder an admin", async () => {
    const { token } = await send();
    await send("other@new.test");
    const hold = <T>(hash: string, who: UserId, fn: (tx: TenantTx) => Promise<T>) => withInvite(db.app, t, { tokenHash: hash, user: who }, fn);
    const hash = inviteTokenHash(token);
    const count = (tx: TenantTx, table: string) => tx.query(`SELECT 1 FROM supahound.${table}`).then((r) => r.length);
    await hold(hash, u.guest, async (tx) => {
      expect([await count(tx, "workspace_invites"), await count(tx, "tenants"), await count(tx, "memberships")]).toEqual([1, 1, 1]);
      for (const table of ["projects", "connections", "billing_accounts", "project_invites", "signup_answers"]) expect(await count(tx, table), table).toBe(0);
    });
    await hold("f".repeat(64), u.guest, async (tx) => {
      for (const table of ["workspace_invites", "tenants", "memberships"]) expect(await count(tx, table), table).toBe(0);
    });
    const add = (h: string, who: string, role: string) => hold(h, u.guest, (tx) =>
      tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)", [t, who, role]));
    await expect(add(hash, u.guest, "owner")).rejects.toThrow(REFUSED);
    await expect(add(hash, randomUUID(), "admin")).rejects.toThrow(REFUSED);
    await expect(add("f".repeat(64), u.guest, "admin")).rejects.toThrow(REFUSED);
    const raise = (h: string, target: string, role: string) => hold(h, u.member, (tx) =>
      tx.query("UPDATE supahound.memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2 RETURNING 1", [t, target, role])).then((r) => r.length).catch((e: Error) => (REFUSED.test(e.message) ? 0 : Promise.reject(e)));
    expect(await raise(hash, u.member, "owner")).toBe(0);
    expect(await raise(hash, u.owner, "member")).toBe(0);
    expect(await raise("f".repeat(64), u.member, "admin")).toBe(0);
    // A used invite raises nobody.
    expect((await accept(token)).status).toBe("accepted");
    expect(await raise(hash, u.member, "admin")).toBe(0);
  });

  it("a project invite never makes an admin", async () => {
    const hash = inviteTokenHash(newInviteToken(t));
    await withTenant(db.app, t, async (tx) => {
      const c = await repo.createConnection(tx, db.vault, { label: "org", token: "tok" });
      const p = await repo.createProject(tx, { connectionId: c, supabaseRef: "projecttokenaaaaaaaa", name: "App" });
      await tx.query(
        "INSERT INTO supahound.project_invites (tenant_id, project_id, email, role, token_hash, invited_by, expires_at) VALUES ($1, $2, $3, 'admin', $4, $5, now() + interval '1 day')",
        [t, p, GUEST, hash, u.owner]);
    });
    await expect(withInvite(db.app, t, { tokenHash: hash, user: u.guest }, (tx) =>
      tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'admin')", [t, u.guest]))).rejects.toThrow(REFUSED);
    // And an admin invite is not a project invite.
    const { token } = await send();
    expect((await acceptInvite(db.app, { token, user: u.guest, email: GUEST, now: NOW })).status).toBe("invalid");
  });
});
