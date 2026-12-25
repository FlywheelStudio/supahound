import { alertPeople } from "@supahound/core/db/repo";
import { withTenant } from "@supahound/core/db/tenant";
import { opsLog } from "@supahound/core/logging/opsLog";
import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { env } from "cloudflare:workers";
import type pg from "pg";
import type { RenderedEmail } from "./email/magicLink";

// Emails everyone with a role on the project about a mark someone made (decisions 052 and 061). Best
// effort: the mark is already saved and shows on the dashboard, so a failed email never undoes it.
export async function tellProject(pool: pg.Pool, tenant: TenantId, project: ProjectId, mail: RenderedEmail): Promise<void> {
  const people = await withTenant(pool, tenant, (tx) => alertPeople(tx, project));
  const from = { email: env.EMAIL_FROM_ADDRESS, name: env.EMAIL_FROM_NAME };
  const results = await Promise.allSettled(people.map((p) => env.EMAIL.send({ to: p.email, from, ...mail })));
  const failed = results.filter((r) => r.status === "rejected").length;
  if (failed > 0) opsLog("project_notice_email_failed", { project_id: project, failed });
}
