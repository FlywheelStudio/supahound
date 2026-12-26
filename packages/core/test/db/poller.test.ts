import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import type { IncidentFeatures } from "../../src/explainer/features.js";
import type { ExplainResult } from "../../src/explainer/llm.js";
import { templateExplanation } from "../../src/explainer/template.js";
import { LogsApiError, type LogsQuery } from "../../src/logs/client.js";
import { ownershipFromColumns } from "../../src/ownership/ownership.js";
import { ROLLUP_LIMIT } from "../../src/logs/sql.js";
import { FIRST_LOOKBACK_MINUTES, LAG_SECONDS, MAX_EXPLANATIONS_PER_POLL, MAX_ROLLUP_QUERIES, MAX_WINDOW_ATTEMPTS, pollProject, type PollDeps } from "../../src/poller/pollProject.js";
import { runDuePolls } from "../../src/poller/scheduler.js";
import { projectScope, tenantId, type ProjectScope } from "../../src/tenancy/scope.js";
import { ALICE, BOB, CHROME_UA } from "../helpers.js";
import { pgInfo, useDb } from "./harness.js";

const SHARED_REF = "zyxwvutsrqponmlkjihg";
const NOW = new Date("2026-10-27T12:30:00Z");

const attackRows = [
  {
    method: "GET", path: "/rest/v1/notes", search: `?user_id=eq.${BOB}`, status: "200", contentRange: "0-49/*",
    userAgent: "python-httpx/0.28.1", asn: "14061", asOrganization: "DigitalOcean, LLC",
    jwtSubject: ALICE, jwtRole: "authenticated", apiKeyRole: "anon", hits: "37",
    first_seen: "2026-10-27T12:27:00Z", last_seen: "2026-10-27T12:28:00Z",
  },
  {
    method: "GET", path: "/rest/v1/notes", search: "?select=*", status: "200", contentRange: "0-99/*",
    userAgent: CHROME_UA, asn: "7922", asOrganization: "Comcast", jwtRole: "service_role", apiKeyRole: "service_role",
    hits: "2", first_seen: "2026-10-27T12:27:30Z", last_seen: "2026-10-27T12:27:40Z",
  },
];
const benignRows = [
  {
    method: "GET", path: "/rest/v1/notes", search: `?user_id=eq.${BOB}`, status: "200", contentRange: "0-9/*",
    jwtSubject: BOB, jwtRole: "authenticated", apiKeyRole: "anon", hits: "12",
    first_seen: "2026-10-27T12:27:00Z", last_seen: "2026-10-27T12:28:00Z",
  },
  {
    method: "GET", path: "/rest/v1/notes", search: "?select=*", status: "200", contentRange: "0-99/*",
    userAgent: "node", clientInfo: "supabase-js-node/2.80.0", asn: "16509", asOrganization: "Amazon.com, Inc.",
    jwtRole: "service_role", apiKeyRole: "service_role", hits: "60",
    first_seen: "2026-10-27T12:27:00Z", last_seen: "2026-10-27T12:28:00Z",
  },
];

describe.skipIf(pgInfo === null)("poller across tenants", () => {
  const db = useDb();
  let agency: ProjectScope;
  let client: ProjectScope;
  let logCalls: { token: string; ref: string; start: Date; end: Date; sql: string }[];
  let explained: IncidentFeatures[];
  const behaviour: Record<string, (q: LogsQuery) => Record<string, unknown>[]> = {};

  async function onboard(name: string, token: string): Promise<ProjectScope> {
    const t = tenantId(randomUUID());
    return withTenant(db.app, t, async (tx) => {
      await repo.createTenant(tx, name);
      const conn = await repo.createConnection(tx, db.vault, { label: name, token });
      const p = await repo.createProject(tx, { connectionId: conn, supabaseRef: SHARED_REF, name });
      await repo.setOwnership(tx, p, ownershipFromColumns({ notes: ["user_id"] }));
      return projectScope(t, p);
    });
  }

  function deps(over: Partial<PollDeps> = {}): PollDeps {
    return {
      app: db.app,
      vault: db.vault,
      now: () => NOW,
      queryLogs: async (q: LogsQuery, o: { token: string }) => {
        logCalls.push({ token: o.token, ref: q.projectRef, start: q.start, end: q.end, sql: q.sql });
        return behaviour[o.token]!(q);
      },
      queryPolicies: async () => { throw new Error("queryPolicies called: ownership was hand-set"); },
      explain: async (f: IncidentFeatures): Promise<ExplainResult> => {
        explained.push(f);
        return { explanation: templateExplanation(f), source: "template", model: null, zdrConfirmed: null, attempts: [] };
      },
      ...over,
    };
  }

  beforeEach(async () => {
    agency = await onboard("Agency", `agency-token-${randomUUID()}`);
    client = await onboard("Client", `client-token-${randomUUID()}`);
    logCalls = [];
    explained = [];
  });

  const tokenOf = (s: ProjectScope) =>
    withTenant(db.app, s.tenantId, async (tx) => repo.openConnectionToken(tx, db.vault, (await repo.getProject(tx, s.projectId))!.connectionId));

  it("polls each tenant with its own token and keeps results apart", async () => {
    behaviour[await tokenOf(agency)] = () => attackRows;
    behaviour[await tokenOf(client)] = () => benignRows;

    expect(await pollProject(agency, deps())).toMatchObject({ status: "ok", findings: 2, notified: 2 });
    expect(await pollProject(client, deps())).toMatchObject({ status: "ok", findings: 0, notified: 0 });
    expect(logCalls.map((c) => c.token)).toEqual([await tokenOf(agency), await tokenOf(client)]);

    const agencyIncidents = await withTenant(db.app, agency.tenantId, (tx) => repo.openIncidents(tx, agency.projectId));
    const clientIncidents = await withTenant(db.app, client.tenantId, (tx) => repo.openIncidents(tx, client.projectId));
    expect(agencyIncidents.map((i) => i.severity).sort()).toEqual(["critical", "critical"]);
    expect(clientIncidents).toEqual([]);

    // The client's server traffic taught the client's memory only.
    const nets = async (s: ProjectScope) => withTenant(db.app, s.tenantId, (tx) => repo.loadNetworks(tx, s.projectId));
    expect(await nets(client)).toEqual([16509]);
    expect(await nets(agency)).toEqual([]);
  });

  it("gives the model no IDs, refs, tokens or user agents", async () => {
    const token = await tokenOf(agency);
    behaviour[token] = () => attackRows;
    await pollProject(agency, deps());
    const text = JSON.stringify(explained);
    expect(explained).toHaveLength(2);
    for (const banned of [ALICE, BOB, SHARED_REF, token, agency.tenantId, agency.projectId, "Mozilla", "python-httpx", "Agency"]) {
      expect(text).not.toContain(banned);
    }
  });

  it("audits the logs query before it runs and every model call with ZDR requested", async () => {
    behaviour[await tokenOf(agency)] = () => attackRows;
    await pollProject(agency, deps());
    const audit = await withTenant(db.app, agency.tenantId, (tx) =>
      tx.query<{ action: string; detail: Record<string, unknown> }>("SELECT action, detail FROM supahound.audit_log ORDER BY created_at"),
    );
    expect(audit.map((a) => a.action)).toEqual(["logs_query", "model_call", "model_call"]);
    expect(audit[0]!.detail.sql_sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const a of audit.slice(1)) expect(a.detail.zero_data_retention_requested).toBe(true);
    const clientAudit = await withTenant(db.app, client.tenantId, (tx) => tx.query("SELECT 1 FROM supahound.audit_log"));
    expect(clientAudit).toEqual([]);
  });

  it("reports unable to assess on a Supabase failure, never an all-clear, without touching other tenants", async () => {
    behaviour[await tokenOf(agency)] = () => attackRows;
    behaviour[await tokenOf(client)] = () => { throw new LogsApiError("rate limited", 429); };
    const results = await runDuePolls({ ...deps(), scheduler: db.scheduler, billing: "off", concurrency: 2 });
    const byTenant = Object.fromEntries(results.map((r) => [r.scope.tenantId, r.outcome]));
    expect(byTenant[agency.tenantId]).toMatchObject({ status: "ok" });
    expect(byTenant[client.tenantId]).toEqual({ status: "unable_to_assess", errorCode: "rate_limited" });
    const runs = await withTenant(db.app, client.tenantId, (tx) =>
      tx.query<{ status: string; error_code: string }>("SELECT status, error_code FROM supahound.poll_runs"),
    );
    expect(runs).toEqual([{ status: "unable_to_assess", error_code: "rate_limited" }]);
  });

  it("keeps findings and still alerts with template text when the explainer throws", async () => {
    behaviour[await tokenOf(agency)] = () => attackRows;
    const r = await pollProject(agency, deps({ explain: async () => { throw new Error("model exploded"); } }));
    expect(r).toMatchObject({ status: "ok", findings: 2, notified: 2 });
    const incidents = await withTenant(db.app, agency.tenantId, (tx) =>
      tx.query<{ summary_source: string }>("SELECT summary_source FROM supahound.incidents"),
    );
    expect(incidents.map((i) => i.summary_source)).toEqual(["template", "template"]);
    const audit = await withTenant(db.app, agency.tenantId, (tx) =>
      tx.query<{ action: string }>("SELECT action FROM supahound.audit_log WHERE action = 'model_call'"),
    );
    expect(audit).toHaveLength(2);
  });

  it("contains a crash to the project that crashed", async () => {
    behaviour[await tokenOf(agency)] = () => null as unknown as Record<string, unknown>[];
    behaviour[await tokenOf(client)] = () => benignRows;
    const results = await runDuePolls({ ...deps(), scheduler: db.scheduler, billing: "off" });
    const byTenant = Object.fromEntries(results.map((r) => [r.scope.tenantId, r.outcome.status]));
    expect(byTenant[agency.tenantId]).toBe("unable_to_assess");
    expect(byTenant[client.tenantId]).toBe("ok");
  });

  describe("a window that keeps failing", () => {
    const at = (s: number) => new Date(NOW.getTime() + s * 1000);
    const runs = (s: ProjectScope) => withTenant(db.app, s.tenantId, (tx) => tx.query<{ status: string; error_code: string | null; minutes: number }>(
      `SELECT status, error_code, (extract(epoch FROM window_end - window_start) / 60)::int AS minutes
       FROM supahound.poll_runs WHERE project_id = $1 ORDER BY window_start, started_at`, [s.projectId]));

    it("is tried again shorter, then one minute is set aside and the poll goes on", async () => {
      behaviour[await tokenOf(agency)] = () => [];
      await pollProject(agency, deps());
      behaviour[await tokenOf(agency)] = () => null as unknown as Record<string, unknown>[];
      for (let i = 0; i < MAX_WINDOW_ATTEMPTS; i++) {
        expect(await pollProject(agency, deps({ now: () => at(300 + 60 * i) }))).toEqual({ status: "unable_to_assess", errorCode: "poll_crashed" });
      }
      behaviour[await tokenOf(agency)] = () => [];
      logCalls = [];
      expect(await pollProject(agency, deps({ now: () => at(300 + 60 * MAX_WINDOW_ATTEMPTS) }))).toMatchObject({ status: "ok" });
      const all = await runs(agency);
      expect(all.filter((r) => r.error_code === "poll_crashed").map((r) => r.minutes)).toEqual([5, 2, 1]);
      expect(all.filter((r) => r.error_code === "window_skipped")).toEqual([{ status: "unable_to_assess", error_code: "window_skipped", minutes: 1 }]);
      // The failing window began at 12:28; the poll goes on from 12:29.
      expect(logCalls[0]!.start).toEqual(new Date("2026-10-27T12:29:00Z"));
    });

    it("a Supabase error is not a crash: the whole window is tried again", async () => {
      behaviour[await tokenOf(agency)] = () => [];
      await pollProject(agency, deps());
      behaviour[await tokenOf(agency)] = () => { throw new Error("offline"); };
      for (let i = 0; i < MAX_WINDOW_ATTEMPTS + 1; i++) await pollProject(agency, deps({ now: () => at(60 * (i + 1)) }));
      expect((await runs(agency)).slice(1).map((r) => [r.error_code, r.minutes])).toEqual([1, 2, 3, 4].map((m) => ["network_error", m]));
    });
  });

  it("asks the model about a bounded number of incidents per poll; the rest get template text", async () => {
    behaviour[await tokenOf(agency)] = () => Array.from({ length: MAX_EXPLANATIONS_PER_POLL + 5 }, (_, i) => ({
      ...attackRows[0], jwtSubject: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    }));
    let calls = 0;
    const explain = deps().explain;
    const out = await pollProject(agency, deps({ explain: (f) => { calls++; return explain(f); } }));
    expect(out).toMatchObject({ status: "ok", findings: MAX_EXPLANATIONS_PER_POLL + 5, notified: MAX_EXPLANATIONS_PER_POLL + 5 });
    expect(calls).toBe(MAX_EXPLANATIONS_PER_POLL);
  });

  describe("windows", () => {
    const later = (s: number) => new Date(NOW.getTime() + s * 1000);
    const minute = (d: Date) => d.getTime() % 60_000 === 0;
    // An empty rollup is followed by the auth coverage count (#130); these tests follow the rollups.
    const rollups = () => logCalls.filter((c) => !c.sql.includes("rest_with_auth"));

    it("reads contiguous, minute-aligned windows that never overlap", async () => {
      behaviour[await tokenOf(agency)] = () => [];
      await pollProject(agency, deps({ now: () => NOW }));
      await pollProject(agency, deps({ now: () => later(60) }));
      const [w1, w2] = rollups();
      expect(w1!.end.getTime()).toBe(Math.floor((NOW.getTime() - LAG_SECONDS * 1000) / 60_000) * 60_000);
      expect(w1!.end.getTime() - w1!.start.getTime()).toBe(FIRST_LOOKBACK_MINUTES * 60_000);
      expect(w2!.start).toEqual(w1!.end);
      expect([w1!.start, w1!.end, w2!.start, w2!.end].every(minute)).toBe(true);
    });

    it("counts each request once across consecutive polls", async () => {
      // A fake Supabase that returns only the rows inside the requested window.
      const timed = [-200, -150, -100, -40, -10].map((offset) => ({
        ...attackRows[0], hits: "5",
        first_seen: later(offset).toISOString(), last_seen: later(offset).toISOString(),
      }));
      behaviour[await tokenOf(agency)] = (q) =>
        timed.filter((r) => Date.parse(r.first_seen) >= q.start.getTime() && Date.parse(r.first_seen) < q.end.getTime());
      await pollProject(agency, deps({ now: () => NOW }));
      await pollProject(agency, deps({ now: () => later(60) }));
      await pollProject(agency, deps({ now: () => later(180) }));
      const incidents = await withTenant(db.app, agency.tenantId, (tx) => repo.openIncidents(tx, agency.projectId));
      expect(incidents).toHaveLength(1);
      expect(incidents[0]!.hits).toBe(25);
      expect(incidents[0]!.findingCount).toBe(5);
    });

    it("covers a failed poll's span on the next good poll", async () => {
      let fail = false;
      behaviour[await tokenOf(agency)] = () => { if (fail) throw new LogsApiError("boom", 503); return []; };
      await pollProject(agency, deps({ now: () => NOW }));
      fail = true;
      expect(await pollProject(agency, deps({ now: () => later(60) }))).toMatchObject({ status: "unable_to_assess" });
      fail = false;
      await pollProject(agency, deps({ now: () => later(120) }));
      const [w1, w2, w3] = rollups();
      expect(w3!.start).toEqual(w1!.end);
      expect(w3!.end.getTime()).toBeGreaterThan(w2!.end.getTime());
    });

    describe("a saturated rollup (#129)", () => {
      // A fake Supabase that, like the real rollup, returns the window's busiest templates up to the query's LIMIT.
      const inWindow = (rows: Record<string, unknown>[]) => (q: LogsQuery) =>
        rows.filter((r) => Date.parse(r.first_seen as string) >= q.start.getTime() && Date.parse(r.first_seen as string) < q.end.getTime())
          .sort((a, b) => Number(b.hits) - Number(a.hits))
          .slice(0, Number(/LIMIT (\d+)$/.exec(q.sql)?.[1] ?? 0)); // a query without LIMIT (the #130 coverage count) gets no rows
      const burst = (seen: Date) => Array.from({ length: ROLLUP_LIMIT + 1 }, (_, i) => ({
        ...benignRows[0], search: `?user_id=eq.${BOB}&offset=${i}`, first_seen: seen.toISOString(), last_seen: seen.toISOString(),
      }));
      const probe = (seen: Date) => ({ ...attackRows[0], hits: "1", first_seen: seen.toISOString(), last_seen: seen.toISOString() });
      const lastRun = (s: ProjectScope) => withTenant(db.app, s.tenantId, async (tx) => (await tx.query<{
        status: string; error_code: string | null; templates: number | null; window_end: Date;
      }>("SELECT status, error_code, templates, window_end FROM supahound.poll_runs ORDER BY started_at DESC LIMIT 1"))[0]!);

      it("halves a full window, finds the lone probe in the first half, and resumes where it stopped", async () => {
        // Window 12:23 to 12:28: the probe at 12:23:30, a burst over the cap at 12:27:30.
        behaviour[await tokenOf(agency)] = inWindow([probe(later(-390)), ...burst(later(-150))]);
        expect(await pollProject(agency, deps())).toMatchObject({ status: "ok", findings: 1 });
        expect(logCalls.map((c) => [c.start.toISOString(), c.end.toISOString()])).toEqual([
          ["2026-10-27T12:23:00.000Z", "2026-10-27T12:28:00.000Z"],
          ["2026-10-27T12:23:00.000Z", "2026-10-27T12:25:00.000Z"],
        ]);
        expect(await lastRun(agency)).toMatchObject({ status: "ok", templates: 1, window_end: new Date("2026-10-27T12:25:00Z") });
        // One template more than the cap, so a full answer is told apart from an exact one.
        expect(logCalls[0]!.sql).toMatch(new RegExp(`LIMIT ${ROLLUP_LIMIT + 1}$`));

        // The next poll starts at 12:25, not at the 12:28 the first one asked for.
        await pollProject(agency, deps({ now: () => later(60) }));
        expect(logCalls[2]!.start).toEqual(new Date("2026-10-27T12:25:00Z"));
      });

      it("reads a one-minute window over the cap as unable to assess, never ok", async () => {
        // The burst fills 12:27 to 12:28, so every half that holds it is full.
        behaviour[await tokenOf(agency)] = inWindow([probe(later(-390)), ...burst(later(-150))]);
        await pollProject(agency, deps());
        expect(await pollProject(agency, deps({ now: () => later(60) }))).toMatchObject({ status: "ok" });
        logCalls = [];
        // Window 12:27 to 12:30, then 12:27 to 12:28: a minute cannot be halved.
        expect(await pollProject(agency, deps({ now: () => later(120) }))).toEqual({ status: "unable_to_assess", errorCode: "rollup_partial" });
        expect(logCalls.map((c) => [c.start.toISOString(), c.end.toISOString()])).toEqual([
          ["2026-10-27T12:27:00.000Z", "2026-10-27T12:30:00.000Z"],
          ["2026-10-27T12:27:00.000Z", "2026-10-27T12:28:00.000Z"],
        ]);
        expect(await lastRun(agency)).toMatchObject({ status: "unable_to_assess", error_code: "rollup_partial", templates: ROLLUP_LIMIT + 1 });
        // What was read is assessed and the gap is recorded: the next poll goes on from 12:28.
        expect(await withTenant(db.app, agency.tenantId, (tx) => repo.lastAssessedUntil(tx, agency.projectId)))
          .toEqual(new Date("2026-10-27T12:28:00Z"));
      });

      it("anon traffic over the cap costs only the anon detectors", async () => {
        const anon = (i: number) => ({ ...benignRows[0], jwtSubject: "", jwtRole: "", apiKeyRole: "anon", path: `/storage/v1/object/list/b${i}`, method: "POST", search: "" });
        const rows = [...attackRows, ...Array.from({ length: ROLLUP_LIMIT + 1 }, (_, i) => anon(i))].slice(0, ROLLUP_LIMIT + 1);
        behaviour[await tokenOf(agency)] = () => rows;
        expect(await pollProject(agency, deps())).toMatchObject({ status: "ok" });
        expect(logCalls).toHaveLength(1);
        const [run] = await withTenant(db.app, agency.tenantId, (tx) => tx.query<{ unassessed_detectors: string[] }>("SELECT unassessed_detectors FROM supahound.poll_runs"));
        expect(run!.unassessed_detectors).toEqual(["exposed_read", "rpc_exposure", "storage_listing"]);
        const actors = await withTenant(db.app, agency.tenantId, (tx) => repo.openIncidents(tx, agency.projectId));
        expect(actors.some((a) => a.actor.startsWith("user:"))).toBe(true);
      });

      it("spends at most MAX_ROLLUP_QUERIES logs queries on one poll", async () => {
        behaviour[await tokenOf(agency)] = () => [];
        await pollProject(agency, deps());
        // An hour later the window is 60 minutes and the burst sits in its first minute.
        behaviour[await tokenOf(agency)] = inWindow(burst(later(-90)));
        logCalls = [];
        expect(await pollProject(agency, deps({ now: () => later(3600) }))).toEqual({ status: "unable_to_assess", errorCode: "rollup_partial" });
        expect(logCalls).toHaveLength(MAX_ROLLUP_QUERIES);
        expect(logCalls.map((c) => (c.end.getTime() - c.start.getTime()) / 60_000)).toEqual([60, 15, 3, 1]);
      });
    });

    it("skips when nothing new has landed since the last window", async () => {
      behaviour[await tokenOf(agency)] = () => [];
      await pollProject(agency, deps({ now: () => NOW }));
      expect(await pollProject(agency, deps({ now: () => NOW, intervalSeconds: 0 }))).toEqual({ status: "skipped", reason: "nothing_new" });
    });
  });

  it("marks a run left in running by a lost worker as unable to assess", async () => {
    behaviour[await tokenOf(agency)] = () => [];
    await withTenant(db.app, agency.tenantId, (tx) =>
      repo.startPollRun(tx, agency.projectId, { start: new Date(NOW.getTime() - 3_600_000), end: new Date(NOW.getTime() - 3_000_000) }),
    );
    await db.admin.query("UPDATE supahound.poll_runs SET started_at = $1 WHERE tenant_id = $2", [new Date(NOW.getTime() - 3_600_000), agency.tenantId]);
    await pollProject(agency, deps());
    const runs = await withTenant(db.app, agency.tenantId, (tx) =>
      tx.query<{ status: string; error_code: string | null }>("SELECT status, error_code FROM supahound.poll_runs ORDER BY started_at"),
    );
    expect(runs).toEqual([
      { status: "unable_to_assess", error_code: "worker_lost" },
      { status: "ok", error_code: null },
    ]);
  });

  it("lets exactly one of two racing workers poll a project", async () => {
    behaviour[await tokenOf(agency)] = () => attackRows;
    const results = await Promise.all([pollProject(agency, deps()), pollProject(agency, deps())]);
    expect(results.map((r) => r.status).sort()).toEqual(["ok", "skipped"]);
    expect(results.find((r) => r.status === "skipped")).toEqual({ status: "skipped", reason: "claimed_elsewhere" });
    expect(logCalls).toHaveLength(1);
  });

  it("skips projects polled within the interval", async () => {
    behaviour[await tokenOf(agency)] = () => [];
    behaviour[await tokenOf(client)] = () => [];
    const first = await runDuePolls({ ...deps({ now: () => new Date() }), scheduler: db.scheduler, billing: "off" });
    const mine = (r: typeof first) => r.filter((x) => [agency.tenantId, client.tenantId].includes(x.scope.tenantId));
    expect(mine(first)).toHaveLength(2);
    const second = await runDuePolls({ ...deps({ now: () => new Date() }), scheduler: db.scheduler, billing: "off" });
    expect(mine(second)).toHaveLength(0);
  });

  it("reports a token that will not open as unable to assess", async () => {
    await db.admin.query(
      "UPDATE supahound.connections SET sealed_token = (SELECT sealed_token FROM supahound.connections WHERE tenant_id = $1) WHERE tenant_id = $2",
      [agency.tenantId, client.tenantId],
    );
    expect(await pollProject(client, deps())).toEqual({ status: "unable_to_assess", errorCode: "token_unavailable" });
    expect(logCalls).toEqual([]);
  });

  describe("auth field coverage (#130)", () => {
    const isCoverage = (q: LogsQuery) => q.sql.includes("rest_with_auth");
    // An empty rollup; the coverage count answers with these numbers.
    const counts = (rest: number, withAuth: number) => (q: LogsQuery) =>
      isCoverage(q) ? [{ rest_requests: String(rest), rest_with_auth: String(withAuth) }] : [];
    const lastRun = (s: ProjectScope) => withTenant(db.app, s.tenantId, async (tx) => (await tx.query<{ status: string; unassessed_detectors: string[] }>(
      "SELECT status, unassessed_detectors FROM supahound.poll_runs ORDER BY started_at DESC LIMIT 1"))[0]!);

    it("marks both detectors unassessed when REST traffic carries no subject or role", async () => {
      behaviour[await tokenOf(agency)] = counts(120, 0);
      expect(await pollProject(agency, deps())).toMatchObject({ status: "ok", findings: 0 });
      expect(await lastRun(agency)).toEqual({ status: "ok", unassessed_detectors: ["cross_tenant", "service_role_misuse"] });
      // The count covers the rollup's window and is audited before it runs.
      expect(logCalls).toHaveLength(2);
      expect(logCalls[1]!.start).toEqual(logCalls[0]!.start);
      expect(logCalls[1]!.end).toEqual(logCalls[0]!.end);
      const audit = await withTenant(db.app, agency.tenantId, (tx) =>
        tx.query<{ detail: Record<string, unknown> }>("SELECT detail FROM supahound.audit_log WHERE action = 'logs_query' ORDER BY created_at"));
      expect(audit.map((a) => a.detail.purpose)).toEqual([undefined, "auth_coverage"]);
      expect(audit[1]!.detail.sql_sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it("reads as assessed when the fields are filled, or there is no REST traffic", async () => {
      behaviour[await tokenOf(agency)] = counts(120, 3);
      behaviour[await tokenOf(client)] = counts(0, 0);
      await pollProject(agency, deps());
      await pollProject(client, deps());
      expect(await lastRun(agency)).toEqual({ status: "ok", unassessed_detectors: [] });
      expect(await lastRun(client)).toEqual({ status: "ok", unassessed_detectors: [] });
    });

    // #154: sb_secret_ / sb_publishable_ keys fill no JWT field, but their kind gives detector 4 a
    // role. A user subject only comes from a JWT, so detector 2 stays unassessed.
    it("keeps only detector 2 unassessed when REST traffic carries a key kind but no JWT field", async () => {
      behaviour[await tokenOf(agency)] = (q) =>
        isCoverage(q) ? [{ rest_requests: "120", rest_with_auth: "0", rest_with_key_kind: "120" }] : [];
      expect(await pollProject(agency, deps())).toMatchObject({ status: "ok", findings: 0 });
      expect(await lastRun(agency)).toEqual({ status: "ok", unassessed_detectors: ["cross_tenant"] });
    });

    it("skips the count when the rollup has rows: each one has an auth field filled", async () => {
      behaviour[await tokenOf(agency)] = (q) => (isCoverage(q) ? [{ rest_requests: "9", rest_with_auth: "0" }] : benignRows);
      await pollProject(agency, deps());
      expect(logCalls).toHaveLength(1);
      expect(await lastRun(agency)).toEqual({ status: "ok", unassessed_detectors: [] });
    });

    it("reads a failed count as unable to assess, never clean", async () => {
      behaviour[await tokenOf(agency)] = (q) => { if (isCoverage(q)) throw new LogsApiError("rate limited", 429); return []; };
      expect(await pollProject(agency, deps())).toEqual({ status: "unable_to_assess", errorCode: "rate_limited" });
    });
  });
});
