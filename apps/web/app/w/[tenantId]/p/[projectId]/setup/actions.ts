"use server";

import { confirmAlertTest, requestAlertTest } from "@supahound/core/db/alertTests";
import { listProjects, recordMemberEmail } from "@supahound/core/db/repo";
import { redirect } from "next/navigation";
import { mode } from "../../../../../../lib/billing";
import { withPool } from "../../../../../../lib/db";
import { paidProject, parseIds, projectActionError } from "../../../../../../lib/projectPage";
import { canTest, parseTestId, setupPath } from "../../../../../../lib/setupCheck";
import { projectStatus } from "../../../../../../lib/status";
import { requireUser } from "../../../../../../lib/supabase";

// The test alert (decision 056). Anyone with a role on the project may test their own address, and
// only that one: it comes from the verified session, never from the form.

const ids = (formData: FormData) => parseIds(String(formData.get("tenantId") ?? ""), String(formData.get("projectId") ?? ""));

export async function sendTestAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = ids(formData);
  const notice = await withPool((pool) =>
    paidProject(pool, user.id, tenant, project, async (tx) => {
      const now = new Date();
      const found = (await listProjects(tx)).find((p) => p.id === project);
      if (!found || !canTest(projectStatus(found, now, mode() !== "off").state)) return "stopped" as const;
      await recordMemberEmail(tx, user.id, user.email);
      return (await requestAlertTest(tx, project, user.id, now)) ? "requested" as const : "too_soon" as const;
    }),
  ).catch(projectActionError);
  redirect(setupPath(tenant, project, notice));
}

export async function confirmTestAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const { tenant, project } = ids(formData);
  const test = parseTestId(formData.get("test"));
  const done = test !== null && await withPool((pool) =>
    paidProject(pool, user.id, tenant, project, (tx) => confirmAlertTest(tx, project, user.id, test, new Date())),
  ).catch(projectActionError);
  redirect(setupPath(tenant, project, done ? "confirmed" : "old_test"));
}
