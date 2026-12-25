"use server";

import { INVITE_TTL_DAYS, inviteTokenHash, newInviteToken } from "@supahound/core/db/people";
import { recordSecurityEvent } from "@supahound/core/db/securityEvents";
import { NotAMemberError, withTenantForUser, type Role } from "@supahound/core/db/user";
import { cancelAdminInvite, createAdminInvite, listManagers, removeAdmin } from "@supahound/core/db/workspaceInvites";
import type { TenantTx } from "@supahound/core/db/tenant";
import { tenantId as parseTenantId, type TenantId, type UserId } from "@supahound/core/tenancy/scope";
import { env } from "cloudflare:workers";
import { notFound, redirect } from "next/navigation";
import type pg from "pg";
import { adminsPath, canManageAdmins, canRemoveAdmin, type AdminNotice } from "../../../../lib/admins";
import { withPool } from "../../../../lib/db";
import { renderAdminInviteEmail } from "../../../../lib/email/adminInvite";
import { inviteUrl, parseInviteEmail, parseUuid } from "../../../../lib/people";
import { requireUser } from "../../../../lib/supabase";

// Invite, cancel and remove workspace admins (decision 058). Not behind the paid gate on purpose: the
// person invited may be the one with the card. The role is checked in the transaction that writes, and
// RLS refuses the same writes. Every change and refusal is a security event (decision 044).

function tenantOf(formData: FormData): TenantId {
  try {
    return parseTenantId(String(formData.get("tenantId") ?? ""));
  } catch {
    notFound();
  }
}

const asMember = <T>(pool: pg.Pool, user: UserId, tenant: TenantId, fn: (tx: TenantTx, role: Role) => Promise<T>): Promise<T> =>
  withTenantForUser(pool, user, tenant, fn).catch((err: unknown) => {
    if (err instanceof NotAMemberError) notFound();
    throw err;
  });

const DETAIL = { role: "admin", kind: "workspace" } as const;

// Also "Resend": an open invite to the same address is renewed.
export async function inviteAdminAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const tenant = tenantOf(formData);
  const email = parseInviteEmail(formData.get("email"));
  const token = newInviteToken(tenant);
  const notice: AdminNotice = await withPool(async (pool) => {
    if (!email) return "invalid";
    const event = { action: "invite_sent", actor: user.id, detail: DETAIL } as const;
    const out = await asMember(pool, user.id, tenant, async (tx, role) => {
      if (!canManageAdmins(role)) {
        await recordSecurityEvent(tx, { ...event, result: "denied", detail: { ...DETAIL, reason: "role" } });
        return { status: "role" as const };
      }
      const r = await createAdminInvite(tx, { email, invitedBy: user.id, tokenHash: inviteTokenHash(token), now: new Date() });
      if ("id" in r) await recordSecurityEvent(tx, { ...event, target: r.id });
      return r;
    });
    if (!("id" in out)) return out.status;
    try {
      await env.EMAIL.send({
        to: email, from: { email: env.EMAIL_FROM_ADDRESS, name: env.EMAIL_FROM_NAME },
        ...renderAdminInviteEmail({ inviterEmail: user.email, link: inviteUrl(env.APP_URL, token), expiresInDays: INVITE_TTL_DAYS }),
      });
    } catch {
      await asMember(pool, user.id, tenant, (tx) =>
        recordSecurityEvent(tx, { ...event, result: "failed", target: out.id, detail: { ...DETAIL, reason: "email" } })).catch(() => undefined);
      return "send_failed";
    }
    return out.status;
  });
  redirect(adminsPath(tenant, notice));
}

export async function cancelAdminInviteAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const tenant = tenantOf(formData);
  const id = parseUuid(formData.get("inviteId"));
  const notice: AdminNotice = !id ? "missing" : await withPool((pool) =>
    asMember(pool, user.id, tenant, async (tx, role) => {
      const event = { action: "invite_revoked", actor: user.id, target: id, detail: DETAIL } as const;
      if (!canManageAdmins(role)) {
        await recordSecurityEvent(tx, { ...event, result: "denied", detail: { ...DETAIL, reason: "role" } });
        return "role";
      }
      if (!(await cancelAdminInvite(tx, id, new Date()))) return "missing";
      await recordSecurityEvent(tx, event);
      return "canceled";
    }));
  redirect(adminsPath(tenant, notice));
}

export async function removeAdminAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const tenant = tenantOf(formData);
  const target = parseUuid(formData.get("userId"));
  const notice: AdminNotice = !target ? "missing" : await withPool((pool) =>
    asMember(pool, user.id, tenant, async (tx, role) => {
      const person = (await listManagers(tx)).find((m) => m.userId === target);
      if (!person) return "missing";
      const event = { action: "member_removed", actor: user.id, target, detail: { role: person.role, kind: "workspace" } } as const;
      if (!canRemoveAdmin(role, person)) {
        await recordSecurityEvent(tx, { ...event, result: "denied", detail: { ...event.detail, reason: "role" } });
        return "role";
      }
      if (!(await removeAdmin(tx, target))) return "missing";
      await recordSecurityEvent(tx, event);
      return "removed";
    }));
  redirect(adminsPath(tenant, notice));
}
