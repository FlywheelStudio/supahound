# 056: A setup check page, and a test alert sent by the poller

Date: 2026-12-25 · Issue #226 · Builds on [030](030-incident-alert-email.md) and issue #212

## Context

After the picker, a new customer stayed on the project list with a one-line notice. Nothing showed the
first checks finish, and nobody knew if an alert email would arrive before the first real one.

## Decision

1. **Adding a project opens its Setup check page.** It uses the dashboard's monitoring status (#212), so
   the two never disagree, and adds the first security scan and a test alert. It refreshes itself
   while something is starting. It says "You are being monitored" only when every check works and
   the test alert is confirmed.
2. **The project's poll sends the test,** at the point where a real alert goes out: same Worker, same
   sender, same mail binding. The web Worker sends from another address, so a test from there would
   prove less. The cost is a wait of up to about 2 minutes.
3. **To yourself only.** Anyone with a role on the project may ask. The address comes from the verified
   session. One test per person per project every 5 minutes; a test not sent within an hour is dropped.
4. **A press confirms it, not a visit.** The link in the email opens the page signed in, and the button
   there confirms. A mail scanner that follows the link confirms nothing. The link's test ID is
   only in the email, and works only for the person who asked.
5. **One table,** `alert_tests`: the newest test per person per project, no address. RLS lets a person reach
   only their own row.

## Alternatives

- **Send from the web Worker at once:** faster, but from a sender that real alerts do not use.
- **A fake incident:** would put invented data in the incident history.
