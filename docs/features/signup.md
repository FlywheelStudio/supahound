# Sign-up to the first watched project

Issues #213 and #214. Decisions [053](../decisions/053-signup-questions.md),
[055](../decisions/055-trial-starts-at-first-project.md), [056](../decisions/056-setup-check-and-test-alert.md),
[057](../decisions/057-follow-up-emails.md) and [058](../decisions/058-workspace-admin-invites.md).

## What it does

1. **Sign-in page.** After a send, it shows the address, "Send it again" and "Use another address". The
   sign-up wording and the page to return to survive an error or a second send.
2. **Create your workspace.** Three questions when `SUPAHOUND_SIGNUP_QUESTIONS` is `on`, and a
   workspace name filled in from a work address.
3. **Card.** The trial starts with the first watched project (decision 055). The page shows what is due today, after the trial, and how to cancel, then the full terms.
   It says who is signed in and offers Sign out. Leaving Checkout is a neutral notice, not an error.
4. **Connect Supabase.** The page says that an Owner or Administrator of the Supabase organization must
   approve. After approval the user lands on the project picker.
5. **Choose projects.** The picker states the price and the trial end. "Connect another organization" is
   there and in Workspace settings.
6. **"Finish setup" ends with the first watched project.** Email alerts are on from then (decision 030).
7. **Setup check.** Adding projects opens this page for the first one, with links to the others. It shows the
   monitoring status, the first security scan and a test alert (decision 056).

8. **Follow-up emails** (decision 057), each at most once per workspace: the first scan is ready; setup is
   unfinished after 24 hours, with a link to the right step; the trial ends in 2 days, with the price.
9. **Hand-off** (decision 058). When someone else has the card or owns the Supabase organization, the owner
   invites them as a workspace admin. The card step and the connect step link to Workspace settings → Owners
   and admins, which works before the card. The invited person lands on the step that is next.

## How it works

- **Questions:** copy and order in `apps/web/lib/signupQuestions.ts`; stored values and their checks in
  `packages/core/src/db/signupAnswers.ts`. `createWorkspace` saves them.
- **Address on the sign-in page:** the httpOnly cookie `supahound_sign_in` holds it for one hour. It is never
  in a URL.
- **Return path:** the middleware sets `x-supahound-path` on every request, over any value the browser
  sends. `requireUser` turns it into `/login?next=…` (`loginPath`). The path only, never the query, and
  never `/api` or `/auth`.
- **Connections:** `storeConnection` names them "Supabase", "Supabase 2" and so on, because the OAuth scopes
  do not include the organization's name (decision 023). When the approved organization already has a
  watched project here, its live connection gets the new token and no second connection is made.

- **Setup check:** `/w/<tenant>/p/<project>/setup`, logic in `apps/web/lib/setupCheck.ts`. `AutoRefresh` reloads
  the data every 5 seconds, for 15 minutes at most.
- **Test alert:** the page writes `supahound.alert_tests` (`packages/core/src/db/alertTests.ts`); the next poll that
  finishes sends it (`packages/core/src/poller/alertTests.ts`).

- **Follow-up emails:** text in `packages/core/src/onboarding/emails.ts`, rules in `onboarding/flow.ts`, the
  once-only record in `packages/core/src/db/onboardingEmails.ts`. The poll that finishes the first scan sends
  that one. The poller's cron checks the other two every hour at :10, with billing on.

- **Hand-off:** `packages/core/src/db/workspaceInvites.ts`, the actions in `settings/adminActions.ts`, the list in
  `components/Admins.tsx`. `/invite` takes both kinds of token.

## Limits

- Someone who opens the test link while signed out comes back to the page without the test's ID, and
  has to open the link once more.
- An organization approved twice before any of its projects is watched makes two connections. A
  project is still watched, and billed, once.
- Workspaces from before the questions have no answers.
