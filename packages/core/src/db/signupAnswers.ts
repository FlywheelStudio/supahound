import type { TenantTx } from "./tenant.js";

// The three sign-up questions (decision 053). The person who creates a workspace answers them once;
// createWorkspace (user.ts) saves them. They are for the operator's own reports in the database. They
// never go to the model, the logs, a URL, detection, severity or price.

export const SIGNUP_ROLES = ["founder", "engineering", "product_design", "marketing", "sales", "vibe_coder", "agency", "other"] as const;
export const BUSINESS_TYPES = ["software", "agency", "ecommerce", "other_business", "personal"] as const;
export const COMPANY_SIZES = ["1", "2_10", "11_50", "51_200", "201_plus"] as const;

export interface SignupAnswers {
  role: (typeof SIGNUP_ROLES)[number];
  businessType: (typeof BUSINESS_TYPES)[number];
  companySize: (typeof COMPANY_SIZES)[number];
}

// Answers of a workspace that watches no project are deleted this long after sign-up.
export const UNUSED_ANSWERS_MONTHS = 12;

const oneOf = <T extends string>(allowed: readonly T[], v: unknown): T | null => allowed.find((a) => a === v) ?? null;

// Untrusted form values → answers, or null when any is missing or not on the list.
export function parseSignupAnswers(v: { role: unknown; businessType: unknown; companySize: unknown }): SignupAnswers | null {
  const role = oneOf(SIGNUP_ROLES, v.role);
  const businessType = oneOf(BUSINESS_TYPES, v.businessType);
  const companySize = oneOf(COMPANY_SIZES, v.companySize);
  return role && businessType && companySize ? { role, businessType, companySize } : null;
}

// The data job. The age is checked here again, so a direct call cannot delete early.
export async function deleteUnusedSignupAnswers(tx: TenantTx, now: Date): Promise<number> {
  const rows = await tx.query(
    `DELETE FROM supahound.signup_answers a
     WHERE a.tenant_id = $1 AND a.answered_at <= $2::timestamptz - make_interval(months => ${UNUSED_ANSWERS_MONTHS})
       AND NOT EXISTS (SELECT 1 FROM supahound.projects p WHERE p.tenant_id = a.tenant_id)
     RETURNING a.tenant_id`,
    [tx.tenantId, now],
  );
  return rows.length;
}
