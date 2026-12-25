import type { Pool } from "pg";
import { tenantId, type TenantId } from "../tenancy/scope.js";
import type { TenantTx } from "./tenant.js";

// Which follow-up emails a workspace got (decision 057). A kind is claimed before it is sent, in its
// own transaction, so two jobs, a queue retry or a crash can never send it twice.

export type OnboardingEmailKind = "first_scan" | "setup_unfinished" | "trial_ending";

export const MAX_EMAIL_ATTEMPTS = 3;
const RETRY_AFTER_SECONDS = 15 * 60;

// The reminder goes out once, between these ages of the workspace. The upper end keeps a first
// deploy, or a long outage, from writing to people who left long ago.
export const UNFINISHED_AFTER_HOURS = 24;
export const UNFINISHED_UNTIL_HOURS = 72;
export const TRIAL_NOTICE_DAYS = 2;

const OPEN = `(state = 'failed' AND attempts < ${MAX_EMAIL_ATTEMPTS} AND claimed_at <= $3::timestamptz - make_interval(secs => ${RETRY_AFTER_SECONDS}))`;

// A read, so that asking on every poll writes nothing.
export async function emailIsDue(tx: TenantTx, kind: OnboardingEmailKind, now: Date): Promise<boolean> {
  const [r] = await tx.query<{ open: boolean }>(
    `SELECT ${OPEN} AS open FROM supahound.onboarding_emails WHERE tenant_id = $1 AND kind = $2`, [tx.tenantId, kind, now]);
  return r?.open ?? true;
}

export async function claimEmail(tx: TenantTx, kind: OnboardingEmailKind, now: Date): Promise<boolean> {
  const rows = await tx.query(
    `INSERT INTO supahound.onboarding_emails AS e (tenant_id, kind, claimed_at) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, kind) DO UPDATE SET state = 'claimed', attempts = e.attempts + 1, claimed_at = $3
       WHERE ${OPEN.replace(/\b(state =|attempts <|claimed_at <=)/g, "e.$1")}
     RETURNING kind`,
    [tx.tenantId, kind, now],
  );
  return rows.length > 0;
}

export async function finishEmail(tx: TenantTx, kind: OnboardingEmailKind, sent: boolean): Promise<void> {
  await tx.query("UPDATE supahound.onboarding_emails SET state = $3 WHERE tenant_id = $1 AND kind = $2 AND state = 'claimed'", [
    tx.tenantId, kind, sent ? "sent" : "failed",
  ]);
}

// Owners' addresses, or owners' and admins'.
export async function workspaceAddresses(tx: TenantTx, roles: readonly ("owner" | "admin")[]): Promise<string[]> {
  const rows = await tx.query<{ email: string }>(
    "SELECT DISTINCT lower(email) AS email FROM supahound.memberships WHERE tenant_id = $1 AND role = ANY($2::text[]) AND email IS NOT NULL ORDER BY 1",
    [tx.tenantId, roles],
  );
  return rows.map((r) => r.email);
}

// Scheduler role: the workspaces the hourly job looks at. Whether an email is due is decided inside
// each workspace's own transaction.
export async function onboardingEmailTenants(schedulerPool: Pool, now: Date): Promise<TenantId[]> {
  const res = await schedulerPool.query<{ tenant_id: string }>(
    `SELECT id AS tenant_id FROM supahound.tenants
     WHERE created_at <= $1::timestamptz - make_interval(hours => $2) AND created_at > $1::timestamptz - make_interval(hours => $3)
     UNION
     SELECT tenant_id FROM supahound.billing_accounts
     WHERE trial_end > $1 AND trial_end <= $1::timestamptz + make_interval(days => $4)
     ORDER BY 1`,
    [now, UNFINISHED_AFTER_HOURS, UNFINISHED_UNTIL_HOURS, TRIAL_NOTICE_DAYS],
  );
  return res.rows.map((r) => tenantId(r.tenant_id));
}
