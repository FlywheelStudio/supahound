import { expect, test } from "@playwright/test";
import { adminQuery, pollAttack } from "../support/seed";
import { createPaidWorkspace, settled, signIn, tenantFromUrl, uniqueEmail } from "../support/session";

// The project dashboard's order, its 24-hour chart and the phone layout (issue #219).

test.describe("UAT: project dashboard", () => {
  test("UAT-W57 the dashboard leads with status and incidents, and the chart marks the hours nobody checked", async ({ page }) => {
    await signIn(page, uniqueEmail("w57"));
    await page.getByLabel("Workspace name").fill("w57 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    await pollAttack(tenant, "Api");
    const [project] = await adminQuery<{ id: string }>("UPDATE supahound.projects SET created_at = now() - interval '3 days' WHERE tenant_id = $1 RETURNING id", [tenant]);
    // One earlier hour checked and counted; every other earlier hour was not.
    await adminQuery(
      `INSERT INTO supahound.poll_runs (tenant_id, project_id, window_start, window_end, status, started_at, finished_at, edge_requests)
       SELECT $1, $2, h, h + interval '1 hour', 'ok', h + interval '62 minutes', h + interval '62 minutes', 1234
       FROM (SELECT date_trunc('hour', now()) - interval '5 hours' AS h) t`,
      [tenant, project!.id],
    );
    await page.goto(`/w/${tenant}/p/${project!.id}`);
    await expect(page.getByRole("main").getByRole("heading", { level: 2 })).toHaveText(["Open incidents (1)", "Last 24 hours", "Posture", "Last 30 days"]);
    await expect(page.getByRole("region", { name: "Open incidents (1)" })).toContainText("Cross-tenant data access");
    await expect(page.getByRole("region", { name: "Last 30 days" })).toContainText("Incidents opened1");
    // Little more than an hour of three days was checked, and the seeded poll sends no email.
    await expect(page.getByRole("region", { name: "Last 30 days" })).toContainText(/Time monitored1\.\d%7\d(\.\d)? hours of logs not checked/);
    await expect(page.getByRole("region", { name: "Last 30 days" })).toContainText("Alerts emailed0");

    const chart = page.getByRole("region", { name: "Last 24 hours" });
    await expect(chart).toContainText("1,234 requests seen.");
    await expect(chart).toContainText("of logs not checked");
    await expect(chart.locator("[data-state=checked]").first()).toBeVisible();
    expect(await chart.locator("[data-state=unchecked]").count()).toBeGreaterThanOrEqual(20);
    await settled(page);
    await chart.getByText("Show as a table").click();
    await expect(chart.getByRole("row").filter({ hasText: "1,234 requests" })).toHaveCount(1);
  });

  test("UAT-W58 on a phone the navigation opens from a menu, and nothing runs off the screen", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await signIn(page, uniqueEmail("w58"));
    await page.getByLabel("Workspace name").fill("w58 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    await pollAttack(tenant, "Api");
    const [project] = await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]);
    const nav = page.getByRole("navigation", { name: "Main" });
    for (const path of ["", `/p/${project!.id}`]) {
      await page.goto(`/w/${tenant}${path}`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    }
    await expect(nav).toBeHidden();
    // The status is on the first screen.
    await expect(page.getByRole("region", { name: "Monitoring status" }).getByText("Partly monitoring")).toBeInViewport();
    await settled(page);
    await page.getByText("Menu", { exact: true }).click();
    await nav.getByRole("link", { name: "Incidents" }).click();
    await expect(page).toHaveURL(`/w/${tenant}/p/${project!.id}/incidents`);
    // The menu closed after the choice, and opens from the keyboard too.
    await expect(nav).toBeHidden();
    await settled(page);
    await page.getByRole("checkbox", { name: "Menu" }).press("Space");
    await expect(nav).toBeVisible();
  });

  test("UAT-W59 the overview puts projects nobody watches first and counts them", async ({ page }) => {
    await signIn(page, uniqueEmail("w59"));
    await page.getByLabel("Workspace name").fill("w59 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    await pollAttack(tenant, "Failing");
    // The helper gives every project the same ref, and a workspace holds each ref once.
    await adminQuery("UPDATE supahound.projects SET supabase_ref = 'otherprojectref00001' WHERE tenant_id = $1", [tenant]);
    await pollAttack(tenant, "Attacked");
    await adminQuery("UPDATE supahound.projects SET created_at = now() - interval '1 day' WHERE tenant_id = $1", [tenant]);
    await adminQuery(
      `UPDATE supahound.poll_runs SET window_start = window_start - interval '1 hour', window_end = window_end - interval '1 hour'
       WHERE project_id = (SELECT id FROM supahound.projects WHERE tenant_id = $1 AND name = 'Failing')`,
      [tenant],
    );
    await page.goto(`/w/${tenant}`);
    const projects = page.getByRole("region", { name: "Projects", exact: true });
    await expect(projects).toContainText("1 of 2 projects is not monitored.");
    await expect(projects.getByRole("heading", { level: 3 })).toHaveText(["Not monitored (1)", "Needs attention (1)"]);
    await expect(projects.getByRole("listitem").first()).toContainText("Failing");
    await expect(page.getByRole("main").getByRole("heading", { level: 2 }).last()).toHaveText("Open incidents");
  });
});
