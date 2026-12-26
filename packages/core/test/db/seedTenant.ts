import { createHash, randomUUID } from "node:crypto";
import { expect } from "vitest";
import * as billing from "../../src/db/billing.js";
import * as settings from "../../src/db/detectionSettings.js";
import * as posture from "../../src/db/posture.js";
import * as repo from "../../src/db/repo.js";
import { recordSecurityEvent } from "../../src/db/securityEvents.js";
import { withTenant } from "../../src/db/tenant.js";
import { tenantId, verifiedUserId, type ConnectionId, type ProjectId, type TenantId } from "../../src/tenancy/scope.js";
import type { Db } from "./harness.js";

// One tenant with a row in every tenant table (scan funnel, billing, people included). Shared by
// the isolation suite and the data-controls suite, so a purge is checked against the same seed.

// Both tenants watch the SAME Supabase project, the case most likely to leak.
export const SHARED_REF = "abcdefghijklmnopqrst";

export interface Seeded {
  tenant: TenantId;
  connection: ConnectionId;
  project: ProjectId;
  run: string;
  incident: string;
}

export async function seedFullTenant(db: Db, name: string, token: string): Promise<Seeded> {
  const tenant = tenantId(randomUUID());
  return withTenant(db.app, tenant, async (tx) => {
    await repo.createTenant(tx, name);
    const connection = await repo.createConnection(tx, db.vault, { label: `${name} org`, token });
    const project = await repo.createProject(tx, { connectionId: connection, supabaseRef: SHARED_REF, name: `${name} app` });
    const run = await repo.startPollRun(tx, project, { start: new Date(Date.now() - 60_000), end: new Date() });
    const incident = await repo.upsertIncident(tx, project, {
      id: null, status: "open", actor: `user:${name}`, severity: "critical", detectors: ["cross_tenant"],
      signals: ["other_owner"], findingCount: 1, hits: 1, openedAt: new Date(), lastSeenAt: new Date(),
    });
    await repo.insertFindings(tx, project, run, [{
      detector: "cross_tenant", severity: "critical", actor: `user:${name}`, signals: ["other_owner"],
      firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), hits: 1,
      evidence: { table: "notes" }, incidentId: incident,
    }]);
    await repo.saveNetworks(tx, project, [16509]);
    // Decision 050: network memory by name and an expected network.
    await repo.saveNetworkNames(tx, project, ["railway"]);
    await tx.query("INSERT INTO supahound.expected_networks (tenant_id, project_id, network) VALUES ($1, $2, 'example isp')", [tenant, project]);
    await repo.appendAudit(tx, { projectId: project, action: "logs_query", detail: { rows: 1 } });
    const owner = randomUUID();
    await tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')", [tenant, owner]);
    // The sign-up questions (decision 053).
    await tx.query(
      "INSERT INTO supahound.signup_answers (tenant_id, answered_by, role, business_type, company_size) VALUES ($1, $2, 'founder', 'software', '2_10')",
      [tenant, owner],
    );
    // A test alert (decision 056).
    await tx.query("INSERT INTO supahound.alert_tests (tenant_id, project_id, user_id, requested_at) VALUES ($1, $2, $3, now())", [tenant, project, owner]);
    // An open admin invite (decision 058).
    await tx.query("INSERT INTO supahound.workspace_invites (tenant_id, email, token_hash, invited_by, expires_at) VALUES ($1, 'admin-invitee@seed.test', $2, $3, now() + interval '7 days')",
      [tenant, createHash("sha256").update(randomUUID()).digest("hex"), owner]);
    // A follow-up email (decision 057).
    await tx.query("INSERT INTO supahound.onboarding_emails (tenant_id, kind, claimed_at) VALUES ($1, 'first_scan', now())", [tenant]);
    // Security events (decision 044): one about the project.
    await recordSecurityEvent(tx, { action: "project_added", actor: verifiedUserId(owner), project, target: project });
    // People per project (decision 036): a viewer and an open invite.
    const viewer = randomUUID();
    await tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')", [tenant, viewer]);
    await tx.query("INSERT INTO supahound.project_members (tenant_id, project_id, user_id, role) VALUES ($1, $2, $3, 'viewer')", [tenant, project, viewer]);
    await tx.query(
      `INSERT INTO supahound.project_invites (tenant_id, project_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, 'editor', $4, $5, now() + interval '7 days')`,
      [tenant, project, `invitee@${name.toLowerCase()}.test`, randomUUID().replace(/-/g, "").padEnd(64, "0"), viewer],
    );
    await repo.createOAuthState(tx, {
      userId: randomUUID(), stateHash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      browserHash: "b".repeat(64), codeVerifier: "v".repeat(64), expiresAt: new Date(Date.now() + 600_000),
    });
    // Scan funnel rows: a verified domain and a completed scan, one of each per tenant.
    const slug = name.toLowerCase();
    const [domain] = await tx.query<{ id: string }>(
      `INSERT INTO supahound.scan_domains (tenant_id, apex, verification_token, token_expires_at, verified_at, verifying_ip)
       VALUES ($1, $2, $3, now() + interval '1 day', now(), '203.0.113.7') RETURNING id`,
      [tenant, `acme-${slug}.com`, "a".repeat(32)],
    );
    const domainRowId = domain!.id;
    await tx.query(
      `INSERT INTO supahound.scan_authorizations (tenant_id, domain_id, tos_version, email, ip)
       VALUES ($1, $2, 'v1', $3, '203.0.113.7')`,
      [tenant, domainRowId, `founder@acme-${slug}.com`],
    );
    const [scan] = await tx.query<{ id: string }>(
      `INSERT INTO supahound.scans (tenant_id, domain_id, mode, status, score, started_at, finished_at)
       VALUES ($1, $2, 'introductory', 'done', 72, now(), now()) RETURNING id`,
      [tenant, domainRowId],
    );
    const scanRowId = scan!.id;
    await tx.query(
      `INSERT INTO supahound.scan_findings (tenant_id, scan_id, severity, type, endpoint, evidence, fix, supahound_monitor)
       VALUES ($1, $2, 'high', 'rls_missing', '/rest/v1/notes', '{"tables":1}', 'Enable RLS', 'anon_table_read')`,
      [tenant, scanRowId],
    );
    await tx.query("INSERT INTO supahound.scan_jobs (tenant_id, scan_id, state) VALUES ($1, $2, 'queued')", [tenant, scanRowId]);
    // Scan domains per project (decision 040): the verified domain belongs to the project.
    await tx.query("INSERT INTO supahound.scan_domain_links (tenant_id, domain_id, project_id) VALUES ($1, $2, $3)", [tenant, domainRowId, project]);
    // Billing rows (decision 028): a trialing subscription and one processed Stripe event.
    await billing.saveSubscription(tx, {
      id: `sub_${slug}1`, customerId: `cus_${slug}1`, status: "trialing", seats: { starter: 1, pro: 0 },
      trialEnd: new Date(Date.now() + 7 * 86_400_000), currentPeriodEnd: null, cancelAtPeriodEnd: false,
    }, new Date());
    expect(await billing.claimStripeEvent(tx, `evt_${slug}1`, "checkout.session.completed")).toBe(true);
    await billing.saveDailyUsage(tx, project, "2026-11-09", 1234);
    // One subscription per project (decision 041): a trialing subscription for the project.
    const [ref] = await tx.query<{ supabase_ref: string }>("SELECT supabase_ref FROM supahound.projects WHERE tenant_id = $1 AND id = $2", [tenant, project]);
    await billing.saveProjectSubscription(tx, {
      subscriptionId: `sub_${slug}p1`, supabaseRef: ref!.supabase_ref, tier: "starter", status: "trialing",
      trialEnd: new Date(Date.now() + 7 * 86_400_000), currentPeriodEnd: null, cancelAtPeriodEnd: false,
    }, project);
    // Posture scan (decision 038): one scan with one finding.
    const scanId = (await posture.claimPostureScan(tx, project, new Date(), { refreshSeconds: 1, retrySeconds: 1 }))!;
    await posture.savePostureScan(tx, project, scanId, {
      catalog: { status: "ok", findings: [{ source: "catalog", check: "rls_disabled", severity: "high", schema: "public", object: "notes", objectType: "table", evidence: {} }] },
      advisor: null,
    }, new Date());
    // Detection settings (decision 045): one table marked intentionally public.
    expect(await settings.markPublicTable(tx, project, "notes", null)).toBe("marked");
    return { tenant, connection, project, run, incident };
  });
}
