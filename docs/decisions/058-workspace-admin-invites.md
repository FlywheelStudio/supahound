# 058: An owner invites workspace admins, before the card

Date: 2026-12-25 · Issue #239 · Amends [036](036-project-roles-and-invites.md); uses the invite actor of
[051](051-explicit-actor-and-role-gated-writes.md)

## Context

An invite was always to one project, so nobody could be invited before the first project was watched. The
person who signs up may not hold the card, or may not be an Owner of the Supabase organization. They got stuck.

## Decision

1. **A second kind of invite,** to the workspace, always as Admin. It works with no card, no connection and no
   project. `workspace_invites` holds it. Nobody becomes a workspace Owner by invite.
2. **Only an owner invites, resends, cancels and removes an admin.** Admins see the list; members do not. RLS
   refuses the same writes. An owner is never removed here.
3. **Same token rules as decision 036:** only the hash is stored, 7 days, one use, bound to the verified
   address, accepted by a button press and never by opening the link. The inviter must still be an owner.
   A member who accepts becomes an admin; an owner stays an owner.
4. **Tight limits, because any new account can send these:** 5 open invites and 5 new ones a day per workspace,
   60 seconds between sends and 10 sends per invite.
5. **The email holds no text the sender typed.** It names their verified address, not the workspace.
6. **The token's reach** (decision 051): its own invite, the workspace's name, the inviter's row, and the
   holder's own membership while the invite is open.
7. Closing a workspace cancels its open invites. The purge deletes them all, because they hold addresses.

## Alternatives

- **A role on `project_invites` with no project:** every policy and query there assumes a project.
- **A link anyone can use:** a forwarded link would give an admin role to a stranger.
- **Let admins invite admins:** more convenient, but then one wrong invite can add more.

## Consequences

- An admin can add the card, so the subscription can be on someone else's card than the owner's.
- Running `20261224020000_actor_scope.sql` again takes the new rules away. Run
  `20261228030000_workspace_invites.sql` after it.
