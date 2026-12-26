# 062: Functions and buckets can be marked normal, for 90 days, without switching detection off

Date: 2026-12-26 · Issue #230 · Builds on 045, 050 and 061

## Context

Decision 061 gave networks and tables one "This is normal for my app". Calls to an exposed function and
signed-out listings of a storage bucket had no such answer. Marks for networks and tables also stay
until removed, which is right for a server's network and less so for an open function: the app changes,
and nobody remembers the mark.

## Decision

1. **Two new kinds.** A function, or a bucket that the posture scan named. A bucket the scan did not name
   can't be marked: its name comes from the caller's request.
2. **A function mark says who may call it.** From an incident about signed-out calls it covers everyone.
   From one about signed-in calls it covers signed-in users only, and signed-out calls still alert.
3. **They stop emails, not detection.** Findings are still stored and the incident reads "Marked normal".
   Tables and networks keep silencing their detector, as before.
4. **A burst always alerts.** A mark never covers `rpc_burst` or `list_burst`, and a burst is never offered.
   The function limit is the project's own setting (decision 045).
5. **90 days.** The mark then stops counting and the alerts return. The database caps the length. Networks
   and tables keep no end date.
6. **"Still normal?"** Seven days before the end, one email per project goes to its Owners and Admins, who
   can keep a mark for 90 more days on the Marked normal page, signed in. Doing nothing lets it end. A
   project that is paused, not being checked or has alert emails off gets no reminder.
7. **Keeping a mark is as visible as making one.** Same roles, an audit row, an email to everyone on the
   project, and the mark then carries the name of the person who kept it.

## Alternatives considered

- **Give networks and tables an end date too.** Rejected: people set them expecting them to stay, and a
  server's network rarely stops being theirs.
- **Keep from the email without signing in.** Rejected for the reason in 061: it silences future alerts.
- **Renew by itself while the activity goes on.** Rejected: an attacker's activity would renew it.
- **Move the two older tables into the new one.** Rejected: a data migration for no change in behaviour.

## Consequences

- One additive migration, `20261226020000_normal_marks.sql`, applied before the code.
- A covered function or bucket still opens incidents, so the history shows them, and a new one may still
  get a written summary from the model.
- When a mark ends while its incident is open, that incident emails if it had not before.
