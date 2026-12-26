import type { ProjectId, UserId } from "../tenancy/scope.js";
import type { TenantTx } from "./tenant.js";

// Test alerts (decision 056): one row per person per project. The web app asks and confirms as the
// signed-in user (RLS: their own row only); the poller sends.

// One test per person per project in this time, so the button cannot be used to send mail in bulk.
export const ALERT_TEST_COOLDOWN_SECONDS = 5 * 60;
// A test nobody could send for this long is dropped: a late one would only confuse.
export const ALERT_TEST_EXPIRY_SECONDS = 60 * 60;

export interface AlertTest {
  id: string;
  requestedAt: Date;
  sentAt: Date | null;
  confirmedAt: Date | null;
}

// False when this person's last test is too recent. A new test replaces the old one, with a new ID.
export async function requestAlertTest(tx: TenantTx, project: ProjectId, user: UserId, now: Date): Promise<boolean> {
  const rows = await tx.query(
    `INSERT INTO supahound.alert_tests AS t (tenant_id, project_id, user_id, requested_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, project_id, user_id) DO UPDATE
       SET id = gen_random_uuid(), requested_at = EXCLUDED.requested_at, sent_at = NULL, confirmed_at = NULL
       WHERE t.requested_at <= EXCLUDED.requested_at - make_interval(secs => $5)
     RETURNING id`,
    [tx.tenantId, project, user, now, ALERT_TEST_COOLDOWN_SECONDS],
  );
  return rows.length > 0;
}

export async function getAlertTest(tx: TenantTx, project: ProjectId, user: UserId): Promise<AlertTest | null> {
  const [r] = await tx.query<{ id: string; requested_at: Date; sent_at: Date | null; confirmed_at: Date | null }>(
    "SELECT id, requested_at, sent_at, confirmed_at FROM supahound.alert_tests WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3",
    [tx.tenantId, project, user],
  );
  return r ? { id: r.id, requestedAt: r.requested_at, sentAt: r.sent_at, confirmedAt: r.confirmed_at } : null;
}

// The ID comes from the email. False for an older test's ID, or a test that was not sent.
export async function confirmAlertTest(tx: TenantTx, project: ProjectId, user: UserId, id: string, now: Date): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE supahound.alert_tests SET confirmed_at = COALESCE(confirmed_at, $5)
     WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4 AND sent_at IS NOT NULL RETURNING id`,
    [tx.tenantId, project, user, id, now],
  );
  return rows.length > 0;
}

// Tests to send, only to people who would get this project's alerts (alertRecipients).
export async function pendingAlertTests(tx: TenantTx, project: ProjectId, now: Date): Promise<{ id: string; email: string }[]> {
  return tx.query<{ id: string; email: string }>(
    `SELECT t.id, lower(m.email) AS email FROM supahound.alert_tests t
     JOIN supahound.memberships m ON m.tenant_id = t.tenant_id AND m.user_id = t.user_id
     WHERE t.tenant_id = $1 AND t.project_id = $2 AND t.sent_at IS NULL AND m.email IS NOT NULL
       AND t.requested_at > $3::timestamptz - make_interval(secs => $4)
       AND (m.role IN ('owner', 'admin')
            OR EXISTS (SELECT 1 FROM supahound.project_members pm
                       WHERE pm.tenant_id = m.tenant_id AND pm.project_id = t.project_id AND pm.user_id = m.user_id))
     ORDER BY t.requested_at LIMIT 10`,
    [tx.tenantId, project, now, ALERT_TEST_EXPIRY_SECONDS],
  );
}

export async function markAlertTestSent(tx: TenantTx, id: string, now: Date): Promise<void> {
  await tx.query("UPDATE supahound.alert_tests SET sent_at = $3 WHERE tenant_id = $1 AND id = $2", [tx.tenantId, id, now]);
}
