import { BUSINESS_TYPES, COMPANY_SIZES, SIGNUP_ROLES, type SignupAnswers } from "@supahound/core/db/signupAnswers";
import { SECOND_LEVEL, WEBMAIL } from "./emailDomains";

// The three questions on the "Create your workspace" screen (decision 053): their copy, their order
// and the setting that turns them on. The stored values and their checks live in core.

// SUPAHOUND_SIGNUP_QUESTIONS: only "on" asks. A self-hosted install leaves it off.
export const asksQuestions = (setting: string | undefined): boolean => setting === "on";

export interface Question {
  name: "role" | "businessType" | "companySize";
  title: string;
  options: { value: string; label: string }[];
}

const ROLE_LABELS: Record<SignupAnswers["role"], string> = {
  founder: "Founder or CEO",
  engineering: "Technology or engineering",
  product_design: "Product or design",
  marketing: "Marketing",
  sales: "Sales",
  vibe_coder: "Vibe coder",
  agency: "Agency or consultant",
  other: "Something else",
};
const BUSINESS_LABELS: Record<SignupAnswers["businessType"], string> = {
  software: "Software or SaaS",
  agency: "Agency or freelancer",
  ecommerce: "Online store or marketplace",
  other_business: "Another business",
  personal: "Personal or side project",
};
const SIZE_LABELS: Record<SignupAnswers["companySize"], string> = {
  "1": "Just me",
  "2_10": "2–10",
  "11_50": "11–50",
  "51_200": "51–200",
  "201_plus": "201 or more",
};

export const QUESTIONS: Question[] = [
  { name: "role", title: "What is your role?", options: SIGNUP_ROLES.map((value) => ({ value, label: ROLE_LABELS[value] })) },
  { name: "businessType", title: "What kind of business is this for?", options: BUSINESS_TYPES.map((value) => ({ value, label: BUSINESS_LABELS[value] })) },
  { name: "companySize", title: "How many people work at your company?", options: COMPANY_SIZES.map((value) => ({ value, label: SIZE_LABELS[value] })) },
];

// A first guess at the workspace name from a work address: anna@acme-studio.com → "Acme Studio".
// Empty for webmail and for anything it cannot read; the user can always change it.
export function suggestedWorkspaceName(email: string | null): string {
  const domain = email?.split("@")[1]?.toLowerCase() ?? "";
  const parts = domain.split(".").filter(Boolean);
  if (parts.length < 2 || WEBMAIL.has(domain)) return "";
  const name = parts.length > 2 && SECOND_LEVEL.has(parts.at(-2)!) ? parts.at(-3)! : parts.at(-2)!;
  if (!/^[a-z0-9-]+$/.test(name) || name.startsWith("xn--")) return "";
  return name.split("-").filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
}
