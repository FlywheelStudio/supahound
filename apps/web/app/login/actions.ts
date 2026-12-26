"use server";

import { env } from "cloudflare:workers";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cookieOptions, isEmail, NEXT_COOKIE, NEXT_COOKIE_MAX_AGE, safeNext, SIGN_IN_COOKIE } from "../../lib/security";
import { loginUrl } from "../../lib/signup";
import { supabaseServer } from "../../lib/supabase";

export async function sendMagicLink(formData: FormData): Promise<void> {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  // A page that sent the user here to sign in (an invite, an alert email) is where the link brings
  // them back. It and the sign-up wording survive an error or a second send.
  const next = safeNext(String(formData.get("next") ?? ""), "");
  const keep = { signup: formData.get("signup") === "1", next };
  if (!isEmail(email)) redirect(loginUrl({ ...keep, error: "email" }));

  const store = await cookies();
  if (next) {
    store.set(NEXT_COOKIE, next, { ...cookieOptions(env.APP_URL), maxAge: NEXT_COOKIE_MAX_AGE });
  } else {
    store.delete(NEXT_COOKIE);
  }
  store.set(SIGN_IN_COOKIE, email, { ...cookieOptions(env.APP_URL), maxAge: NEXT_COOKIE_MAX_AGE });

  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: new URL("/auth/confirm", env.APP_URL).toString() },
  });
  // Same response whether or not the address has an account, so the form cannot be used to
  // discover who uses Supahound. Supabase rate-limits sends per address and per project.
  redirect(loginUrl(error?.status === 429 ? { ...keep, error: "rate" } : { ...keep, sent: true }));
}
