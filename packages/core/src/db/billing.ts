import type { Pool } from "pg";
import {
  accessForAccount, isBillingModel, isBillingStatus, isTier, payingAccount, tierFor, USAGE_WINDOW_DAYS,
  type Access, type BillingModel, type BillingStatus, type CardRejection, type Seats, type Tier,
} from "../billing/policy.js";
import { historyWindowFor, type HistoryWindow } from "../billing/history.js";
import { planReconcile, startedTrialEnd, workspaceStanding, type ProjectSub, type WatchedProject } from "../billing/projects.js";
import { verifiedUserId, type ProjectId, type TenantId, type UserId } from "../tenancy/scope.js";
import { getClosure, isClosedNow, WorkspaceClosedError } from "./closure.js";
import { withTenant, type TenantTx } from "./tenant.js";
import { withTenantForUser, type Role } from "./user.js";

// Billing rows (decision 028). Every function runs inside a tenant transaction. Never call Stripe
// from inside one: read, close, call Stripe, then write in a new transaction.

// "stripe": the hosted product; a tenant needs a validated card. "off": self-hosted without billing.
export type BillingMode = "stripe" | "off";

export function billingMode(value: unknown): BillingMode {
  if (value === "stripe" || value === "off") return value;
  throw new Error('SUPAHOUND_BILLING must be "stripe" or "off"');
}

export class PaymentRequiredError extends Error {
  constructor(readonly tenant: TenantId) {
    super("This workspace needs a validated card");
    this.name = "PaymentRequiredError";
  }
}

export interface BillingAccount {
  customerId: string | null;
  status: BillingStatus;
  subscriptionId: string | null;
  seats: Seats | null;
  trialEnd: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cardVerifiedAt: Date | null;
  verificationError: string | null;
  termsVersion: string | null;
  termsAcceptedAt: Date | null;
  // Decision 029: true only while the workspace's sole owner is the user who was granted the
  // exemption. The database computes it on every read.
  exempt: boolean;
  exemptAt: Date | null;
  // Decision 041: "workspace" (seats) or "project" (one subscription per project). In the
  // per-project model, status is the workspace's standing (billing/projects.ts workspaceStanding).
  model: BillingModel;
  // The status of every project subscription the reader may see (payingAccount).
  projectStatuses: BillingStatus[];
  // Decision 048: when an operator marked the workspace Enterprise (one year of history); null
  // otherwise. Only an operator sets it; the app never writes it.
  enterpriseAt: Date | null;
}

interface Row {
  stripe_customer_id: string | null;
  status: string;
  subscription_id: string | null;
  starter_seats: number | null;
  pro_seats: number | null;
  trial_end: Date | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  card_verified_at: Date | null;
  verification_error: string | null;
  terms_version: string | null;
  terms_accepted_at: Date | null;
  exempt: boolean;
  exempt_at: Date | null;
  billing_model: string;
  project_statuses: string[];
  enterprise_at: Date | null;
}

const NONE: BillingAccount = {
  customerId: null, status: "none", subscriptionId: null, seats: null, trialEnd: null, currentPeriodEnd: null,
  cancelAtPeriodEnd: false, cardVerifiedAt: null, verificationError: null, termsVersion: null, termsAcceptedAt: null,
  exempt: false, exemptAt: null, model: "workspace", projectStatuses: [], enterpriseAt: null,
};

// The owners of the tenant, as a list, are exactly [exempt_owner]. Shared by getBilling and grantExemption.
const SOLE_OWNER_IS = (user: string) =>
  `COALESCE((SELECT array_agg(m.user_id) FROM supahound.memberships m
             WHERE m.tenant_id = $1 AND m.role = 'owner') = ARRAY[${user}]::uuid[], false)`;

// The tenant's billing state; a tenant with no row has status "none".
export async function getBilling(tx: TenantTx): Promise<BillingAccount> {
  const [r] = await tx.query<Row>(
    `SELECT stripe_customer_id, status, subscription_id, starter_seats, pro_seats, trial_end, current_period_end,
            cancel_at_period_end, card_verified_at, verification_error, terms_version, terms_accepted_at,
            exempt_owner IS NOT NULL AND ${SOLE_OWNER_IS("exempt_owner")} AS exempt, exempt_at, billing_model, enterprise_at,
            ARRAY(SELECT s.status FROM supahound.project_subscriptions s WHERE s.tenant_id = $1) AS project_statuses
     FROM supahound.billing_accounts WHERE tenant_id = $1`,
    [tx.tenantId],
  );
  if (!r) return NONE;
  return {
    customerId: r.stripe_customer_id,
    status: isBillingStatus(r.status) ? r.status : "none",
    subscriptionId: r.subscription_id,
    seats: r.starter_seats === null || r.pro_seats === null ? null : { starter: r.starter_seats, pro: r.pro_seats },
    trialEnd: r.trial_end,
    currentPeriodEnd: r.current_period_end,
    cancelAtPeriodEnd: r.cancel_at_period_end,
    cardVerifiedAt: r.card_verified_at,
    verificationError: r.verification_error,
    termsVersion: r.terms_version,
    termsAcceptedAt: r.terms_accepted_at,
    exempt: r.exempt,
    exemptAt: r.exempt ? r.exempt_at : null,
    model: isBillingModel(r.billing_model) ? r.billing_model : "workspace",
    projectStatuses: r.project_statuses.filter(isBillingStatus),
    enterpriseAt: r.enterprise_at,
  };
}

// Decision 048: the workspace's history window (billing/history.ts), read from its plan inside the
// transaction that lists or deletes history. A workspace with no billing row is standard.
export async function historyWindow(tx: TenantTx): Promise<HistoryWindow> {
  return historyWindowFor(await getBilling(tx));
}

// $1 is always the tenant. Creates the row on first use, then applies the assignments. `set` is
// a constant from this file, never input.
async function upsert(tx: TenantTx, set: string, params: unknown[]): Promise<void> {
  await tx.query("INSERT INTO supahound.billing_accounts (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING", [tx.tenantId]);
  await tx.query(`UPDATE supahound.billing_accounts SET ${set}, updated_at = now() WHERE tenant_id = $1`, [tx.tenantId, ...params]);
}

// The owner accepted the billing terms on our page, just before Checkout.
export async function acceptBillingTerms(tx: TenantTx, version: string, at: Date): Promise<void> {
  await upsert(tx, "terms_version = $2, terms_accepted_at = $3, verification_error = NULL", [version, at]);
}

// Decision 029. Exempts the workspace while `owner` stays its only owner. The caller must have
// checked the owner's verified email against the exempt domains. False, and nothing written,
// when the user is not the sole owner.
export async function grantExemption(tx: TenantTx, owner: UserId, at: Date): Promise<boolean> {
  const [r] = await tx.query<{ sole: boolean }>(`SELECT ${SOLE_OWNER_IS("$2::uuid")} AS sole`, [tx.tenantId, owner]);
  if (!r?.sole) return false;
  await upsert(tx, "exempt_owner = $2, exempt_at = COALESCE(exempt_at, $3)", [owner, at]);
  return true;
}

export async function setStripeCustomer(tx: TenantTx, customerId: string): Promise<void> {
  await upsert(tx, "stripe_customer_id = $2", [customerId]);
}

export async function recordCardRejected(tx: TenantTx, reason: CardRejection | "error"): Promise<void> {
  await upsert(tx, "verification_error = $2", [reason]);
}

export interface SubscriptionSnapshot {
  id: string;
  customerId: string;
  status: BillingStatus;
  seats: Seats;
  trialEnd: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
}

// Writes Stripe's current view of the subscription. cardVerifiedAt is set when the subscription
// is first created after a card check; later refreshes keep the first value.
export async function saveSubscription(tx: TenantTx, s: SubscriptionSnapshot, cardVerifiedAt: Date | null): Promise<void> {
  await upsert(
    tx,
    `stripe_customer_id = $2, status = $3, subscription_id = $4, starter_seats = $5, pro_seats = $6, trial_end = $7,
     current_period_end = $8, cancel_at_period_end = $9, card_verified_at = COALESCE(card_verified_at, $10),
     verification_error = NULL`,
    [s.customerId, s.status, s.id, s.seats.starter, s.seats.pro, s.trialEnd, s.currentPeriodEnd, s.cancelAtPeriodEnd, cardVerifiedAt],
  );
}

export async function saveSeats(tx: TenantTx, seats: Seats): Promise<void> {
  await upsert(tx, "starter_seats = $2, pro_seats = $3", [seats.starter, seats.pro]);
}

export async function isStripeEventProcessed(tx: TenantTx, eventId: string): Promise<boolean> {
  const rows = await tx.query("SELECT 1 FROM supahound.stripe_events WHERE tenant_id = $1 AND event_id = $2", [tx.tenantId, eventId]);
  return rows.length === 1;
}

// Records a Stripe event for this tenant. False when it was already processed (a replay).
export async function claimStripeEvent(tx: TenantTx, eventId: string, type: string): Promise<boolean> {
  const rows = await tx.query(
    `INSERT INTO supahound.stripe_events (tenant_id, event_id, type) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, event_id) DO NOTHING RETURNING event_id`,
    [tx.tenantId, eventId, type],
  );
  return rows.length === 1;
}

// --- Usage and tiers -------------------------------------------------------------------------------

export interface ProjectTier {
  id: ProjectId;
  tier: Tier;
  requests30d: number | null;
  // Paused projects (their Supabase connection is disconnected, decision 037) are not watched, so
  // they are not billed.
  paused: boolean;
  // A project whose removal is scheduled (decision 042) is not billed: its subscription runs out.
  removing: boolean;
}

export async function projectTiers(tx: TenantTx): Promise<ProjectTier[]> {
  const rows = await tx.query<{ id: ProjectId; billing_tier: string; requests_30d: string | null; paused: boolean; removing: boolean }>(
    `SELECT id, billing_tier, requests_30d, paused, removal_requested_at IS NOT NULL AS removing
     FROM supahound.projects WHERE tenant_id = $1 ORDER BY created_at`,
    [tx.tenantId],
  );
  return rows.map((r) => ({
    id: r.id, tier: isTier(r.billing_tier) ? r.billing_tier : "starter", requests30d: r.requests_30d === null ? null : Number(r.requests_30d),
    paused: r.paused, removing: r.removing,
  }));
}

// The tiers billed: one seat per watched project (not paused, no removal scheduled).
export const billedTiers = (tiers: readonly ProjectTier[]): Tier[] => tiers.filter((t) => !t.paused && !t.removing).map((t) => t.tier);

// Decision 037: whether the workspace pays now (billing/policy.ts payingAccount). Every deletion
// path asks this inside the transaction that would delete.
export async function isPaying(tx: TenantTx): Promise<boolean> {
  return payingAccount(await getBilling(tx));
}

// The data job's one read of the plan: whether the workspace pays (decision 037) and its history
// window (decision 048), from the same row.
export async function retentionPlan(tx: TenantTx): Promise<{ paying: boolean; window: HistoryWindow }> {
  const billing = await getBilling(tx);
  return { paying: payingAccount(billing), window: historyWindowFor(billing) };
}

// Decision 037: one free trial per workspace, ever, and none when the user adding the card owns
// another workspace that already had a validated card (and so a trial). The second check reads
// the user's other workspaces through the owner_trial_history policy. A new sign-in email gets
// around it; a check on the card itself would need data across tenants.
export async function trialAvailable(tx: TenantTx, user: UserId): Promise<boolean> {
  const billing = await getBilling(tx);
  if (billing.cardVerifiedAt !== null || billing.trialEnd !== null) return false;
  const [r] = await tx.query<{ had: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM supahound.billing_accounts b
       JOIN supahound.memberships m ON m.tenant_id = b.tenant_id
       WHERE m.user_id = $2 AND m.role = 'owner' AND b.tenant_id <> $1
         AND (b.card_verified_at IS NOT NULL OR b.trial_end IS NOT NULL)) AS had`,
    [tx.tenantId, user],
  );
  return !r?.had;
}

// The same rule for the workspace's owners, whoever is acting: a webhook has no signed-in user, and an
// admin's own history is not the owners'. Each owner's other workspaces are read as that owner
// (app.user_id), one at a time, through the same owner_trial_history policy. The IDs come from this
// workspace's owner rows, never from a request, and only a yes or no leaves this function.
export async function trialAvailableToOwners(pool: Pool, tenant: TenantId): Promise<boolean> {
  const owners = await withTenant(pool, tenant, (tx) =>
    tx.query<{ user_id: string }>("SELECT user_id FROM supahound.memberships WHERE tenant_id = $1 AND role = 'owner'", [tenant]));
  for (const o of owners) {
    if (!(await withTenantForUser(pool, verifiedUserId(o.user_id), tenant, (tx) => trialAvailable(tx, verifiedUserId(o.user_id))))) return false;
  }
  return withTenant(pool, tenant, async (tx) => {
    const billing = await getBilling(tx);
    return billing.cardVerifiedAt === null && billing.trialEnd === null;
  });
}

// One UTC day of edge-log requests for one project. Counting the same day again replaces it.
export async function saveDailyUsage(tx: TenantTx, project: ProjectId, day: string, requests: number): Promise<void> {
  await tx.query(
    `INSERT INTO supahound.project_usage (tenant_id, project_id, day, requests) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, project_id, day) DO UPDATE SET requests = EXCLUDED.requests, counted_at = now()`,
    [tx.tenantId, project, day, requests],
  );
}

// Sums each project's last 30 counted days (up to and including `today`) and sets its tier.
// A day whose count failed has no row. So a project moves up on what was counted, but moves down only
// when the counted days, scaled to a full window, are below the line too; with no counted day it stays.
export async function refreshProjectTiers(tx: TenantTx, today: string): Promise<ProjectTier[]> {
  const rows = await tx.query<{ id: ProjectId; total: string; days: number; tier: string }>(
    `SELECT p.id, COALESCE(sum(u.requests), 0)::bigint AS total, count(u.day)::int AS days, p.billing_tier AS tier
     FROM supahound.projects p
     LEFT JOIN supahound.project_usage u
       ON u.tenant_id = p.tenant_id AND u.project_id = p.id
      AND u.day > $2::date - $3::int AND u.day <= $2::date
     WHERE p.tenant_id = $1
     GROUP BY p.id, p.billing_tier`,
    [tx.tenantId, today, USAGE_WINDOW_DAYS],
  );
  for (const r of rows) {
    const total = Number(r.total);
    const counted = tierFor(total);
    const keep = r.tier === "pro" && counted === "starter" && (r.days === 0 || tierFor((total / r.days) * USAGE_WINDOW_DAYS) === "pro");
    await tx.query(
      `UPDATE supahound.projects SET requests_30d = $3, billing_tier = $4, usage_counted_at = now()
       WHERE tenant_id = $1 AND id = $2`,
      [tx.tenantId, r.id, total, keep ? "pro" : counted],
    );
  }
  return projectTiers(tx);
}

// --- One subscription per project (decisions 032 and 041) ---------------------------------------

interface SubRow {
  subscription_id: string;
  project_id: string | null;
  supabase_ref: string;
  tier: string;
  status: string;
  trial_end: Date | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
}

const toSub = (r: SubRow): ProjectSub => ({
  subscriptionId: r.subscription_id, projectId: r.project_id, supabaseRef: r.supabase_ref,
  tier: isTier(r.tier) ? r.tier : "starter", status: isBillingStatus(r.status) && r.status !== "none" ? r.status : "canceled",
  trialEnd: r.trial_end, currentPeriodEnd: r.current_period_end, cancelAtPeriodEnd: r.cancel_at_period_end,
});

// Every project subscription of the workspace the reader may see, in creation order. RLS shows a
// signed-in user only the projects they have a role on (decision 036).
export async function listProjectSubscriptions(tx: TenantTx): Promise<ProjectSub[]> {
  const rows = await tx.query<SubRow>(
    `SELECT subscription_id, project_id, supabase_ref, tier, status, trial_end, current_period_end, cancel_at_period_end
     FROM supahound.project_subscriptions WHERE tenant_id = $1 ORDER BY created_at, id`,
    [tx.tenantId],
  );
  return rows.map(toSub);
}

// The projects Supahound bills now: every project that is not paused (decision 037: a paused
// project is not watched and not billed) and whose removal is not scheduled (decision 042: its
// subscription cancels at its period end; an undo makes it billed again, and reconcile resumes it).
export async function watchedProjects(tx: TenantTx): Promise<WatchedProject[]> {
  const rows = await tx.query<{ id: string; supabase_ref: string; billing_tier: string }>(
    "SELECT id, supabase_ref, billing_tier FROM supahound.projects WHERE tenant_id = $1 AND NOT paused AND removal_requested_at IS NULL ORDER BY created_at, id",
    [tx.tenantId],
  );
  return rows.map((r) => ({ id: r.id, supabaseRef: r.supabase_ref, tier: isTier(r.billing_tier) ? r.billing_tier : "starter" }));
}

// Writes Stripe's current view of a project subscription. A new row links to `projectId` when that
// project exists in this workspace and has no other live subscription; otherwise it is stored
// unlinked (the next reconcile cancels it at its period end). An existing row keeps its link:
// only relinkProjectSubscription and the project's removal change it.
export async function saveProjectSubscription(tx: TenantTx, s: Omit<ProjectSub, "projectId">, projectId: string | null): Promise<void> {
  const [link] = projectId
    ? await tx.query<{ ok: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM supahound.projects WHERE tenant_id = $1 AND id = $2)
                AND NOT EXISTS (SELECT 1 FROM supahound.project_subscriptions
                                WHERE tenant_id = $1 AND project_id = $2 AND subscription_id <> $3
                                  AND status NOT IN ('canceled', 'incomplete_expired')) AS ok`,
        [tx.tenantId, projectId, s.subscriptionId],
      )
    : [{ ok: false }];
  await tx.query(
    `INSERT INTO supahound.project_subscriptions
       (tenant_id, project_id, supabase_ref, subscription_id, tier, status, trial_end, current_period_end, cancel_at_period_end)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (subscription_id) DO UPDATE SET
       tier = EXCLUDED.tier, status = EXCLUDED.status, trial_end = EXCLUDED.trial_end,
       current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = EXCLUDED.cancel_at_period_end, updated_at = now()
     WHERE project_subscriptions.tenant_id = EXCLUDED.tenant_id`,
    [tx.tenantId, link?.ok ? projectId : null, s.supabaseRef, s.subscriptionId, s.tier, s.status, s.trialEnd, s.currentPeriodEnd, s.cancelAtPeriodEnd],
  );
}

// A removed project added again takes back its unlinked subscription (billing/projects.ts planReconcile).
export async function relinkProjectSubscription(tx: TenantTx, subscriptionId: string, projectId: string): Promise<void> {
  await tx.query(
    "UPDATE supahound.project_subscriptions SET project_id = $3, updated_at = now() WHERE tenant_id = $1 AND subscription_id = $2 AND project_id IS NULL",
    [tx.tenantId, subscriptionId, projectId],
  );
}

// Recomputes the standing from the watched projects' subscriptions and stores it as the status
// the gate and the scheduler read. Per-project model only; a seat workspace is left as it is.
export async function refreshStanding(tx: TenantTx): Promise<BillingStatus | null> {
  const billing = await getBilling(tx);
  if (billing.model !== "project") return null;
  const standing = workspaceStanding(await watchedProjects(tx), await listProjectSubscriptions(tx));
  await tx.query("UPDATE supahound.billing_accounts SET status = $2, updated_at = now() WHERE tenant_id = $1 AND status <> $2", [tx.tenantId, standing]);
  return standing;
}

// Whether Stripe differs from the watched projects (decision 041): a project without a live
// subscription, a removed or paused project's subscription that does not cancel, or a tier change.
// The overview reconciles when it sees drift, which catches a sync that failed after a change.
export async function projectBillingDrift(tx: TenantTx, now: Date): Promise<boolean> {
  const billing = await getBilling(tx);
  if (billing.model !== "project" || billing.exempt || !billing.cardVerifiedAt) return false;
  // Closing cancels every subscription; reconcile does nothing until the owner reopens.
  if (await getClosure(tx)) return false;
  const plan = planReconcile({ now, workspaceTrialEnd: billing.trialEnd, watched: await watchedProjects(tx), subs: await listProjectSubscriptions(tx) });
  return plan.length > 0;
}

// A card passed the check in the per-project model: the workspace moves to (or stays on) one
// subscription per project. The first check sets the card time and, when allowed, the latest end of the
// one workspace trial (decision 055); a later check (a new card after a failed one) keeps both.
export async function startProjectBilling(tx: TenantTx, verifiedAt: Date, trialEnd: Date | null): Promise<void> {
  await upsert(
    tx,
    `billing_model = 'project', card_verified_at = COALESCE(card_verified_at, $2),
     trial_end = CASE WHEN card_verified_at IS NULL THEN $3 ELSE trial_end END, verification_error = NULL`,
    [verifiedAt, trialEnd],
  );
  await refreshStanding(tx);
}

// The first watched project starts the trial (decision 055). LEAST keeps the earlier date when two
// calls meet, so a trial never restarts. Returns the trial end to use now.
export async function startTrial(tx: TenantTx, trialEnd: Date | null, now: Date): Promise<Date | null> {
  const end = startedTrialEnd(trialEnd, now);
  if (!end || end.getTime() === trialEnd!.getTime()) return trialEnd;
  const [row] = await tx.query<{ trial_end: Date }>(
    "UPDATE supahound.billing_accounts SET trial_end = LEAST(trial_end, $2), updated_at = now() WHERE tenant_id = $1 RETURNING trial_end",
    [tx.tenantId, end],
  );
  return row?.trial_end ?? end;
}

// The conversion CLI moved this workspace off its seat subscription (decision 041). The seat
// columns stay as they are: the record of the old subscription.
export async function markConverted(tx: TenantTx): Promise<void> {
  await upsert(tx, "billing_model = 'project'", []);
  await refreshStanding(tx);
}

// The gate (decision 028, point 7). The only tenant entry point for signed-in pages and actions
// other than the billing routes. Membership and billing are both checked inside the transaction
// that runs fn; a tenant without a validated card gets PaymentRequiredError before fn runs.
// A closed workspace (decision 037) whose paid period has ended gets WorkspaceClosedError first,
// in every billing mode: its canceled subscription must not send it to the billing page. Until
// then a closing workspace works as before.
export async function withPaidTenantForUser<T>(
  pool: Pool,
  mode: BillingMode,
  user: UserId,
  tenant: TenantId,
  fn: (tx: TenantTx, role: Role, access: Access) => Promise<T>,
): Promise<T> {
  return withTenantForUser(pool, user, tenant, async (tx, role) => {
    if (isClosedNow(await getClosure(tx), new Date())) throw new WorkspaceClosedError(tenant);
    if (mode === "off") return fn(tx, role, "full");
    const access = accessForAccount(await getBilling(tx));
    if (access === "blocked") throw new PaymentRequiredError(tenant);
    return fn(tx, role, access);
  });
}
