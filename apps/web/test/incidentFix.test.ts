import type { ProjectRole } from "@supahound/core/db/people";
import { projectId, tenantId } from "@supahound/core/tenancy/scope";
import { describe, expect, it } from "vitest";
import { renderFixedEmail } from "../lib/email/incidentFixed";
import {
  canMarkFixed, fixedLine, fixedNotice, fixedPagePath, fixNoticeFrom, handleMarkFixed, handleUndoFixed, incidentTitle,
} from "../lib/incidentFix";

// "I fixed this" (issue #211, decision 052).

const T = tenantId("aaaaaaaa-0000-4000-8000-000000000001");
const P = projectId("bbbbbbbb-0000-4000-8000-000000000002");
const I = "cccccccc-0000-4000-8000-000000000003";
const LIST = `/w/${T}/p/${P}/incidents`;
const ROLES: ProjectRole[] = ["owner", "admin", "editor", "viewer"];
const HIGH = { severity: "high" as const, signals: ["other_owner"] };

describe("marking fixed", () => {
  it("is for owners, admins and editors", () => {
    expect(ROLES.filter(canMarkFixed)).toEqual(["owner", "admin", "editor"]);
    expect(canMarkFixed(null)).toBe(false);
  });

  it("returns to the incident with the outcome", async () => {
    expect(await handleMarkFixed(T, P, I, { apply: async () => "fixed" })).toBe(`${LIST}/${I}?fix=fixed`);
    expect(await handleMarkFixed(T, P, I, { apply: async () => "already" })).toBe(`${LIST}/${I}?fix=already`);
    expect(await handleMarkFixed(T, P, I, { apply: async () => null })).toBe(`${LIST}/${I}?fix=role`);
    expect(await handleMarkFixed(T, P, I, { apply: async () => "missing" })).toBe(LIST);
    expect(await handleUndoFixed(T, P, I, { apply: async () => true })).toBe(`${LIST}/${I}?fix=undone`);
    expect(await handleUndoFixed(T, P, I, { apply: async () => false })).toBe(`${LIST}/${I}?fix=not_fixed`);
    expect(await handleUndoFixed(T, P, I, { apply: async () => null })).toBe(`${LIST}/${I}?fix=role`);
  });

  it("never reaches the database with a malformed incident ID", async () => {
    const apply = async () => { throw new Error("called"); };
    for (const bad of ["", "x", `${I}'`, null, 7]) {
      expect(await handleMarkFixed(T, P, bad, { apply })).toBe(LIST);
      expect(await handleUndoFixed(T, P, bad, { apply })).toBe(LIST);
    }
  });

  it("promises an email only when the project's settings would send one", () => {
    expect(fixedNotice(HIGH, "high").text).toContain("We'll email you if it comes back.");
    for (const [incident, level] of [
      [HIGH, "critical"], [HIGH, "off"], [{ severity: "low" as const, signals: ["anon_bucket_list"] }, "low"],
    ] as const) {
      expect(fixedNotice(incident, level).text).toContain("send no email");
    }
  });

  it("shows only known notices", () => {
    expect(fixNoticeFrom({ fix: "undone" }, HIGH, "low")?.tone).toBe("ok");
    expect(fixNoticeFrom({ fix: "role" }, HIGH, "low")?.tone).toBe("error");
    for (const fix of ["<b>", "toString", "missing", undefined]) expect(fixNoticeFrom({ fix }, HIGH, "low")).toBeNull();
  });

  it("says whose link it was, never that the person pressed it", () => {
    const markedAt = new Date("2026-12-26T10:00:00Z");
    expect(fixedLine({ markedAt, by: "ann@example.com", source: "dashboard" })).toBe("Marked fixed by ann@example.com on 2026-12-26 10:00 UTC.");
    expect(fixedLine({ markedAt, by: "ann@example.com", source: "email_link" })).toContain("from the email link sent to ann@example.com");
    expect(fixedLine({ markedAt, by: null, source: "dashboard" })).toContain("someone no longer in this workspace");
  });
});

describe("the email link's page and notice email", () => {
  it("encodes the token in the path", () => {
    expect(fixedPagePath("a.b&x=1")).toBe("/fixed?token=a.b%26x%3D1");
    expect(incidentTitle([])).toBe("Unusual activity");
  });

  it("escapes the project name and links only to our page", () => {
    const m = renderFixedEmail({
      projectName: '<img src=x> http://evil.test "A"', title: "Cross-tenant data access", linkOwner: "ann@example.com",
      incidentUrl: "https://app.supahound.test/w/1/p/2/incidents/3",
    });
    expect(m.html).not.toContain("<img");
    expect([...m.html.matchAll(/href="([^"]*)"/g)].map((x) => x[1])).toEqual(["https://app.supahound.test/w/1/p/2/incidents/3"]);
    expect(m.text).not.toContain("evil.test");
    expect(m.text).toContain("the email link sent to ann@example.com");
    expect(m.text).toContain("press Undo");
  });
});
