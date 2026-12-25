import type { Role } from "@supahound/core/db/user";
import type { WorkspaceManager } from "@supahound/core/db/workspaceInvites";
import type { TenantId } from "@supahound/core/tenancy/scope";

// Workspace settings → Admins (decision 058) as pure functions. Owners invite and remove admins;
// admins see the list.

export const canSeeAdmins = (role: Role): boolean => role !== "member";
export const canManageAdmins = (role: Role): boolean => role === "owner";
export const canRemoveAdmin = (role: Role, target: Pick<WorkspaceManager, "role">): boolean => canManageAdmins(role) && target.role === "admin";

export const ADMIN_NOTICES = {
  created: { tone: "ok", text: "Invite sent. It expires in 7 days." },
  renewed: { tone: "ok", text: "We sent a new invite. The old link no longer works." },
  canceled: { tone: "ok", text: "Invite canceled. Its link no longer works." },
  removed: { tone: "ok", text: "Admin removed. They no longer have access to this workspace." },
  role: { tone: "error", text: "Only a workspace owner can invite or remove admins." },
  invalid: { tone: "error", text: "Enter a valid email address." },
  member: { tone: "error", text: "That person is already an owner or admin of this workspace." },
  cooldown: { tone: "error", text: "That invite was sent less than a minute ago. Wait, then try again." },
  limit: { tone: "error", text: "Too many invites. Cancel open ones, or try again tomorrow." },
  closed: { tone: "error", text: "This workspace is closing, so it takes no new people." },
  missing: { tone: "error", text: "That person or invite is no longer in this workspace." },
  send_failed: { tone: "error", text: "The invite is saved, but the email did not send. Use Resend to try again." },
} as const satisfies Record<string, { tone: "ok" | "error"; text: string }>;
export type AdminNotice = keyof typeof ADMIN_NOTICES;

export const adminsPath = (tenant: TenantId, notice?: AdminNotice): string => `/w/${tenant}/settings${notice ? `?admins=${notice}` : ""}#admins`;
