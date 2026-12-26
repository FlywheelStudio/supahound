import { verifiedUserId, type UserId } from "@supahound/core/tenancy/scope";
import { createServerClient } from "@supabase/ssr";
import { env } from "cloudflare:workers";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cookieOptions } from "./security";

// Supabase Auth on the server (decision 009). The user ID comes only from getClaims(), which
// verifies the JWT signature; never from getSession() or request input.

export async function supabaseServer() {
  const store = await cookies();
  return createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    cookieOptions: cookieOptions(env.APP_URL),
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        try {
          for (const { name, value, options } of list) store.set(name, value, options);
        } catch {
          // Server Components cannot set cookies; the middleware refreshes the session.
        }
      },
    },
  });
}

export interface SessionUser {
  id: UserId;
  email: string | null;
}

export async function currentUser(): Promise<SessionUser | null> {
  const supabase = await supabaseServer();
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (error || !claims || typeof claims.sub !== "string") return null;
  // An account is an email address (invites, alerts, owner notices): anonymous sign-ins are none.
  if (claims.is_anonymous === true) return null;
  try {
    return { id: verifiedUserId(claims.sub), email: typeof claims.email === "string" ? claims.email : null };
  } catch {
    return null;
  }
}

// `next`: a path of ours to return to after signing in, for pages an email links to.
export async function requireUser(next?: string): Promise<SessionUser> {
  const user = await currentUser();
  if (!user) redirect(next ? `/login?next=${encodeURIComponent(next)}` : "/login");
  return user;
}
