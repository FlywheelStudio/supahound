# 061: "This is normal for my app" marks one named cause, behind sign-in, and is never quiet about it

Date: 2026-12-26 · Issue #223 · Builds on 045 (public tables), 050 (expected networks), 052 ("I fixed this")

Amended by 062: functions and buckets can be marked too, for 90 days.

## Context

Some alerts are right and still unwanted: a server on an unusual network, a price list anyone may read.
Supahound could already be told both, but on two pages, in two sets of words, and not from the alert.
The incident also stayed open after the mark, so it still looked unanswered.

## Decision

1. **A mark names one cause.** One network for the service-role key, or one table for signed-out reads.
   There is no mark for a detector, an incident, a severity or a whole project: each would hide the next
   attack along with the noise.
2. **Sign-in is required.** Unlike "I fixed this", a mark silences future alerts, so the email link is a
   plain link to a page, not a credential. After sign-in the person lands on that page.
3. **Say what goes quiet before Confirm.** The page lists each cause with what goes quiet and what still
   alerts. Opening it changes nothing.
4. **Owners and Admins only**, as in decisions 045 and 050. Row-level security enforces it. Others see who
   can. Only Owners and Admins get the link in their alert email.
5. **Some incidents never offer it.** The service-role key in a browser or mobile app is a leaked key, and
   a critical incident must be looked at. A network the log did not name can't be marked either: unrelated
   callers share that gap. A table in a critical incident can still be marked on the Posture page, as
   before, away from the alert.
6. **An incident is normal when marks cover every finding in it.** This is worked out when read, like
   "Marked fixed" (decision 052), and nothing is stored on the incident. A normal incident leaves the open
   lists, the counts and the pending emails. One finding outside the marks keeps it open. Removing the mark
   brings it back. "I fixed this" is shown first when both apply.
7. **A silence is visible.** Everyone on the project gets an email naming who marked what. One page,
   Settings → Marked normal, lists every mark with who, when and Remove. The project dashboard and each
   alert email say how many marks there are. Every mark and removal is audited.

## Alternatives considered

- **One tap from the email, as for "I fixed this".** Rejected: a forwarded or stolen email could then
  silence an attack in progress.
- **Snooze or mute an incident, detector or project.** Rejected: it hides causes nobody looked at.
- **One new table for every kind of mark.** Rejected for now: the two tables hold everything needed, and
  the detectors already read them.
- **Close the incident by writing its status.** Rejected for the reason in 052: only the poller writes it.

## Consequences

- No migration. Marks made before this change count at once: open incidents they fully cover read as
  "Marked normal".
- Network and table marks have no end date. #223 left functions and buckets out; decision 062 adds them.
- The Posture and Notifications pages no longer list marks; they link to the one list.
