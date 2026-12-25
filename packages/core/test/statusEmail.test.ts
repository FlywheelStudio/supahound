import { describe, expect, it } from "vitest";
import { renderResumedEmail, renderStoppedEmail } from "../src/status/email.js";
import type { MonitoringCause } from "../src/status/monitoring.js";

// Wording of the emails about Supahound's own monitoring (issue #225, decision 054).

const links = { projectUrl: "https://app.supahound.test/w/t/p/p", settingsUrl: "https://app.supahound.test/w/t/p/p/settings/notifications" };
const stopped = (cause: MonitoringCause, projectName = "Acme") => renderStoppedEmail({
  projectName, cause, checkedThrough: new Date("2026-12-01T09:58:00Z"), createdAt: new Date("2026-11-01T00:00:00Z"), ...links,
});

describe("monitoring emails", () => {
  it("says who has to act for every cause a failed poll can have", () => {
    expect(stopped("access_refused").text).toContain("an owner or admin can disconnect Supabase in Supahound and connect it again");
    expect(stopped("query_failed").text).toContain("If the project is paused in Supabase, restore it there.");
    for (const c of ["rate_limited", "network_error", "too_much_traffic", "internal"] as const) {
      expect(stopped(c).text).toContain("There is nothing for you to do.");
    }
    expect(stopped("internal").text).toContain("on Supahound's side");
  });

  it("never lets a project name add a header line, a link or markup", () => {
    for (const mail of [
      stopped("internal", "Evil\r\nBcc: x@y.test <img src=x> https://evil.test"),
      renderResumedEmail({ projectName: "Evil\r\nBcc: x@y.test <img src=x> https://evil.test", since: new Date(0), unchecked: [], ...links }),
    ]) {
      expect(mail.subject).not.toMatch(/[\r\n]/);
      expect(mail.html).not.toContain("<img");
      expect(mail.text).not.toContain("https://evil.test");
    }
  });

  it("never claims that the app is safe or down", () => {
    const mails = [stopped("internal"), renderResumedEmail({ projectName: "Acme", since: new Date(0), unchecked: [], ...links })];
    for (const m of mails) expect(m.text).not.toMatch(/\b(safe|secure|protected|app is down)\b/i);
    expect(mails[0]!.text).toContain("not about whether your app is up");
  });

  it("lists every span it did not read", () => {
    const d = (h: number) => new Date(Date.UTC(2026, 11, 1, h));
    const m = renderResumedEmail({ projectName: "Acme", since: d(1), unchecked: [{ from: d(1), to: d(2) }, { from: d(4), to: d(5) }], ...links });
    expect(m.text).toContain("from 2026-12-01 01:00 UTC to 2026-12-01 02:00 UTC, and from 2026-12-01 04:00 UTC to 2026-12-01 05:00 UTC,");
  });
});
