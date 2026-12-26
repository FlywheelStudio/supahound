import { renderTestAlertEmail } from "../alerts/testEmail.js";
import { markAlertTestSent, pendingAlertTests } from "../db/alertTests.js";
import { getProject } from "../db/repo.js";
import { withTenant } from "../db/tenant.js";
import { opsLog } from "../logging/opsLog.js";
import type { ProjectScope } from "../tenancy/scope.js";
import type { PollDeps } from "./pollProject.js";

// Sends the test alerts people asked for on this project (decision 056), at the point in the poll
// where a real alert goes out, so a test proves the real path. A failed send stays pending for the
// next poll. Never throws: it must not fail a poll whose results are saved.
export async function sendAlertTests(scope: ProjectScope, deps: Pick<PollDeps, "app" | "alerts" | "now">): Promise<number> {
  const alerts = deps.alerts;
  if (!alerts) return 0;
  let sent = 0;
  try {
    const now = deps.now?.() ?? new Date();
    const loaded = await withTenant(deps.app, scope.tenantId, async (tx) => ({
      pending: await pendingAlertTests(tx, scope.projectId, now),
      project: await getProject(tx, scope.projectId),
    }));
    if (!loaded.project) return 0;
    for (const t of loaded.pending) {
      const url = new URL(`/w/${scope.tenantId}/p/${scope.projectId}/setup`, alerts.appUrl);
      url.searchParams.set("test", t.id);
      const email = renderTestAlertEmail({ projectName: loaded.project.name, level: loaded.project.emailAlerts, confirmUrl: url.toString() });
      try {
        await alerts.send({ to: t.email, from: alerts.from, ...email });
      } catch {
        continue;
      }
      await withTenant(deps.app, scope.tenantId, (tx) => markAlertTestSent(tx, t.id, now));
      sent += 1;
    }
  } catch {
    opsLog("alert_email_crashed", { project_id: scope.projectId });
  }
  return sent;
}
