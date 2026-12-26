# Testing

Updated 2026-11-12. CI runs every tier below on each pull request
([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)). A PR merges only when CI is green.

## Tiers

| Tier | What it proves | Where | Command | Count |
| --- | --- | --- | --- | --- |
| Unit | Pure logic: detectors, parser, ownership, engine, explainer, vault, OAuth, notices, web helpers | `packages/core/test/*.test.ts`, `apps/web/test/` | `pnpm -r test` | 1,258 core (unit + Postgres + detection UAT), 240 web |
| Postgres | RLS, isolation, repositories, retention, purge and disconnect, the poller end to end | `packages/core/test/db/` | `pnpm -r test` | 289, within the core count |
| workerd | Core runs inside the Workers runtime (vault, detectors, AI SDK with ZDR); queue routing | `apps/poller/test/` | `pnpm -r test` | 15 |
| Log guard | No personal data in logs (decision 047): only `opsLog` calls `console`, field checks, the log inventory lists every event (`packages/core/test/opsLog.test.ts`); the tail Worker writes no headers, query values, IPs, emails or tokens to R2 | `packages/core/test/opsLog.test.ts`, `apps/log-sink/test/` | `pnpm -r test` | 15 core, 18 log-sink |
| UAT, detection | PRD outcomes over the full poll pipeline | `packages/core/test/uat/` | `pnpm -r test` | 9, within the core count |
| E2E, signed out | The built web Worker: redirects, CSRF, cache and security headers (CSP nonce, hydration with no violation), hook signature | `apps/web/e2e/specs/public.spec.ts` | `pnpm e2e` | 12 |
| UAT, web journey | Sign-in → workspace → connect → incident → history → invites → posture → data controls → security scan → project billing → removal with a grace period → security log, in a real browser | `apps/web/e2e/specs/*.uat.spec.ts` | `pnpm e2e` | 62 |

Totals on `feature/project-removal-grace` (2026-11-12): core 820, web 182, poller 15, E2E 72.

`pnpm -r test` and `pnpm e2e` stay separate. E2E needs a build and a browser.

### Postgres

The database suites start a throwaway Postgres 17 cluster and apply every migration in
`supabase/migrations/` in order. They log in as roles that are not superusers and own nothing, so
forced RLS applies as in production. `initdb` comes from `SUPAHOUND_PG_BIN`, then
`/opt/homebrew/opt/postgresql@17/bin`, then `/usr/lib/postgresql/17/bin`.

`SUPAHOUND_SKIP_DB_TESTS=1` skips them on a machine with no Postgres. CI never sets it, and the CI job
fails if any suite reports skipped tests.

### E2E stack

`pnpm e2e` runs `vite build`, then Playwright. The global setup (`apps/web/e2e/support/globalSetup.ts`) starts:

1. **Postgres 17 on TCP.** The Worker reaches it through the local Hyperdrive bindings
   (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_APP`, and `_HYPERDRIVE_SCHEDULER` for
   the cron's heartbeat, which E2E does not fire; issue #159).
2. **A fake Supabase Auth** (`support/fakeAuth.ts`). It issues ES256 tokens, and `getClaims()` verifies
   them against its JWKS endpoint, as with Supabase's asymmetric keys. On `/otp` it calls our Send
   Email Hook with a real Standard Webhooks signature and records the HTTP status.
3. **A fake Supabase Management API** (`support/fakeManagement.ts`). It serves `GET /v1/projects`
   per bearer token; an unknown token gets 401. For the posture scan (#11) it also serves the
   read-only SQL endpoint and `GET .../advisors/security` per project ref, set through `/__test/posture`;
   the E2E poll reaches them through core's real clients. The Worker reaches it through `SUPABASE_API_URL`,
   because `page.route` cannot see server-side calls.
4. **The built Worker** under `wrangler dev`, with test-only secrets in a temp env file.

Nothing calls a real Supabase, Stripe or model API. UAT-W5 stops the browser at
`api.supabase.com` with a route stub. UAT-W8 runs core's real `pollProject` against synthetic
rollup rows, with the template explainer in place of the model.

Before a test clicks a link right after `page.goto` or `page.reload`, call `settled(page)`
(`e2e/support/session.ts`). Those calls return at the load event, but vinext's `<Link>` imports its
navigation module on the first click, and a click in that window was lost once (UAT-W14, #70).

First run on a new machine: `pnpm --filter @supahound/web exec playwright install chromium-headless-shell`.
Set `E2E_DEBUG=1` to print the wrangler output.

### Secret scan

The CI job `secrets` runs gitleaks 8.30.1 (pinned by SHA-256) over the full history with
`.gitleaks.toml`: the default rules plus Postgres URLs with a password, Supabase secret keys, personal
access and OAuth tokens, OAuth client secrets, Stripe webhook secrets, Vercel AI Gateway keys,
legacy `service_role` JWT keys and `SUPAHOUND_MASTER_KEYS` values. Run it locally with
`gitleaks git --config .gitleaks.toml --redact .` (`brew install gitleaks`).

Prove a new rule can fail: commit a planted secret in a scratch clone and see the rule fire. On
2026-11-10 every custom rule fired on its planted secret, a placeholder URL
(`postgres://postgres:postgres@…`) did not, and the real history had no findings (decision 025).

`supabase-service-role-jwt` matches the base64url text of `"service_role"` inside a JWT payload, at
each of the three byte alignments. On 2026-11-22, with `gitleaks dir` over nine planted HS256 keys
(three alignments each for `service_role`, `anon` and `authenticated`): it fired on the three
`service_role` keys only (the default `jwt` rule fired on all nine); with one alignment removed it
missed one key; the real history had no findings.

`supabase-personal-access-token` also matches scoped `sbp_fc` tokens (#161), with the same pattern
as the scanner (`packages/core/src/scan/secrets.ts`). On 2026-11-22, with `gitleaks dir` over
random planted tokens generated in a scratch directory (never committed): it fired on a scoped,
a classic and an OAuth token, and not on a too-short `sbp_fc` body; with the previous rule a scoped
token in a string literal had no finding at all (in a `TOKEN=` line only the default
`generic-api-key` rule caught it); the real history had no findings.

### Workflow lint and dependency scan

- `workflows` (zizmor 1.32.0, pinned by SHA-256) audits `.github/workflows` and fails on any
  high-severity finding. Run it locally with `zizmor --min-severity high .github/workflows`
  (`pipx install zizmor`). On 2026-11-22 it passed; removing the `ignore` comments in `cla.yml`
  failed it with two `dangerous-triggers` errors. It passed again after `cla.yml` moved from the
  archived CLA Assistant Lite to `actions/github-script` (#161), with the same two errors when the
  ignores are removed.
- `osv` (osv-scanner 2.7.1, pinned by SHA-256) scans `pnpm-lock.yaml` and fails on any known
  vulnerability that `osv-scanner.toml` does not list with a reason and an expiry. Run it locally
  with `osv-scanner scan source --lockfile pnpm-lock.yaml`. On 2026-11-22 it found two (fflate via
  satori, minimatch via ESLint); #161 fixed both (ESLint 10.15 and typescript-eslint 8.73 take
  minimatch 11, and a pnpm override in `package.json` moves fflate to 0.7.5), so the config has no
  entries and the scan finds nothing; the previous lockfile still fails it with both.
- `cla.yml`'s script has no test in the repo (it runs only on GitHub). On 2026-11-22 (#161) it ran
  against a mocked `github` client: unsigned author fails and gets one comment (updated, never
  duplicated); allowlisted and signed authors (by user ID) pass with no comment; a sign comment
  from a non-author records nothing; an author's sign comment writes the old Lite record shape,
  flips the comment and re-runs the failed PR run; a write conflict retries and keeps the other
  signature; an unlinked commit email fails. Dropping the allowlist, the signature lookup or the
  re-run each failed it. On 2026-12-25 it ran the same way again: a maintainer's PR with commits by
  the `claude` account passes; a PR opened by an unsigned outsider fails whoever its commits name,
  and passes after they sign. Dropping the opener check or the `claude` entry each failed it.
- `scorecard.yml` (OpenSSF Scorecard) is a grade, not a gate: it files code scanning alerts.

### Self-hosting checks

- `packages/core/test/db/loginUsers.test.ts` (7, Postgres) runs `supabase/setup/login-users.sql`
  with the real `psql`: short passwords refused, no superuser or BYPASSRLS, one role each, RLS
  still applies, the scheduler keeps only its column grants, it works twice as a non-superuser
  with CREATEROLE (as Supabase's `postgres` is), an existing BYPASSRLS user is refused, a second
  run is safe.
- `packages/core/test/vault.test.ts`, `newMasterKeys` (4): the vault accepts a new key, rotation
  keeps old tokens readable.
- `packages/core/test/explainer.test.ts`, `explainerFor` (4): no key (or a blank one) means
  template text and no HTTP request.
- Mutations on record (2026-11-10): BYPASSRLS granted → 1 fails; the wrong role granted → 2 fail;
  rotation drops the old keys → 1 fails; a blank key treated as a key → 2 fail; `ALTER ROLE` names
  NOBYPASSRLS → the non-superuser run fails; the BYPASSRLS check removed → 1 fails.

## Rules

- Every feature ships with tests. Each acceptance criterion in its issue maps to a test or to a
  manual UAT row below.
- **Prove a new check can fail.** Break the code it guards, see the test fail, then restore the
  code. Record the mutation in the PR or the WIP doc. A check that passes on the first run proves
  nothing until it has failed once.
- Synthetic data only. Never commit real log rows, user IDs, IPs or emails.
- Mock external services in unit tests. Use test-mode keys only, never live mode.

## UAT catalogue

Scenario IDs are stable. Add new ones at the end. Use the "UAT scenario" issue template.

### Detection (automated, `packages/core/test/uat/detection.uat.test.ts`)

| ID | Scenario |
| --- | --- |
| UAT-D1 | A user who reads another user's rows raises one critical incident and one page |
| UAT-D2 | The service key used from a browser on a home network raises a critical incident |
| UAT-D3 | Normal app and server traffic raises nothing, and the project reads as assessed |
| UAT-D4 | The same attack minutes later updates the open incident and does not page again |
| UAT-D5 | A Supabase logs outage reads as "unable to assess", never as an all-clear |
| UAT-D6 | An agency and its client watching one Supabase project each see only their own incidents |
| UAT-D7 | A scrape is caught with ownership read from the project's own RLS policies; public profiles stay quiet |
| UAT-D8 | A project whose RLS policies cannot be read shows detector 2 as "unable to assess", and detector 4 still alerts |
| UAT-D9 | A project whose policies scope no table to an owner reads "no owner-scoped tables", not clean |
| UAT-D10 | A lone probe in a window too busy to read whole still raises its incident (#129) |
| UAT-D11 | A minute with more traffic than one poll can read is "unable to assess", never an all-clear (#129) |
| UAT-D12 | REST traffic whose logs carry no user or key role reads both detectors as "unable to assess", not clean (#130) |
| UAT-D13 | Anon-key reads of a table the posture scan shows open raise a paging incident from the next poll (#132) |
| UAT-D14 | A burst of anon calls to a SECURITY DEFINER function anon may execute raises a paging incident from the next poll (#131) |
| UAT-D15 | A table marked intentionally public is not watched and raises nothing; unmarking restores the alert (#160) |
| UAT-D16 | The project's RPC burst threshold decides when anon calls to an exposed function page (#160) |
| UAT-D17 | GraphQL posture findings stay hidden until a poll counts GraphQL calls from that role, then show and count (#157) |
| UAT-D18 | Anon listing of a bucket posture shows anyone may list pages in a burst; other buckets stay low and unnamed (#157) |
| UAT-D19 | Signed-in calls to a SECURITY DEFINER function authenticated may execute are recorded low and never page (#157) |
| UAT-D20 | An `sb_secret_` key used from a browser on a home network raises a critical incident, though its requests carry no role field (#154) |
| UAT-D21 | `sb_publishable_` key reads of a table the posture scan shows open raise a paging incident (#154) |

### Web journey (automated, `apps/web/e2e/specs/journey.uat.spec.ts`)

| ID | Scenario |
| --- | --- |
| UAT-W1 | A new user signs in with a magic link and lands on onboarding; the signed hook returns 200 |
| UAT-W2 | A sign-in link works once; opening it signs nobody in until Continue, and the session cookies are httpOnly and Lax |
| UAT-W3 | A signed-in user who opens /login goes straight to the app |
| UAT-W4 | A new user creates a workspace and sees the setup checklist; a second visit creates no second workspace |
| UAT-W5 | Connect Supabase goes to Supabase consent with PKCE S256 and a hashed, bound, short-lived state; the callback needs the browser that started it |
| UAT-W6 | A callback with a forged state connects nothing |
| UAT-W7 | Another user gets the same 404 for my workspace as for a missing one |
| UAT-W8 | The owner sees a critical incident after the poller catches a scrape; no raw IDs or user agents on the page |
| UAT-W9 | Signing out ends the session |
| UAT-W10 | The magic-link form gives the same answer for a known and an unknown address |
| UAT-W11 | The owner picks a project; it shows "waiting for first poll"; inactive projects cannot be picked |
| UAT-W12 | A forged pick adds only running projects Supabase lists, with Supabase's name, each once |
| UAT-W13 | A viewer sees watched projects, gets no picker or Remove, triggers no Supabase call; a replayed owner form is refused |
| UAT-W14 | Remove needs the exact name and shows the dates first; it schedules the deletion (decision 042); the data job deletes the project and its incidents at `delete_after`, not before, and keeps its audit rows |
| UAT-W15 | A revoked Supabase grant shows "Reconnect Supabase", not a 500 |
| UAT-W16 | The overview says when cross-tenant reads cannot be assessed or have nothing to cover (`ownership.uat.spec.ts`) |
| UAT-W17 | The owner's address is on file; every incident emails by default; the owner raises the threshold (`alerts.uat.spec.ts`) |
| UAT-W18 | A viewer sees the threshold but cannot change it, even by replaying the owner's form; visiting records the member's address |
| UAT-W19 | The owner opens a project from the overview and switches projects from the dropdown (`nav.uat.spec.ts`) |
| UAT-W20 | Project settings: General with Remove, Notifications with SMS Coming soon, Plan, People (live since #24); Soon badge on Security scan |
| UAT-W21 | A project ID from another workspace, a made-up ID and a malformed ID are each a 404 |
| UAT-W22 | A viewer opens every project page but gets no Add project, no Remove and no alert form |
| UAT-W23 | The incident list shows 30 days of incidents of every status, newest first, in keyset pages; a 31-day-old quiet one is gone (`incidents.uat.spec.ts`) |
| UAT-W24 | The incident detail shows the actor alias, signals, counts, time range, summary and suggested fix; no raw IDs; a summary from counts when none is stored |
| UAT-W25 | Another workspace's, another project's, an old resolved, a made-up or a malformed incident, and a malformed cursor, are each a 404; so is my incident for another workspace's user |
| UAT-W26 | An owner invites a colleague by email; signed out, they open the link, sign in, accept, and see only that project; the other project is a 404; the link works once (`people.uat.spec.ts`) |
| UAT-W27 | A viewer gets no invite form and a replayed owner form is refused; an admin cannot invite an Owner, even by a forged form |
| UAT-W28 | An invite is bound to its address; a resend kills the old link; an expired or canceled invite is refused; a non-member gets a 404 |
| UAT-W29 | The first poll after a pick shows posture findings on the overview, the dashboard and the Posture tab, with fix SQL; Advisor duplicates show once; no Advisor free text; a refused project reads "unable to assess" (`posture.uat.spec.ts`) |
| UAT-W30 | Scan now queues a scan the next poll runs within the 24 hours; a viewer gets no button and a replayed owner form is refused |
| UAT-W31 | An owner disconnects Supabase after typing its name: token emptied, polling stops, history kept, the owner and the project's viewer get the email, Supabase gets the revoke (`dataControls.uat.spec.ts`) |
| UAT-W32 | A member gets no Disconnect and a replayed owner form is refused; an admin disconnects; a refused revoke tells the owner what to do; a connection with no project goes at once |
| UAT-W33 | A grant revoked at Supabase (`invalid_grant` on refresh) stops polling, emails the project's people once, and shows "Access revoked" with Reconnect on settings |
| UAT-W34 | The owner closes after typing the exact name: Stripe gets `cancel_at_period_end`, the workspace works until the period ends, then every page (billing too) goes to the closed page; a member cannot reopen |
| UAT-W35 | An admin cannot close, even by a replayed form; the owner keeps it open (the Stripe cancel is undone), later reopens after the period, and gets no second free trial |
| UAT-W36 | An owner who had a free trial gets none in a second workspace (our page and Checkout both say so) |
| UAT-W37 | Once the closed workspace stops paying, the data job deletes its logs and history and keeps its record, members, billing, Stripe events and audit log; another workspace is untouched; members still see the closed page |
| UAT-W38 | An owner attaches a verified domain (an unverified one is not offered) and sees the newest finished scan's findings, most severe first, with the fix and allowlisted evidence; a planted secret never reaches the page; the domain belongs to one project; detaching hides the findings (`scanDomains.uat.spec.ts`) |
| UAT-W39 | A viewer sees the findings and the attached domain but no Attach or Detach, never sees an unattached domain, and replayed owner forms are refused |
| UAT-W40 | Another workspace's project is a 404 on the Security scan tab and its settings; my own project shows nothing of its domain |
| UAT-W45 | A project added during the trial gets its own subscription that ends the trial with the workspace; its plan page shows "Free trial" and the first charge; workspace billing lists it with the total (`projectBilling.uat.spec.ts`, decision 041) |
| UAT-W46 | A project added after the trial is billed from that day (no `trial_end`, active, an invoice), and its plan page shows the next charge and the invoice |
| UAT-W47 | Removing a project (the warning says so, with the dates) cancels its subscription at the period end; the project and its row stay until deletion; workspace billing shows when it ends and lists the removal; picking the project again keeps it and resumes the same subscription with no second charge |
| UAT-W48 | A project Viewer sees the plan and status but no portal button and no invoices; a replayed owner portal form is refused and opens no portal session |
| UAT-W49 | The owner opens the Billing Portal from the plan page; the portal returns to that page |
| UAT-W50 | Remove → the projects page, project dashboard, workspace billing and Plan & billing all say "stays active until <period end> and is deleted on <+7 days> unless you keep it"; Keep project on the plan page cancels the removal and resumes the same subscription (decision 042) |
| UAT-W51 | An owner marks a table intentionally public on the Posture page and lands on the Marked normal list: its read finding reads "Accepted (intentionally public)" and leaves the counts, the change is audited, a viewer gets no buttons and a replayed owner form is refused; Remove restores the open finding (`posture.uat.spec.ts`, decisions 045 and 061) |
| UAT-W52 | The owner sets the RPC burst threshold next to email alerts; it is audited; an out-of-range value and a viewer's replayed form are refused by the server (`alerts.uat.spec.ts`, decision 045) |
| UAT-W53 | The owner reads a member's sign-in and an invite on Settings → Security log; the member gets no log and no link; the rows hold no address (`securityLog.uat.spec.ts`, decision 044) |
| UAT-W54 | An Enterprise workspace sees a 200-day-old incident (list and detail) and security event, not a 370-day-old one; the plan page says "1-year history"; clearing the flag hides them on the next request without deleting them (`incidents.uat.spec.ts`, decision 048) |
| UAT-W55 | An owner opens "This is normal for my app" from an incident, reads what goes quiet, and confirms a network: it is listed, audited and emailed, the incident reads as marked normal and leaves the open list; a viewer sees who can, and a replayed owner form is refused; Remove brings the incident back (`markedNormal.uat.spec.ts`, decisions 050 and 061) |
| UAT-W60 | An owner marks an incident fixed on its page, undoes it and marks it again; it leaves the open list; the same attack opens a new incident marked "Came back", linked both ways, and emails; a viewer gets no button and a replayed owner form is refused (`incidentFixed.uat.spec.ts`, decision 052) |
| UAT-W61 | The alert email's link works in a browser with no session: opening it changes nothing, Confirm closes that one incident once and signs nobody in; everyone on the project is emailed; after Undo the used link is refused; a viewer's email has no link; a made-up link names no project |
| UAT-W62 | A signed-out owner who opens the confirm page signs in and lands on it; a leaked key and a critical incident explain why they can't be marked and offer no Confirm (`markedNormal.uat.spec.ts`, decision 061) |
| UAT-W63 | An owner marks a function normal for 90 days from its incident; near the end they keep it for 90 more and everyone is emailed; a viewer sees the end date, gets no buttons, and a replayed owner form is refused (`markedNormal.uat.spec.ts`, decision 062) |
| UAT-W64 | An owner marks a support person's lookups on one table normal from a critical incident by entering their user ID; a wrong ID marks nothing; an admin sees who can, and a replayed owner form is refused; the ID is in no page or email (`markedNormal.uat.spec.ts`, decision 063) |

### Billing (automated, `apps/web/e2e/specs/billing.uat.spec.ts` and `projectBilling.uat.spec.ts`, decisions 028 and 041)

Stripe is the fake in `apps/web/e2e/support/fakeStripe.ts`, reached through the real Stripe SDK.

| ID | Scenario |
| --- | --- |
| UAT-B1 | A new workspace opens nothing but billing: overview, projects and the OAuth callback all go to billing |
| UAT-B2 | The terms must be ticked (checked on the server); our page and Checkout both state the hold, trial and prices |
| UAT-B3 | A good card starts the workspace's 7-day trial with no subscription (decision 041), becomes the customer's default card, the $1 hold is released, the workspace opens |
| UAT-B4 | A card whose bank skips the CVC check passes |
| UAT-B5 | A prepaid card is refused; no trial; no hold left; the workspace stays closed |
| UAT-B6 | A failed CVC is refused, the same way |
| UAT-B7 | Giving up after a decline adds no card |
| UAT-B8 | The webhook alone validates the card and starts the trial; a replayed event changes nothing; one customer |
| UAT-B9 | A webhook without Stripe's signature gets 400 |
| UAT-B10 | A watched project's canceled subscription closes the workspace again; the next card gets no second trial |
| UAT-B11 | A member cannot add the card and is told to ask an owner |
| UAT-B12 | Each project bills on its own subscription at its tier, sharing the trial; a tier change swaps the price without proration; above 10M shows Enterprise |
| UAT-B13 | A staff owner (exempt domain) opens a workspace with no card and no Stripe calls; the workspace needs a card once a second owner joins (decision 029) |
| UAT-B14 | A staff admin in a customer's workspace does not make it free (decision 029) |
| UAT-B15 | A signed `customer.subscription.created` event for a project subscription is processed once; its replay is a duplicate (`projectBilling.uat.spec.ts`) |

### Manual (needs a live service)

| ID | Scenario | Needs | Issue |
| --- | --- | --- | --- |
| UAT-M1 | A real magic-link email arrives from Cloudflare Email Service, and the link works once | Supahound's Supabase project, email domain | #21 |
| UAT-M2 | Connect Supabase completes the real consent and stores a sealed token | Registered OAuth app | #4 |
| UAT-M3 | The poller reads a live project's edge logs and records an `ok` run | Live token with `analytics:read` | #3 |
| UAT-M4 | One explainer call routes with ZDR on both models | AI Gateway Pro key | #6 |

## Mutation checks on record

| Check | Mutation | Result |
| --- | --- | --- |
| `getClaims()` verifies the signature | Fake Auth signs with a key that is not in its JWKS | UAT-W1 fails |
| Hook checks its signature | Fake Auth signs the hook with the wrong secret | UAT-W1 fails (401) |
| No shared caching of signed-in pages | Middleware stops setting `private, no-store` | 3 E2E checks fail |
| CSP blocks inline script without the nonce (#143) | `script-src` loses `'nonce-…'` | 3 unit tests fail; on the built Worker the headers E2E check fails and Chrome reports CSP violations on `/login` (2026-11-22) |
| No second page for a repeat | Engine pages on every update at high or above | UAT-D4 fails |
| Sign-in email HTML is escaped | `renderSignInEmail` drops `escapeHtml` | 2 unit tests fail |
| Picks are checked against Supabase's list | `handleWatch` inserts the submitted refs | UAT-W12 fails |
| Remove needs the exact name | `removalOutcome` ignores the typed name | UAT-W14 fails |
| Removal keeps audit rows | Migration `20261109000000` left out | Postgres `projects.test.ts` fails |
| Never-loaded ownership is not clean (#10) | The run records no unassessed detectors | 3 tests fail, including UAT-D8 |
| Empty auth fields are not clean (#130) | The poller never runs the coverage count | 3 tests fail, including UAT-D12 |
| Policies audit row precedes the query (#10) | Audit row written after the query | 1 Postgres test fails |
| A failed read keeps the old map (#10) | Failure also resets `ownership` to `{}` | 1 Postgres test fails |
| A failed read retries after an hour (#10) | Retry wait set to 0 | 1 Postgres test fails |
| A lost attempt retries after an hour (#10) | Retry wait keyed on `ownership_error` instead of a saved success | 1 Postgres test fails |
| 24-hour refresh (#10) | Never read again after the first attempt | 3 Postgres tests fail |
| An unreadable response is an error (#10) | Client reads a body without rows as no policies | 2 unit tests fail |
| "No owner-scoped tables" is its own state (#10) | `listProjects` drops the state | 2 tests fail, including UAT-D9 |
| The overview shows the coverage note (#10) | Page hides the note | UAT-W16 fails |
| Only a service_role JWT is a finding (#74) | The JWT rule drops its `role` check | 3 unit tests fail |
| Redirect hops pass the scope guard (#74) | `scopedGet` follows `Location` without `scannableUrl` | 2 unit tests fail |
| A leak path must answer at its own path (#74) | `probeLeakPaths` drops the same-path check | 1 unit test fails |
| An npmrc needs a known key (#74) | `leakShape` drops the known-key check | 1 unit test fails |
| Inline source maps are scanned (#140) | `scanClientCode` skips the decoded inline map | 1 unit test fails |
| A truncated inline map still decodes (#140) | `inlineSourceMap` does not trim the base64 to whole quads | 1 unit test fails |
| `SourceMap` headers are followed (#140) | `scanClientCode` ignores the header / `scopedGet` drops `X-SourceMap` | 4 unit tests fail / 1 fails |
| Short-prefix keys need a random body (#140) | Resend drops its mixed-character check / Twilio drops its digit-and-letter check / Twilio drops `\b` | 1 unit test fails each |
| Mailgun needs its name (#140) | The Mailgun rule drops the `mailgun` context | 1 unit test fails |
| Scoped Supabase tokens match (#140) | The access-token rule drops the `sbp_fc` branch | 2 unit tests fail |
| Four in five env lines are KEY=VALUE (#74) | Ratio back to one in two | 1 unit test fails |
| Only a Supabase project the site names is in scope (#139) | `supabaseHostInScope` drops the named-refs check | 3 unit tests fail |
| Only the PostgREST root is requested (#139) | `supabaseRestRootUrl` drops the path and query check | 4 unit tests fail |
| The root's redirect is never followed (#139) | `supabaseRestRootGet` keeps the caller's `maxRedirects` | 1 unit test fails |
| The key is never stored (#139) | The finding's evidence holds the key | 1 unit test fails |
| Names pass `safeName` (#139) | `exposedNames` keeps names unchecked | 1 unit test fails |
| The key must be for the named project (#139) | The collector pairs an anon key with every URL, ignoring its `ref` | 3 unit tests fail |
| At most two projects per scan (#139) | The probe drops the cap | 1 unit test fails |
| An oversized document is not parsed (#139) | The probe parses a truncated body | 1 unit test fails |
| Exposure names on the page are shape-checked (#139) | `evidenceItems` drops the name check | 1 web unit test fails |
| Posture link only for the same ref (#139) | `exposureFollowUp` links to any project | 1 web unit test fails |
| The billing gate (decision 028) | `withPaidTenantForUser` stops throwing for unpaid tenants | 10 Postgres billing tests fail |
| The web app uses the gate (decision 028) | `paidTenant` passes billing "off" | UAT-B1 fails |
| Staff exemption ends with the owners (decision 029) | The membership trigger never fires | 4 Postgres exemption tests fail |
| The scheduler polls exempt workspaces (decision 029) | `dueProjects` drops `OR exempt_at IS NOT NULL` | 1 Postgres exemption test fails |
| The exempt domain must match (decision 029) | E2E exempt list set to another domain | UAT-B13 fails |
| Only the sole owner is exempt (decision 029) | Admins may be granted it; the gate skips the sole-owner check | UAT-B13 and UAT-B14 fail |
| Alerts send once per severity (#16) | `pendingAlerts` ignores `alerted_severity` | 4 Postgres alert tests fail |
| A sent alert is marked (#16) | `sendPendingAlerts` never calls `markAlerted` | 5 Postgres alert tests fail |
| Model text loses its links (#16) | `cleanText` skips `stripLinks` | 1 unit test fails |
| Only owners and admins set the threshold (#16) | `setEmailAlertsAction` treats every role as owner | UAT-W18 fails |
| Project pages show only this tenant's projects (#98) | `loadProjectPage` falls back to the first project for an unknown ID | UAT-W21 fails (200, not 404) |
| The dashboard lists one project's incidents (#98) | `listOpenIncidents` ignores its project filter | `projects.test.ts` fails |
| History keeps to its project (#44) | `listIncidentHistory` and `getIncident` drop the project filter | 4 Postgres tests fail |
| The detail keeps to its project (#44) | `getIncident` alone drops the project filter | UAT-W25 fails (200, not 404) |
| Open incidents stay in the window (#44) | The window drops `status = 'open'` | 1 Postgres test fails |
| The window follows `days` (#44, #170) | `IN_WINDOW` ignores `days` (a fixed 3650 days) | 16 Postgres tests fail (`incidentHistory`, `enterpriseHistory`) |
| The cursor keeps microseconds (#44) | The cursor is cut to milliseconds | 1 Postgres test fails (a row is skipped) |
| Ties on last seen break by id (#44) | The keyset compares `last_seen_at` only | 1 Postgres test fails |
| No next page after a full last page (#44) | `next` set when the page is exactly full | 2 Postgres tests fail |
| The list follows the cursor (#44) | The page ignores `?before=` | UAT-W23 fails |
| Bad IDs and cursors never reach Postgres (#44) | `parseIncidentId` returns its input; `parseCursor` skips the digit check | 1 unit test fails each |
| Stored explanation text is cleaned (#44) | `explanationOf` skips `cleanText` | 2 unit tests fail |
| The detail hides the raw actor (#44) | The page prints `actor` next to the alias | UAT-W24 fails |
| Project rows hidden without a role (#24) | `project_access` policies pass every row | 5 Postgres tests fail; UAT-W26 fails (the other project shows) |
| Every project table gets `project_access` (#24) | `project_usage` left out of the policy loop | `isolation.test.ts` catalog check fails |
| Settings writes need Editor (#24) | `project_settings` policy passes every role | 1 Postgres test fails |
| Only an Owner grants Owner (#24) | `people_*` policies drop `role <> 'owner'` | 3 Postgres tests fail |
| `project_role` stays in the tenant (#24) | The function drops its join on `projects` | 3 Postgres tests fail (Owner on another tenant's project ID) |
| An invite needs the invited address (#24) | `acceptInvite` skips the email check | 1 Postgres test fails |
| An invite expires (#24) | `acceptInvite` ignores `expires_at` | 1 Postgres test fails |
| An invite works once (#24) | `acceptInvite` ignores `accepted_at` | 1 Postgres test fails |
| Alerts go to the project's people (#24) | `alertRecipients` drops its project filter | 1 Postgres test fails |
| The backfill keeps members' access (#24) | The backfill statement removed | 3 Postgres tests fail |
| The server checks the role before an invite (#24) | `inviteAction` skips `canInviteAs` (RLS still refuses) | UAT-W27 fails (500, not the role notice) |
| An invite link survives sign-in (#24) | `/auth/confirm` ignores the `supahound_next` cookie | UAT-W26 fails (lands on onboarding) |
| Nobody manages their own role (#24) | `canManagePerson` drops the self check | 1 unit test fails |
| Admins never grant Owner (#24) | `assignableRoles("admin")` includes Owner | 2 unit tests fail |
| Invite email HTML is escaped (#24) | `renderInviteEmail` drops `escapeHtml` on the lead | 1 unit test fails |
| RLS off is rated by the API grants (#11) | `rls_disabled` ignores grants | 1 unit test fails |
| `USING (true)` is detected (#11) | `isTrueExpr` never matches | 9 unit tests fail |
| A restrictive policy still filters (#11) | Restrictive policies ignored | 1 unit test fails |
| `security_invoker` views pass (#11) | The invoker check removed | 2 tests fail (unit and Postgres) |
| FORCE is not required (#11) | RLS counts only when forced | 2 unit tests fail |
| The Advisor's "unavailable" lint is not clean (#11) | The lint ignored | 2 tests fail (unit and Postgres) |
| An Advisor body without lints is an error (#11) | Read as no lints | 1 unit test fails |
| No Advisor free text is kept (#11) | `parseLints` keeps `title` | 2 unit tests fail |
| Names with control characters are dropped (#11) | `safeName` allows them | 3 unit tests fail |
| Advisor duplicates show once (#11) | `dedupePosture` keeps all | 2 tests fail (unit and Postgres) |
| Always-true policies dedupe per policy (#134) | `dedupePosture` ignores the policy name / `postureSummaries` reads no evidence | 1 unit test fails / 1 Postgres test fails |
| The newer lints rate by exposure (#134) | `sensitive_columns_exposed` override removed | 2 unit tests fail |
| Each newer lint has its own fix (#134) | `fixPrompt` skips `newerLint` | 1 unit test fails |
| SECURITY DEFINER functions are found (#135) | The function rows lose `f.prosecdef` / the check ignores `securityDefiner` | 1 Postgres test fails / 1 unit test fails |
| GraphQL exposure counts column grants, not partitioned roots (#135) | The relkind filter removed | 1 Postgres test fails |
| Ported checks hide their Advisor lints (#135) | `pg_graphql_anon_table_exposed` mapping removed | 1 unit test fails |
| Posture raises detections (#11) | `raiseForPosture` returns its input | 4 tests fail (unit and Postgres) |
| The raise agrees with the Posture page (#11) | `postureExposedTables` filters by severity before dedupe | 1 Postgres test fails |
| Service-role findings are not raised (#11) | The detector check removed | 1 unit test fails |
| Scan now runs within the 24 hours (#11) | The claim ignores a pending request | 1 Postgres test fails |
| Daily refresh (#11) | Refresh wait set to 10^9 s | 3 Postgres tests fail |
| A failed scan retries after an hour (#11) | Retry wait 0 | 1 Postgres test fails |
| A failed source keeps its findings (#11) | Failed sources wipe their rows | 3 Postgres tests fail |
| Posture audit row precedes the calls (#11) | Audit row not written | 1 Postgres test fails |
| Posture rows hidden without a project role (#11) | `project_access` passes every row | 3 Postgres tests fail |
| Only owners, admins and editors ask for a scan (#11) | INSERT policy passes every role / UPDATE policy passes every role | 1 Postgres test fails each |
| Signed-in users never write findings (#11) | Findings INSERT policy passes every role | 1 Postgres test fails |
| The overview never calls a failed scan clean (#11) | `postureLine` drops the unable state / hides the Advisor gap | 1 web unit test fails each |
| The server checks the role before Scan now (#11) | `scanNowAction` skips `canScan` | UAT-W30 fails (no role notice) |
| The Posture tab shows the fix SQL (#11) | The page hides the SQL | UAT-W29 fails |
| One project per scan domain (#100) | Primary key widened to `(tenant_id, domain_id, project_id)` | 2 Postgres tests fail |
| Only verified domains link, for every writer (#100) | The trigger drops `verified_at IS NOT NULL` | 2 Postgres tests fail |
| Only Owners and Admins attach, in RLS (#100) | `scan_link_insert` passes every role | 1 Postgres test fails |
| Only Owners and Admins detach, in RLS (#100) | `scan_link_delete` passes every role | 1 Postgres test fails |
| Links hidden without a project role (#100) | `project_access` on `scan_domain_links` passes every row | 3 Postgres tests fail |
| Scan data follows the link (#100) | `scan_link_access` passes every row | 4 Postgres tests fail |
| The tab shows the newest finished scan (#100) | The lateral join picks the oldest | 1 Postgres test fails |
| Attach needs Owner or Admin (#100) | `canLinkDomains` uses `edit_settings` | 1 web unit test fails |
| The server checks the role before attach and detach (#100) | Both actions skip `canLinkDomains` (RLS still refuses) | UAT-W39 fails (`missing`, not the role notice) |
| Evidence is an allowlist (#100) | `evidenceItems` also shows unknown keys | 2 web unit tests fail; UAT-W38 fails (the planted secret shows) |
| At most the last four characters (#100) | `last4` shape check removed | 1 web unit test fails |
| A Supabase-shaped hook answer (#87) | Hook answers 200 with no JSON content type | 15 of 27 E2E tests fail (the fake Auth rolls back) |
| Nothing is deleted while a workspace pays (#43) | `payingAccount` always false (the paying check removed) | 10 Postgres tests fail (retention, purge, disconnect, for active, past_due and exempt) |
| Open incidents are resolved before delete (#43) | The resolve step matches nothing | 18 Postgres tests fail |
| The retention window is 30 days (#43) | `RETENTION_DAYS` set to 3650 | 5 Postgres tests fail |
| Old findings go even with a live incident (#43) | Findings delete keeps rows with an incident | 1 Postgres test fails |
| The latest good poll run stays (#43) | Retention drops the latest-ok exclusion | 1 Postgres test fails |
| The purge deletes the history (#43) | `purgeHistory` keeps the connections | 1 Postgres test fails |
| The purge waits for its date (#43) | `purgeHistory` ignores `purge_after` | 4 Postgres tests fail |
| A closing workspace works until its period ends (#43) | The gate closes it at once; separately, never | 1 Postgres test fails each |
| Closed workspaces reach the closed page (#43) | `toBillingIfUnpaid` drops the closed redirect | UAT-W34 and UAT-W37 fail |
| Only owners and admins change or delete a connection (#43) | `connection_write`; separately `connection_remove`, passes every role | 1 Postgres test fails each |
| Only an owner writes a closure (#43) | `closure_insert` passes every role | 1 Postgres test fails |
| The workspace record is never deleted (#43) | `tenant_keep` passes every row; separately, `closure_delete` drops `purged_at IS NULL` | 1 Postgres test fails each |
| The scheduler skips closed workspaces (#43) | `dueProjects` drops its closure check | `isolation.test.ts` fails |
| The notifier reads owners only (#43) | `notifier_read` passes every row | `isolation.test.ts` fails |
| Close cancels at the period end (#43) | Core skips the Stripe call; separately, the web action passes no gateway | 3 Postgres tests fail; UAT-W34 fails |
| Keeping it open undoes the cancel (#43) | Reopen skips the Stripe call | 1 Postgres test fails |
| A closed workspace starts no checkout (#43) | `startCheckout` skips the closure check; separately, `completeVerification` does | 1 Postgres test fails each |
| One free trial per workspace (#43) | `completeVerification` trusts the session alone | 1 Postgres test fails (two checkouts at once) |
| No trial for an owner who had one (#43) | `trialAvailable` skips the owner check | 1 Postgres test fails |
| Closing ends a staff exemption (#43) | `recordClosure` keeps it | 1 Postgres test fails |
| Disconnect revokes at Supabase (#43) | Core never revokes | 2 Postgres tests fail |
| Disconnect emails the project's people (#43) | The web action sends no email | UAT-W31 fails |
| Disconnect and close check the role (#43) | Core drops the member check (disconnect) or the owner check (close) | 1 and 2 Postgres tests fail |
| Disconnected history waits 30 days (#43) | `deleteExpiredConnections` ignores `delete_after` | 10 Postgres tests fail |
| Reconnecting keeps the history (#43) | `storeConnection` never matches | 1 Postgres test fails |
| Paused projects are not billed (#43) | `billedTiers` counts paused projects | 1 Postgres test fails |
| Only `invalid_grant` is a revocation (#43) | Any 401 counts | 3 Postgres tests fail (500, `invalid_client`, a 401 without a code) |
| A revocation emails once (#43) | `markDisconnected` matches an already disconnected connection | 1 Postgres test fails |
| A notice comes 30 days ahead (#43) | The period check set to 0 days | 2 unit tests fail |
| The notice CLI only counts by default (#43) | The dry-run branch removed | 1 unit test fails |
| Each owner gets one notice (#43) | Recipients not deduplicated; separately, the journal ignored | 1 Postgres test; 2 unit tests fail |
| Forms return only to known pages (#43) | `parseBack` returns its input | 1 web unit test fails |
| `data` messages reach the data job (#43) | The consumer never parses them | 1 workerd test fails |
| A seat subscription converts at its period end (#99) | The planner anchors at "now + 2 hours" instead of the period end | 4 tests fail (unit and Postgres) |
| The conversion skips exempt workspaces (#99) | The exempt check removed | 2 tests fail |
| The conversion skips staff workspaces not yet granted (#99) | `exemptEligible` always false | 1 Postgres test fails |
| A dry run changes nothing (#99) | `convertSubscriptions` applies without `--apply` | 1 Postgres test fails |
| The conversion skips a seat subscription with a coupon (#99) | The discount check removed; separately, `subscriptionFromStripe` never sees a discount | 1 unit test fails each |
| The conversion skips a seat subscription with no card (#99) | The card check removed | 1 unit test fails |
| The conversion skips an empty workspace unless asked (#99) | The empty-workspace check removed | 1 unit test fails |
| A repeated conversion keeps what exists (#99) | The planner ignores existing project subscriptions | 1 unit test fails (the fake's 24-hour key memory hides it in Postgres, as Stripe would within a day) |
| A converted seat subscription is never charged again (#99) | `syncSeats` drops its model check | 1 Postgres test fails |
| Paying counts project subscriptions (#99) | `payingAccount` ignores the per-project model | 2 tests fail |
| A removed project cancels at the period end (#99) | The reconcile plan drops its cancels | 3 tests fail |
| A re-added project resumes its subscription (#99) | The reconcile plan never relinks | 2 tests fail |
| Projects share the workspace trial (#99) | `trialEndForNewProject` returns no trial | 4 tests fail |
| Webhooks route project subscriptions (#99) | `refreshSubscription` skips the project branch | 4 Postgres tests fail |
| Closing cancels every project subscription (#99) | The close cancels none | 1 Postgres test fails |
| A closing workspace is not reconciled (#99) | `reconcileProjects` drops its closure check | 1 Postgres test fails |
| A blocked workspace waits for a new card (#99) | `reconcileProjects` drops its blocked check | 1 Postgres test fails |
| Project subscriptions follow project roles (#99) | The migration leaves out `project_access` | 4 Postgres tests fail (people, isolation, RLS) |
| Members cannot write subscription rows (#99) | `subscription_update` allows everyone | 1 Postgres test fails |
| Nobody deletes payment history (#99) | The migration grants DELETE | 2 Postgres tests fail |
| A Viewer cannot open the portal (#99) | `canManageBilling` always true; separately, the portal action skips its role check | UAT-W48 fails each time |
| The #99 migration keeps the old code working | — (a check, not a mutation): `develop` @ 345fa77's unchanged suites on the new schema | Core 738 of 740 (the 2 are the table-list check and the purge test's "every table has rows"), web 157, poller 15, E2E 65 of 65 |
| The production migration keeps the old code working (#43) | — (a check, not a mutation): `develop` @ c366a6d's unchanged suites on the new schema | Core 662 of 663 (the 1 is the table-list check), web 137, poller 12, E2E 55 of 55 |
| Removal: scheduled projects are not billed (042) | `watchedProjects` drops `removal_requested_at IS NULL` | `removalGrace.test.ts` fails (reconcile resumes) |
| Removal: only the 036 rule changes the columns (042) | The trigger's role test set to `false` | `people.test.ts` fails (raw Editor UPDATE passes) |
| Removal: schedule checks the role (042) | `MAY_REMOVE` accepts any project role | `people.test.ts` fails |
| Removal: deleted at `delete_after`, not before (042) | The DELETE compares `active_until` | `removalGrace.test.ts` fails |
| Removal: deleted while the workspace pays (042) | The delete skipped while paying | `removalGrace.test.ts` fails |
| Removal: webhook acts only on a change (042) | `applyPortalCancel` drops the change check | `removalGrace.test.ts` fails (failed resume rescheduled) |
| Removal: close undoes racing portal schedules (042) | The close's cleanup UPDATE matches nothing | `removalGrace.test.ts` fails |
| Removal: paused projects never scheduled by webhook (042) | The paused check removed | `removalGrace.test.ts` fails |
| Removal: polling stops at `active_until` (042) | `dueProjects` or `claimProject` drop the `active_until` test | `removalGrace.test.ts` fails (each) |
| Removal: the scheduler sees `active_until` only (042) | Grant also `delete_after` | `isolation.test.ts` fails |
| Removal: the trial end counts during the trial (042) | `removalActiveUntil` uses the period end | `billing/projects.test.ts` fails |
| Removal: picking again keeps the project (042) | `watchProjects` conflict update matches nothing | `removalGrace.test.ts` fails |
| Removal: Keep needs a scheduled removal (042) | `keepOutcome` always "kept" | `apps/web/test/picker.test.ts` fails |
| Removal: the CHECK holds across daylight saving (042) | CHECK uses `interval '7 days'` instead of `'168 hours'` | `removalGrace.test.ts` fails (session in `America/New_York`, window over 2027-03-14) |
| Removal: the words before and after the period (042) | `removalSentence` ignores the date | `apps/web/test/removal.test.ts` fails |
| A saturated rollup is never clean (#129) | The poller asks for `ROLLUP_LIMIT` rows and never checks the count | 5 tests fail, including UAT-D10 and UAT-D11 |
| A saturated poll spends a bounded budget (#129) | `queryRollup` drops the `MAX_ROLLUP_QUERIES` check | 1 Postgres test fails |
| Anon reads: rejected requests raise nothing (#132) | `detectExposedReads` drops the status check | 1 unit test fails |
| Anon reads: only plain identifiers reach the SQL (#132) | `anonReadTables` drops `safeIdentifier` | 1 unit test fails |
| Anon reads: a policy's own read exposure counts (#132) | `anonCanRead` ignores `readExposure` | 1 unit test fails |
| Anon reads: the poller passes posture to the detector (#132) | `pollProject` drops `anonReadable` from the scan | UAT-D13 fails |
| Anon reads: findings may name the new detector (#132) | Migration `20261122010000` left out | UAT-D13 fails |
| RPC: rejected calls raise nothing (#131) | `detectRpcExposure` drops the status check | 1 unit test fails |
| RPC: only plain identifiers reach the SQL (#131) | `anonRpcFunctions` drops `safeIdentifier` | 1 unit test fails |
| RPC: authenticated-only definers are not watched (#131) | `anonDefinerFunctions` ignores the stored exposure | 1 unit test fails |
| RPC: the poller passes posture to the detector (#131) | `pollProject` drops `anonDefiners` from the scan | UAT-D14 fails |
| RPC: findings may name the new detector (#131) | Migration `20261122010000` left out | UAT-D14 fails |
| Marked tables are not watched (#160) | `pollProject` passes an empty set to `withoutPublicTables` | UAT-D15 fails |
| The project's burst threshold reaches the detector (#160) | `pollProject` drops `rpcBurstHits` from the scan | UAT-D16 fails |
| A mark accepts reads only (#160) | `acceptedAsPublic` accepts a policy with any open command | 1 unit test fails |
| Only Owners and Admins mark, in RLS (#160) | The migration's INSERT/DELETE policies also allow `editor` | 1 Postgres test fails |
| The server checks the role before a mark (#160) | `markNormalAction` skips `canMarkNormal` (RLS still refuses) | UAT-W51 fails (no role notice) |
| The server checks the role before an expected-network mark (#185) | `markNormalAction` skips `canMarkNormal` (RLS still refuses) | UAT-W55 fails (no role notice); checked 2026-11-24 |
| Repeat suppression in the poller (#184) | `sendPendingAlerts` skips the `repeatAlertSent` check | 2 Postgres tests in `test/db/alerts.test.ts` fail |
| Expected networks reach detector 4 (#185) | The detector ignores `expectedNetworks` | 2 poll tests in `test/db/expectedNetworks.test.ts` fail |
| Storage: the rollup fetches anon list calls (#157) | `edgeRollupSql` drops the Storage branch | 1 unit test and UAT-D18 fail |
| Storage: only posture-named buckets are named (#157) | `detectStorageListing` keeps the path's bucket | 2 unit tests and UAT-D18 fail |
| Storage: the poller passes posture to the detector (#157) | `pollProject` drops `listableBuckets` from the scan | UAT-D18 fails |
| Storage: findings may name the new detector (#157) | Migration `20261122160000` leaves out `storage_listing` | UAT-D18 fails |
| Signed-in definer calls stay low (#157) | The authenticated branch rates medium | 2 unit tests and UAT-D19 fail |
| Signed-in definer calls never stack (#157) | Actor `user:<subject>` instead of the function | 2 unit tests and UAT-D19 fail |
| Signed-in definer calls: the poller passes posture (#157) | `pollProject` drops `authenticatedDefiners` from the scan | UAT-D19 fails |
| GraphQL gate hides without traffic (#157) | `gateGraphql` shows every finding | 3 unit tests, 1 Postgres test and UAT-D17 fail |
| GraphQL gate: the poll stores its counts (#157) | `pollProject` saves `graphqlCalls: null` | UAT-D17 fails |
| GraphQL gate: the overview counts what the page shows (#157) | `postureSummaries` counts ungated findings | 1 Postgres test and UAT-D17 fail |
| New keys: sb_secret_ traffic is service traffic (#154) | `effectiveRole` ignores the key kind | 2 unit tests, UAT-D20 and UAT-D21 fail |
| New keys: the rollup fetches sb_secret_ traffic (#154) | `edgeRollupSql` drops the `secret` branch | 1 unit test and UAT-D20 fail |
| New keys: the anon branches fetch sb_publishable_ traffic (#154) | `roleIs("anon")` drops the `publishable` case | 1 unit test and UAT-D21 fail |
| New keys: a key prefix never leaves Supabase (#154) | The rollup also selects the raw prefix | 1 unit test fails |
| New keys: the rollup groups by kind, not prefix (#154) | `GROUP BY` adds the raw prefix | 2 unit tests fail |
| New keys: only known kinds reach an event (#154) | `normalizeRow` passes any string as a kind | 1 unit test fails |
| New keys: a key kind assesses detector 4 only (#154) | The coverage check ignores `rest_with_key_kind`, or clears detector 2 with it too | 1 Postgres test fails (either way) |
| Security events: owners only read them (#138) | `owner_read` allows admins | `securityEvents.test.ts` fails |
| Security events: append-only for signed-in users (#138) | `system_delete` passes every row | `securityEvents.test.ts` fails |
| Security events: sign-in policy allows one row shape (#138) | `own_sign_in` drops its result and project checks | `securityEvents.test.ts` fails |
| Security events: kept while paying (#138) | The data job deletes old events while paying | `securityEvents.test.ts` fails |
| Security events: the purge empties them (#138) | `purgeHistory` keeps them | `dataControls.test.ts` purge test fails |
| Security events: the disconnect records its outcome (#138) | The event drops `revoked` | `securityEvents.test.ts` fails |
| Security events: only owners get the page (#138) | `canReadSecurityLog` allows admins | `apps/web/test/securityLog.test.ts` fails |
| Security events: a bad hook signature is logged (#138) | The log call removed | `apps/web/test/securityLog.test.ts` fails |
| Enterprise: the window follows the plan (#170) | `historyWindowFor` ignores the staff exemption | 3 Postgres tests fail (`enterpriseHistory.test.ts`) |
| Enterprise: the data job deletes by the plan's window (#170) | `applyRetention` cuts at a fixed 30 days | 1 Postgres test fails |
| Enterprise: security events kept a year (#170) | The data job passes 90 days to `deleteExpiredSecurityEvents` | 1 Postgres test fails |
| Enterprise: the security log shows a year (#170) | `listSecurityEvents` uses a fixed 90 days | 3 Postgres tests fail |
| Enterprise: the detail shows a year (#170) | `getIncident` uses a fixed 30 days | 5 Postgres tests fail |
| Enterprise: pages say "the last year" (#170) | `windowPhrase` always prints days | 1 web unit test fails |
| A viewer cannot mark (#211) | The insert and update policies allow `viewer` | 1 test fails |
| A mark carries the signed-in user's own name (#211) | The insert policy drops the `marked_by` check | 1 test fails |
| No signed-in user reads a fix link (#211) | The `system_only` policy allows everyone | 1 test fails |
| A fix link works once (#211) | `readLink` ignores `used_at` | 1 test fails |
| A fix link expires (#211) | `readLink` ignores `expires_at` | 1 test fails |
| A lost role stops the link (#211) | `readLink` ignores the role | 1 test fails |
| A viewer gets no link (#211) | `sendPendingAlerts` makes a link for everyone | 3 tests fail |
| A return emails inside the repeat window (#211) | `sendPendingAlerts` ignores `cameBack` | 1 test fails |
| An empty answer is not a return (#211) | `linkReturnedFixes` counts `empty` | 1 test fails |
| Another table is not a return (#211) | `linkReturnedFixes` ignores the target | 1 test fails |
| Late rows from before the mark are not a return (#211) | `linkReturnedFixes` ignores `marked_at` | 1 test fails |
| A mark is watched for 90 days (#211) | The window is 900 days | 1 test fails |
| A rise in severity ends the mark (#211) | `ACTIVE_FIX` ignores severity | 1 test fails |
| A repeat covers the same tables (#211) | `repeatAlertSent` ignores the target | 1 test fails |
| Activity after the mark is a new incident (#211) | The engine ignores `fixedAt` | 3 tests fail |
| One finding outside the marks keeps an incident open (#223) | `IS_NORMAL` ignores unmarked findings | 5 tests fail |
| A mark covers network signals only (#223) | `MARKED_FINDING` ignores the signals | 1 test fails |
| Another project's mark does not count (#223) | `MARKED_FINDING` ignores the project | 1 test fails |
| No findings is not normal (#223) | `IS_NORMAL` drops the "has findings" check | 1 test fails |
| A normal incident is not open and not emailed (#223) | `UNANSWERED` ignores marks | 2 tests fail |
| Only Owners and Admins get the link (#223) | `sendPendingAlerts` ignores `mayMark` | 1 test fails |
| A critical incident or a leaked key gets no link (#223) | `sendPendingAlerts` ignores `neverNormal` | 1 test fails |
| No link with nothing to mark (#223) | `sendPendingAlerts` ignores `incidentCauses` | 1 test fails |
| A marked cause is not offered again (#223) | `incidentCauses` ignores marks | 1 test fails |
| The list holds one project (#223) | `listNormalMarks` ignores the project | 1 test fails |
| Only a new mark is announced (#223) | `handleMarkNormal` always announces | 1 web unit test fails |
| A burst of calls or listings is never covered (#230) | `MARKED_FINDING` ignores `rpc_burst`, or `list_burst` | 1 test fails each |
| A signed-in mark never covers signed-out calls (#230) | `FUNCTION_KINDS` always includes `user_function` | 2 tests fail |
| A mark ends (#230) | `LIVE_MARK` ignores `ends_at` | 2 tests fail |
| An ended mark is not listed (#230) | `listNormalMarks` ignores `ends_at` | 1 test fails |
| An ended mark can be made again (#230) | `markEnding` never replaces a row | 1 test fails |
| Keep never revives an ended mark (#230) | `renewNormal` ignores `ends_at` | 1 test fails |
| A burst is not offered (#230) | `incidentCauses` ignores `rpc_burst` | 1 test fails |
| Editors and Viewers cannot mark, keep or remove (#230) | The policies allow `editor` | 2 tests fail |
| A mark carries the signed-in user's own name (#230) | The policies drop the `marked_by` check | 1 test fails |
| The database caps a mark at 90 days (#230) | The CHECK is dropped | 1 test fails |
| One reminder per mark (#230) | `claimEndingMarks` ignores `reminded_at` | 3 tests fail |
| No reminder before the last week (#230) | `claimEndingMarks` ignores `ends_at` | 1 test fails |
| Only Owners and Admins are reminded (#230) | `sendMarkReminders` ignores `mayMark` | 3 tests fail |
| A reminder nobody got is tried again (#230) | The marks are not released | 2 tests fail |
| No reminder for a paused project (#230) | `claimEndingMarks` ignores `paused` | 1 test fails |
| The data job deletes ended marks (#230) | `applyRetention` keeps them | 1 test fails |
| Medium and low wait on the first day (#243) | `sendPendingAlerts` holds nothing | 3 tests fail |
| Critical and high never wait (#243) | `heldOnFirstDay` ignores the severity | 3 tests fail |
| A return never waits (#243) | `heldOnFirstDay` ignores `cameBack` | 1 test fails |
| The day lasts 24 hours (#243) | `endQuietFirstDay` ignores `quiet_until` | 1 test fails |
| A failed summary is tried again (#243) | The hold is not restored | 1 test fails |
| The summary goes once (#243) | The incidents are not marked alerted | 2 tests fail |
| The summary counts for the repeat rule (#243) | Its audit row names no incident | 1 test fails |
| Answered incidents are left out (#243) | `endQuietFirstDay` ignores marks | 1 test fails |
| The project's level applies (#243) | `endQuietFirstDay` ignores `email_alerts` | 1 test fails |
| Dashboard-only incidents are left out (#243) | `firstDay` keeps them | 1 test fails |
| A picked project starts quiet (#243) | `watchProjects` sets no `quiet_until` | 6 tests fail |
| Only single-person filters are covered (#246) | `PERSON_LOOKUP` accepts any set of signals that includes `other_owner` | 1 test fails |
| A change is never covered (#246) | `PERSON_LOOKUP` ignores the method | 1 test fails |
| Many people in one request are never covered (#246) | `PERSON_LOOKUP` ignores `foreignIdCount` | 1 test fails |
| A second table is never covered (#246) | `PERSON_LOOKUP` ignores `otherTables` | 1 test fails |
| A filter that was not understood is never covered (#246) | `PERSON_LOOKUP` ignores `unparsedFilters` | 1 test fails |
| 100 lookups in one check alert (#246) | `IS_NORMAL` ignores the burst | 1 test fails |
| A burst is not offered (#246) | `incidentCauses` ignores the burst | 1 test fails |
| A mark names one person and table (#246) | The match ignores the name | 1 test fails |
| Only an Owner, in the database (#246) | The policy lets an Admin insert | 1 test fails |
| A leaked key offers nothing (#246) | `offered` ignores it | 1 test fails |
| A critical incident offers only a person (#246) | `offered` returns every cause | 1 test fails |
| Only Owners get the email link (#246) | Admins get it too | 1 test fails |
| Embedded tables are counted (#246) | `otherTables` is always 0 | 1 test fails |
| The user ID must match (#246) | `handleMarkNormal` skips the check | 1 test fails |
| Only an Owner, in the web app (#246) | `canMarkCause` treats it as any mark | 1 test fails |
| Only Owners are asked to keep it (#246) | `sendMarkReminders` sends every mark to everyone | 1 test fails |

Older mutation checks (RLS, vault, OAuth, ZDR guard, windows) are listed in each WIP doc's build log.
