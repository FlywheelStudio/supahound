# 052: "I fixed this" closes an incident, silences nothing, and says when the problem comes back

Date: 2026-12-26 · Issue #211 · Builds on 030 (alert email), 035 (history), 036 (roles), 050 (repeat suppression)

## Context

People who got an alert had no way to answer it. An incident closed only when its actor went quiet for
one poll, and the page then said "Resolved", which nobody had decided. Repeat suppression (decision
050) made it worse for someone who did act: if the fix failed, the same problem stayed silent for 7 days.

## Decision

1. **A mark is a claim, not a mute.** "I fixed this" closes one incident. It silences no detector,
   actor or table. Telling Supahound that something is normal is a separate answer, on its own page and
   behind sign-in.
2. **A mark is its own row.** `incident_fixes` holds who, when, how and at which severity. Only the
   poller writes `incidents`; the status a person sees is worked out from both: Open, Marked fixed, Went
   quiet (the old "Resolved"). Undo closes the mark and keeps the row. If the incident's severity later
   rises above the marked one, the mark no longer counts.
3. **Coming back is news.** Activity after the mark always opens a new incident. When it has the same
   cause, the new incident says "Came back", links to the old one, and emails once even inside the
   7-day repeat window. The project's email setting still decides whether incidents of that severity
   email at all. The same cause means the same detector, on the same table, function and role, or bucket.
   For signed-in users and the service-role key it also means the same actor; signed-out callers share
   too few actor names for that to say anything. A cross-tenant request that was refused or returned no
   rows is not a return. A mark is watched for 90 days.
4. **The email carries the button, without sign-in.** Someone reading an alert on a phone is often
   signed out. The link is a bearer credential, so it can do very little:
   - it closes one incident and nothing else, it signs nobody in, and it can be undone;
   - it changes nothing when opened. A page asks for Confirm, because mail scanners open links;
   - it works once and for 7 days, and only the hash of its token is stored;
   - it goes to the project's Owners, Admins and Editors, one link each. The role is checked again on
     Confirm;
   - the page shows the project's name and the alert's title only;
   - everyone on the project gets an email saying whose link was used, with a link to undo it. The
     record says "from the email link sent to …": a link can be forwarded, so it does not prove who
     pressed Confirm.
5. **Who may mark.** Owners, Admins and Editors, as for the email setting. A Viewer sees who can.
6. **A repeat must repeat the same thing.** Repeat suppression matched the actor and the signals, so an
   email about one table could hold back the first email about another. It now also requires that the
   earlier email covered every table, function and bucket of the new incident.

## Alternatives considered

- **A `fixed` value in `incidents.status`.** Rejected: a person and the poller would write the same row,
  and a poll under way could undo the mark or be undone by it.
- **Require sign-in for the email button.** Rejected: most alerts would stay unanswered. The worst a
  stolen link can do is hide one incident from the open list until someone reads the email about it, and
  the problem emails again if it goes on.
- **Act on the GET.** Rejected: link scanners in mail systems would close incidents.
- **Count any new incident from the same actor as a return.** Rejected: another table is another problem.

## Consequences

- An alert email now differs per person, because each link does.
- A fix that fails produces one more email, by design.
- The first poll after the migration behaves as before: no incident has a mark.
