# 060: A new project's first-day medium and low alerts go out in one email

Date: 2026-12-26 · Issue #243 · Builds on 030 (alert email), 050 (repeat rule), 052 ("I fixed this")

## Context

Every severity emails by default. A newly connected app can open many medium and low incidents in its
first hours, before anyone has said what is normal. A burst of emails on day one teaches people to
ignore them.

## Decision

1. **For 24 hours after a project is added, medium and low incidents are held.** Critical and high ones
   email at once, and so does a held incident that rises to high.
2. **Then one summary.** The first poll after the 24 hours sends one email per person: how many
   incidents of each kind, and a link to the list. It includes incidents that have already gone quiet,
   and leaves out what someone answered or the project's email level excludes. Nothing held, no email.
3. **A problem that came back after "I fixed this" is never held.**
4. **The dashboard is not delayed.** It lists every incident live.
5. **The summary counts as the email** for the 7-day repeat rule, incident by incident.
6. **If no summary goes out**, the project stays quiet for medium and low and the next poll tries again.
7. **New projects only.** Projects already watched, and one kept after a scheduled removal, are unchanged.

## Alternatives considered

- **Start with "High and above" and let people lower it.** Rejected: most would never see the rest.
- **A daily digest for good.** Rejected: a medium incident on a settled app deserves its own email.
- **Work it out from the project's creation date.** Rejected: existing projects would change behaviour,
  and a failed summary would have nowhere to be remembered.

## Consequences

- One nullable column, `projects.quiet_until`, set when a project is picked and cleared by the summary.
- A paused project's summary waits until polling resumes.
