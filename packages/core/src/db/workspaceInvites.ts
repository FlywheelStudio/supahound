import type { Pool } from "pg";
import type { TenantId, UserId } from "../tenancy/scope.js";
import { getClosure } from "./closure.js";
import { INVITE_TTL_DAYS, inviteTokenHash, MAX_SENDS_PER_INVITE, RESEND_COOLDOWN_SECONDS, tenantFromInviteToken, type InviteState } from "./people.js";
import { isStorableEmail } from "./repo.js";
import { logSecurityEvent, recordSecurityEvent } from "./securityEvents.js";
import { withInvite, type TenantTx } from "./tenant.js";

// Workspace admins and their invites (decision 058). An owner invites; the role is always admin. Tokens,
// expiry, single use and the verified-email check are those of project invites (db/people.ts). The
// caller checks that the actor is an owner; RLS refuses the writes of anyone else.

// Lower than for projects: these work before there is a card, so any new account can send them.
export const MAX_OPEN_ADMIN_INVITES = 5;
export const MAX_ADMIN_INVITES_PER_DAY = 5;

export interface WorkspaceManager {
  userId: string;
  email: string | null;
  role: "owner" | "admin";
}

export async function listManagers(tx: TenantTx): Promise<WorkspaceManager[]> {
  const rows = await tx.query<{ user_id: string; email: string | null; role: "owner" | "admin" }>(
    `SELECT user_id, email, role FROM supahound.memberships WHERE tenant_id = $1 AND role IN ('owner', 'admin')
     ORDER BY role DESC, email NULLS LAST`, // owner before admin
    [tx.tenantId],
  );
  return rows.map((r) => ({ userId: r.user_id, email: r.email, role: r.role }));
}

export interface AdminInvite {
  id: string;
  email: string;
  expiresAt: Date;
  expired: boolean;
}

export async function listAdminInvites(tx: TenantTx, now: Date): Promise<AdminInvite[]> {
  const rows = await tx.query<{ id: string; email: string; expires_at: Date }>(
    `SELECT id, email, expires_at FROM supahound.workspace_invites
     WHERE tenant_id = $1 AND accepted_at IS NULL AND canceled_at IS NULL ORDER BY created_at, id`,
    [tx.tenantId],
  );
  return rows.map((r) => ({ id: r.id, email: r.email, expiresAt: r.expires_at, expired: r.expires_at <= now }));
}

export type AdminInviteResult = { status: "created" | "renewed"; id: string } | { status: "member" | "invalid" | "cooldown" | "limit" | "closed" };

// Invites an address, or renews its open invite: a new token and expiry, and the old link stops working.
export async function createAdminInvite(
  tx: TenantTx, input: { email: string; invitedBy: UserId; tokenHash: string; now: Date },
): Promise<AdminInviteResult> {
  const email = input.email.trim().toLowerCase();
  if (!isStorableEmail(email)) return { status: "invalid" };
  if (await getClosure(tx)) return { status: "closed" };
  if ((await listManagers(tx)).some((m) => m.email?.toLowerCase() === email)) return { status: "member" };
  // One at a time per workspace, so that two requests cannot both pass the limits.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('workspace_invites:' || $1::text, 0))", [tx.tenantId]);
  const [s] = await tx.query<{ recent: boolean; sends: number; open: number; today: number }>(
    `SELECT COALESCE(bool_or(email = $2 AND sent_at > $3::timestamptz - make_interval(secs => $4)), false) AS recent,
            COALESCE(max(send_count) FILTER (WHERE email = $2 AND accepted_at IS NULL AND canceled_at IS NULL), 0)::int AS sends,
            count(*) FILTER (WHERE accepted_at IS NULL AND canceled_at IS NULL)::int AS open,
            count(*) FILTER (WHERE created_at > $3::timestamptz - interval '24 hours')::int AS today
     FROM supahound.workspace_invites WHERE tenant_id = $1`,
    [tx.tenantId, email, input.now, RESEND_COOLDOWN_SECONDS],
  );
  if (s!.recent) return { status: "cooldown" };
  if (s!.sends > 0 ? s!.sends >= MAX_SENDS_PER_INVITE : s!.open >= MAX_OPEN_ADMIN_INVITES || s!.today >= MAX_ADMIN_INVITES_PER_DAY) return { status: "limit" };
  const [r] = await tx.query<{ id: string }>(
    `INSERT INTO supahound.workspace_invites AS i (tenant_id, email, token_hash, invited_by, created_at, sent_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $5, $5::timestamptz + make_interval(days => ${INVITE_TTL_DAYS}))
     ON CONFLICT (tenant_id, email) WHERE accepted_at IS NULL AND canceled_at IS NULL
     DO UPDATE SET token_hash = EXCLUDED.token_hash, invited_by = EXCLUDED.invited_by, sent_at = EXCLUDED.sent_at,
                   expires_at = EXCLUDED.expires_at, send_count = i.send_count + 1
     RETURNING id`,
    [tx.tenantId, email, input.tokenHash, input.invitedBy, input.now],
  );
  return { status: s!.sends > 0 ? "renewed" : "created", id: r!.id };
}

export async function cancelAdminInvite(tx: TenantTx, id: string, now: Date): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE supahound.workspace_invites SET canceled_at = $3
     WHERE tenant_id = $1 AND id = $2 AND accepted_at IS NULL AND canceled_at IS NULL RETURNING id`,
    [tx.tenantId, id, now],
  );
  return rows.length === 1;
}

// Removes an admin from the workspace, with every project role they had. Never an owner.
export async function removeAdmin(tx: TenantTx, user: string): Promise<boolean> {
  const rows = await tx.query(
    "DELETE FROM supahound.memberships WHERE tenant_id = $1 AND user_id = $2 AND role = 'admin' RETURNING user_id",
    [tx.tenantId, user],
  );
  return rows.length === 1;
}

// --- The invitee's side (actor "invite", decision 051) ---------------------------------------------

interface Row {
  id: string; email: string; invited_by: string; accepted_at: Date | null; canceled_at: Date | null; expires_at: Date;
}

const stateOf = (r: Row, now: Date): InviteState =>
  r.accepted_at ? "accepted" : r.canceled_at ? "canceled" : r.expires_at <= now ? "expired" : "open";

// The inviter must still be an owner, and the workspace must not be closing.
async function stillValid(tx: TenantTx, inviter: string): Promise<boolean> {
  if (await getClosure(tx)) return false;
  return (await tx.query("SELECT 1 FROM supahound.memberships WHERE tenant_id = $1 AND user_id = $2 AND role = 'owner'", [tx.tenantId, inviter])).length > 0;
}

export async function previewAdminInvite(
  pool: Pool, token: string, now: Date,
): Promise<{ workspaceName: string; email: string; state: InviteState } | null> {
  const tenant = tenantFromInviteToken(token);
  if (!tenant) return null;
  return withInvite(pool, tenant, { tokenHash: inviteTokenHash(token), user: null }, async (tx) => {
    const [r] = await tx.query<Row & { name: string }>(
      `SELECT i.id, i.email, i.invited_by, i.accepted_at, i.canceled_at, i.expires_at, t.name
       FROM supahound.workspace_invites i JOIN supahound.tenants t ON t.id = i.tenant_id
       WHERE i.tenant_id = $1 AND i.token_hash = $2`,
      [tenant, inviteTokenHash(token)],
    );
    if (!r) return null;
    const state = stateOf(r, now);
    return { workspaceName: r.name, email: r.email, state: state === "open" && !(await stillValid(tx, r.invited_by)) ? "canceled" : state };
  });
}

export type AcceptAdminResult = { status: "accepted"; tenant: TenantId } | { status: "invalid" | "expired" | "used" | "canceled" | "wrong_email" };

// Accepts once: in one transaction, locks the invite, checks it, adds or raises the membership to
// admin (an owner stays an owner) and marks the invite used.
export async function acceptAdminInvite(
  pool: Pool, input: { token: string; user: UserId; email: string | null; now: Date },
): Promise<AcceptAdminResult> {
  const tenant = tenantFromInviteToken(input.token);
  const invalid = () => {
    logSecurityEvent("invite_token_invalid");
    return { status: "invalid" } as const;
  };
  if (!tenant) return invalid();
  return withInvite(pool, tenant, { tokenHash: inviteTokenHash(input.token), user: input.user }, async (tx) => {
    const [r] = await tx.query<Row>(
      `SELECT id, email, invited_by, accepted_at, canceled_at, expires_at FROM supahound.workspace_invites
       WHERE tenant_id = $1 AND token_hash = $2 FOR UPDATE`,
      [tenant, inviteTokenHash(input.token)],
    );
    if (!r) return invalid();
    const event = { action: "invite_accepted", actor: input.user, target: r.id } as const;
    const refuse = async (status: "used" | "expired" | "canceled" | "wrong_email") => {
      await recordSecurityEvent(tx, { ...event, result: "denied", detail: { role: "admin", kind: "workspace", reason: status } });
      return { status };
    };
    const state = stateOf(r, input.now);
    if (state === "accepted") return refuse("used");
    if (state !== "open") return refuse(state);
    if (input.email?.trim().toLowerCase() !== r.email) return refuse("wrong_email");
    if (!(await stillValid(tx, r.invited_by))) return refuse("canceled");

    const raised = await tx.query(
      "UPDATE supahound.memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2 AND role = 'member' RETURNING user_id", [tenant, input.user]);
    if (raised.length === 0) {
      await tx.query(
        `INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'admin', $3)
         ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        [tenant, input.user, isStorableEmail(input.email) ? input.email : null],
      );
    }
    await tx.query("UPDATE supahound.workspace_invites SET accepted_at = $3, accepted_by = $4 WHERE tenant_id = $1 AND id = $2", [tenant, r.id, input.now, input.user]);
    await recordSecurityEvent(tx, { ...event, detail: { role: "admin", kind: "workspace" } });
    return { status: "accepted", tenant };
  });
}
