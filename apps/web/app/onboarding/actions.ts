"use server";

import { parseSignupAnswers } from "@supahound/core/db/signupAnswers";
import { createWorkspace, listWorkspaces } from "@supahound/core/db/user";
import { env } from "cloudflare:workers";
import { redirect } from "next/navigation";
import { withPool } from "../../lib/db";
import { asksQuestions } from "../../lib/signupQuestions";
import { requireUser } from "../../lib/supabase";

export async function createWorkspaceAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const name = String(formData.get("name") ?? "").trim();
  if (name.length < 1 || name.length > 200) redirect("/onboarding?error=name");
  // Decision 053: with the questions on, no workspace without all three answers. Off, nothing is read.
  const asked = asksQuestions(env.SUPAHOUND_SIGNUP_QUESTIONS);
  const answers = asked
    ? parseSignupAnswers({ role: formData.get("role"), businessType: formData.get("businessType"), companySize: formData.get("companySize") })
    : null;
  if (asked && !answers) redirect("/onboarding?error=answers");
  const tenant = await withPool(async (pool) => {
    // One workspace from onboarding; more can be added from settings later.
    const existing = await listWorkspaces(pool, user.id);
    return existing[0]?.tenantId ?? createWorkspace(pool, user.id, name, user.email, answers);
  });
  redirect(`/w/${tenant}`);
}
