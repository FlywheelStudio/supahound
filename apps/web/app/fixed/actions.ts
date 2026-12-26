"use server";

import { redeemFixLink } from "@supahound/core/db/incidentFixes";
import { alertPeople } from "@supahound/core/db/repo";
import { withTenant } from "@supahound/core/db/tenant";
import { env } from "cloudflare:workers";
import { redirect } from "next/navigation";
import { withPool } from "../../lib/db";
import { renderFixedEmail } from "../../lib/email/markNotice";
import { fixedPagePath, incidentTitle } from "../../lib/incidentFix";
import { incidentPath } from "../../lib/nav";
import { tellProject } from "../../lib/tellProject";

// Confirm on the page behind an "I fixed this" email link (issue #211, decision 052). Nobody is signed
// in, so core checks the token, its expiry, that it is unused and that its person may still mark
// incidents fixed. Everyone on the project then hears about it, so a forwarded link is never a quiet
// way to close an incident. The mark stands if an email fails: it shows on the dashboard too.
export async function confirmFixedAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  const now = new Date();
  await withPool(async (pool) => {
    const link = await redeemFixLink(pool, token, now);
    if (!link?.changed) return;
    const people = await withTenant(pool, link.tenant, (tx) => alertPeople(tx, link.project));
    const mail = renderFixedEmail({
      projectName: link.projectName,
      title: incidentTitle(link.detectors),
      linkOwner: people.find((p) => p.userId === link.user)?.email ?? null,
      incidentUrl: new URL(incidentPath(link.tenant, link.project, link.incident), env.APP_URL).toString(),
    });
    await tellProject(pool, link.tenant, link.project, mail);
  });
  redirect(fixedPagePath(token));
}
