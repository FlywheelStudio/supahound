import { describe, expect, it } from "vitest";
import { monthlyPrice, renderFirstScanEmail, renderTrialEndingEmail, renderUnfinishedEmail } from "../src/onboarding/emails.js";

const url = "https://app.supahound.test/w/t";
const none = { critical: 0, high: 0, medium: 0, low: 0 };
const hostile = '<img src=x> https://evil.example/a\r\nBcc: x';

describe("follow-up emails", () => {
  it("puts no markup, link or line break from a name in any email, and links only to the app", () => {
    for (const m of [
      renderFirstScanEmail({ projectName: hostile, counts: none, top: [], advisorMissing: false, url }),
      renderUnfinishedEmail({ workspaceName: hostile, step: "card", url }),
      renderTrialEndingEmail({ workspaceName: hostile, trialEnd: new Date("2027-01-03T10:00:00Z"), seats: { starter: 1, pro: 0 }, incidents: 0, toFix: 0, url }),
    ]) {
      expect(`${m.subject}${m.text}${m.html}`).not.toContain("evil.example");
      expect(m.html).not.toContain("<img");
      expect(m.text).not.toMatch(/^Bcc:/m);
      expect([...m.html.matchAll(/href="([^"]*)"/g)].map((x) => x[1])).toEqual([url]);
    }
  });

  it("names the worst three things to fix, and says when the Advisor is missing", () => {
    const m = renderFirstScanEmail({ projectName: "Shop", counts: { ...none, critical: 2, low: 4 }, top: ["A", "B", "C", "D"], advisorMissing: true, url });
    expect(m.text).toContain("It found: 2 critical, 4 low.");
    expect(m.text).toContain("- C");
    expect(m.text).not.toContain("- D");
    expect(m.text).toContain("Security Advisor did not answer");
    const clean = renderFirstScanEmail({ projectName: "Shop", counts: none, top: [], advisorMissing: false, url }).text;
    expect(clean).toContain("The scan found nothing to fix.");
    expect(clean).not.toContain("Security Advisor");
  });

  it("adds up the price", () => {
    expect(monthlyPrice({ starter: 1, pro: 0 })).toBe("$19.99");
    expect(monthlyPrice({ starter: 2, pro: 1 })).toBe("$138.98");
    expect(monthlyPrice({ starter: 0, pro: 11 })).toBe("$1,089");
  });
});
