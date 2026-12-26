import { storeConnection } from "@supahound/core/db/connections";
import { consumeOAuthState } from "@supahound/core/db/repo";
import { recordSecurityEvent } from "@supahound/core/db/securityEvents";
import { NotAMemberError } from "@supahound/core/db/user";
import { listSupabaseProjects } from "@supahound/core/supabase/management";
import { exchangeCode, sha256Hex } from "@supahound/core/supabase/oauth";
import { env } from "cloudflare:workers";
import { NextResponse, type NextRequest } from "next/server";
import { handleOAuthCallback } from "../../../../lib/connect";
import { withPool } from "../../../../lib/db";
import { paidTenant } from "../../../../lib/billing";
import { oauthClient, vault } from "../../../../lib/oauth";
import { CONNECT_COOKIE, isConnectNonce } from "../../../../lib/security";
import { currentUser } from "../../../../lib/supabase";

// Supabase redirects here after consent. Logic and its tests: lib/connect.ts.
export async function GET(request: NextRequest) {
  const user = await currentUser();
  // The browser that started the flow holds its value (lib/security.ts).
  const nonce = request.cookies.get(CONNECT_COOKIE)?.value;
  const path = await withPool((pool) =>
    handleOAuthCallback(request.nextUrl.searchParams, user?.id ?? null, {
      consume: (u, t, hash) =>
        paidTenant(pool, u, t, async (tx) => (isConnectNonce(nonce) ? consumeOAuthState(tx, u, hash, sha256Hex(nonce), new Date()) : null)),
      exchange: (code, verifier) => exchangeCode(oauthClient(), code, verifier),
      // Decision 037: the new grant's project list, read before the transaction, lets a reconnect of
      // the same organization take back a disconnected connection and keep its history. If the
      // list fails, a new connection is stored and nothing is taken back.
      store: async (u, t, credentials) => {
        const refs = await listSupabaseProjects(credentials.accessToken, { baseUrl: env.SUPABASE_API_URL })
          .then((ps) => ps.map((p) => p.ref), () => null);
        const out = await paidTenant(pool, u, t, async (tx) => {
          const stored = await storeConnection(tx, vault(), JSON.stringify(credentials), refs, new Date());
          await recordSecurityEvent(tx, { action: "connection_added", actor: u, target: stored.connection, detail: { reattached: stored.reattached } });
          return stored;
        });
        return out.reattached;
      },
      isNotAMember: (err) => err instanceof NotAMemberError,
    }),
  );
  const res = NextResponse.redirect(new URL(path, request.nextUrl.origin));
  res.cookies.delete(CONNECT_COOKIE);
  return res;
}
