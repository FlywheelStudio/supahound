# Sign-up to the first watched project

Issues #213 and #214. Decisions [053](../decisions/053-signup-questions.md) and
[055](../decisions/055-trial-starts-at-first-project.md).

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

## Limits

- An organization approved twice before any of its projects is watched makes two connections. A
  project is still watched, and billed, once.
- Workspaces from before the questions have no answers.
