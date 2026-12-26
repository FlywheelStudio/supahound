import { describe, expect, it } from "vitest";
import { renderTestAlertEmail } from "../src/alerts/testEmail.js";

const url = "https://app.supahound.test/w/t/p/p/setup?test=1";

describe("renderTestAlertEmail", () => {
  it("says it is a test, and holds no link or markup from the project name", () => {
    const m = renderTestAlertEmail({ projectName: "<b>Shop</b>\r\nBcc: x https://evil.example/a", level: "low", confirmUrl: url });
    expect(m.subject).toMatch(/^\[Test\] /);
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.text).toContain("This is a test. Nothing happened");
    expect(m.html).not.toContain("<b>");
    expect(`${m.subject}${m.text}${m.html}`).not.toContain("evil.example");
    expect([...m.html.matchAll(/href="([^"]*)"/g)].map((x) => x[1])).toEqual([url]);
  });

  it("warns when alerts are off, and only then", () => {
    const text = (level: "low" | "off") => renderTestAlertEmail({ projectName: "Shop", level, confirmUrl: url }).text;
    expect(text("off")).toContain("Email alerts are off");
    expect(text("low")).not.toContain("Email alerts are off");
  });
});
