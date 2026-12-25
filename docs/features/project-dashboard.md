# Project dashboard

Issue #219, on top of the monitoring status (#212). Built 2026-12-25. No migration.

## What it shows, in order

1. **Monitoring status** ([service-status.md](service-status.md)). "No open incidents" means nothing
   when monitoring is down, so this comes first.
2. **Open incidents**, worst first, top 5. When the project is not monitored, the list says what time
   it covers. When it is empty, it says when the last incident was active, and that Supahound looks
   for specific patterns only.
3. **Last 24 hours**: edge-log requests per clock hour (UTC).
4. **Posture**.
5. **Last 30 days**: requests seen and incidents opened.

Plan and price are on Settings → Plan & billing. On phones the navigation opens from a Menu button.

## The chart

- Each hour is checked, partly checked, not checked, or before the project was added. An unchecked
  hour is hatched, never an empty bar.
- The last 15 minutes are not counted as missing: windows normally end a few minutes behind.
- Only `ok` runs count. A window that crosses an hour is split by time. A window longer than an hour
  (the catch-up after an outage) is spread evenly, and its hours say "about".
- A run whose requests were not counted reads "requests not counted", not zero.
- It is HTML and CSS, with no script and no chart library. "Show as a table" holds the same numbers.

## How it works

| Piece | File |
| --- | --- |
| Hourly sums and 30-day incident numbers | `packages/core/src/db/activity.ts` |
| Bar states and words (pure) | `apps/web/lib/activity.ts` |
| Chart | `apps/web/components/ActivityChart.tsx` |
| Phone menu (a checkbox, so it works without script) | `apps/web/components/Shell.tsx` |

## Tests

`packages/core/test/db/activity.test.ts`, `apps/web/test/activity.test.ts`, UAT-W57, UAT-W58.
