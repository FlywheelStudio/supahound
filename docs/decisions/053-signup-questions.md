# 053: Three questions at sign-up

Date: 2026-12-25 · Issue #213 · Builds on [037](037-data-controls.md) and
[051](051-explicit-actor-and-role-gated-writes.md)

## Context

Sign-up asked only for a workspace name, so nobody could tell who the product is for. Erik decided
to ask every person who creates a workspace, to keep the answers in Postgres, and to build
reports there with SQL.

## Decision

1. **Three required questions on "Create your workspace":** role, kind of business, number of people
   at the company. One choice each, no free text. The company name is not asked: the workspace name
   is filled in from a work address, and the user can change it.
2. **One row per workspace** in `supahound.signup_answers`, written in the transaction that creates
   the workspace. With the questions on, the server creates no workspace without three valid answers.
   People who join by an invite are not asked.
3. **No page in the app shows them.** RLS lets a workspace owner read their own row; no signed-in
   user can change or delete it. The scheduler reads the tenant and the date only.
4. **For reports only.** The answers never go to the model, the logs, a URL, detection, severity or price.
5. **Off by default.** `SUPAHOUND_SIGNUP_QUESTIONS` must be `on`. An operator covers the answers in
   their privacy policy first. A self-hosted install never asks unless its operator chooses to.
6. **Deleted** when a closed workspace is purged (decision 037), and 12 months after sign-up when the
   workspace has no project, paying or not.

## Alternatives

- **A list or report page:** not needed; the operator queries the table.
- **Optional questions, or "prefer not to say":** the answers would lean towards people who like forms.
- **Revenue as the size:** people know the headcount, and share it more readily.
- **Columns on `tenants`:** every member reads that row, and its policies serve other writes.

## Consequences

Apply the migration before the poller and the web Worker: the daily data job reads the table.
Workspaces from before the questions have no row.
