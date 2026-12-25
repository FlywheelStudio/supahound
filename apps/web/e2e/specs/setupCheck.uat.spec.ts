import { expect, test } from "@playwright/test";
import type { OutgoingEmail } from "@supahound/core/poller/pollProject";
import { addViewer, adminQuery, pollWithPosture, seedConnection, setPosture, setSupabaseProjects, userIdFor } from "../support/seed";
import { createPaidWorkspace, settled, signIn, tenantFromUrl, uniqueEmail } from "../support/session";

// The Setup check page and the test alert (decision 056). The poll is core's real one; its email is
// captured here, because the poller Worker does not run in E2E.

const SHOP = "setupw74shopxxxxxxxx";

test.describe("UAT: setup check", () => {
  test("UAT-W74 a new project goes to the setup check, which updates by itself, and a test alert is confirmed from the email", async ({ page, browser }) => {
    const email = uniqueEmail("w74");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w74 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    const token = `e2e-w74-${tenant}`;
    await setSupabaseProjects(token, [{ ref: SHOP, name: "Shop" }]);
    await seedConnection(tenant, token);
    await page.goto(`/w/${tenant}/projects`);
    await page.getByLabel(/Shop/).check();
    await page.getByRole("button", { name: "Watch selected projects" }).click();
    await expect(page.getByRole("heading", { name: "Setup check" })).toBeVisible();
    await expect(page.getByRole("status")).toHaveText(/Watching 1 new project\./);
    const panel = page.getByRole("region", { name: "Monitoring status" });
    const alertTest = page.getByRole("region", { name: "Test alert" });
    await expect(panel).toHaveAttribute("data-state", "starting");
    await settled(page);

    await page.getByRole("button", { name: "Send me a test alert" }).click();
    await expect(alertTest).toHaveAttribute("data-state", "sending");
    await expect(alertTest.getByRole("button")).toHaveCount(0);

    // The first poll. The page is not reloaded: it has to notice by itself.
    const project = (await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]))[0]!.id;
    const mail: OutgoingEmail[] = [];
    await setPosture(SHOP, [], []);
    await pollWithPosture(tenant, project, new Date(), async (m) => { mail.push(m); });
    await expect(panel).toHaveAttribute("data-state", "monitoring", { timeout: 15_000 });
    await expect(alertTest).toHaveAttribute("data-state", "sent");
    await expect(page.getByRole("region", { name: "First security scan" })).toContainText("Found: no findings");
    await expect(page.getByText("You are being monitored")).toHaveCount(0);
    // The first finished scan sends its own email from the same poll (decision 057).
    expect(mail.map((m) => [m.to, m.subject])).toEqual([[email, "[Test] Supahound alert for Shop"], [email, "Your first Supahound security scan is ready"]]);

    const link = new URL(/https?:\/\/\S+\/setup\?test=\S+/.exec(mail[0]!.text)![0]);
    // Someone else who opens the link confirms nothing.
    const other = await browser.newPage();
    const otherEmail = uniqueEmail("w74-viewer");
    await signIn(other, otherEmail);
    await addViewer(tenant, await userIdFor(otherEmail));
    await other.goto(`${link.pathname}${link.search}`);
    await settled(other);
    await other.getByRole("button", { name: "Yes, the test alert arrived" }).click();
    await expect(other.getByRole("status")).toContainText("older test, or to someone else's");
    await other.close();

    await page.goto(`${link.pathname}${link.search}`);
    await expect(alertTest).toHaveAttribute("data-state", "sent"); // opening the link alone changes nothing
    await settled(page);
    await page.getByRole("button", { name: "Yes, the test alert arrived" }).click();
    await expect(alertTest).toHaveAttribute("data-state", "confirmed");
    await expect(page.getByText("You are being monitored")).toBeVisible();

    await settled(page);
    await page.getByRole("button", { name: "Send another test" }).click();
    await expect(page.getByRole("status")).toContainText("less than 5 minutes ago");
  });
});
