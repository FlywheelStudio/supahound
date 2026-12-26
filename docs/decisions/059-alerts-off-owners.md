# 059: Only Owners and Admins can turn a project's alert emails off

Date: 2026-12-26 · Issue #237 · Amends 030 (alert threshold) and 036 (project roles)

## Context

"Off" silences every alert of a project, critical ones included, for everyone on it. Editors could choose
it, and nothing recorded the change. Marking one table public needs an Owner or Admin (decision 045).

## Decision

1. **"Off" needs an Owner or Admin.** Editors keep the other four levels and can turn emails back on. They
   do not see "Off" in the list, and the page says who can choose it.
2. **The database refuses it too**, with a trigger, as for scheduling a removal (decision 042).
3. **Every change of level is audited** as `detection_setting`, with the old and new level and who changed it.
4. A project that is already off stays off.

## Alternatives considered

- **Remove "Off".** Rejected: some teams read the dashboard instead.
- **Take the whole setting from Editors.** Rejected: "Critical only" still emails what matters most.
