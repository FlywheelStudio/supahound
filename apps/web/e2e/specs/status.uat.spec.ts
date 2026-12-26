import { expect, test } from "@playwright/test";
import { adminQuery, pollWithPosture, seedConnection, setPosture } from "../support/seed";
import { createPaidWorkspace, signIn, tenantFromUrl, uniqueEmail } from "../support/session";

// Monitoring status (issue #212): the page must stop saying "Monitoring" when checks stop, say why,
// and point at the fix. The polls are real; their age is moved in the database.

test.describe("UAT: monitoring status", () => {
  test("UAT-W56 a project goes from Starting to Monitoring, and never keeps saying so after checks stop", async ({ page }) => {
    const ref = "statusw56shopxxxxxxx";
    await signIn(page, uniqueEmail("w56"));
    await page.getByLabel("Workspace name").fill("w56 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    const connection = await seedConnection(tenant, "sbp_w56");
    const [project] = await adminQuery<{ id: string }>(
      "INSERT INTO supahound.projects (tenant_id, connection_id, supabase_ref, name) VALUES ($1, $2, $3, 'Shop') RETURNING id",
      [tenant, connection, ref],
    );
    const panel = page.getByRole("region", { name: "Monitoring status" });
    const link = (name: string) => panel.getByRole("listitem").filter({ hasText: name });
    const row = page.getByRole("main").getByRole("listitem").filter({ has: page.getByRole("link", { name: "Shop", exact: true }) });
    const dashboard = `/w/${tenant}/p/${project!.id}`;

    await page.goto(dashboard);
    await expect(panel).toContainText("Starting");
    await expect(panel).toContainText("No logs checked yet");

    await setPosture(ref, [], []);
    await pollWithPosture(tenant, project!.id);
    await page.reload();
    await expect(panel).toHaveAttribute("data-state", "monitoring");
    await expect(panel).toContainText(/Logs checked through \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    await expect(link("Attack checks")).toContainText("5 of 5 working");
    await expect(link("Alert emails")).toContainText("Every incident, to 1 person");

    // The posture scan is lost: three checks have no input.
    await adminQuery("UPDATE supahound.posture_scans SET catalog_scanned_at = NULL WHERE project_id = $1", [project!.id]);
    await page.reload();
    await expect(panel).toHaveAttribute("data-state", "partial");
    await expect(link("Attack checks")).toContainText("2 of 5 working");
    await expect(panel).toContainText("Anon reads of an exposed table");

    // The last good poll is 20 minutes old and the newest one failed; another is still running.
    await adminQuery(
      `UPDATE supahound.poll_runs SET started_at = started_at - interval '20 minutes', finished_at = finished_at - interval '20 minutes',
         window_start = window_start - interval '20 minutes', window_end = window_end - interval '20 minutes' WHERE project_id = $1`,
      [project!.id],
    );
    await adminQuery(
      `INSERT INTO supahound.poll_runs (tenant_id, project_id, window_start, window_end, status, error_code, started_at, finished_at)
       VALUES ($1, $2, now() - interval '3 minutes', now() - interval '2 minutes', 'unable_to_assess', 'rate_limited', now() - interval '1 minute', now()),
              ($1, $2, now() - interval '3 minutes', now() - interval '2 minutes', 'running', NULL, now(), NULL)`,
      [tenant, project!.id],
    );
    await page.reload();
    await expect(panel).toHaveAttribute("data-state", "not_monitoring");
    await expect(panel).toContainText("Supabase is limiting how often Supahound may read these logs");
    await page.goto(`/w/${tenant}`);
    await expect(row).toContainText("Not monitoring since");

    // Access revoked in Supabase: the page says so and links to where it is fixed.
    await adminQuery("UPDATE supahound.projects SET paused = true WHERE id = $1", [project!.id]);
    await adminQuery(
      `UPDATE supahound.connections SET sealed_token = ''::bytea, disconnected_at = now(), disconnect_reason = 'revoked', delete_after = now() + interval '30 days'
       WHERE id = $1`,
      [connection],
    );
    await page.reload();
    await expect(row).toContainText("Supabase access revoked");
    await page.goto(dashboard);
    await expect(link("Supabase connection")).toContainText("Access revoked");
    await expect(panel.getByRole("link", { name: "Supabase connections" }).first()).toHaveAttribute("href", `/w/${tenant}/settings`);
  });
});
