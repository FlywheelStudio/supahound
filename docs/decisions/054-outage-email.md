# 054: Email when monitoring stops and when it recovers

Date: 2026-12-25 · Issue #225 · Builds on 030 (alert email), 037 (lost access), and the monitoring status (#212)

## Context

The dashboard says "Not monitoring" once no logs were checked for 15 minutes. Someone who does not
open it believes they are covered. The only email about monitoring was the one for access revoked
in Supabase (decision 037). The staff heartbeat (#133) tells the operator, not the customer.

## Decision

1. **When.** A project's people get one email after 30 minutes in which every poll failed, and one
   when its logs are fresh again. The dashboard keeps its 15 minutes: an email is louder than a page.
   The failures must cover the 30 minutes themselves, so one failed poll after a reconnect, or after
   days without polls, sends nothing.
2. **Once.** `projects.outage_since` marks an outage that was emailed. The recovery email goes out
   only when the first one did. A project that fails on and off sends at most one pair in 6 hours.
3. **What.** Since when, why, who has to act, and that this is about Supahound's monitoring, not the
   app. The recovery email names every span of logs that was never read: Supahound catches up on at
   most 24 hours.
4. **Who.** The people who get the project's incident alerts, one email each. "Off" silences these
   emails too: off means no email about the project. Other thresholds do not, because without checks
   there is no severity to compare.
5. **Not revoked access.** It has its own email, which says what to do. It closes an open outage.
6. **Not too much traffic.** When a minute holds more than a poll can read, its busiest requests are
   still checked (decision 051), so monitoring has not stopped. The project page shows the gap.
7. **A failed send** puts the state back, so the next poll tries again. Audit rows hold counts, the
   cause and the outcome, never an address. A failure in this step never fails the poll.

## Consequences

- The migration `20261227000000_outage_email.sql` adds two nullable columns. Apply it before the
  poller that uses it; the code before it ignores the columns.
- A long Supabase outage emails every customer it affects. That is true for each of them.
- If the poller itself stops, no email goes out. The staff heartbeat covers that case.
- No email for "No traffic seen" or "Partly monitoring": the first is often a quiet app, and both
  are on the dashboard.
