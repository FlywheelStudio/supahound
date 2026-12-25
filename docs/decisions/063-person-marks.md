# 063: An Owner can mark one person's customer lookups normal

Date: 2026-12-26 · Issue #246 · Amends 061; builds on 062

## Context

Support staff who open one customer's records look the same in the logs as a user reading someone else's
data. The alert is usually critical, and decision 061 offers no mark for a critical incident. The only
answer left was to turn the project's emails down, which hides real leaks too.

## Decision

1. **One person, one table, 90 days.** The mark ends, reminds, is listed and is announced like the others in 062.
2. **Owners only**, to make it and to keep it. The database enforces it. An Admin may remove it, which only
   brings alerts back.
3. **The Owner enters the person's Supabase user ID**, and it must match the incident. Supahound shows an
   alias only, so without this an Owner could mark a stranger. The mark stores a fingerprint, not the ID.
4. **Only single lookups are covered:** a read, filtered to one other person, on one table, that Supahound
   understood in full. A change, a wide filter, several people, a second table or a table that the posture
   scan shows as exposed always alerts.
5. **100 or more lookups in one check always alert**, and are not offered.
6. **This is the only mark a critical incident offers.** A leaked key still offers none.
7. **Detection stays on.** The findings are stored and the incident reads "Marked normal".

## Alternatives considered

- **Lower the severity for people who look like staff.** Rejected: Supahound can't tell who is staff.
- **Mark a whole role or every table.** Rejected: one stolen staff account would then read everything unseen.
- **Let Admins do it.** Rejected: this mark covers customer data, so it belongs to the person who answers for it.

## Consequences

- If a marked person's account is stolen, slow single lookups on that table do not email until the mark
  ends or is removed. The incidents still show in the dashboard. The page says what stays quiet.
- The detector's evidence gains `otherTables`, a count. Findings stored before it are never covered.
- One additive migration, `20261226050000_person_marks.sql`, applied before the code.
