# "This is normal for my app"

Issue #223. Decision 061. Uses the marks of [expected-networks.md](expected-networks.md) and
[posture-scan.md](posture-scan.md); sits beside [incident-fixed.md](incident-fixed.md).

## What it does

- **Alert email and incident page** offer "This is normal for my app" to Owners and Admins when the
  incident names a network or a table that can be marked. It opens a page, after sign-in if needed.
- **The page** (`/incidents/<incident>/normal`) shows, per cause, what goes quiet and what still alerts,
  with a Confirm button each. Others see who can. A leaked key or a critical incident gets the reason why not.
- **Settings → Marked normal** lists every mark with who, when and Remove.
- **An incident whose findings are all covered** reads "Marked normal" and leaves the open lists and counts.
- **Everyone on the project is emailed** about a new mark. The dashboard and alert emails show the count.

## How it works

- `packages/core/src/db/normalMarks.ts`: one view over `expected_networks` and `public_tables`.
  `incidentCauses` finds what one incident can offer; `parseCause` accepts only names in stored form.
- `IS_NORMAL` in `db/fixSql.ts`: the incident has findings, and a mark covers each one. A service-role
  finding counts only when its signals are about the network alone. `UNANSWERED` (not fixed, not normal)
  drives the open lists, counts and pending alerts in `repo.ts`.
- `neverNormal` in `alerts/email.ts`: why an incident may not offer it. Used by the poller and the web.
- `sendPendingAlerts` adds the link for people with `mayMark`, and the number of marks.
- Web: `lib/normal.ts` (roles, words, redirects), `settings/normal/actions.ts` (writes),
  `lib/tellProject.ts` and `lib/email/markNotice.ts` (the notice). The Posture page's "Mark
  intentionally public" button uses the same action.

## Data model

No migration. `expected_networks` (decision 050) and `public_tables` (decision 045), with their RLS and
`detection_setting` audit rows.

## External services

None new. The notice uses the web Worker's existing `EMAIL` binding (decision 014).

## Testing

- Postgres (`packages/core/test/db/normalMarks.test.ts`): causes, statuses and counts, isolation, roles,
  and who gets which email.
- Unit: `packages/core/test/alerts.test.ts`, `apps/web/test/normal.test.ts`.
- E2E: UAT-W55 and UAT-W62 (`markedNormal.uat.spec.ts`), UAT-W51 (`posture.uat.spec.ts`).
- Mutation checks: `docs/TESTING.md` (#223 rows).

## Gotchas

- The confirm page's action does not refuse a table from a critical incident: Posture allows that mark.
  It is a guard against haste, not a permission.
- A new kind of mark needs a branch in `MARKED_FINDING`, `incidentCauses`, `listNormalMarks`,
  `countNormalMarks` and `causeText`.
- Marks cover findings by the stored evidence (`network`, `table`). Rename a field there and incidents
  stop reading as normal; they never become hidden by mistake.
