# 057: Three follow-up emails, each at most once

Date: 2026-12-25 · Issue #232 · Follows [053](053-signup-questions.md), [055](055-trial-starts-at-first-project.md) and
[056](056-setup-check-and-test-alert.md)

## Context

Supahound sent no email about an unfinished setup, a first result or the end of the trial. Someone who
stopped halfway heard nothing, and a trial could turn into a charge without a word from us.

## Decision

1. **Three emails, about this account only.**

| Email | When | To |
| --- | --- | --- |
| First scan ready | The first finished security scan of the workspace | The project's people |
| Setup unfinished | 24 to 72 hours after the workspace was made, while no project was ever watched | Owners |
| Trial ending | 2 days before the end, when something will be charged | Owners and admins |

2. **Never twice.** A row in `onboarding_emails` is claimed and committed before the email goes out. A crash
   in between loses the email instead of repeating it. When nobody got it, it is tried again, 3 times in all.
3. **Counts and our own words only.** No table, policy or person's name, and no sign-up answer.
4. **The poller sends them,** from the alert sender. The scan email goes with the poll. The cron queues the
   other two every hour, for workspaces the scheduler role finds by date. For that, it may now read a
   workspace's ID, creation date and trial end, and no name.
5. **Not sent** to a closed workspace. The trial email also skips staff workspaces, a canceled subscription and a
   workspace with nothing to charge. Self-hosted copies without billing send only the scan email.
   Workspaces scanned before this change get no scan email.

## Alternatives

- **Stripe's own trial reminder:** it cannot say what was checked, and it depends on a dashboard setting. If
  that setting is on, turn it off when this deploys, or customers get two.
- **A series of reminders:** more chances to annoy; one is enough to help a person who got stuck.
