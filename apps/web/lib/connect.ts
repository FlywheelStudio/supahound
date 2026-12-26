import { logSecurityEvent } from "@supahound/core/db/securityEvents";
import type { Credentials } from "@supahound/core/supabase/oauth";
import { sha256Hex, tenantFromState } from "@supahound/core/supabase/oauth";
import type { TenantId, UserId } from "@supahound/core/tenancy/scope";

// The Supabase OAuth callback, as a pure function so every branch is testable (decision 012).
// Order matters: the state is consumed (single-use, bound to user + tenant) BEFORE the code is
// exchanged, so a replayed callback URL can never store a second connection.

export interface CallbackDeps {
  // Returns the PKCE verifier if this user may consume this state in this tenant; null if the
  // state is unknown, used, expired or someone else's. Throws NotAMemberError for non-members.
  consume: (user: UserId, tenant: TenantId, stateHash: string) => Promise<string | null>;
  exchange: (code: string, verifier: string) => Promise<Credentials>;
  // Resolves true when the token went back into a disconnected connection (decision 037).
  store: (user: UserId, tenant: TenantId, credentials: Credentials) => Promise<boolean | void>;
  isNotAMember: (err: unknown) => boolean;
}

// Returns the path to redirect to. A new connection goes straight to the project picker.
export async function handleOAuthCallback(params: URLSearchParams, user: UserId | null, deps: CallbackDeps): Promise<string> {
  if (!user) return "/login";
  const state = params.get("state") ?? "";
  const tenant = tenantFromState(state);
  if (!tenant) {
    logSecurityEvent("oauth_state_rejected", { reason: "malformed" });
    return "/app?error=connect";
  }
  const code = params.get("code");
  if (!code) return `/w/${tenant}?error=consent`;

  try {
    const verifier = await deps.consume(user, tenant, sha256Hex(state));
    if (!verifier) {
      // Unknown, used, expired or someone else's (decision 044: Workers logs, no tenant row).
      logSecurityEvent("oauth_state_rejected", { reason: "unknown" });
      return `/w/${tenant}?error=connect`;
    }
    const credentials = await deps.exchange(code, verifier);
    const reattached = await deps.store(user, tenant, credentials);
    return reattached === true ? `/w/${tenant}?reconnected=1` : `/w/${tenant}/projects?connected=1`;
  } catch (err) {
    if (deps.isNotAMember(err)) return "/app";
    return `/w/${tenant}?error=connect`;
  }
}
