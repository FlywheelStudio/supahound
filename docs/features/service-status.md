# Monitoring status

Issues #212 and #225 (emails, decision 054). Built 2026-12-25. The status needs no migration; the
emails need `20261227000000_outage_email.sql`.

## What it does

Each project has one status, shown the same way on the project dashboard, the workspace overview
and project Settings → General. It says whether **Supahound's monitoring** works. It never says
whether the customer's app is up, and never calls an app safe.

The first match in this order wins, so a project never reads better than it is:

| State | When |
| --- | --- |
| Stopped | A removal took effect, a person disconnected Supabase, or billing does not let the poller visit |
| Not monitoring (access) | Supabase access was revoked there |
| Starting | No window checked yet and the project is under 15 minutes old |
| Not monitoring | No window was checked in the last 15 minutes. The cause comes from the newest finished poll, if that poll is recent |
| No traffic seen | The newest 60 counted windows held no request (the log gap of #133), after earlier traffic or never any |
| Partly monitoring | At least one of the five detectors lacks its input |
| Monitoring | Logs are fresh and every detector has its input |

- **Logs checked through** is the end of the newest `ok` window. A failed or running poll does not
  move it, unlike `last_polled_at`.
- One failed poll is not an alarm. The status changes when the logs are 15 minutes behind.
- The project dashboard also shows the four links a detection passes through: Supabase connection,
  logs, attack checks, alert emails. Each blind check is listed with its reason.
- Alert emails read "delayed" when a new incident that should have emailed still waits after 10 minutes.

A detector is blind when:

| Reason | Detectors |
| --- | --- |
| The RLS policies never loaded (decision 024) | `cross_tenant` |
| 3 or more of the newest 60 polls saw REST traffic with an empty caller field, and none saw a caller (#130) | `cross_tenant`, `service_role_misuse` |
| 3 or more of the newest 10 polls could not check all the traffic they saw (decision 051) | any |
| The posture scan never read the catalog, or not for 48 hours | `exposed_read`, `rpc_exposure`, `storage_listing` |

## The overview

The workspace overview (#231) opens with one line on how many projects are monitored, then lists the
projects in three groups, before the open incidents. The worst comes first inside each group.

| Group | Projects |
| --- | --- |
| Not monitored | Not monitoring, then Stopped, even when they have open incidents |
| Needs attention | Open incidents, Partly monitoring, No traffic seen, or a posture or cross-tenant line that warns |
| Nothing new | The rest, Starting included |

## Emails when monitoring stops and recovers

After 30 minutes in which every poll failed, the project's alert recipients get "Supahound cannot
check <project>": since when, why, and who has to act. When the logs are fresh again they get
"Supahound is checking <project> again", with any span of logs that was never read. At most one
such pair in 6 hours; none when alert emails are off. Revoked access keeps its own email (decision
037). The rules and the reasons are in [decision 054](../decisions/054-outage-email.md).

## How it works

| Piece | File |
| --- | --- |
| The facts, read in one query with the project list | `listProjects` in `packages/core/src/db/repo.ts` (`ProjectSummary.monitoring`) |
| The state and its cause (pure; clock and billing mode passed in) | `packages/core/src/status/monitoring.ts` |
| Every word on the pages | `apps/web/lib/status.ts` |
| The overview's groups and its summary line | `apps/web/lib/overview.ts` |
| The panel and the overview's status word | `apps/web/components/MonitoringStatus.tsx` |
| When the emails go out | `packages/core/src/poller/outageEmail.ts`, called at the end of `pollProject` |
| Their state and facts | `packages/core/src/db/outage.ts` (`projects.outage_since`, `outage_notified_at`) |
| Their words | `packages/core/src/status/email.ts` |

A poll `error_code` this version does not know reads as a failure on Supahound's side.

## Known limits

- After ownership first loads following repeated failures, a quiet project can list detector 2 as
  blind for up to 60 more polls: the older runs do not record why detector 2 was skipped.
- If the poller itself stops, no email goes to customers. The staff heartbeat (#133) covers that.

## Tests

`packages/core/test/monitoring.test.ts` (states), `test/db/monitoring.test.ts` and
`test/db/heartbeat.test.ts` (facts), `apps/web/test/status.test.ts` (wording), UAT-W56. Emails:
`packages/core/test/db/outageEmail.test.ts` (whole polls), `test/statusEmail.test.ts` (wording).
