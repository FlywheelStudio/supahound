"use server";

import { markFixed, undoFixed } from "@supahound/core/db/incidentFixes";
import { redirect } from "next/navigation";
import { withPool } from "../../../../../../../lib/db";
import { canMarkFixed, handleMarkFixed, handleUndoFixed } from "../../../../../../../lib/incidentFix";
import { paidProject, parseIds, projectActionError } from "../../../../../../../lib/projectPage";
import { requireUser } from "../../../../../../../lib/supabase";

// Mark an incident fixed, or undo it (issue #211, decision 052): the project's owners, admins and
// editors. The role is checked in the same transaction as the write, RLS refuses any other role, and
// both changes are audited. Logic and tests: lib/incidentFix.ts.
export async function markFixedAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = parseIds(String(formData.get("tenantId") ?? ""), String(formData.get("projectId") ?? ""));
  const path = await withPool((pool) =>
    handleMarkFixed(tenant, project, formData.get("incidentId"), {
      apply: (incident) =>
        paidProject(pool, user.id, tenant, project, async (tx, role) =>
          canMarkFixed(role) ? markFixed(tx, { project, incident, by: user.id, source: "dashboard", now: new Date() }) : null),
    }),
  ).catch(projectActionError);
  redirect(path);
}

export async function undoFixedAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = parseIds(String(formData.get("tenantId") ?? ""), String(formData.get("projectId") ?? ""));
  const path = await withPool((pool) =>
    handleUndoFixed(tenant, project, formData.get("incidentId"), {
      apply: (incident) =>
        paidProject(pool, user.id, tenant, project, async (tx, role) =>
          canMarkFixed(role) ? undoFixed(tx, { project, incident, by: user.id, now: new Date() }) : null),
    }),
  ).catch(projectActionError);
  redirect(path);
}
