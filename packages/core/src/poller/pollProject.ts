import { createHash } from "node:crypto";
import { alertDue, dashboardOnly, fixUrl, renderIncidentEmail, REPEAT_WINDOW_DAYS, repeatSuppressible, type RenderedEmail } from "../alerts/email.js";
import { heldOnFirstDay, renderFirstDayEmail } from "../alerts/firstDay.js";
import type { Pool } from "pg";
import { createFixLinks, dropFixLinks, linkReturnedFixes } from "../db/incidentFixes.js";
import { countNormalMarks, incidentCauses, offered } from "../db/normalMarks.js";
import * as repo from "../db/repo.js";
import type { AlertPerson } from "../db/repo.js";
import { withTenant } from "../db/tenant.js";
import { ServiceRoleNetworks } from "../detectors/serviceRole.js";
import type { Finding } from "../detectors/finding.js";
import { buildFeatures, type IncidentFeatures } from "../explainer/features.js";
import type { ExplainResult } from "../explainer/llm.js";
import { templateExplanation } from "../explainer/template.js";
import { applyFindings } from "../incidents/engine.js";
import type { Incident } from "../incidents/incident.js";
import { LogsApiError, MAX_WINDOW_MS, type LogsQuery } from "../logs/client.js";
import { effectiveRole, normalizeRow } from "../logs/event.js";
import { authCoverageSql, edgeRollupSql, pollCountSql, ROLLUP_LIMIT } from "../logs/sql.js";
import { parsePolicyRows, SqlQueryError, type ReadOnlyQuery } from "../ownership/client.js";
import { ownershipFromPolicies, POLICIES_SQL, type OwnershipMap } from "../ownership/ownership.js";
import { POSTURE_SQL } from "../config/posture.js";
import * as postureRepo from "../db/posture.js";
import { AdvisorApiError, advisorFindings, type AdvisorLint } from "../posture/advisor.js";
import { CatalogError, catalogFindings, parseCatalogRows } from "../posture/catalog.js";
import { raiseForPosture, withoutPublicTables } from "../posture/findings.js";
import { expectedNetworkSet, publicTableSet } from "../db/detectionSettings.js";
import type { SourceStatus } from "../posture/types.js";
import { scanAll } from "../scan.js";
import type { EnvVars } from "../config/fields.js";
import type { ProjectScope } from "../tenancy/scope.js";
import { markRevoked, sendDisconnectEmails } from "../datacontrols/flow.js";
import { accessTokenFor } from "../supabase/credentials.js";
import { isRevokedGrant, OAuthError, type OAuthClient } from "../supabase/oauth.js";
import type { TokenVault } from "../vault/vault.js";
import { opsLog } from "../logging/opsLog.js";

// One poll of one project, entirely inside one tenant's scope. Transactions stay short and never
// span an external call (Supabase logs, the model): load → call → compute → save.

export interface PollDeps {
  app: Pool;
  vault: TokenVault;
  // Supabase OAuth app credentials, for refreshing tokens. Null for static tokens (tests, CLI).
  oauth?: OAuthClient | null;
  queryLogs: (query: LogsQuery, options: { token: string }) => Promise<Record<string, unknown>[]>;
  // Read-only SQL on the customer's project, for POLICIES_SQL only (issue #10, decision 024).
  queryPolicies: (query: ReadOnlyQuery, options: { token: string }) => Promise<Record<string, unknown>[]>;
  explain: (features: IncidentFeatures) => Promise<ExplainResult>;
  now?: () => Date;
  // Minimum time between polls of one project. Supabase allows 10 analytics queries a minute.
  intervalSeconds?: number;
  // Settings such as SUPAHOUND_SOURCE_COLUMN (Workers: the env binding; Node: process.env).
  env?: EnvVars;
  // Incident alert email (decision 030). Null or absent: no email is sent and alerts stay pending.
  alerts?: AlertDeps | null;
  // Posture scan (issue #11, decision 038). Null or absent: no scan runs; stored findings still
  // raise detections.
  posture?: PostureDeps | null;
  // Log gap (issue #133): also count the window's edge-log requests (the billing count query, one
  // number) and store it on the run. Off by default; the poller Worker turns it on.
  countRequests?: boolean;
}

export interface PostureDeps {
  // The read-only SQL endpoint, for POSTURE_SQL only (the same client as queryPolicies).
  querySql: (query: ReadOnlyQuery, options: { token: string }) => Promise<Record<string, unknown>[]>;
  // GET /v1/projects/{ref}/advisors/security.
  queryAdvisor: (projectRef: string, options: { token: string }) => Promise<AdvisorLint[]>;
}

export interface OutgoingEmail extends RenderedEmail {
  to: string;
  from: { email: string; name: string };
}

export interface AlertDeps {
  send: (message: OutgoingEmail) => Promise<unknown>;
  from: { email: string; name: string };
  // The web app's origin, for the dashboard and settings links.
  appUrl: string;
}

// Bounds the Worker's time and subrequests; the rest stay pending for the next poll.
export const MAX_ALERTS_PER_POLL = 10;

export type PollOutcome =
  | { status: "ok"; findings: number; notified: number; emailed: number }
  | { status: "unable_to_assess"; errorCode: string }
  | { status: "skipped"; reason: "not_found" | "paused" | "removed" | "claimed_elsewhere" | "nothing_new" };

// Logs land late, so a window ends this far behind now. A log that lands later still is missed:
// the cost of never counting a request twice.
export const LAG_SECONDS = 120;
export const FIRST_LOOKBACK_MINUTES = 5;
// A poll holds no transaction across its external calls, but the Supabase query, the model
// calls (20 s timeout each) and the save fit well inside this.
export const STALE_RUN_SECONDS = 600;
// Ownership from RLS policies is read again after this long (decision 024), and on the first poll.
export const OWNERSHIP_REFRESH_SECONDS = 24 * 60 * 60;
// After a failed read, the next attempt waits this long instead of running on every poll.
export const OWNERSHIP_RETRY_SECONDS = 60 * 60;
// The posture scan (decision 038): daily, 1 hour after a failed catalog read, and on "Scan now".
export const POSTURE_REFRESH_SECONDS = 24 * 60 * 60;
export const POSTURE_RETRY_SECONDS = 60 * 60;

const floorToMinute = (ms: number) => Math.floor(ms / 60_000) * 60_000;

// Logs queries one poll may spend on a saturated rollup (issue #129). Supabase allows 10 analytics
// queries a minute and a project polls once a minute.
export const MAX_ROLLUP_QUERIES = 4;

// Attempts at one minute that crash, before the poll sets that minute aside and goes on.
export const MAX_WINDOW_ATTEMPTS = 3;
// New or worse incidents one poll sends to the model, worst first. The rest get template text.
export const MAX_EXPLANATIONS_PER_POLL = 10;

// Windows are contiguous and minute-aligned: each starts where the last assessed one ended
// (Supabase rounds bounds to the minute, so aligned bounds stay exact). After a failure the next
// good poll covers the failed span. A gap over 24 hours is cut to the newest 24 and flagged.
export function nextWindow(lastAssessed: Date | null, now: Date): { start: Date; end: Date; truncated: boolean } | null {
  const end = floorToMinute(now.getTime() - LAG_SECONDS * 1000);
  let start = lastAssessed ? lastAssessed.getTime() : end - FIRST_LOOKBACK_MINUTES * 60_000;
  let truncated = false;
  if (end - start > MAX_WINDOW_MS) {
    start = end - MAX_WINDOW_MS;
    truncated = true;
  }
  if (end <= start) return null;
  return { start: new Date(start), end: new Date(end), truncated };
}

function errorCode(err: unknown): string {
  if (err instanceof OAuthError) return err.status === 401 || err.status === 400 ? "unauthorized" : "token_refresh_failed";
  if (err instanceof LogsApiError || err instanceof SqlQueryError) {
    if (err.status === 401 || err.status === 403) return "unauthorized";
    if (err.status === 429) return "rate_limited";
    return "query_failed";
  }
  return "network_error";
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function ownershipDue(project: repo.ProjectRecord, now: Date): boolean {
  const attempted = project.ownershipAttemptedAt;
  if (attempted === null) return true;
  // Only a read that saved counts as a success. An attempt with no save after it (failed, or the
  // worker died mid-read) waits the retry interval.
  const succeeded = project.ownershipRefreshedAt !== null && project.ownershipRefreshedAt >= attempted;
  const wait = succeeded ? OWNERSHIP_REFRESH_SECONDS : OWNERSHIP_RETRY_SECONDS;
  return now.getTime() - attempted.getTime() >= wait * 1000;
}

// Reads the project's RLS policies when due. The audit row is written before the query runs; the
// query runs outside any transaction. A failure keeps the last good map and never fails the poll.
// Returns the map to use and whether one has ever loaded.
async function refreshOwnership(
  scope: ProjectScope,
  project: repo.ProjectRecord,
  token: string,
  deps: PollDeps,
  now: Date,
): Promise<{ ownership: OwnershipMap; loaded: boolean }> {
  const current = { ownership: project.ownership, loaded: project.ownershipRefreshedAt !== null };
  if (!ownershipDue(project, now)) return current;
  const claimed = await withTenant(deps.app, scope.tenantId, async (tx) => {
    const ok = await repo.claimOwnershipRefresh(tx, scope.projectId, now, {
      refreshSeconds: OWNERSHIP_REFRESH_SECONDS, retrySeconds: OWNERSHIP_RETRY_SECONDS,
    });
    if (ok) {
      await repo.appendAudit(tx, { projectId: scope.projectId, action: "policies_query", detail: { sql_sha256: sha256(POLICIES_SQL) } });
    }
    return ok;
  });
  if (!claimed) return current;

  let ownership: OwnershipMap;
  try {
    const rows = await deps.queryPolicies({ projectRef: project.supabaseRef, sql: POLICIES_SQL }, { token });
    ownership = ownershipFromPolicies(parsePolicyRows(rows));
  } catch (err) {
    const code = err instanceof SqlQueryError && err.status < 300 ? "invalid_response" : errorCode(err);
    await withTenant(deps.app, scope.tenantId, (tx) => repo.failOwnershipRefresh(tx, scope.projectId, code));
    return current;
  }
  await withTenant(deps.app, scope.tenantId, (tx) => repo.setOwnership(tx, scope.projectId, ownership, now));
  return { ownership, loaded: true };
}

// Reads the rollup for a window. A full answer (more than ROLLUP_LIMIT templates) has dropped its
// quietest templates, so a shorter window with the same start is read: the run assesses that window
// and the next poll continues from its end. Each step at least halves, and is large enough that the
// last of MAX_ROLLUP_QUERIES reads one minute. A minute that is still full is `partial`: its busiest
// templates are assessed, the run says so, and the next poll goes on.
// Anon rows sort last (logs/sql.ts), so a full answer that ends in one holds every signed-in and
// service-role template: only the anon detectors have a gap, and the window is not shortened.
async function queryRollup(
  deps: PollDeps,
  projectRef: string,
  sql: string,
  window: { start: Date; end: Date },
  token: string,
): Promise<{ rows: Record<string, unknown>[]; end: Date; gap: "none" | "anon" | "partial" } | { errorCode: string }> {
  const start = window.start.getTime();
  let end = window.end.getTime();
  const shrink = Math.max(2, ((end - start) / 60_000) ** (1 / (MAX_ROLLUP_QUERIES - 1)));
  for (let queries = 1; ; queries++) {
    let rows: Record<string, unknown>[];
    try {
      rows = await deps.queryLogs({ projectRef, sql, start: window.start, end: new Date(end) }, { token });
    } catch (err) {
      return { errorCode: errorCode(err) };
    }
    if (rows.length <= ROLLUP_LIMIT) return { rows, end: new Date(end), gap: "none" };
    if (effectiveRole(normalizeRow(rows.at(-1)!)) === "anon") return { rows: rows.slice(0, ROLLUP_LIMIT), end: new Date(end), gap: "anon" };
    const span = end - start;
    if (span <= 60_000 || queries >= MAX_ROLLUP_QUERIES) return { rows: rows.slice(0, ROLLUP_LIMIT), end: new Date(end), gap: "partial" };
    end = start + (queries === MAX_ROLLUP_QUERIES - 1 ? 60_000 : Math.max(60_000, floorToMinute(span / shrink)));
  }
}

// The status a failed posture source records. Error bodies never get this far: only statuses.
export function postureSourceStatus(err: unknown): Exclude<SourceStatus, "ok"> {
  if (err instanceof CatalogError) return "invalid_response";
  if (err instanceof SqlQueryError || err instanceof AdvisorApiError) {
    if (err.status < 300) return "invalid_response";
    if (err.status === 401 || err.status === 403) return "unauthorized";
    if (err.status === 404) return "unavailable";
    if (err.status === 429) return "rate_limited";
    return "query_failed";
  }
  return "network_error";
}

// Runs the posture scan when due (decision 038): the catalog SQL and the Security Advisor, in
// parallel, outside any transaction. The audit row is written in the claiming transaction,
// before either call. Never throws: posture must not cost the poll its detections. Returns the
// exposed tables after a save, or null when nothing was saved.
async function refreshPosture(
  scope: ProjectScope,
  project: repo.ProjectRecord,
  token: string,
  deps: PollDeps,
  now: Date,
): Promise<Map<string, string> | null> {
  const posture = deps.posture;
  if (!posture) return null;
  try {
    const scanId = await withTenant(deps.app, scope.tenantId, async (tx) => {
      const id = await postureRepo.claimPostureScan(tx, scope.projectId, now, {
        refreshSeconds: POSTURE_REFRESH_SECONDS, retrySeconds: POSTURE_RETRY_SECONDS,
      });
      if (id) {
        // policies_query: a read-only catalog query, as decision 024's. The Advisor call is named in
        // the same row (decision 038: no new audit action, so the migration changes no constraint).
        await repo.appendAudit(tx, {
          projectId: scope.projectId,
          action: "policies_query",
          detail: { purpose: "posture_scan", sql_sha256: sha256(POSTURE_SQL), security_advisor: true },
        });
      }
      return id;
    });
    if (!scanId) return null;

    const [catalog, advisor] = await Promise.allSettled([
      posture.querySql({ projectRef: project.supabaseRef, sql: POSTURE_SQL }, { token }),
      posture.queryAdvisor(project.supabaseRef, { token }),
    ]);
    const result: postureRepo.PostureResult = { catalog: { status: "network_error" }, advisor: null };
    try {
      if (catalog.status === "rejected") throw catalog.reason;
      const parsed = parseCatalogRows(catalog.value);
      result.catalog = {
        status: "ok",
        findings: catalogFindings(parsed),
        counts: {
          tables: parsed.relations.filter((r) => r.kind === "table").length,
          views: parsed.relations.filter((r) => r.kind === "view").length,
          policies: parsed.policies.length,
        },
      };
    } catch (err) {
      result.catalog = { status: postureSourceStatus(err) };
    }
    if (advisor.status === "rejected") {
      result.advisor = { status: postureSourceStatus(advisor.reason) };
    } else {
      const a = advisorFindings(advisor.value);
      result.advisor = a.status === "ok" ? a : { status: "unavailable" };
    }

    return await withTenant(deps.app, scope.tenantId, async (tx) => {
      await postureRepo.savePostureScan(tx, scope.projectId, scanId, result, now);
      return postureRepo.postureExposedTables(tx, scope.projectId);
    });
  } catch {
    // IDs only, never error text.
    opsLog("posture_scan_crashed", { project_id: scope.projectId });
    return null;
  }
}

// Polls one project. A poll that throws after its run started records the run as unable to assess,
// so the next poll can shorten or set aside the window. If even that fails, the error goes to the
// queue, which retries.
export async function pollProject(scope: ProjectScope, deps: PollDeps): Promise<PollOutcome> {
  const started: { runId: string | null } = { runId: null };
  try {
    return await runPoll(scope, deps, started);
  } catch (err) {
    const { runId } = started;
    if (runId === null) throw err;
    const recorded = await withTenant(deps.app, scope.tenantId, (tx) => repo.crashPollRun(tx, runId)).catch(() => false);
    if (!recorded) throw err;
    opsLog("poll_crashed", { project_id: scope.projectId });
    return { status: "unable_to_assess", errorCode: "poll_crashed" };
  }
}

async function runPoll(scope: ProjectScope, deps: PollDeps, started: { runId: string | null }): Promise<PollOutcome> {
  const now = deps.now?.() ?? new Date();
  const countSql = deps.countRequests ? pollCountSql(deps.env) : null;

  // 1. Claim, load and record intent. The audit row is written before the query runs.
  const loaded = await withTenant(deps.app, scope.tenantId, async (tx) => {
    const project = await repo.getProject(tx, scope.projectId);
    if (!project) return { skip: "not_found" as const };
    if (project.paused) return { skip: "paused" as const };
    // Decision 042: a removed project's active period has ended; it waits for the data job.
    if (project.activeUntil && project.activeUntil <= now) return { skip: "removed" as const };
    await repo.failStaleRuns(tx, scope.projectId, now, STALE_RUN_SECONDS);
    let window = nextWindow(await repo.lastAssessedUntil(tx, scope.projectId), now);
    if (!window) return { skip: "nothing_new" as const };
    if (!(await repo.claimProject(tx, scope.projectId, now, deps.intervalSeconds ?? 60))) {
      return { skip: "claimed_elsewhere" as const };
    }
    // A window that crashed before is tried again shorter; a minute that keeps crashing is set aside.
    const failed = await repo.failedAttempts(tx, scope.projectId, window.start);
    if (failed.shortestMs !== null) {
      if (failed.shortestMs <= 60_000 && failed.count >= MAX_WINDOW_ATTEMPTS) {
        const end = new Date(window.start.getTime() + 60_000);
        await repo.skipWindow(tx, scope.projectId, { start: window.start, end });
        opsLog("poll_window_skipped", { project_id: scope.projectId });
        if (end >= window.end) return { skip: "nothing_new" as const };
        window = { ...window, start: end };
      } else {
        const span = Math.max(60_000, floorToMinute(failed.shortestMs / 2));
        window = { ...window, end: new Date(Math.min(window.end.getTime(), window.start.getTime() + span)) };
      }
    }
    const runId = await repo.startPollRun(tx, scope.projectId, window);
    // Anon reads are fetched only for the tables the stored posture shows readable by anon (#132),
    // and anon RPC calls only for the functions it shows as SECURITY DEFINER and anon-executable
    // (#131). A scan that runs later in this poll takes effect from the next poll: the SQL is audited here.
    // Tables an Owner or Admin marked intentionally public are not watched at all (decision 045).
    const anonReadable = withoutPublicTables(
      await postureRepo.postureAnonReadableTables(tx, scope.projectId),
      await publicTableSet(tx, scope.projectId),
    );
    const anonDefiners = await postureRepo.postureAnonDefinerFunctions(tx, scope.projectId);
    // Signed-in definer calls and anon Storage listings need no SQL of their own (#157): the
    // rollup already holds every REST call with a user subject, and every anon list call.
    const authenticatedDefiners = await postureRepo.postureAuthenticatedDefinerFunctions(tx, scope.projectId);
    const listableBuckets = await postureRepo.postureListableBuckets(tx, scope.projectId);
    const sql = edgeRollupSql({
      limit: ROLLUP_LIMIT + 1, ...(deps.env ? { env: deps.env } : {}),
      anonReadTables: anonReadable.keys(), anonRpcFunctions: anonDefiners.keys(),
    });
    await repo.appendAudit(tx, {
      projectId: scope.projectId,
      action: "logs_query",
      detail: {
        sql_sha256: sha256(sql),
        ...(countSql ? { count_sql_sha256: sha256(countSql) } : {}),
        window_start: window.start.toISOString(),
        window_end: window.end.toISOString(),
        window_truncated: window.truncated,
      },
    });
    return {
      project, runId, window, sql, anonReadable, anonDefiners, authenticatedDefiners, listableBuckets,
      networks: await repo.loadNetworks(tx, scope.projectId),
      networkNames: await repo.loadNetworkNames(tx, scope.projectId),
      expectedNetworks: await expectedNetworkSet(tx, scope.projectId),
      open: await repo.openIncidents(tx, scope.projectId),
      exposed: await postureRepo.postureExposedTables(tx, scope.projectId),
    };
  });
  if ("skip" in loaded) return { status: "skipped", reason: loaded.skip! };
  const { project, runId, window, sql } = loaded;
  started.runId = runId;

  // Token: opened (and refreshed if near expiry) in its own short, row-locked transaction.
  let token: string;
  try {
    token = await accessTokenFor(deps.app, deps.vault, scope.tenantId, project.connectionId, deps.oauth ?? null, now);
  } catch (err) {
    // The grant was revoked at Supabase (decision 037): stop polling the connection, empty its
    // token, and tell the affected members once. Transient failures stay "unable to assess".
    if (isRevokedGrant(err)) {
      const notice = await withTenant(deps.app, scope.tenantId, async (tx) => {
        await repo.finishPollRun(tx, runId, { status: "unable_to_assess", errorCode: "grant_revoked" });
        return markRevoked(tx, project.connectionId, now);
      });
      if (notice && deps.alerts) {
        await sendDisconnectEmails(deps.app, scope.tenantId, notice, "revoked", null, deps.alerts);
      }
      return { status: "unable_to_assess", errorCode: "grant_revoked" };
    }
    const code = err instanceof OAuthError ? errorCode(err) : "token_unavailable";
    await withTenant(deps.app, scope.tenantId, (tx) => repo.finishPollRun(tx, runId, { status: "unable_to_assess", errorCode: code }));
    return { status: "unable_to_assess", errorCode: code };
  }

  // Detector 2's input: the RLS policies, read again when due (decision 024).
  const owners = await refreshOwnership(scope, project, token, deps, now);
  // Posture (decision 038): first poll, daily, and on "Scan now". Before the logs query, so a logs
  // outage never blocks it.
  const exposed = (await refreshPosture(scope, project, token, deps, now)) ?? loaded.exposed;

  // 2. Query Supabase outside any transaction. A failure is "unable to assess", never all-clear.
  // A minute with more templates than a poll can read (issue #129) is saved as unable to assess too,
  // with the findings of what was read. Its run records the cap plus one templates: the query cannot
  // see how far past the cap it went.
  const rollup = await queryRollup(deps, project.supabaseRef, sql, window, token);
  if ("errorCode" in rollup) {
    const code = rollup.errorCode;
    await withTenant(deps.app, scope.tenantId, (tx) => repo.finishPollRun(tx, runId, { status: "unable_to_assess", errorCode: code }));
    return { status: "unable_to_assess", errorCode: code };
  }
  const rows = rollup.rows;
  if (rollup.gap !== "none") opsLog("rollup_saturated", { project_id: scope.projectId, templates: ROLLUP_LIMIT + 1 });
  // The counts feed the log gap and the GraphQL posture gate only: a failure leaves them unknown and
  // never fails the poll. They cover the span the rollup assessed, which a saturated window
  // shortens (#129).
  const counts = countSql
    ? await countRequests(project.supabaseRef, countSql, { start: window.start, end: rollup.end }, token, deps)
    : null;

  // 3. Detect and group, in memory, for this project only.
  const networks = new ServiceRoleNetworks();
  if (loaded.networks.length > 0) networks.learn(scope, loaded.networks);
  if (loaded.networkNames.length > 0) networks.learnNames(scope, loaded.networkNames);
  const events = rows.map(normalizeRow);
  // Never-loaded ownership is "unable to assess" for detector 2, not an empty (clean) map.
  const unassessedDetectors: Finding["detector"][] = owners.loaded ? [] : ["cross_tenant"];
  if (rollup.gap === "anon") unassessedDetectors.push("exposed_read", "rpc_exposure", "storage_listing");
  // Every rollup row has an auth field filled, so only an empty rollup can hide empty fields (issue
  // #130). Then REST traffic with no subject or role means neither detector could see anything;
  // REST traffic whose only auth signal is a key kind leaves detector 2 blind but not detector 4.
  if (rows.length === 0) {
    const coverageSql = authCoverageSql(deps.env);
    let counts: Record<string, unknown> | undefined;
    try {
      await withTenant(deps.app, scope.tenantId, (tx) => repo.appendAudit(tx, {
        projectId: scope.projectId,
        action: "logs_query",
        detail: { purpose: "auth_coverage", sql_sha256: sha256(coverageSql), window_start: window.start.toISOString(), window_end: rollup.end.toISOString() },
      }));
      [counts] = await deps.queryLogs({ projectRef: project.supabaseRef, sql: coverageSql, start: window.start, end: rollup.end }, { token });
    } catch (err) {
      const code = errorCode(err);
      await withTenant(deps.app, scope.tenantId, (tx) => repo.finishPollRun(tx, runId, { status: "unable_to_assess", errorCode: code }));
      return { status: "unable_to_assess", errorCode: code };
    }
    // A user subject only ever comes from a JWT field, so detector 2 needs one. Detector 4 also
    // reads the role from the API key's kind, which sb_secret_ / sb_publishable_ keys fill (#154).
    const restRequests = Number(counts?.rest_requests ?? 0);
    const withJwt = Number(counts?.rest_with_auth ?? 0);
    const withKeyKind = Number(counts?.rest_with_key_kind ?? 0);
    const blind: Finding["detector"][] = restRequests === 0 || withJwt > 0 ? []
      : withKeyKind > 0 ? ["cross_tenant"] : ["cross_tenant", "service_role_misuse"];
    for (const d of blind) if (!unassessedDetectors.includes(d)) unassessedDetectors.push(d);
  }
  // A detection on a table that posture shows exposed is raised one step (decision 038).
  const scanned = scanAll(events, {
    scope, networks, ownership: owners.loaded ? owners.ownership : {}, expectedAsns: new Set(project.expectedAsns),
    expectedNetworks: loaded.expectedNetworks,
    anonReadable: loaded.anonReadable,
    anonDefiners: loaded.anonDefiners,
    authenticatedDefiners: loaded.authenticatedDefiners,
    listableBuckets: loaded.listableBuckets,
    rpcBurstHits: project.rpcBurstHits,
  });
  for (const d of scanned.unassessed) if (!unassessedDetectors.includes(d)) unassessedDetectors.push(d);
  const findings = raiseForPosture(scanned.findings, exposed);
  const openIncidents: Incident[] = loaded.open.map((i) => ({
    ...i, scope, status: "open", detectors: i.detectors as Incident["detectors"],
  }));
  const { updates, resolved } = applyFindings(scope, openIncidents, findings, now);

  // 4. Explain incidents that page or will email, one model call per incident, outside any
  // transaction. An explainer failure never costs the findings or the alert: it falls back to
  // template text.
  // An incident is explained once per severity: when it opens or its severity changes. A pending
  // alert that keeps failing to send reuses its stored explanation; it never calls the model again.
  const before = new Map(loaded.open.map((o) => [o.id, o]));
  const explained = new Map<number, ExplainResult>();
  const knownTables = new Set([...Object.keys(owners.ownership), ...exposed.keys()]);
  let modelCalls = 0;
  const worstFirst = [...updates.entries()].sort(([, a], [, b]) => severityRank[b.incident.severity] - severityRank[a.incident.severity]);
  for (const [i, u] of worstFirst) {
    const prev = u.incident.id ? before.get(u.incident.id) : undefined;
    const changed = !prev || prev.severity !== u.incident.severity;
    const willEmail = changed && !dashboardOnly(u.incident) && alertDue(u.incident.severity, prev?.alertedSeverity ?? null, project.emailAlerts);
    if (!u.notify && !willEmail) continue;
    const features = buildFeatures(u.incident, u.findings, knownTables);
    if (modelCalls >= MAX_EXPLANATIONS_PER_POLL) {
      explained.set(i, { explanation: templateExplanation(features), source: "template", model: null, zdrConfirmed: null, attempts: [] });
      continue;
    }
    modelCalls++;
    try {
      explained.set(i, await deps.explain(features));
    } catch {
      explained.set(i, {
        explanation: templateExplanation(features), source: "template", model: null, zdrConfirmed: null,
        attempts: [{ model: "explainer", outcome: "error" }],
      });
    }
  }

  const partial = rollup.gap === "partial";
  // 5. Save everything for this poll in one short transaction.
  await withTenant(deps.app, scope.tenantId, async (tx) => {
    for (const r of resolved) await repo.upsertIncident(tx, scope.projectId, { ...r, id: r.id });
    for (const [i, u] of updates.entries()) {
      const incidentId = await repo.upsertIncident(tx, scope.projectId, { ...u.incident, id: u.incident.id });
      await repo.insertFindings(tx, scope.projectId, runId, u.findings.map((f) => ({ ...f, incidentId })));
      await linkReturnedFixes(tx, { project: scope.projectId, incident: incidentId, runId, now });
      const e = explained.get(i);
      if (e) {
        await repo.setIncidentSummary(tx, incidentId, e.explanation, e.source);
        await repo.appendAudit(tx, {
          projectId: scope.projectId,
          action: "model_call",
          detail: {
            incident_id: incidentId,
            source: e.source,
            model: e.model,
            zero_data_retention_requested: true,
            zdr_confirmed: e.zdrConfirmed,
            attempts: e.attempts.map((a) => `${a.model}:${a.outcome}`).join(","),
          },
        });
      }
    }
    await repo.saveNetworks(tx, scope.projectId, networks.known(scope));
    await repo.saveNetworkNames(tx, scope.projectId, networks.knownNames(scope));
    await repo.finishPollRun(tx, runId, {
      ...(partial ? { status: "unable_to_assess", errorCode: "rollup_partial", templates: ROLLUP_LIMIT + 1 } : { status: "ok", templates: events.length }),
      findings: findings.length, unassessedDetectors,
      edgeRequests: counts?.requests ?? null, graphqlCalls: counts?.graphql ?? null, windowEnd: rollup.end,
    });
  });

  // 6. Email pending alerts, after the save, so an email never describes unsaved state.
  const emailed = await sendPendingAlerts(scope, deps);

  if (partial) return { status: "unable_to_assess", errorCode: "rollup_partial" };
  return { status: "ok", findings: findings.length, notified: explained.size, emailed };
}

async function countRequests(
  projectRef: string, sql: string, window: { start: Date; end: Date }, token: string, deps: PollDeps,
): Promise<{ requests: number | null; graphql: { anon: number; authenticated: number } | null } | null> {
  let row: Record<string, unknown> | undefined;
  try {
    [row] = await deps.queryLogs({ projectRef, sql, start: window.start, end: window.end }, { token });
  } catch {
    return null;
  }
  const n = (v: unknown): number | null => {
    const x = Number(v);
    return v !== null && v !== undefined && v !== "" && Number.isFinite(x) && x >= 0 ? Math.trunc(x) : null;
  };
  const anon = n(row?.graphql_anon);
  const authenticated = n(row?.graphql_authenticated);
  return { requests: n(row?.requests), graphql: anon !== null && authenticated !== null ? { anon, authenticated } : null };
}

const severityRank = { low: 1, medium: 2, high: 3, critical: 4 } as const;

// A new project's first day (decision 060). Returns true while its medium and low alerts are held. Once it
// is over, sends what it held in one email per person and records each incident as alerted, with an audit
// row each, so the 7-day repeat rule counts the summary. When no email goes out, everything stays held.
async function firstDay(scope: ProjectScope, deps: PollDeps, alerts: NonNullable<PollDeps["alerts"]>): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const loaded = await withTenant(deps.app, scope.tenantId, async (tx) => {
    const project = await repo.getProject(tx, scope.projectId);
    if (!project?.quietUntil) return { until: null };
    const held = await repo.endQuietFirstDay(tx, scope.projectId, now);
    return { until: project.quietUntil, project, held: held?.filter((i) => !dashboardOnly(i)) ?? null, people: await repo.alertRecipients(tx, scope.projectId) };
  });
  if (loaded.until === null) return false;
  if (loaded.held === null) return true;
  if (loaded.held.length === 0 || loaded.people.length === 0) return false;
  const projectUrl = new URL(`/w/${scope.tenantId}/p/${scope.projectId}`, alerts.appUrl).toString();
  const mail = renderFirstDayEmail({
    projectName: loaded.project.name, incidents: loaded.held, incidentsUrl: `${projectUrl}/incidents`, settingsUrl: `${projectUrl}/settings/notifications`,
  });
  const results = await Promise.allSettled(loaded.people.map(async (to) => alerts.send({ to, from: alerts.from, ...mail })));
  const sent = results.filter((r) => r.status === "fulfilled").length;
  const failed = results.length - sent;
  await withTenant(deps.app, scope.tenantId, async (tx) => {
    if (sent === 0) return repo.resumeQuietFirstDay(tx, scope.projectId, loaded.until);
    for (const i of loaded.held!) {
      await repo.markAlerted(tx, i.id, i.severity);
      await repo.appendAudit(tx, {
        projectId: scope.projectId, action: "alert_email",
        detail: { kind: "first_day", incident_id: i.id, severity: i.severity, recipients: loaded.people.length, sent, failed, outcome: failed > 0 ? "partial" : "sent" },
      });
    }
  });
  return sent === 0;
}

// Sends each pending alert of one project to each of the project's people with an address
// (decision 036: workspace owners and admins, and anyone with a role on the project), one email per
// recipient (members never see each other's addresses). An incident is marked alerted when at
// least one email went out, or when there is nobody to send to; otherwise it stays pending and
// the next poll retries it. Every attempt is audited with counts only. Never throws: a failure
// here must not fail a poll whose results are already saved.
export async function sendPendingAlerts(scope: ProjectScope, deps: PollDeps): Promise<number> {
  const alerts = deps.alerts;
  if (!alerts) return 0;
  try {
    const quiet = await firstDay(scope, deps, alerts);
    const loaded = await withTenant(deps.app, scope.tenantId, async (tx) => {
      const project = await repo.getProject(tx, scope.projectId);
      if (!project) return null;
      return { project, pending: await repo.pendingAlerts(tx, scope.projectId), people: await repo.alertPeople(tx, scope.projectId), marks: await countNormalMarks(tx, scope.projectId) };
    });
    if (!loaded) return 0;
    // Dashboard-only incidents (low signed-in definer calls, unflagged anon bucket listings) never email.
    const pending = loaded.pending.filter((a) => !dashboardOnly(a) && !(quiet && heldOnFirstDay(a)));
    if (pending.length === 0) return 0;

    const base = new URL(`/w/${scope.tenantId}`, alerts.appUrl).toString();
    const settingsUrl = new URL(`/w/${scope.tenantId}/projects`, alerts.appUrl).toString();
    let emailed = 0;
    for (const a of pending.slice(0, MAX_ALERTS_PER_POLL)) {
      // A repeat of an incident that emailed in the last 7 days (#184, decision 050): no email.
      // Its severity is recorded as alerted so it stops being pending; a later rise still emails.
      // A cause that came back after "I fixed this" is news, so it always emails (decision 052).
      if (a.alertedSeverity === null && !a.cameBack && repeatSuppressible(a)) {
        const suppressed = await withTenant(deps.app, scope.tenantId, async (tx) => {
          if (!(await repo.repeatAlertSent(tx, scope.projectId, a, REPEAT_WINDOW_DAYS))) return false;
          await repo.markAlerted(tx, a.id, a.severity);
          await repo.appendAudit(tx, {
            projectId: scope.projectId,
            action: "alert_email",
            detail: {
              incident_id: a.id, severity: a.severity, escalated: false,
              recipients: loaded.people.length, sent: 0, failed: 0, outcome: "repeat_suppressed",
            },
          });
          return true;
        });
        if (suppressed) continue;
      }
      // One link per person who may mark it fixed, saved before the email that carries it.
      const { tokens, offers } = await withTenant(deps.app, scope.tenantId, async (tx) => ({
        tokens: await createFixLinks(tx, {
          project: scope.projectId, incident: a.id, users: loaded.people.filter((p) => p.mayFix).map((p) => p.userId), now: deps.now?.() ?? new Date(),
        }),
        offers: offered(a, await incidentCauses(tx, scope.projectId, a.id)),
      }));
      const projectUrl = new URL(`/w/${scope.tenantId}/p/${scope.projectId}`, alerts.appUrl).toString();
      const escalated = a.alertedSeverity !== null && severityRank[a.severity] > severityRank[a.alertedSeverity];
      const render = (person: AlertPerson) => renderIncidentEmail({
        projectName: loaded.project.name,
        incident: a,
        previousSeverity: escalated ? a.alertedSeverity : null,
        cameBack: a.cameBack,
        explanation: a.summary,
        dashboardUrl: base,
        settingsUrl,
        fixUrl: tokens.has(person.userId) ? fixUrl(alerts.appUrl, tokens.get(person.userId)!) : null,
        normalUrl: offers.some((c) => (c.kind === "person_table" ? person.owner : person.mayMark)) ? `${projectUrl}/incidents/${a.id}/normal` : null,
        marks: { count: loaded.marks, url: `${projectUrl}/settings/normal` },
      });
      let sent = 0;
      let failed = 0;
      for (const person of loaded.people) {
        try {
          await alerts.send({ to: person.email, from: alerts.from, ...render(person) });
          sent += 1;
        } catch {
          failed += 1;
        }
      }
      const done = sent > 0 || loaded.people.length === 0;
      const outcome = loaded.people.length === 0 ? "no_recipients" : sent === 0 ? "failed" : failed > 0 ? "partial" : "sent";
      await withTenant(deps.app, scope.tenantId, async (tx) => {
        if (done) await repo.markAlerted(tx, a.id, a.severity);
        else await dropFixLinks(tx, tokens.values());
        await repo.appendAudit(tx, {
          projectId: scope.projectId,
          action: "alert_email",
          detail: {
            incident_id: a.id,
            severity: a.severity,
            escalated,
            came_back: a.cameBack,
            recipients: loaded.people.length,
            sent,
            failed,
            outcome,
          },
        });
      });
      if (sent > 0) emailed += 1;
    }
    return emailed;
  } catch {
    // IDs only, never error text (it can hold addresses or SQL).
    opsLog("alert_email_crashed", { project_id: scope.projectId });
    return 0;
  }
}
