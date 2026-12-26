import { createServerClient } from "@supabase/ssr";
import { env } from "cloudflare:workers";
import { logSecurityEvent } from "@supahound/core/db/securityEvents";
import { NextResponse, type NextRequest } from "next/server";
import { cookieOptions, isSafeMethod, isSameOrigin, isStaticAsset, newNonce, PATH_HEADER, setSecurityHeaders, SIGNED_ROUTES } from "./lib/security";

// 1. Reject cross-origin state changes (CSRF), with a security event in Workers logs (decision
//    044). Signed server-to-server routes are exempt and verify their own signatures.
// 2. Refresh the Supabase session cookie.
// 3. Never let a shared cache store a page: one user's workspace must never be served to
//    another. The app has no public pages since the marketing site moved out (decision 025), so
//    every response is private.
// 4. Send the security headers (lib/security.ts) on every response, with a fresh CSP nonce that
//    vinext reads back from the response header and puts on its inline hydration scripts.

export async function middleware(request: NextRequest) {
  const path = request.nextUrl.pathname;
  const signed = (SIGNED_ROUTES as readonly string[]).includes(path);
  const nonce = newNonce();
  const secure = (res: NextResponse) => {
    // Only `vite dev` sets "development"; an unset NODE_ENV gets the strict policy.
    setSecurityHeaders(res.headers, nonce, process.env.NODE_ENV === "development");
    return res;
  };

  if (!isSafeMethod(request.method) && !signed && !isSameOrigin(request, env.APP_URL)) {
    // Decision 044: no tenant to file it under; Workers logs, with the method only.
    logSecurityEvent("csrf_rejected", { method: request.method.toLowerCase() });
    return secure(new NextResponse("Forbidden", { status: 403 }));
  }
  // Build files need no session. Every path, these too, goes through the method check above.
  if (signed || isStaticAsset(path)) return secure(NextResponse.next());

  // For requireUser: where to return after sign-in. The path only, never the query string.
  request.headers.set(PATH_HEADER, path);
  let response = NextResponse.next({ request });
  const supabase = createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    cookieOptions: cookieOptions(env.APP_URL),
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const { name, value } of list) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of list) response.cookies.set(name, value, options);
      },
    },
  });
  await supabase.auth.getClaims();

  response.headers.set("Cache-Control", "private, no-store");
  return secure(response);
}
