import { parseSignupAnswers } from "@supahound/core/db/signupAnswers";
import { describe, expect, it } from "vitest";
import { asksQuestions, QUESTIONS, suggestedWorkspaceName } from "../lib/signupQuestions";

// The sign-up questions (decision 053): the setting, the copy, and the suggested workspace name.

describe("asksQuestions", () => {
  it("asks only when the setting is exactly on", () => {
    expect(asksQuestions("on")).toBe(true);
    for (const v of [undefined, "", "off", "true", "ON"]) expect(asksQuestions(v), String(v)).toBe(false);
  });
});

describe("QUESTIONS", () => {
  it("offers only values the server accepts", () => {
    const [role, business, size] = QUESTIONS.map((q) => q.options.map((o) => o.value));
    expect(QUESTIONS.map((q) => q.name)).toEqual(["role", "businessType", "companySize"]);
    for (const r of role!) expect(parseSignupAnswers({ role: r, businessType: business![0], companySize: size![0] }), r).not.toBeNull();
    for (const b of business!) expect(parseSignupAnswers({ role: role![0], businessType: b, companySize: size![0] }), b).not.toBeNull();
    for (const s of size!) expect(parseSignupAnswers({ role: role![0], businessType: business![0], companySize: s }), s).not.toBeNull();
  });
});

describe("suggestedWorkspaceName", () => {
  it.each([
    ["anna@acme-studio.com", "Acme Studio"],
    ["anna@mail.acme.io", "Acme"],
    ["anna@acme.co.uk", "Acme"],
    ["Anna@ACME.com", "Acme"],
    ["anna@gmail.com", ""],
    ["anna@xn--80ak6aa92e.com", ""],
    ["anna@localhost", ""],
    ["anna", ""],
    [null, ""],
  ])("%s → %s", (email, name) => expect(suggestedWorkspaceName(email)).toBe(name));
});
