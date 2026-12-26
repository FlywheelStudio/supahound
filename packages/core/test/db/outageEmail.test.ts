import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as repo from "../../src/db/repo.js";
import { withTenant } from "../../src/db/tenant.js";
import { ROLLUP_LIMIT } from "../../src/logs/sql.js";
import { LogsApiError } from "../../src/logs/client.js";
import { templateExplanation } from "../../src/explainer/template.js";
import { outageFacts } from "../../src/db/outage.js";
import { sendOutageEmails } from "../../src/poller/outageEmail.js";
import { pollProject, type OutgoingEmail, type PollDeps } from "../../src/poller/pollProject.js";
import { projectScope, tenantId, type ProjectScope } from "../../src/tenancy/scope.js";
import { pgInfo, useDb } from "./harness.js";

// The "monitoring stopped" and "checking again" emails (issue #225, decision 054), through whole polls.

const T0 = new Date("2026-12-01T10:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const HOUR = 60;

describe.skipIf(pgInfo === null)("outage email", () => {
  const db = useDb();
  let scope: ProjectScope;
  let other: ProjectScope;
  let sent: OutgoingEmail[];
  let failFor: Set<string>;

  async function onboard(name: string, members: string[], token = `token-${randomUUID()}`): Promise<ProjectScope> {
    const t = tenantId(randomUUID());
    const s = await withTenant(db.app, t, async (tx) => {
      await repo.createTenant(tx, name);
      const conn = await repo.createConnection(tx, db.vault, { label: name, token });
      const p = await repo.createProject(tx, { connectionId: conn, supabaseRef: "abcdefghijklmnopqrst", name });
      await repo.setOwnership(tx, p, {});
      for (const email of members) {
        await tx.query("INSERT INTO supahound.memberships (tenant_id, user_id, role, email) VALUES ($1, $2, 'owner', $3)", [t, randomUUID(), email]);
      }
      return projectScope(t, p);
    });
    // The database clock is not the test's clock.
    await db.admin.query("UPDATE supahound.projects SET created_at = $2 WHERE id = $1", [s.projectId, T0]);
    return s;
  }

  function deps(minute: number, over: Partial<PollDeps> = {}): PollDeps {
    return {
      app: db.app, vault: db.vault, now: () => at(minute),
      queryLogs: async () => [],
      queryPolicies: async () => [],
      explain: async (f) => ({ explanation: templateExplanation(f), source: "template", model: null, zdrConfirmed: null, attempts: [] }),
      alerts: {
        from: { email: "alerts@supahound.test", name: "Supahound alerts" },
        appUrl: "https://app.supahound.test",
        send: async (m) => {
          if (failFor.has(m.to)) throw new Error("send failed");
          sent.push(m);
        },
      },
      ...over,
    };
  }
  const failing = (status: number): Partial<PollDeps> => ({ queryLogs: async () => { throw new LogsApiError("no", status); } });
  const ok = (minute: number, s = scope) => pollProject(s, deps(minute));
  const fail = (minute: number, status = 500, s = scope) => pollProject(s, deps(minute, failing(status)));
  async function failFrom(from: number, to: number, step = 5, status = 500, s = scope): Promise<void> {
    for (let m = from; m <= to; m += step) expect(await fail(m, status, s)).toMatchObject({ status: "unable_to_assess" });
  }
  const subjects = () => sent.map((m) => m.subject);
  const audits = () => withTenant(db.app, scope.tenantId, (tx) =>
    tx.query<{ detail: Record<string, unknown> }>("SELECT detail FROM supahound.audit_log WHERE action = 'alert_email' ORDER BY created_at"));
  const setLevel = (level: Parameters<typeof repo.setEmailAlerts>[2]) =>
    withTenant(db.app, scope.tenantId, (tx) => repo.setEmailAlerts(tx, scope.projectId, level));

  beforeEach(async () => {
    sent = [];
    failFor = new Set();
    scope = await onboard("Acme", ["a@acme.test", "b@acme.test"]);
    other = await onboard("Globex", ["x@globex.test"]);
  });

  it("emails each person once after 30 minutes of failed polls, and once when checks catch up", async () => {
    await ok(0);
    await failFrom(5, 30);
    expect(sent).toEqual([]);
    await failFrom(35, 90);
    expect(sent.map((m) => m.to)).toEqual(["a@acme.test", "b@acme.test"]);
    expect(subjects()[0]).toBe("Supahound cannot check Acme");
    // The newest checked window ended two minutes before the last good poll.
    expect(sent[0]!.text).toContain("since 2026-12-01 09:58 UTC");
    expect(sent[0]!.text).toContain("Supabase could not return this project's logs.");
    const project = `https://app.supahound.test/w/${scope.tenantId}/p/${scope.projectId}`;
    expect([...sent[0]!.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual([project, `${project}/settings/notifications`]);

    sent = [];
    await ok(95);
    await ok(96);
    expect(sent.map((m) => m.to)).toEqual(["a@acme.test", "b@acme.test"]);
    expect(subjects()[0]).toBe("Supahound is checking Acme again");
    expect(sent[0]!.text).toContain("had stopped at 2026-12-01 09:58 UTC");
    expect(sent[0]!.text).toContain("It has read the logs it missed.");
    // Counts and enums only, never an address.
    const rows = (await audits()).map((a) => a.detail);
    expect(rows).toEqual([
      { kind: "monitoring_stopped", cause: "query_failed", recipients: 2, sent: 2, failed: 0, outcome: "sent" },
      { kind: "monitoring_resumed", cause: null, recipients: 2, sent: 2, failed: 0, outcome: "sent" },
    ]);
  });

  it("waits until the logs are fresh before it says checks are back", async () => {
    await ok(0);
    await failFrom(5, 40);
    sent = [];
    await ok(100);
    // As a saturated window that was cut short leaves it: read, but still an hour behind.
    await db.admin.query("UPDATE supahound.projects SET outage_since = $2 WHERE id = $1", [scope.projectId, at(-2)]);
    await db.admin.query("UPDATE supahound.poll_runs SET window_end = $2 WHERE project_id = $1 AND window_end > $2", [scope.projectId, at(40)]);
    sent = [];
    const before = await withTenant(db.app, scope.tenantId, (tx) => outageFacts(tx, scope.projectId, at(100), HOUR * 60_000));
    expect(before?.outageSince).toEqual(at(-2));
    await sendOutageEmails(db.app, scope, deps(100).alerts!, { status: "ok" }, at(100));
    expect(sent).toEqual([]);
    await ok(101);
    expect(sent).toHaveLength(2);
  });

  it("emails once however long the outage lasts", async () => {
    await ok(0);
    await failFrom(5, 14 * HOUR, 15);
    expect(sent).toHaveLength(2);
  });

  it("sends one email per person when two polls finish at the same time", async () => {
    await ok(0);
    await pollProject(scope, deps(5, { ...failing(500), alerts: null }));
    for (let m = 10; m <= 40; m += 5) await pollProject(scope, deps(m, { ...failing(500), alerts: null }));
    const failed = { status: "unable_to_assess", errorCode: "query_failed" } as const;
    await Promise.all([1, 2, 3].map(() => sendOutageEmails(db.app, scope, deps(40).alerts!, failed, at(40))));
    expect(sent).toHaveLength(2);
    sent = [];
    await pollProject(scope, deps(45, { alerts: null }));
    await Promise.all([1, 2, 3].map(() => sendOutageEmails(db.app, scope, deps(45).alerts!, { status: "ok" }, at(45))));
    expect(sent).toHaveLength(2);
  });

  it("sends nothing for a short failure, nor a recovery email for an outage nobody was told about", async () => {
    await ok(0);
    await failFrom(5, 25);
    await ok(30);
    expect(sent).toEqual([]);
  });

  it("does not email on one failed poll after a long time without polls", async () => {
    await ok(0);
    await failFrom(3 * 24 * HOUR, 3 * 24 * HOUR + 25);
    expect(sent).toEqual([]);
    await failFrom(3 * 24 * HOUR + 30, 3 * 24 * HOUR + 35);
    expect(sent).toHaveLength(2);
  });

  it("names the hours it never checked when the outage was longer than it can catch up", async () => {
    await ok(0);
    await failFrom(5, 60);
    sent = [];
    await ok(30 * HOUR);
    expect(sent[0]!.text).toContain("It did not read the logs from 2026-12-01 09:58 UTC to 2026-12-01 15:58 UTC");
    expect(sent[0]!.text).not.toContain("It has read the logs it missed.");
  });

  it("covers a project whose logs were never checked", async () => {
    await failFrom(0, 40, 5, 401);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.text).toContain("since the project was added on 2026-12-01 10:00 UTC");
    expect(sent[0]!.text).toContain("Supabase refuses Supahound's access");
    sent = [];
    await ok(60);
    // The first window reads the last 5 minutes only.
    expect(sent[0]!.text).toContain("from 2026-12-01 10:00 UTC to 2026-12-01 10:53 UTC");
  });

  it("emails at most once in 6 hours when a project fails on and off", async () => {
    await ok(0);
    await failFrom(5, 40);
    await ok(45);
    expect(sent).toHaveLength(4);
    sent = [];
    await failFrom(50, 6 * HOUR);
    expect(sent).toEqual([]);
    await failFrom(6 * HOUR + 40, 6 * HOUR + 45);
    expect(sent).toHaveLength(2);
  });

  it("stays silent when alert emails are off, also when they were turned off mid-outage", async () => {
    await setLevel("off");
    await ok(0);
    await failFrom(5, 60);
    expect(sent).toEqual([]);
    await setLevel("critical");
    await fail(65);
    expect(sent).toHaveLength(2);
    await setLevel("off");
    sent = [];
    await ok(70);
    await setLevel("low");
    await ok(75);
    expect(sent).toEqual([]);
  });

  it("tries again on the next poll when no email went out, for both emails", async () => {
    failFor = new Set(["a@acme.test", "b@acme.test"]);
    await ok(0);
    await failFrom(5, 40);
    expect(sent).toEqual([]);
    failFor = new Set(["b@acme.test"]);
    await fail(45);
    await fail(50);
    expect(sent.map((m) => m.to)).toEqual(["a@acme.test"]);

    sent = [];
    failFor = new Set(["a@acme.test", "b@acme.test"]);
    await ok(55);
    failFor = new Set();
    await ok(60);
    expect(subjects()).toEqual(["Supahound is checking Acme again", "Supahound is checking Acme again"]);
    expect(sent[0]!.text).toContain("had stopped at 2026-12-01 09:58 UTC");
  });

  it("leaves revoked access to its own email, and closes the outage", async () => {
    const s = await onboard("Initech", ["o@initech.test"], JSON.stringify({ accessToken: "old", refreshToken: "old", expiresAt: "2000-01-01T00:00:00Z" }));
    const tokenEndpoint = (status: number, error: string): Partial<PollDeps> => ({
      oauth: {
        clientId: "client", clientSecret: "secret", redirectUri: "https://app.supahound.test/cb",
        fetch: (async () => new Response(JSON.stringify({ error }), { status })) as unknown as typeof fetch,
      },
    });
    for (let m = 0; m <= 40; m += 5) await pollProject(s, deps(m, tokenEndpoint(500, "server_error")));
    expect(subjects()).toEqual(["Supahound cannot check Initech"]);
    expect(sent[0]!.text).toContain("Supahound cannot reach Supabase.");
    sent = [];
    expect(await pollProject(s, deps(45, tokenEndpoint(400, "invalid_grant")))).toEqual({ status: "unable_to_assess", errorCode: "grant_revoked" });
    expect(subjects()).toEqual(["Supahound lost access to Supabase for Initech"]);
    const { rows } = await db.admin.query("SELECT outage_since FROM supahound.projects WHERE id = $1", [s.projectId]);
    expect(rows).toEqual([{ outage_since: null }]);
  });

  it("sends nothing while a poll checks only the busiest requests, but does for polls that crash", async () => {
    await ok(0);
    // Signed-in rows past the cap in every window, down to one minute.
    const full = Array.from({ length: ROLLUP_LIMIT + 1 }, (_, i) => ({
      method: "GET", path: `/rest/v1/t${i}`, search: "", status: "200", contentRange: null, userAgent: "x", asn: null, asOrganization: null,
      jwtSubject: "11111111-1111-4111-8111-111111111111", jwtRole: "authenticated", apiKeyRole: "anon", hits: "1",
      first_seen: at(0).toISOString(), last_seen: at(0).toISOString(),
    }));
    for (let m = 1; m <= 45; m += 4) {
      expect(await pollProject(scope, deps(m, { queryLogs: async () => full }))).toEqual({ status: "unable_to_assess", errorCode: "rollup_partial" });
    }
    expect(sent).toEqual([]);

    await ok(0, other);
    const crash: Partial<PollDeps> = { queryLogs: async () => null as never };
    for (let m = 5; m <= 45; m += 5) {
      expect(await pollProject(other, deps(m, crash))).toEqual({ status: "unable_to_assess", errorCode: "poll_crashed" });
    }
    expect(sent.map((m) => m.to)).toEqual(["x@globex.test"]);
    expect(sent[0]!.text).toContain("on Supahound's side");
  });

  it("keeps projects and tenants apart", async () => {
    await ok(0);
    await ok(0, other);
    await failFrom(5, 40, 5, 500, other);
    expect(sent.map((m) => m.to)).toEqual(["x@globex.test"]);
    sent = [];
    await ok(45);
    expect(sent).toEqual([]);
  });

  it("does not fail the poll when the email step throws", async () => {
    await db.admin.query("ALTER TABLE supahound.projects RENAME COLUMN outage_since TO outage_since_gone");
    try {
      expect(await ok(0)).toMatchObject({ status: "ok" });
      expect(await fail(5)).toEqual({ status: "unable_to_assess", errorCode: "query_failed" });
    } finally {
      await db.admin.query("ALTER TABLE supahound.projects RENAME COLUMN outage_since_gone TO outage_since");
    }
  });
});
