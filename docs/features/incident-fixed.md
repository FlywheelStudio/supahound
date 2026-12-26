# "I fixed this"

Issue #211. Decision 052. Builds on the alert email ([incident-alert-email.md](incident-alert-email.md))
and incident history ([incident-history.md](incident-history.md)).

## What it does

- **Incident page.** Owners, Admins and Editors press "I fixed this". The incident leaves the open lists
  and counts, and shows who marked it, when, and Undo. A Viewer sees who can mark it.
- **Alert email.** The same button for the same roles, without signing in: the link opens a page that
  asks for Confirm. Everyone on the project then gets an email with a link to undo it.
- **If it comes back.** A new incident opens with a "Came back" badge, linked both ways, and one email
  goes out even inside the 7-day repeat window, if the project's email setting covers its severity.
- **Statuses.** Open, Marked fixed, Went quiet (the poller closed it because the activity stopped).

## How it works

- **Mark and undo** (`packages/core/src/db/incidentFixes.ts`): `markFixed`, `undoFixed`. The web calls
  them from `incidents/[incidentId]/actions.ts` through `lib/incidentFix.ts`; each writes an
  `incident_fix` audit row. A mark whose problem came back cannot be undone.
- **Is it fixed?** `ACTIVE_FIX` in `db/fixSql.ts`: a mark that was not undone, at a severity no lower than
  the incident's. `repo.ts` uses it for the open lists, counts, pending alerts and the shown status.
- **Engine** (`incidents/engine.ts`): activity after `fixedAt` opens a new incident. Late log rows from
  before the mark still join the old one.
- **Came back**: after the poll saves an incident's findings, `linkReturnedFixes` ties the incident to
  the marks whose cause it repeats. `pendingAlerts` returns it with `cameBack` until `markAlerted`
  records the email.
- **Email link**: `sendPendingAlerts` creates one link per person who may mark, renders each person's
  email, and deletes the links if no email went out. The token is `<tenant>.<43 chars base64url>`, like
  an invite. `/fixed` calls `previewFixLink` (reads only); Confirm calls `redeemFixLink`.

## Data model

Migration `20261226010000_incident_fixes.sql`. Apply it before deploying the code.

| Table | Meaning |
| --- | --- |
| `incident_fixes` | One row per mark; at most one that is not undone per incident. `returned_*`: the same cause was seen again; `return_alerted_at`: the email about it went out |
| `incident_fix_links` | One person's email link: token hash, expiry, use |

Both have forced RLS by tenant and project. A signed-in user may insert a mark only as an Owner, Admin
or Editor, in their own name, from the dashboard. No signed-in user can read or write a link.
`audit_log.action` adds `incident_fix`. Links are deleted by the daily data job once expired; marks go
with their incident.

## External services

None new. The notice email uses the web Worker's existing `EMAIL` binding (decision 014).

## Testing

- Postgres (`packages/core/test/db/incidentFixes.test.ts`): roles, isolation, statuses and counts,
  severity rise, every "came back" rule, the repeat rule per table, and the link (one use, simultaneous
  presses, expiry, lost role, bad tokens, failed sends, clean-up).
- Unit: `engine.test.ts`, `alerts.test.ts`, `apps/web/test/incidentFix.test.ts`.
- E2E (`apps/web/e2e/specs/incidentFixed.uat.spec.ts`): UAT-W60 and UAT-W61.
- Mutation checks: see `docs/TESTING.md` (#211 rows).

## Gotchas

- Never act on the GET of `/fixed`: mail scanners open links.
- `/fixed` runs as the system, because nobody is signed in. Every check is in `redeemFixLink`.
- Promise "we'll email you" only through `fixedNotice`, which reads the project's email setting.
- A new detector needs a line in `TARGET` (`db/fixSql.ts`); without one its incidents never come back.
