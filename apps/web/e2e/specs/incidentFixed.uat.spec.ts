import { expect, test, type Page } from "@playwright/test";
import { fixLinkIn, lastMailTo } from "../support/mail";
import { addViewer, adminQuery, pollAttack, pollAttackAgain, userIdFor } from "../support/seed";
import { createPaidWorkspace, settled, signIn, tenantFromUrl, uniqueEmail } from "../support/session";

// UAT for "I fixed this" (issue #211, decision 052): mark and undo on the incident page, the email
// link that needs no sign-in, and what a person sees when the problem comes back.

async function workspaceWithIncident(page: Page, tag: string) {
  const email = uniqueEmail(tag);
  await signIn(page, email);
  await page.getByLabel("Workspace name").fill(`${tag} Co`);
  await createPaidWorkspace(page);
  const tenant = tenantFromUrl(page);
  await pollAttack(tenant, "Api");
  const [row] = await adminQuery<{ id: string; project_id: string }>("SELECT id, project_id FROM supahound.incidents WHERE tenant_id = $1", [tenant]);
  const project = row!.project_id;
  return { email, tenant, project, incident: row!.id, list: `/w/${tenant}/p/${project}/incidents` };
}

const fixesOf = (tenant: string) =>
  adminQuery<{ source: string; reopened: boolean }>(
    "SELECT source, reopened_at IS NOT NULL AS reopened FROM supahound.incident_fixes WHERE tenant_id = $1 ORDER BY marked_at", [tenant]);

test.describe("UAT: I fixed this", () => {
  test("UAT-W60 an owner marks an incident fixed, undoes it, and sees it come back; a viewer cannot mark", async ({ page, browser }) => {
    const w = await workspaceWithIncident(page, "w60");
    const url = `${w.list}/${w.incident}`;
    await page.goto(url);
    const button = page.getByRole("button", { name: "I fixed this" });
    await expect(button).toBeVisible();
    const ownerForm = await page.locator("form", { has: button }).evaluate((f) => f.outerHTML);

    // A viewer sees no button, and the owner's form replayed is refused by the server.
    const viewer = await browser.newPage();
    const viewerEmail = uniqueEmail("w60-viewer");
    await signIn(viewer, viewerEmail);
    await addViewer(w.tenant, await userIdFor(viewerEmail));
    await viewer.goto(url);
    await expect(viewer.getByText("owners, admins and editors can mark this incident fixed")).toBeVisible();
    await expect(viewer.getByRole("button", { name: "I fixed this" })).toHaveCount(0);
    await settled(viewer);
    await viewer.evaluate((html) => {
      document.body.insertAdjacentHTML("beforeend", html);
      (document.body.lastElementChild as HTMLFormElement).requestSubmit();
    }, ownerForm);
    await expect(viewer).toHaveURL(/fix=role/);
    expect(await fixesOf(w.tenant)).toEqual([]);
    await viewer.close();

    await settled(page);
    await button.click();
    await expect(page).toHaveURL(`${url}?fix=fixed`);
    await expect(page.getByRole("status")).toHaveText("Marked fixed. We'll email you if it comes back.");
    await expect(page.getByRole("region", { name: "Fixed" })).toContainText(`Marked fixed by ${w.email} on`);
    await expect(button).toHaveCount(0);

    // Off the open list, still in the history.
    await page.goto(`/w/${w.tenant}/p/${w.project}`);
    await expect(page.getByRole("main")).toContainText("No open incidents.");
    await page.goto(w.list);
    await expect(page.getByRole("list", { name: "Incident history" })).toContainText("Marked fixed");

    await page.goto(url);
    await settled(page);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page).toHaveURL(`${url}?fix=undone`);
    await expect(button).toBeVisible();
    await settled(page);
    await button.click();
    await expect(page).toHaveURL(`${url}?fix=fixed`);
    expect(await fixesOf(w.tenant)).toEqual([{ source: "dashboard", reopened: true }, { source: "dashboard", reopened: false }]);

    // The same attack again: a new incident that says so, linked both ways, and an email.
    const mails = await pollAttackAgain(w.tenant, w.project, new Date(Date.now() + 60_000));
    expect(mails.find((m) => m.to === w.email)?.subject).toContain("Came back: Cross-tenant data access");
    await page.goto(url);
    await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
    await settled(page);
    await page.getByRole("link", { name: "See the new incident" }).click();
    await expect(page.getByText("This came back after someone marked it fixed.")).toBeVisible();
    await expect(page.getByRole("link", { name: "See the earlier incident" })).toHaveAttribute("href", url);
  });

  test("UAT-W61 the email link closes one incident without sign-in, only on Confirm, once; everyone is told", async ({ page, browser }) => {
    const w = await workspaceWithIncident(page, "w61");
    const viewer = await browser.newPage();
    const viewerEmail = uniqueEmail("w61-viewer");
    await signIn(viewer, viewerEmail);
    await addViewer(w.tenant, await userIdFor(viewerEmail));
    await adminQuery("UPDATE supahound.memberships SET email = $2 WHERE user_id = $1", [await userIdFor(viewerEmail), viewerEmail]);
    await viewer.close();

    const mails = await pollAttackAgain(w.tenant, w.project, new Date(Date.now() + 60_000));
    expect(fixLinkIn(mails.find((m) => m.to === viewerEmail)!.text)).toBeNull();
    const link = fixLinkIn(mails.find((m) => m.to === w.email)!.text)!;

    // A browser with no session. A mail scanner opening the link changes nothing.
    const context = await browser.newContext();
    const anon = await context.newPage();
    await context.request.get(link);
    await context.request.head(link);
    await anon.goto(link);
    await expect(anon.getByRole("heading", { name: "Did you fix this?" })).toBeVisible();
    await expect(anon.getByRole("main")).toContainText("Cross-tenant data access on Api");
    expect(await fixesOf(w.tenant)).toEqual([]);

    await settled(anon);
    await anon.getByRole("button", { name: "Confirm" }).click();
    await expect(anon.getByRole("heading", { name: "Marked fixed" })).toBeVisible();
    expect(await fixesOf(w.tenant)).toEqual([{ source: "email_link", reopened: false }]);
    for (const to of [w.email, viewerEmail]) {
      const mail = await lastMailTo(to, /^Marked fixed: Cross-tenant data access on Api$/);
      expect(mail.text).toContain(`the email link sent to ${w.email}`);
      expect(mail.text).toContain(`${w.list}/`);
    }

    // It signed nobody in.
    await anon.getByRole("link", { name: "Sign in to see it or undo this" }).click();
    await expect(anon).toHaveURL(/\/login/);

    // The owner undoes it; the used link cannot close it again.
    await page.goto(`${w.list}/${w.incident}`);
    await expect(page.getByRole("region", { name: "Fixed" })).toContainText(`from the email link sent to ${w.email}`);
    await settled(page);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page).toHaveURL(/fix=undone/);
    await anon.goto(link);
    await expect(anon.getByRole("alert")).toContainText("already used");
    await expect(anon.getByRole("button", { name: "Confirm" })).toHaveCount(0);

    // A made-up link says nothing about any project.
    await anon.goto(`/fixed?token=${w.tenant}.${"A".repeat(43)}`);
    await expect(anon.getByRole("alert")).toContainText("not valid");
    await expect(anon.getByRole("main")).not.toContainText("Api");
    await context.close();
  });
});
