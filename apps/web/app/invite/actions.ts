"use server";

import { acceptInvite } from "@supahound/core/db/people";
import { acceptAdminInvite } from "@supahound/core/db/workspaceInvites";
import { redirect } from "next/navigation";
import { withPool } from "../../lib/db";
import { projectPath, workspacePath } from "../../lib/nav";
import { invitePagePath } from "../../lib/people";
import { requireUser } from "../../lib/supabase";

// Accepts a project invite (issue #24, decision 036). A POST from the invite page, never the GET
// that opens the link, so a mail scanner that follows links cannot use up the invite. The
// signed-in user's verified email (getClaims) must match the invited address.
export async function acceptInviteAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const token = String(formData.get("token") ?? "");
  const result = await withPool((pool) => acceptInvite(pool, { token, user: user.id, email: user.email, now: new Date() }));
  if (result.status !== "accepted") redirect(invitePagePath(token, result.status));
  redirect(`${projectPath(result.tenant, result.project)}?joined=1`);
}

// The same for a workspace admin invite (decision 058). The overview sends an unpaid workspace on to Billing.
export async function acceptAdminInviteAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const token = String(formData.get("token") ?? "");
  const result = await withPool((pool) => acceptAdminInvite(pool, { token, user: user.id, email: user.email, now: new Date() }));
  redirect(result.status === "accepted" ? workspacePath(result.tenant) : invitePagePath(token, result.status));
}
