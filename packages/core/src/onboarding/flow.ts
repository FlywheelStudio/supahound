import { accessForAccount, seatsFor, TRIAL_DAYS, type Seats } from "../billing/policy.js";
import { trialEndsAt } from "../billing/projects.js";
import { billedTiers, getBilling, projectTiers } from "../db/billing.js";
import { getClosure } from "../db/closure.js";
import { publicTableSet } from "../db/detectionSettings.js";
import {
  claimEmail, emailIsDue, finishEmail, TRIAL_NOTICE_DAYS, UNFINISHED_AFTER_HOURS, UNFINISHED_UNTIL_HOURS, workspaceAddresses, type OnboardingEmailKind,
} from "../db/onboardingEmails.js";
import { getPostureScan, listPostureFindings, postureSummaries } from "../db/posture.js";
import { alertRecipients, countConnections, getProject } from "../db/repo.js";
import { withTenant, type TenantTx } from "../db/tenant.js";
import { SEVERITY_RANK } from "../detectors/finding.js";
import type { RenderedEmail } from "../alerts/email.js";
import type { AlertDeps } from "../poller/pollProject.js";
import { acceptedAsPublic, countBySeverity } from "../posture/findings.js";
import { checkTitle } from "../posture/fix.js";
import type { ProjectScope, TenantId } from "../tenancy/scope.js";
import type { Pool } from "pg";
import { renderFirstScanEmail, renderTrialEndingEmail, renderUnfinishedEmail, type SetupStep } from "./emails.js";

// Sends the follow-up emails (decision 057). Each kind at most once per workspace: it is claimed in one
// transaction, sent outside any, and marked in another.

export interface OnboardingDeps {
  app: Pool;
  alerts: AlertDeps;
}

interface Draft {
  to: string[];
  email: RenderedEmail;
}

const HOUR = 3_600_000;

async function sendOnce(
  deps: OnboardingDeps, tenant: TenantId, kind: OnboardingEmailKind, now: Date, draft: (tx: TenantTx) => Promise<Draft | null>,
): Promise<number> {
  const d = await withTenant(deps.app, tenant, async (tx) => {
    if (!(await emailIsDue(tx, kind, now))) return null;
    // A workspace that is closing or closed gets no more of these.
    if (await getClosure(tx)) return null;
    const made = await draft(tx);
    return made && made.to.length > 0 && (await claimEmail(tx, kind, now)) ? made : null;
  });
  if (!d) return 0;
  let sent = 0;
  for (const to of d.to) {
    try {
      await deps.alerts.send({ to, from: deps.alerts.from, ...d.email });
      sent += 1;
    } catch {
      // Counted by its absence; the address never reaches a log.
    }
  }
  await withTenant(deps.app, tenant, (tx) => finishEmail(tx, kind, sent > 0));
  return sent;
}

const link = (deps: OnboardingDeps, path: string) => new URL(path, deps.alerts.appUrl).toString();

// After a poll: the workspace's first finished scan.
export function sendFirstScan(scope: ProjectScope, deps: OnboardingDeps, now: Date): Promise<number> {
  return sendOnce(deps, scope.tenantId, "first_scan", now, async (tx) => {
    const project = await getProject(tx, scope.projectId);
    const scan = await getPostureScan(tx, scope.projectId);
    if (!project || !scan?.catalogScannedAt) return null;
    const accepted = await publicTableSet(tx, scope.projectId);
    const open = (await listPostureFindings(tx, scope.projectId)).filter((f) => !acceptedAsPublic(f, accepted));
    const top = [...new Set([...open].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]).map(checkTitle))];
    return {
      to: await alertRecipients(tx, scope.projectId),
      email: renderFirstScanEmail({
        projectName: project.name, counts: countBySeverity(open), top, advisorMissing: scan.advisorStatus !== null && scan.advisorStatus !== "ok",
        url: link(deps, `/w/${scope.tenantId}/p/${scope.projectId}/posture`),
      }),
    };
  });
}

async function workspace(tx: TenantTx): Promise<{ name: string; createdAt: Date } | null> {
  const [r] = await tx.query<{ name: string; created_at: Date }>("SELECT name, created_at FROM supahound.tenants WHERE id = $1", [tx.tenantId]);
  return r ? { name: r.name, createdAt: r.created_at } : null;
}

const STEP_PATH: Record<SetupStep, string> = { card: "/billing", connect: "", projects: "/projects" };

// The step an owner stopped at, or null when there is nothing to remind them of.
async function unfinishedStep(tx: TenantTx): Promise<SetupStep | null> {
  const billing = await getBilling(tx);
  if (accessForAccount(billing) === "blocked") return billing.cardVerifiedAt === null ? "card" : null;
  if ((await tx.query("SELECT 1 FROM supahound.projects WHERE tenant_id = $1 LIMIT 1", [tx.tenantId])).length > 0) return null;
  return (await countConnections(tx)) > 0 ? "projects" : "connect";
}

// The hourly job of one workspace (billing on).
export async function runOnboardingEmails(deps: OnboardingDeps, tenant: TenantId, now: Date): Promise<{ sent: number }> {
  let sent = await sendOnce(deps, tenant, "setup_unfinished", now, async (tx) => {
    const ws = await workspace(tx);
    const age = ws ? (now.getTime() - ws.createdAt.getTime()) / HOUR : 0;
    if (!ws || age < UNFINISHED_AFTER_HOURS || age >= UNFINISHED_UNTIL_HOURS) return null;
    const step = await unfinishedStep(tx);
    if (!step) return null;
    return {
      to: await workspaceAddresses(tx, ["owner"]),
      email: renderUnfinishedEmail({ workspaceName: ws.name, step, url: link(deps, `/w/${tenant}${STEP_PATH[step]}`) }),
    };
  });
  sent += await sendOnce(deps, tenant, "trial_ending", now, async (tx) => {
    const billing = await getBilling(tx);
    const trialEnd = trialEndsAt(billing, now);
    if (!trialEnd || billing.exempt || billing.cancelAtPeriodEnd || trialEnd.getTime() - now.getTime() > TRIAL_NOTICE_DAYS * 24 * HOUR) return null;
    const tiers = billedTiers(await projectTiers(tx));
    // Per-project billing with no watched project costs nothing after the trial.
    if (billing.model === "project" && tiers.length === 0) return null;
    const seats: Seats = seatsFor(tiers);
    const [{ n } = { n: 0 }] = await tx.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM supahound.incidents WHERE tenant_id = $1 AND opened_at >= $2",
      [tenant, new Date(trialEnd.getTime() - TRIAL_DAYS * 24 * HOUR)],
    );
    const toFix = [...(await postureSummaries(tx)).values()].reduce((sum, s) => sum + s.counts.critical + s.counts.high + s.counts.medium + s.counts.low, 0);
    const ws = await workspace(tx);
    return {
      to: await workspaceAddresses(tx, ["owner", "admin"]),
      email: renderTrialEndingEmail({ workspaceName: ws?.name ?? "", trialEnd, seats, incidents: n, toFix, url: link(deps, `/w/${tenant}/billing`) }),
    };
  });
  return { sent };
}
