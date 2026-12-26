# 064: Unusually large reads: rows per caller and hour against the project's own normal level

Date: 2026-12-26 · Issue #248 (part of #28) · Builds on 005 (structured evidence), 036 (project roles), 038 (posture)

## Context

Detectors 2, 4, 11 and 12 ask who calls and what they may see. None asks how much a caller reads. A
copy of a database made with a valid key or account is mostly a question of amount.

## Decision

1. **Detector 14, `read_volume`.** It counts the rows each caller reads in one clock hour. A caller is
   the service key on one network (detector 4's actor) or one signed-in user. Anon bulk reads stay
   with detector 11.
2. **Rows come from `Content-Range`** on successful table reads and function calls. The rollup already
   holds it, so the detector sends no new logs query. A template that spans more than one hour is
   split evenly, so a catch-up poll does not look like a spike.
3. **Totals live in Postgres.** `read_volume_hours` adds up the polls of an hour. It is written in the
   poll's own save transaction, so a poll that fails and runs again counts once. The caller is stored
   as a fingerprint, never as a user ID or a network name. A caller that reads fewer than 1,000 rows
   in a poll is not stored. Rows are deleted after 29 days, and with the project.
4. **Limits, in rows an hour.**

   | Caller | First 3 days | After that |
   | --- | --- | --- |
   | Service key, per network | 1,000,000 | 100,000, or 3 times its normal level if that is higher |
   | Signed-in user | 250,000 | 50,000, or 3 times the normal level of the busiest users if that is higher |

5. **The normal level** is the busiest hour of the third busiest day in the 28 days before today. A
   job that runs on 3 days becomes normal without a setting; one unusual day does not. Signed-in users
   share one level, because users come and go.
6. **Severity.** High for a service key, medium for a signed-in user, one step more at 10 times the
   limit. The usual rules follow: one incident per actor, one page, repeat suppression (decision 050).
7. **Evidence** is counts and enums: caller kind, rows in the hour, the limit, the normal level, ASN
   and network type.

The numbers are first estimates from synthetic traffic. Tune them on dogfood projects.

## Alternatives considered

- **Response bytes.** They would cover more kinds of traffic, but we have not confirmed on live logs
  that the size header is filled.
- **A second logs query for hourly totals.** Rejected: the logs endpoint allows few queries a minute,
  and the rollup already holds the rows.
- **One fixed limit.** Rejected: a nightly export of a large app would alert every night.
- **Standard deviations from the mean.** Rejected: a few days of history give no stable deviation, and
  "3 times the normal level" is easy to explain in an alert.

## Consequences

- A new project can get an alert for a large job it always ran, until the job has run on 3 days.
- Apply migration `20261229000000_read_volume.sql` before the poller that comes with it.
