import { tenantId } from "@supahound/core/tenancy/scope";
import { describe, expect, it } from "vitest";
import { adminsPath, canManageAdmins, canRemoveAdmin, canSeeAdmins } from "../lib/admins";
import { renderAdminInviteEmail } from "../lib/email/adminInvite";
import { describeEvent } from "../lib/securityLog";

const T = tenantId("aaaaaaaa-0000-4000-8000-000000000001");

describe("workspace admins (decision 058)", () => {
  it("owners manage, admins look, members see nothing; an owner is never removed", () => {
    expect((["owner", "admin", "member"] as const).map((r) => [canSeeAdmins(r), canManageAdmins(r), canRemoveAdmin(r, { role: "admin" }), canRemoveAdmin(r, { role: "owner" })]))
      .toEqual([[true, true, true, false], [true, false, false, false], [false, false, false, false]]);
    expect(adminsPath(T, "created")).toBe(`/w/${T}/settings?admins=created#admins`);
  });

  it("the email holds the sender's address and our link, escaped, and nothing else from the workspace", () => {
    const m = renderAdminInviteEmail({ inviterEmail: `"<b>x</b>"@evil.test\r\nBcc: a@b.test`, link: "https://app.example.test/invite?token=a&b", expiresInDays: 7 });
    expect(m.subject).toBe("You are invited to a Supahound workspace");
    expect(m.html).not.toContain("<b>");
    expect(m.html).toContain("https://app.example.test/invite?token=a&amp;b");
    expect(m.text).toContain("expires in 7 days");
    expect(m.text.split("\n")[0]).toMatch(/asked you to help set up their Supahound workspace, as Admin\.$/);
  });

  it("the security log says that it was the workspace", () => {
    const e = { id: "1", at: new Date(), actorId: null, actorEmail: null, targetEmail: "a@b.test", projectName: null, result: "success", detail: { role: "admin", kind: "workspace" } };
    expect(describeEvent({ ...e, action: "invite_sent" } as never)).toBe("Sent an invite as Admin of the workspace");
    expect(describeEvent({ ...e, action: "member_removed" } as never)).toBe("Removed a@b.test (Admin) from the workspace");
  });
});
