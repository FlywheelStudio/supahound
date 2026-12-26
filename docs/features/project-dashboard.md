# Project dashboard

Issue #219, on top of the monitoring status (#212). Built 2026-12-25. Time monitored and alerts
emailed came with #242 (migration `20261227010000_alert_email_index.sql`, an index).

## What it shows, in order

1. **Monitoring status** ([service-status.md](service-status.md)). "No open incidents" means nothing
   when monitoring is down, so this comes first.
2. **Open incidents**, worst first, top 5. When the project is not monitored, the list says what time
   it covers. When it is empty, it says when the last incident was active, and that Supahound looks
   for specific patterns only.
3. **Last 24 hours**: edge-log requests per clock hour (UTC).
4. **Posture**.
5. **Last 30 days**: time monitored, requests seen, incidents opened and alerts emailed.

Plan and price are on Settings → Plan & billing. On phones the navigation opens from a Menu button.

## The chart

- Each hour is checked, partly checked, not checked, or before the project was added. An unchecked
  hour is hatched, never an empty bar.
- The last 15 minutes are not counted as missing: windows normally end a few minutes behind.
- Only `ok` runs count. A window that crosses an hour is split by time. A window longer than an hour
  (the catch-up after an outage) is spread evenly, and its hours say "about".
- A run whose requests were not counted reads "requests not counted", not zero.
- It is HTML and CSS, with no script and no chart library. "Show as a table" holds the same numbers.

## The 30-day numbers (#242)

- **Time monitored** is the share of the last 30 days, or since the project was added, whose logs were
  checked. It rounds down, so 100% means no gap. Time while Supabase was disconnected counts as not
  checked. The newest 15 minutes are left out, as in the chart.
- **Alerts emailed** counts incident alerts that reached at least one person. An alert that got worse
  and emailed again counts twice. Suppressed repeats, failed sends and the emails about monitoring
  itself (decision 054) do not count.
- Both are read from `poll_runs` and `audit_log` on each visit, with no summary table: a month of
  one-minute polls (43,000 rows) and 86,000 audit rows took about 40 ms together on a local Postgres 16.

## How it works

| Piece | File |
| --- | --- |
| Hourly sums and 30-day numbers | `packages/core/src/db/activity.ts` |
| Bar states and words (pure) | `apps/web/lib/activity.ts` |
| Chart | `apps/web/components/ActivityChart.tsx` |
| Phone menu (a checkbox, so it works without script) | `apps/web/components/Shell.tsx` |

## Tests

`packages/core/test/db/activity.test.ts`, `apps/web/test/activity.test.ts`, UAT-W57, UAT-W58.
