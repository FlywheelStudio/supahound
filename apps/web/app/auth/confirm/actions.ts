"use server";

import { logSecurityEvent, recordSignIn } from "@supahound/core/db/securityEvents";
import { opsLog } from "@supahound/core/logging/opsLog";
import { verifiedUserId } from "@supahound/core/tenancy/scope";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { withPool } from "../../../lib/db";
import { isSignInType } from "../../../lib/email/magicLink";
import { NEXT_COOKIE, safeNext, SIGN_IN_COOKIE } from "../../../lib/security";
import { supabaseServer } from "../../../lib/supabase";

// "Continue" on the confirm page. The token hash is verified server-side and the session is stored
// in an httpOnly cookie; no token ever sits in the URL fragment. Where to go next comes only from the
// cookie the login form set, never from the link.
export async function confirmSignIn(formData: FormData): Promise<void> {
  const tokenHash = String(formData.get("token_hash") ?? "");
  const type = String(formData.get("type") ?? "");
  if (!tokenHash || !isSignInType(type)) redirect("/login?error=link");

  const supabase = await supabaseServer();
  const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
  if (error) {
    logSecurityEvent("sign_in_failed");
    redirect("/login?error=link");
  }
  await recordSignInFrom(supabase);
  const store = await cookies();
  const next = safeNext(store.get(NEXT_COOKIE)?.value);
  store.delete(NEXT_COOKIE);
  store.delete(SIGN_IN_COOKIE);
  redirect(next);
}

// Decision 044: a sign-in event in each workspace the user belongs to. The user comes from
// getClaims() (a verified JWT), never from the verifyOtp response. Best effort: a failure here is
// logged and never blocks the sign-in.
async function recordSignInFrom(supabase: Awaited<ReturnType<typeof supabaseServer>>): Promise<void> {
  try {
    const { data, error } = await supabase.auth.getClaims();
    const sub = data?.claims?.sub;
    if (error || typeof sub !== "string") return;
    const user = verifiedUserId(sub);
    await withPool((pool) => recordSignIn(pool, user));
  } catch {
    opsLog("sign_in_record_failed");
  }
}
