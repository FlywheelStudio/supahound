# "This is normal for my app"

Issues #223, #230 and #246. Decisions 061, 062 and 063. Uses the marks of [expected-networks.md](expected-networks.md) and
[posture-scan.md](posture-scan.md); sits beside [incident-fixed.md](incident-fixed.md).

## What it does

- **Alert email and incident page** offer "This is normal for my app" to Owners and Admins when the
  incident names a network, table, function or bucket that can be marked. It opens a page, after sign-in if needed.
- **The page** (`/incidents/<incident>/normal`) shows, per cause, what goes quiet, what still alerts and
  for how long, with a Confirm button each. Others see who can. A leaked key or a critical incident gets the reason why not.
- **One person's customer lookups on one table**, for support staff, can be marked by an Owner only, who must
  enter that person's Supabase user ID. It is the one mark a critical incident offers. It covers reads of one
  other person's rows at a time, and not 100 or more in one check.
- **Settings → Marked normal** lists every mark with who, when, its end and Remove.
- **Functions, buckets and people end after 90 days.** They stop emails, not detection, and a burst still alerts. A
  week before the end, Owners and Admins get one "Still normal?" email and can press "Keep 90 more days".
- **An incident whose findings are all covered** reads "Marked normal" and leaves the open lists and counts.
- **Everyone on the project is emailed** about a new mark. The dashboard and alert emails show the count.

## How it works

- `packages/core/src/db/normalMarks.ts`: one view over `expected_networks`, `public_tables` and
  `normal_marks`.
  `incidentCauses` finds what one incident can offer; `parseCause` accepts only names in stored form.
- `IS_NORMAL` in `db/fixSql.ts`: the incident has findings, and a mark covers each one. A service-role
  finding counts only when its signals are about the network alone. `UNANSWERED` (not fixed, not normal)
  drives the open lists, counts and pending alerts in `repo.ts`.
- `PERSON_LOOKUP`, `PERSON_NAME` and `HAS_LOOKUP_BURST` in `db/fixSql.ts`: which `cross_tenant` findings a
  person mark may cover, its name (`<fingerprint>:<table>`), and the limit in one check.
- `offered` in `db/normalMarks.ts`: what an incident may offer. The poller, the incident page and the confirm page all use it.
- `LIVE_MARK` in `db/fixSql.ts`: a row of `normal_marks` that has not ended, by the database clock.
- `sendMarkReminders` (`alerts/markReminder.ts`) runs after each workspace's daily data job. It claims the
  marks before sending, and releases them if no email went out. The job's `applyRetention` deletes ended marks.
- `neverNormal` in `alerts/email.ts`: why an incident may not offer it. Used by `offered` and the confirm page.
- `sendPendingAlerts` adds the link for people with `mayMark`, and the number of marks.
- Web: `lib/normal.ts` (roles, words, redirects), `settings/normal/actions.ts` (writes),
  `lib/tellProject.ts` and `lib/email/markNotice.ts` (the notice). The Posture page's "Mark
  intentionally public" button uses the same action.

## Data model

`expected_networks` (decision 050) and `public_tables` (decision 045), unchanged. Migration
`20261226020000_normal_marks.sql` adds `normal_marks (kind, name, marked_by, marked_at, ends_at,
reminded_at)`: forced RLS by tenant and project; Owners and Admins insert, renew and delete, in their own
name; a CHECK caps a mark at 90 days. `20261226050000_person_marks.sql` adds the kind `person_table`, which
only an Owner may insert or renew (restrictive policies). Every change writes a `detection_setting` audit row.

## External services

None new. The emails use the existing `EMAIL` bindings of the web and poller Workers
(decision 014).

## Testing

- Postgres (`packages/core/test/db/normalMarks.test.ts`): causes, statuses and counts, isolation, roles,
  and who gets which email. `normalMarksEnding.test.ts`: functions, buckets, bursts, the end, Keep and the
  reminder. `personMarks.test.ts`: what a person mark must never cover, and who may make it.
- Unit: `packages/core/test/alerts.test.ts`, `apps/web/test/normal.test.ts`.
- E2E: UAT-W55, UAT-W62, UAT-W63 and UAT-W64 (`markedNormal.uat.spec.ts`), UAT-W51 (`posture.uat.spec.ts`).
- Mutation checks: `docs/TESTING.md` (#223, #230 and #246 rows).

## Gotchas

- The confirm page's action does not refuse a table from a critical incident: Posture allows that mark.
  It is a guard against haste, not a permission.
- A new kind of mark needs a branch in `MARKED_FINDING`, `incidentCauses`, `listNormalMarks`,
  `countNormalMarks` and `causeText`.
- A `cross_tenant` finding stored before `otherTables` existed is never covered or offered.
- The end is checked with the database clock, not the poll's `now`: tests move `ends_at`, not the clock.
- Marks cover findings by the stored evidence (`network`, `table`, `function`, `role`, `bucket`, `method`, `foreignIdCount`, `otherTables`, `unparsedFilters`). Rename a field there and incidents
  stop reading as normal; they never become hidden by mistake.
