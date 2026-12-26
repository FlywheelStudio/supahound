# Monitoring status

Issue #212. Built 2026-12-25. No migration: every fact was already stored.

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

## How it works

| Piece | File |
| --- | --- |
| The facts, read in one query with the project list | `listProjects` in `packages/core/src/db/repo.ts` (`ProjectSummary.monitoring`) |
| The state and its cause (pure; clock and billing mode passed in) | `packages/core/src/status/monitoring.ts` |
| Every word on the pages | `apps/web/lib/status.ts` |
| The panel and the overview's status word | `apps/web/components/MonitoringStatus.tsx` |

A poll `error_code` this version does not know reads as a failure on Supahound's side.

## Known limits

- After ownership first loads following repeated failures, a quiet project can list detector 2 as
  blind for up to 60 more polls: the older runs do not record why detector 2 was skipped.
- Nothing emails the customer when monitoring stops, except for lost access (decision 037).

## Tests

`packages/core/test/monitoring.test.ts` (states), `test/db/monitoring.test.ts` and
`test/db/heartbeat.test.ts` (facts), `apps/web/test/status.test.ts` (wording), UAT-W56.
