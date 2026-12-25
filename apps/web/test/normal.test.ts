import type { ProjectRole } from "@supahound/core/db/people";
import { projectId, tenantId } from "@supahound/core/tenancy/scope";
import { describe, expect, it } from "vitest";
import { renderNormalEmail } from "../lib/email/markNotice";
import { markNormalPath } from "../lib/nav";
import { canMarkNormal, causeText, handleMarkNormal, handleRemoveNormal, normalNoticeFrom } from "../lib/normal";

// "This is normal for my app" (issue #223, decision 057), over the marks of decisions 045 and 050.

const T = tenantId("aaaaaaaa-0000-4000-8000-000000000001");
const P = projectId("bbbbbbbb-0000-4000-8000-000000000002");
const LIST = `/w/${T}/p/${P}/settings/normal`;
const ROLES: ProjectRole[] = ["owner", "admin", "editor", "viewer"];
const NET = { kind: "network", name: "example telecom ag" } as const;
const TABLE = { kind: "table", name: "prices" } as const;

describe("marking normal", () => {
  it("is for owners and admins", () => {
    expect(ROLES.filter(canMarkNormal)).toEqual(["owner", "admin"]);
    expect(canMarkNormal(null)).toBe(false);
  });

  it("lands on the list, and tells the project about a new mark only", async () => {
    const told: unknown[] = [];
    const announce = async (c: unknown) => { told.push(c); };
    for (const cause of [NET, TABLE]) {
      expect(await handleMarkNormal(T, P, cause, { apply: async () => "marked", announce })).toBe(`${LIST}?normal=marked`);
    }
    expect(told).toEqual([NET, TABLE]);
    expect(await handleMarkNormal(T, P, NET, { apply: async () => "already", announce })).toBe(`${LIST}?normal=already`);
    expect(await handleMarkNormal(T, P, NET, { apply: async () => null, announce })).toBe(`${LIST}?normal=role`);
    expect(told).toHaveLength(2);
    expect(await handleRemoveNormal(T, P, NET, { apply: async () => true })).toBe(`${LIST}?normal=removed`);
    expect(await handleRemoveNormal(T, P, NET, { apply: async () => false })).toBe(`${LIST}?normal=not_marked`);
    expect(await handleRemoveNormal(T, P, NET, { apply: async () => null })).toBe(`${LIST}?normal=role`);
  });

  it("refuses an unknown kind or a name no detector stores, before any database call", async () => {
    const apply = async () => { throw new Error("called"); };
    const announce = apply;
    for (const [kind, name] of [
      ["detector", "cross_tenant"], ["project", P], [null, "prices"], ["toString", "prices"],
      ["network", "Railway"], ["network", "two  spaces"], ["network", ""], ["network", null], ["network", "unknown\n"],
      ["table", "Prices"], ["table", "x'); DROP TABLE y; --"], ["table", "a".repeat(64)], ["table", undefined],
    ]) {
      expect(await handleMarkNormal(T, P, { kind, name }, { apply, announce }), `${kind} ${name}`).toBe(`${LIST}?normal=invalid`);
      expect(await handleRemoveNormal(T, P, { kind, name }, { apply }), `${kind} ${name}`).toBe(`${LIST}?normal=invalid`);
    }
  });

  it("shows only known notices", () => {
    expect(normalNoticeFrom({ normal: "marked" })?.tone).toBe("ok");
    expect(normalNoticeFrom({ normal: "role" })?.tone).toBe("error");
    for (const normal of ["<b>", "constructor", undefined]) expect(normalNoticeFrom({ normal })).toBeNull();
  });

  it("says for each kind what goes quiet and what still alerts", () => {
    expect(causeText(NET).still).toContain("in a browser");
    expect(causeText(TABLE).label).toBe("public.prices");
    expect(causeText(TABLE).still).toContain("change this one");
    expect(markNormalPath(T, P, "i")).toBe(`/w/${T}/p/${P}/incidents/i/normal`);
  });

  it("emails who marked what, escaped, with only our link", () => {
    const m = renderNormalEmail({ projectName: "<b>Shop</b> http://evil.test", cause: causeText(TABLE), by: "ann@example.com", listUrl: `https://app.supahound.test${LIST}` });
    expect(m.text).toContain("ann@example.com marked public.prices normal for");
    expect(m.text).toContain("Still alerts:");
    expect(m.text).not.toContain("evil.test");
    expect(m.html).not.toContain("<b>");
    expect([...m.html.matchAll(/href="([^"]*)"/g)].map((x) => x[1])).toEqual([`https://app.supahound.test${LIST}`]);
  });
});
