# WIP: Continuous Detection Validation (CDV)

Scheduled, authorized, synthetic probes that prove a customer's own detectors fire — and flag the
probes that succeed in silence as coverage gaps. The defensive answer to the "continuous
red-teaming" question (decision 051). No ARTEX. No abliterated model.

## Status — 2026-12-08

**Planning only. No code written.** This doc and decision 051 are the whole deliverable so far. The
build waits on Erik's go-ahead and a branch.

## Goal

A customer turns CDV on for a project. On a schedule, CDV runs a fixed catalog of known-safe probes
against seeded test identities in an isolated schema, then checks that each probe raised its matching
incident. The Detection-health panel shows per-detector pass / fail, last run, and any silent success
in red.

## Approach

- **Probe = detector, one-to-one.** Start with detectors 2, 4, 11, 12 and the posture scan
  (decision 038). Each probe is a static, reviewed query, not a model composition.
- **Authorization first.** Reuse decision 016's backbone: proven ownership, scope-lock, denylist.
  CDV never reaches a target the scan funnel would refuse.
- **Isolation.** The customer provisions a test schema and seeded identities. No probe reads or
  writes a real row.
- **No new service.** A due CDV run is one more job on the existing `apps/poller` cron and queue.
- **Report, do not alert.** Results go to the project's owners on a panel; CDV emits no
  customer-facing incident email.

## Files expected to change

- `supabase/migrations/` — new migration: `cdv_schedules`, `cdv_runs`, `cdv_results`. Every table
  carries `tenant_id`, forced RLS, the tenant-isolation policy, and `(tenant_id, id)` FKs, like every
  other tenant table.
- `packages/core/src/cdv/` — `catalog.ts` (probe definitions), `runner.ts` (runs a probe against the
  isolated schema under the authorization backbone), `matcher.ts` (links a run to the incident it
  should have raised), and repositories in `packages/core/src/db/`.
- `apps/poller/` — enqueue due CDV runs from the existing cron; a queue consumer runs them.
- `apps/web/app/` — Detection-health panel per project: pass / fail, last run, coverage gaps.
- Coming-soon registry (decision 021) — a CDV entry tied to the issue, until it runs live.

## Tests expected

- `catalog` — every probe names an existing detector; no orphan probes.
- `runner` — a probe never leaves the seeded schema; denylist and scope-lock refuse an out-of-scope
  target.
- `matcher` — a raised incident passes; a silent success is a coverage gap.
- RLS on the three new tables, in `db/isolation.test.ts`, authorized and unauthorized paths.
- Happy-path E2E: turn CDV on, run once, read the panel, tear down.

## Open questions (for Erik)

1. **Scope.** Detection-validation only (every probe must match an existing detector), or broader
   proactive RLS/config scanning as well? Decision 051 assumes the narrow scope.
2. **Who provisions the isolation.** A guided migration supahound ships, or the customer's own test
   schema by convention?
3. **Legal gate.** Active probes write to a live project. Confirm they wait on the same legal review
   as the scan funnel's active milestone before going public.
4. **Branch.** Open `feature/continuous-detection-validation` off `develop` when the build starts.

## Blockers

- Erik's go-ahead and scope answer (question 1).
- Legal review before any active probe goes public (question 3), same gate as the scan funnel.
