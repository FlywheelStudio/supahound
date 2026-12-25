"use server";

import { markNormal, removeNormal } from "@supahound/core/db/normalMarks";
import { getProject } from "@supahound/core/db/repo";
import { withTenant } from "@supahound/core/db/tenant";
import { env } from "cloudflare:workers";
import { redirect } from "next/navigation";
import { withPool } from "../../../../../../../lib/db";
import { renderNormalEmail } from "../../../../../../../lib/email/markNotice";
import { canMarkNormal, causeText, handleMarkNormal, handleRemoveNormal, normalPath } from "../../../../../../../lib/normal";
import { paidProject, parseIds, projectActionError } from "../../../../../../../lib/projectPage";
import { tellProject } from "../../../../../../../lib/tellProject";
import { requireUser } from "../../../../../../../lib/supabase";

// Mark one cause normal, or remove the mark (issue #223, decision 061): the project's owners and
// admins, from an incident's confirm page, the Posture page or the Marked normal list. The role is
// checked in the same transaction as the write, RLS refuses any other role, and both are audited. A new
// mark is emailed to everyone on the project: a silence is never quiet. Logic and tests: lib/normal.ts.
export async function markNormalAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = parseIds(String(formData.get("tenantId") ?? ""), String(formData.get("projectId") ?? ""));
  const path = await withPool((pool) =>
    handleMarkNormal(tenant, project, { kind: formData.get("kind"), name: formData.get("name") }, {
      apply: (cause) =>
        paidProject(pool, user.id, tenant, project, async (tx, role) =>
          canMarkNormal(role) ? markNormal(tx, project, cause, user.id) : null),
      announce: async (cause) => {
        const found = await withTenant(pool, tenant, (tx) => getProject(tx, project));
        if (!found) return;
        await tellProject(pool, tenant, project, renderNormalEmail({
          projectName: found.name, cause: causeText(cause), by: user.email,
          listUrl: new URL(normalPath(tenant, project), env.APP_URL).toString(),
        }));
      },
    }),
  ).catch(projectActionError);
  redirect(path);
}

export async function removeNormalAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = parseIds(String(formData.get("tenantId") ?? ""), String(formData.get("projectId") ?? ""));
  const path = await withPool((pool) =>
    handleRemoveNormal(tenant, project, { kind: formData.get("kind"), name: formData.get("name") }, {
      apply: (cause) =>
        paidProject(pool, user.id, tenant, project, async (tx, role) =>
          canMarkNormal(role) ? removeNormal(tx, project, cause, user.id) : null),
    }),
  ).catch(projectActionError);
  redirect(path);
}
