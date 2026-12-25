"use server";

import { markNormal, removeNormal, renewNormal, type Cause } from "@supahound/core/db/normalMarks";
import { getProject } from "@supahound/core/db/repo";
import { withTenant } from "@supahound/core/db/tenant";
import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { env } from "cloudflare:workers";
import { redirect } from "next/navigation";
import type { Pool } from "pg";
import { withPool } from "../../../../../../../lib/db";
import { renderNormalEmail } from "../../../../../../../lib/email/markNotice";
import { canMarkCause, canMarkNormal, causeText, handleKeepNormal, handleMarkNormal, handleRemoveNormal, normalPath } from "../../../../../../../lib/normal";
import { paidProject, parseIds, projectActionError } from "../../../../../../../lib/projectPage";
import { tellProject } from "../../../../../../../lib/tellProject";
import { requireUser } from "../../../../../../../lib/supabase";

async function announce(pool: Pool, tenant: TenantId, project: ProjectId, cause: Cause, by: string | null, kept: boolean): Promise<void> {
  const found = await withTenant(pool, tenant, (tx) => getProject(tx, project));
  if (!found) return;
  await tellProject(pool, tenant, project, renderNormalEmail({
    projectName: found.name, cause: causeText(cause), by, kept, listUrl: new URL(normalPath(tenant, project), env.APP_URL).toString(),
  }));
}

// Mark one cause normal, keep it for longer, or remove the mark (issue #223, decision 061): the project's owners and
// admins, from an incident's confirm page, the Posture page or the Marked normal list. The role is
// checked in the same transaction as the write, RLS refuses any other role, and both are audited. A new
// mark is emailed to everyone on the project: a silence is never quiet. Logic and tests: lib/normal.ts.
export async function markNormalAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = parseIds(String(formData.get("tenantId") ?? ""), String(formData.get("projectId") ?? ""));
  const path = await withPool((pool) =>
    handleMarkNormal(tenant, project, { kind: formData.get("kind"), name: formData.get("name"), userId: formData.get("userId"), incidentId: formData.get("incidentId") }, {
      apply: (cause) =>
        paidProject(pool, user.id, tenant, project, async (tx, role) =>
          canMarkCause(role, cause) ? markNormal(tx, project, cause, user.id) : null),
      announce: (cause) => announce(pool, tenant, project, cause, user.email, false),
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

export async function keepNormalAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = parseIds(String(formData.get("tenantId") ?? ""), String(formData.get("projectId") ?? ""));
  const path = await withPool((pool) =>
    handleKeepNormal(tenant, project, { kind: formData.get("kind"), name: formData.get("name") }, {
      apply: (cause) =>
        paidProject(pool, user.id, tenant, project, async (tx, role) =>
          canMarkCause(role, cause) ? renewNormal(tx, project, cause, user.id) : null),
      announce: (cause) => announce(pool, tenant, project, cause, user.email, true),
    }),
  ).catch(projectActionError);
  redirect(path);
}
