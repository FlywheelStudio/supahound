import { expect, test, type Page } from "@playwright/test";
import { inviteLinkIn, lastMailTo } from "../support/mail";
import { adminQuery, sha256Hex, userIdFor } from "../support/seed";
import { settled, signIn, submitWorkspace, uniqueEmail } from "../support/session";

// UAT for the hand-off (decision 058): the owner invites the person with the card before there is a card.

const SUBJECT = /^You are invited to a Supahound workspace/;

test.describe("UAT: hand-off to a workspace admin", () => {
  test("UAT-W75 before the card, an owner invites an admin, who accepts and can add the card; the owner removes them", async ({ page, browser }) => {
    const owner = uniqueEmail("w75");
    const helper = uniqueEmail("w75-helper");
    await signIn(page, owner);
    await page.getByLabel("Workspace name").fill("W75 Secret Name");
    await submitWorkspace(page);
    await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}\/billing/);
    const tenant = /\/w\/([0-9a-f-]{36})/.exec(page.url())![1]!;

    await page.getByRole("link", { name: "Invite them as an admin" }).click();
    await expect(page).toHaveURL(new RegExp(`/w/${tenant}/settings#admins$`));
    await page.getByLabel("Invite an admin by email").fill(helper);
    await page.getByRole("button", { name: "Send invite" }).click();
    await expect(page.getByRole("status")).toHaveText("Invite sent. It expires in 7 days.");
    await expect(page.getByRole("list", { name: "Pending admin invites" })).toContainText(helper);

    // The email names the sender, never the text they typed. Only the token's hash is stored.
    const mail = await lastMailTo(helper, SUBJECT);
    expect(mail.text).toContain(`${owner} asked you to help set up their Supahound workspace, as Admin.`);
    expect(mail.text).not.toContain("Secret Name");
    const link = inviteLinkIn(mail);
    const rows = await adminQuery<{ token_hash: string }>("SELECT token_hash FROM supahound.workspace_invites WHERE tenant_id = $1", [tenant]);
    expect(rows).toEqual([{ token_hash: sha256Hex(new URL(link, "http://x").searchParams.get("token")!) }]);

    // Someone else with the link gets nothing.
    const otherCtx = await browser.newContext();
    const other = await otherCtx.newPage();
    await other.goto(link);
    await expect(other.getByRole("heading", { name: "You are invited to a Supahound workspace" })).toBeVisible();
    await signIn(other, uniqueEmail("w75-other"));
    await other.goto(link);
    await expect(other.getByRole("button", { name: "Accept invite" })).toHaveCount(0);
    await otherCtx.close();

    const ctx = await browser.newContext();
    const them: Page = await ctx.newPage();
    await signIn(them, helper);
    await them.goto(link);
    await expect(them.getByRole("heading", { name: "Join W75 Secret Name" })).toBeVisible();
    await them.getByRole("button", { name: "Accept invite" }).click();

    // No card yet, so they land on the card step, and may take it.
    await expect(them).toHaveURL(new RegExp(`/w/${tenant}/billing`));
    await expect(them.getByRole("checkbox")).toBeVisible();
    await them.goto(`/w/${tenant}/settings`);
    await expect(them.getByRole("list", { name: "Owners and admins" })).toContainText(`${helper}(you)Admin`);
    await expect(them.getByRole("button", { name: "Send invite" })).toHaveCount(0);

    // The owner's forms do nothing in an admin's hands.
    await page.reload();
    await settled(page);
    const form = await page.locator("form", { has: page.getByRole("button", { name: "Send invite" }) }).evaluate((f) => f.outerHTML);
    await them.evaluate((html) => document.body.insertAdjacentHTML("beforeend", `<div id="replay">${html}</div>`), form);
    await them.locator("#replay input[name=email]").fill(uniqueEmail("w75-third"));
    await them.locator("#replay button").click();
    await expect(them.getByRole("alert").or(them.getByRole("status")).first()).toHaveText("Only a workspace owner can invite or remove admins.");
    expect(await adminQuery("SELECT 1 FROM supahound.workspace_invites WHERE tenant_id = $1", [tenant])).toHaveLength(1);

    // A project viewer sees no admins section.
    const viewerCtx = await browser.newContext();
    const viewer = await viewerCtx.newPage();
    const viewerEmail = uniqueEmail("w75-viewer");
    await signIn(viewer, viewerEmail);
    await adminQuery("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')", [tenant, await userIdFor(viewerEmail)]);
    await viewer.goto(`/w/${tenant}/settings`);
    await expect(viewer.getByRole("heading", { name: "Workspace settings" })).toBeVisible();
    await expect(viewer.getByRole("heading", { name: "Owners and admins" })).toHaveCount(0);
    await viewerCtx.close();

    await page.getByRole("button", { name: `Remove ${helper}` }).click();
    await expect(page.getByRole("status")).toHaveText("Admin removed. They no longer have access to this workspace.");
    expect((await them.goto(`/w/${tenant}/settings`))?.status()).toBe(404);
    await ctx.close();
  });
});
