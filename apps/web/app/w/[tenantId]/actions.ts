"use server";

import { createOAuthState } from "@supahound/core/db/repo";
import { NotAMemberError } from "@supahound/core/db/user";
import { authorizeUrl, newState, pkcePair, sha256Hex, STATE_TTL_SECONDS } from "@supahound/core/supabase/oauth";
import { tenantId as parseTenantId } from "@supahound/core/tenancy/scope";
import { randomBytes } from "node:crypto";
import { env } from "cloudflare:workers";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { withPool } from "../../../lib/db";
import { paidTenant, toBillingIfUnpaid } from "../../../lib/billing";
import { oauthClient } from "../../../lib/oauth";
import { CONNECT_COOKIE, cookieOptions, isConnectNonce } from "../../../lib/security";
import { requireUser } from "../../../lib/supabase";

// Starts "Connect Supabase". Owners and admins only. The state is stored hashed and bound to
// this user and workspace, and to this browser through an httpOnly cookie; the callback consumes it once (decision 012).
export async function startConnect(formData: FormData): Promise<void> {
  const user = await requireUser();
  let tenant;
  try {
    tenant = parseTenantId(String(formData.get("tenantId") ?? ""));
  } catch {
    notFound();
  }
  const state = newState(tenant);
  const { verifier, challenge } = pkcePair();
  const store = await cookies();
  // Two tabs share the value, so either can finish.
  const held = store.get(CONNECT_COOKIE)?.value;
  const nonce = isConnectNonce(held) ? held : randomBytes(32).toString("base64url");
  const allowed = await withPool((pool) =>
    paidTenant(pool, user.id, tenant, async (tx, role) => {
      if (role === "member") return false;
      await createOAuthState(tx, {
        userId: user.id, stateHash: sha256Hex(state), browserHash: sha256Hex(nonce), codeVerifier: verifier,
        expiresAt: new Date(Date.now() + STATE_TTL_SECONDS * 1000),
      });
      return true;
    }),
  ).catch((err: unknown) => {
    toBillingIfUnpaid(err);
    if (err instanceof NotAMemberError) notFound();
    throw err;
  });
  if (!allowed) redirect(`/w/${tenant}?error=role`);
  store.set(CONNECT_COOKIE, nonce, { ...cookieOptions(env.APP_URL), maxAge: STATE_TTL_SECONDS });
  redirect(authorizeUrl(oauthClient(), state, challenge));
}
