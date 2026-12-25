import { expect, test } from "@playwright/test";
import { lastMailTo } from "../support/mail";
import { addViewer, adminQuery, pollPickedProject, userIdFor } from "../support/seed";
import { createPaidWorkspace, settled, signIn, tenantFromUrl, uniqueEmail } from "../support/session";

// UAT for "This is normal for my app" (issue #223, decision 061), with an expected network (decision
// 050): the confirm page, the Marked normal list, who may use them, and what stays impossible to
// silence. Marking a table: UAT-W51 in posture.uat.spec.ts.

const NETWORK = "example telecom ag";

async function seedServiceRoleIncident(tenant: string, project: string): Promise<string> {
  const [incident] = await adminQuery<{ id: string }>(
    `INSERT INTO supahound.incidents (tenant_id, project_id, actor, status, severity, detectors, signals, finding_count, hits, opened_at, last_seen_at)
     VALUES ($1, $2, 'service_role:net:0123456789ab', 'open', 'high', '{service_role_misuse}', '{non_hosting_network}', 1, 3,
             now() - interval '6 minutes', now() - interval '4 minutes')
     RETURNING id`,
    [tenant, project],
  );
  const [run] = await adminQuery<{ id: string }>(
    `INSERT INTO supahound.poll_runs (tenant_id, project_id, window_start, window_end, status)
     VALUES ($1, $2, now() - interval '10 minutes', now() - interval '5 minutes', 'ok') RETURNING id`,
    [tenant, project],
  );
  await adminQuery(
    `INSERT INTO supahound.findings (tenant_id, project_id, poll_run_id, incident_id, detector, severity, actor, signals, evidence, hits, first_seen, last_seen)
     VALUES ($1, $2, $3, $4, 'service_role_misuse', 'high', 'service_role:net:0123456789ab', '{non_hosting_network}',
             jsonb_build_object('callerClass', 'server', 'networkType', 'other', 'asn', null, 'network', $5::text, 'expectedNetwork', false),
             3, now() - interval '6 minutes', now() - interval '4 minutes')`,
    [tenant, project, run!.id, incident!.id, NETWORK],
  );
  return incident!.id;
}

test.describe("UAT: marked normal", () => {
  test("UAT-W55 an owner marks an incident's network normal on the confirm page; a viewer cannot; Remove brings it back", async ({ page, browser }) => {
    const email = uniqueEmail("w55");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w55 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    await pollPickedProject(tenant, "Api", []);
    const [{ id: project }] = await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]) as [{ id: string }];
    const incident = await seedServiceRoleIncident(tenant, project);
    const incidentUrl = `/w/${tenant}/p/${project}/incidents/${incident}`;
    const listUrl = `/w/${tenant}/p/${project}/settings/normal`;
    const marks = () => adminQuery("SELECT network FROM supahound.expected_networks WHERE tenant_id = $1", [tenant]);

    // From the incident to the confirm page. Opening it changes nothing.
    await page.goto(incidentUrl);
    await expect(page.getByRole("region", { name: "Incident facts" })).toContainText(NETWORK);
    await settled(page);
    await page.getByRole("link", { name: "This is normal for my app" }).click();
    await expect(page).toHaveURL(`${incidentUrl}/normal`);
    await expect(page.getByRole("heading", { name: `Do your own servers use the network ${NETWORK}?` })).toBeVisible();
    await expect(page.getByRole("list", { name: "What to mark normal" })).toContainText("Still alerts");
    expect(await marks()).toEqual([]);
    await page.goto(`${incidentUrl}/normal`);
    const confirm = page.getByRole("button", { name: `Confirm: ${NETWORK} is normal` });
    const ownerForm = await page.locator("form", { has: confirm }).evaluate((f) => f.outerHTML);

    // A viewer reads who can, and the owner's form replayed is refused by the server.
    const viewer = await browser.newPage();
    const viewerEmail = uniqueEmail("w55-viewer");
    await signIn(viewer, viewerEmail);
    await addViewer(tenant, await userIdFor(viewerEmail));
    await viewer.goto(incidentUrl);
    await expect(viewer.getByRole("link", { name: /This is normal/ })).toHaveCount(0);
    await viewer.goto(`${incidentUrl}/normal`);
    await expect(viewer.getByRole("main")).toContainText(`Only the project's owners and admins can mark something normal. Ask ${email}.`);
    await expect(viewer.getByRole("button", { name: /Confirm/ })).toHaveCount(0);
    await settled(viewer);
    await viewer.evaluate((html) => {
      document.body.insertAdjacentHTML("beforeend", html);
      (document.body.lastElementChild as HTMLFormElement).requestSubmit();
    }, ownerForm);
    await expect(viewer).toHaveURL(/normal=role/);
    expect(await marks()).toEqual([]);

    await settled(page);
    await confirm.click();
    await expect(page).toHaveURL(`${listUrl}?normal=marked`);
    await expect(page.getByRole("status")).toHaveText(/Marked normal/);
    const list = page.getByRole("list", { name: "Marked normal" });
    await expect(list).toContainText(`Network ${NETWORK}`);
    await expect(list).toContainText(`Marked by ${email} on`);
    expect(await marks()).toEqual([{ network: NETWORK }]);
    const audit = await adminQuery<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM supahound.audit_log WHERE tenant_id = $1 AND action = 'detection_setting'", [tenant]);
    expect(audit.map((a) => a.detail)).toMatchObject([{ setting: "expected_network", change: "mark", network: NETWORK }]);
    const mail = await lastMailTo(email, new RegExp(`^Marked normal: ${NETWORK} on Api$`));
    expect(mail.text).toContain(`${email} marked ${NETWORK} normal for Api.`);
    expect(mail.text).toContain(listUrl);

    // The incident says so, and the dashboard says how many things are quiet.
    await page.goto(incidentUrl);
    await expect(page.getByRole("main")).toContainText("Everything in this incident is marked normal");
    await expect(page.getByRole("button", { name: "I fixed this" })).toHaveCount(0);
    await page.goto(`/w/${tenant}/p/${project}`);
    await expect(page.getByRole("main")).toContainText("1 thing marked normal");
    await expect(page.getByRole("main")).toContainText("No open incidents.");

    // The viewer sees the list without Remove.
    await viewer.goto(listUrl);
    await expect(viewer.getByRole("list", { name: "Marked normal" })).toContainText(NETWORK);
    await expect(viewer.getByRole("button", { name: /Remove/ })).toHaveCount(0);
    await viewer.close();

    await page.goto(listUrl);
    await settled(page);
    await page.getByRole("button", { name: `Remove ${NETWORK}` }).click();
    await expect(page).toHaveURL(`${listUrl}?normal=removed`);
    await expect(page.getByRole("main")).toContainText("Nothing is marked normal.");
    expect(await marks()).toEqual([]);
    await page.goto(incidentUrl);
    await expect(page.getByRole("button", { name: "I fixed this" })).toBeVisible();
  });

  test("UAT-W62 a signed-out owner lands on the confirm page after signing in; a leaked key or a critical incident offers no Confirm", async ({ page, browser }) => {
    const email = uniqueEmail("w62");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w62 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    await pollPickedProject(tenant, "Api", []);
    const [{ id: project }] = await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]) as [{ id: string }];
    const incident = await seedServiceRoleIncident(tenant, project);
    const url = `/w/${tenant}/p/${project}/incidents/${incident}/normal`;

    const context = await browser.newContext();
    const fresh = await context.newPage();
    await fresh.goto(url);
    await expect(fresh).toHaveURL(`/login?next=${encodeURIComponent(url)}`);
    await settled(fresh);
    await fresh.getByLabel("Work email").fill(email);
    await fresh.getByRole("button", { name: "Email me a sign-in link" }).click();
    await expect(fresh.getByText("Check your email for a sign-in link.")).toBeVisible();
    const sent = (await (await fetch(`${process.env.E2E_AUTH_URL}/__test/sent`)).json()) as { email: string; tokenHash: string; type: string }[];
    const link = sent.filter((s) => s.email === email).at(-1)!;
    await fresh.goto(`/auth/confirm?token_hash=${link.tokenHash}&type=${link.type}`);
    await expect(fresh).toHaveURL(url);
    await expect(fresh.getByRole("button", { name: /^Confirm/ })).toBeVisible();
    await context.close();

    await adminQuery("UPDATE supahound.incidents SET signals = '{non_hosting_network,browser_caller}', severity = 'critical' WHERE id = $1", [incident]);
    await page.goto(url);
    await expect(page.getByRole("main")).toContainText("gives full access to your database");
    await expect(page.getByRole("button", { name: /^Confirm/ })).toHaveCount(0);
    await adminQuery("UPDATE supahound.incidents SET signals = '{non_hosting_network}' WHERE id = $1", [incident]);
    await page.goto(url);
    await expect(page.getByRole("main")).toContainText("Critical incidents can't be marked normal from here");
    await expect(page.getByRole("button", { name: /^Confirm/ })).toHaveCount(0);
  });

  test("UAT-W63 a function is marked normal for 90 days; near its end an owner keeps it and a viewer cannot", async ({ page, browser }) => {
    const email = uniqueEmail("w63");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w63 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    await pollPickedProject(tenant, "Api", []);
    const [{ id: project }] = await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]) as [{ id: string }];
    const incident = await seedServiceRoleIncident(tenant, project);
    // The same incident, but about calls to an exposed function.
    await adminQuery("UPDATE supahound.incidents SET detectors = '{rpc_exposure}', signals = '{definer_rpc_call}', severity = 'medium', actor = 'anon:asn:unknown' WHERE id = $1", [incident]);
    await adminQuery(
      `UPDATE supahound.findings SET detector = 'rpc_exposure', signals = '{definer_rpc_call}', severity = 'medium', evidence = '{"function": "total", "role": "anon"}'
       WHERE incident_id = $1`, [incident]);
    const listUrl = `/w/${tenant}/p/${project}/settings/normal`;
    const days = async () => (await adminQuery<{ d: number }>("SELECT round(extract(epoch FROM ends_at - now()) / 86400)::int AS d FROM supahound.normal_marks WHERE tenant_id = $1", [tenant])).map((r) => r.d);

    await page.goto(`/w/${tenant}/p/${project}/incidents/${incident}/normal`);
    await expect(page.getByRole("heading", { name: "Is the function public.total() meant to be called by anyone?" })).toBeVisible();
    await expect(page.getByRole("list", { name: "What to mark normal" })).toContainText("90 days");
    await settled(page);
    await page.getByRole("button", { name: "Confirm: public.total() is normal" }).click();
    await expect(page).toHaveURL(`${listUrl}?normal=marked`);
    expect(await days()).toEqual([90]);

    await adminQuery("UPDATE supahound.normal_marks SET marked_at = now() - interval '85 days', ends_at = now() + interval '5 days' WHERE tenant_id = $1", [tenant]);
    await page.goto(listUrl);
    const keep = page.getByRole("button", { name: "Keep public.total()" });
    const ownerForm = await page.locator("form", { has: keep }).evaluate((f) => f.outerHTML);
    const viewer = await browser.newPage();
    const viewerEmail = uniqueEmail("w63-viewer");
    await signIn(viewer, viewerEmail);
    await addViewer(tenant, await userIdFor(viewerEmail));
    await viewer.goto(listUrl);
    await expect(viewer.getByRole("list", { name: "Marked normal" })).toContainText("Ends ");
    await expect(viewer.getByRole("button", { name: /Keep|Remove/ })).toHaveCount(0);
    await settled(viewer);
    await viewer.evaluate((html) => {
      document.body.insertAdjacentHTML("beforeend", html);
      (document.body.lastElementChild as HTMLFormElement).requestSubmit();
    }, ownerForm);
    await expect(viewer).toHaveURL(/normal=role/);
    await viewer.close();
    expect(await days()).toEqual([5]);

    await settled(page);
    await keep.click();
    await expect(page).toHaveURL(`${listUrl}?normal=kept`);
    expect(await days()).toEqual([90]);
    expect((await lastMailTo(email, /^Kept normal: public\.total\(\) on Api$/)).text).toContain(`${email} kept public.total() normal for Api.`);
  });

  test("UAT-W64 an owner marks a support person's lookups normal by entering their user ID; an admin and a wrong ID cannot", async ({ page, browser }) => {
    const email = uniqueEmail("w64");
    await signIn(page, email);
    await page.getByLabel("Workspace name").fill("w64 Co");
    await createPaidWorkspace(page);
    const tenant = tenantFromUrl(page);
    await pollPickedProject(tenant, "Api", []);
    const [{ id: project }] = await adminQuery<{ id: string }>("SELECT id FROM supahound.projects WHERE tenant_id = $1", [tenant]) as [{ id: string }];
    const incident = await seedServiceRoleIncident(tenant, project);
    const person = "11111111-1111-4111-8111-111111111111";
    await adminQuery("UPDATE supahound.incidents SET detectors = '{cross_tenant}', signals = '{other_owner}', severity = 'critical', actor = $2 WHERE id = $1", [incident, `user:${person}`]);
    await adminQuery(
      `UPDATE supahound.findings SET detector = 'cross_tenant', signals = '{other_owner}', severity = 'critical', actor = $2,
              evidence = '{"table": "orders", "method": "GET", "foreignIdCount": 1, "otherTables": 0, "unparsedFilters": 0}'
       WHERE incident_id = $1`, [incident, `user:${person}`]);
    const url = `/w/${tenant}/p/${project}/incidents/${incident}/normal`;
    const marks = () => adminQuery("SELECT kind FROM supahound.normal_marks WHERE tenant_id = $1", [tenant]);

    await page.goto(url);
    const confirm = page.getByRole("button", { name: /^Confirm: User [0-9a-f]{8} reading public\.orders is normal$/ });
    await expect(confirm).toBeVisible();
    expect(await page.content()).not.toContain(person);
    const ownerForm = await page.locator("form", { has: confirm }).evaluate((f) => f.outerHTML);

    // An admin reads who can, and the owner's form with the right ID is refused by the server.
    const admin = await browser.newPage();
    const adminEmail = uniqueEmail("w64-admin");
    await signIn(admin, adminEmail);
    await adminQuery("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'admin')", [tenant, await userIdFor(adminEmail)]);
    await admin.goto(url);
    await expect(admin.getByRole("main")).toContainText(`Only the project's owners can mark a person's lookups normal. Ask ${email}.`);
    await settled(admin);
    await admin.evaluate(([html, id]) => {
      document.body.insertAdjacentHTML("beforeend", html!);
      const form = document.body.lastElementChild as HTMLFormElement;
      form.querySelector<HTMLInputElement>("input[name=userId]")!.value = id!;
      form.requestSubmit();
    }, [ownerForm, person]);
    await expect(admin).toHaveURL(/normal=owner_role/);
    await admin.close();

    await settled(page);
    await page.getByLabel("Their Supabase user ID").fill("22222222-2222-4222-8222-222222222222");
    await confirm.click();
    await expect(page).toHaveURL(`${url}?normal=person`);
    await expect(page.getByRole("status")).toHaveText(/not the person in this incident/);
    expect(await marks()).toEqual([]);

    await settled(page);
    await page.getByLabel("Their Supabase user ID").fill(person);
    await confirm.click();
    await expect(page).toHaveURL(`/w/${tenant}/p/${project}/settings/normal?normal=marked`);
    expect(await marks()).toEqual([{ kind: "person_table" }]);
    await page.goto(`/w/${tenant}/p/${project}/incidents/${incident}`);
    await expect(page.getByRole("main")).toContainText("Everything in this incident is marked normal");
    const mail = await lastMailTo(email, /^Marked normal: User [0-9a-f]{8} reading public\.orders on Api$/);
    expect(mail.text).not.toContain(person);
  });
});
