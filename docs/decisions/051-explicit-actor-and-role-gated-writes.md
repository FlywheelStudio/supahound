# 051: Every transaction names its actor, and the database repeats the role rules

Date: 2026-12-24 · Issues #203 to #209 · Builds on 004 (tenant isolation), 036 (project roles), 037 (data controls), 042 (removal)

## Context

A security review found the tenant boundary sound: forced RLS covers every table. Inside a tenant,
some rules lived only in application code, and a transaction with no `app.user_id` counted as the
system by default. The same review listed limits the poller, invites, billing and sign-in should
state outright. This record holds the rules; the migrations' comments hold the detail.

## Decision

**Database**

1. **A transaction says who acts.** `withTenant` sets `app.actor = 'system'`; `withTenantForUser`
   sets `app.user_id`; `withInvite` sets `app.actor = 'invite'` with the token's hash and the person
   accepting. A transaction that names no actor reads and writes nothing. Four restrictive
   `actor_scope_*` policies on every table enforce it, and the isolation test fails for a new table
   without them.
2. **An invite is its own actor.** It reaches the one invite with its token, that project's row, and
   the membership and role of the person accepting.
3. **Role rules are in RLS for workspace tables too:** memberships (owners; the last owner stays),
   workspace name, billing, connections, projects and scan domains (owners and admins); findings,
   incidents, poll runs and usage (system only). `enterprise_at` has no grant for the app role, so
   only an operator sets it.
4. **A scan authorization outlives its domain row.** The foreign key is `ON DELETE RESTRICT`, and the
   app updates only the verification columns of `scan_domains`.
5. **OAuth state** is deleted when used, and expired rows are deleted when a flow starts. The flow ends
   in the browser that started it (`supahound_connect`, httpOnly, 10 minutes).

**Poller**

6. **Bounded work, and no silent gap.** Field sizes, parsed characters and model calls per poll have
   caps. A full rollup drops anon rows first. A window that crashes is tried again shorter; a minute
   that crashes 3 times, or holds more templates than a poll can read, is recorded as unable to
   assess, and the next poll goes on after it. A run lists every detector it could not check.

**People and billing**

7. **Invites have limits** (50 open per project, 50 new a day, 10 sends each), end when their sender
   loses the right to send them, and are not accepted while a workspace closes. The email's subject
   names no project, and links are taken out of the project name in its body.
8. **Tiers and trials follow the data they are about.** A day that was not counted is not a day without
   traffic. A project is counted until `active_until`. A failed charge counts until Stripe ends it.
   The one-trial rule looks at the workspace's owners. A finished card check counts once.

**Sign-in**

9. **Opening a sign-in link shows a page; "Continue" signs in.** The page says when this browser did
   not ask for the link. The next page comes only from our own cookie. Anonymous sessions are refused.
   Session cookies are httpOnly, `SameSite=Lax`, and Secure on https.

## Alternatives considered

- **A separate database role for the poller.** Stronger, but it needs a third Hyperdrive config and
  login in every install, and the web Worker also acts as the system for billing webhooks and data
  jobs. The setting gives the same fail-closed default. The role stays possible later.
- **Keep one-click sign-in links.** One step fewer, but mail scanners open links, and the invite page
  already separates opening from accepting.
- **Drop the oldest events when a poll is full.** Rejected: a gap must be recorded, never read as clean.

## Consequences

- **Deploy order.** `20261224000000_poll_coverage` and `20261224010000_role_gated_writes` first, then
  both Workers, then `20261224020000_actor_scope`. The code runs with or without the last one; the
  code before it does not.
- A "Connect Supabase" flow open during the deploy must be started again.
- A new `billing_accounts` column needs its own `GRANT` to `supahound_app`.
- Signing in takes one more click.
- A busy poll can leave more runs marked "unable to assess" than before, where it used to stop.
