# 055: The trial starts at the first watched project

Date: 2026-12-25 · Issue #221 · Amends [028](028-card-validated-trial.md) point 2,
[032](032-subscription-per-project.md) ("Answered by Erik") and
[041](041-project-subscriptions-build.md) points 2 and 9

## Context

The card check started the 7-day trial. A customer who then waited for a Supabase organization Owner to
approve the connection spent trial days watching nothing. Erik decided on 2026-12-25 that the trial
starts at the first watched project. The card still comes first.

## Decision

1. **The first watched project starts the 7 days.** Projects added during the trial share its end; a
   project added after it is billed from that day. Both rules are unchanged.
2. **A limit: 30 days.** A trial nobody starts begins on its own 30 days after the card check, and so
   ends on day 37. Without a limit, a card check would leave an open offer for ever.
3. **One column, no migration.** `billing_accounts.trial_end` now holds the latest moment the trial can
   end. The card check sets it to 37 days ahead. `reconcileProjects` moves it to 7 days ahead when
   it first sees a watched project, before it calls Stripe. It only ever moves earlier, so no removal,
   re-add or retry restarts or extends a trial. More than 7 days left means "not started".
4. **A trial from before this change keeps its end date.**
5. **Closing a workspace whose trial has not started** takes effect at once: there is no started
   trial to run out.
6. **The billing terms change,** on our page and at Checkout, with a new `TERMS_VERSION`. The Terms on
   the marketing site must say the same before this deploys.

## Alternatives

- **A `trial_started_at` column:** clearer to read, but two values that can disagree, and a migration.
- **The trial lapses after 30 days without a project:** a late customer would be billed on their first day.
- **A free first scan before the card:** reverses decision 028's rule that nothing works without a card.
