import { expect, test } from "@playwright/test";
import { addViewer, adminQuery, seedConnection, setSupabaseProjects, userIdFor } from "../support/seed";
import { createPaidWorkspace, settled, signIn, tenantFromUrl, uniqueEmail } from "../support/session";

// UAT for incident alert email settings (issue #16, decision 030). The poller's sending is covered
// by the Postgres suite (packages/core/test/db/alerts.test.ts); this covers what a person does.

const SHOP = "shopshopshopshopshop";

test.describe("UAT: incident alert email", () => {
  test("UAT-W17 the owner's address is on file, every incident emails by default, and the owner can raise the threshold", async ({ page }) => {
    const email = uniqueEmail("w17");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w17 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    const token = `e2e-w17-${tenant}`;
    await setSupabaseProjects(token, [{ ref: SHOP, name: "Shop" }]);
    await seedConnection(tenant, token);

    const onFile = await adminQuery<{ email: string }>("SELECT email FROM supahound.memberships WHERE tenant_id = $1", [tenant]);
    expect(onFile.map((r) => r.email)).toEqual([email]);

    await page.goto(`/w/${tenant}/projects`);
    await page.getByLabel(/Shop/).check();
    await page.getByRole("button", { name: "Watch selected projects" }).click();
    await expect(page.getByRole("status")).toHaveText(/Watching 1 new project/);
    await settled(page);

    // The threshold lives in the project's settings (issue #98): project → Notifications.
    await page.getByRole("list", { name: "Watched projects" }).getByRole("link", { name: "Shop", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Shop" })).toBeVisible();
    await settled(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Notifications" }).click();
    await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}\/settings\/notifications$/);

    const select = page.getByLabel("Email alerts for Shop");
    await expect(select).toHaveValue("low");
    await select.selectOption("high");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Email alerts saved: High and above.");
    await expect(page.getByLabel("Email alerts for Shop")).toHaveValue("high");
    const level = await adminQuery<{ email_alerts: string }>("SELECT email_alerts FROM supahound.projects WHERE tenant_id = $1", [tenant]);
    expect(level).toEqual([{ email_alerts: "high" }]);
  });

  test("UAT-W18 a viewer sees the threshold but cannot change it, even by replaying the owner's form", async ({ page, browser }) => {
    const email = uniqueEmail("w18");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w18 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    const token = `e2e-w18-${tenant}`;
    await setSupabaseProjects(token, [{ ref: SHOP, name: "Shop" }]);
    await seedConnection(tenant, token);
    await page.goto(`/w/${tenant}/projects`);
    await page.getByLabel(/Shop/).check();
    await page.getByRole("button", { name: "Watch selected projects" }).click();
    await expect(page.getByRole("status")).toHaveText(/Watching 1 new project/);
    const shopId = (await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]))[0]!.id;
    const settings = `/w/${tenant}/p/${shopId}/settings/notifications`;
    // Capture the form from a server render: a client-rendered React form has no no-JS fallback.
    await page.goto(settings);
    const ownerForm = await page.locator("form", { has: page.getByLabel("Email alerts for Shop") }).evaluate((f) => f.outerHTML);

    const member = await browser.newPage();
    const memberEmail = uniqueEmail("w18-member");
    await signIn(member, memberEmail);
    await addViewer(tenant, await userIdFor(memberEmail));
    await member.goto(settings);
    await expect(member.getByText("Email alerts: Every incident")).toBeVisible();
    await expect(member.getByLabel("Email alerts for Shop")).toHaveCount(0);

    // Visiting the workspace records the member's own address for alerts.
    await member.goto(`/w/${tenant}`);
    await settled(member);
    const addresses = await adminQuery<{ email: string }>("SELECT email FROM supahound.memberships WHERE tenant_id = $1 ORDER BY role", [tenant]);
    expect(addresses.map((r) => r.email).sort()).toEqual([email, memberEmail].sort());

    await member.goto(settings);
    await expect(member.getByText("Email alerts: Every incident")).toBeVisible();
    await settled(member);
    await member.evaluate((html) => {
      document.body.insertAdjacentHTML("beforeend", html);
      const form = document.body.lastElementChild as HTMLFormElement;
      form.querySelector<HTMLInputElement>("select[name=level]")!.value = "critical";
      form.requestSubmit();
    }, ownerForm);
    await expect(member).toHaveURL(/error=alerts_role/);
    await expect(member.getByRole("status")).toHaveText(/Only the project's owners, admins and editors can change email alerts/);
    const level = await adminQuery<{ email_alerts: string }>("SELECT email_alerts FROM supahound.projects WHERE tenant_id = $1", [tenant]);
    expect(level).toEqual([{ email_alerts: "low" }]);

    // As an Editor: every level but Off, which the server refuses in a replayed owner form (decision 059).
    await adminQuery("UPDATE supahound.project_members SET role = 'editor' WHERE tenant_id = $1", [tenant]);
    await member.goto(settings);
    const editorSelect = member.getByLabel("Email alerts for Shop");
    await expect(editorSelect.locator("option")).toHaveText(["Every incident", "Medium and above", "High and above", "Critical only"]);
    await expect(member.getByText("Only the project's owners and admins can turn email alerts off.")).toBeVisible();
    await settled(member);
    await member.evaluate((html) => {
      document.body.insertAdjacentHTML("beforeend", html);
      const form = document.body.lastElementChild as HTMLFormElement;
      form.querySelector<HTMLInputElement>("select[name=level]")!.value = "off";
      form.requestSubmit();
    }, ownerForm);
    await expect(member).toHaveURL(/error=alerts_off_role/);
    expect(await adminQuery("SELECT email_alerts FROM supahound.projects WHERE tenant_id = $1", [tenant])).toEqual([{ email_alerts: "low" }]);
    await member.close();
  });

  test("UAT-W52 the owner sets the RPC burst threshold next to email alerts; out-of-range values and a viewer's replayed form are refused", async ({ page, browser }) => {
    const email = uniqueEmail("w52");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w52 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    const token = `e2e-w52-${tenant}`;
    await setSupabaseProjects(token, [{ ref: SHOP, name: "Shop" }]);
    await seedConnection(tenant, token);
    await page.goto(`/w/${tenant}/projects`);
    await page.getByLabel(/Shop/).check();
    await page.getByRole("button", { name: "Watch selected projects" }).click();
    await expect(page.getByRole("status")).toHaveText(/Watching 1 new project/);
    const shopId = (await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]))[0]!.id;
    const settings = `/w/${tenant}/p/${shopId}/settings/notifications`;
    const threshold = () => adminQuery<{ rpc_burst_hits: number }>("SELECT rpc_burst_hits FROM supahound.projects WHERE tenant_id = $1", [tenant]);

    await page.goto(settings);
    const input = page.getByLabel("RPC burst threshold for Shop");
    await expect(input).toHaveValue("100");
    const ownerForm = await page.locator("form", { has: input }).evaluate((f) => f.outerHTML);
    await settled(page);
    await input.fill("250");
    await page.getByRole("button", { name: "Save threshold" }).click();
    await expect(page.getByRole("status")).toHaveText("RPC burst threshold saved: 250 calls.");
    await expect(page.getByLabel("RPC burst threshold for Shop")).toHaveValue("250");
    expect(await threshold()).toEqual([{ rpc_burst_hits: 250 }]);
    const audit = await adminQuery<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM supahound.audit_log WHERE tenant_id = $1 AND action = 'detection_setting'", [tenant]);
    expect(audit.map((a) => a.detail)).toMatchObject([{ setting: "rpc_burst_hits", from: 100, to: 250 }]);

    // The browser's min/max are a convenience: the server checks the range itself.
    await settled(page);
    await page.evaluate((html) => {
      document.body.insertAdjacentHTML("beforeend", html);
      const form = document.body.lastElementChild as HTMLFormElement;
      form.querySelector<HTMLInputElement>("input[name=hits]")!.value = "5";
      form.noValidate = true;
      form.requestSubmit();
    }, ownerForm);
    await expect(page).toHaveURL(/error=burst_range/);
    await expect(page.getByRole("status")).toHaveText(/Enter a whole number of calls from 10 to 10,000/);
    expect(await threshold()).toEqual([{ rpc_burst_hits: 250 }]);

    const member = await browser.newPage();
    const memberEmail = uniqueEmail("w52-member");
    await signIn(member, memberEmail);
    await addViewer(tenant, await userIdFor(memberEmail));
    await member.goto(settings);
    await expect(member.getByText("RPC burst threshold: 250 calls.")).toBeVisible();
    await expect(member.getByLabel("RPC burst threshold for Shop")).toHaveCount(0);
    await settled(member);
    await member.evaluate((html) => {
      document.body.insertAdjacentHTML("beforeend", html);
      const form = document.body.lastElementChild as HTMLFormElement;
      form.querySelector<HTMLInputElement>("input[name=hits]")!.value = "10000";
      form.requestSubmit();
    }, ownerForm);
    await expect(member).toHaveURL(/error=burst_role/);
    await expect(member.getByRole("status")).toHaveText(/Only the project's owners, admins and editors can change the RPC burst threshold/);
    expect(await threshold()).toEqual([{ rpc_burst_hits: 250 }]);
    await member.close();
  });
});
