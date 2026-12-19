# 051: Continuous Detection Validation — authorized self-testing, not an offensive agent

Date: 2026-12-08 · Issue: not yet filed · Builds on 016 (scan funnel authorization backbone), 026
(leak-path probes), 038 (posture scan), 044 (security events), 045 (detection settings)

## Context

A public question (Chris Lu, early December 2026) asked whether anyone runs a continuous
red-teaming *service* built on **ARTEX** and an **abliterated model**. He noted the idea is discussed
often but has no working commercial example. The gap is real. So is the reason it is empty: that
specific stack is the attacker stack, not a defensive one.

- An **abliterated model** is an open-weight model with its refusal direction projected out of the
  weights. It no longer declines to write exploit code or walk an operator through an intrusion.
  Attackers choose it because it runs locally, keeps no safety logs, and enforces no provider policy.
- **ARTEX** is a multi-agent offensive framework. Its public repo was pulled after forks were used
  in real attacks on financial institutions and drew FBI alerts.

Supahound detects abnormal Supabase traffic. It reads edge logs read-only, through scope-locked
OAuth, and never touches a customer's rows. Its scan funnel (decision 016) is authorization-first:
nothing active runs until a domain is proven-owned and scope-locked, and a denylist blocks
government, military and platform targets. Building on ARTEX and an uncensored model would invert
every one of those properties. We will not do it.

The defensible version of Chris's gap is **continuous, authorized self-testing**: prove, on a
schedule, that a customer's own detectors fire — and surface the probes that succeed in silence,
because a silent success is a real hole.

## Decision

Build **Continuous Detection Validation (CDV)**: scheduled, authorized, synthetic probes that run
against a customer's own connected project and confirm each probe raises the matching incident.

1. **A curated probe catalog is the intelligence, not an autonomous agent.** Each probe is a
   known-safe query mapped one-to-one to an existing detector:
   - Detector 2 (cross-tenant read) — seeded test identity A reads seeded identity B's rows.
   - Detector 4 (`service_role_misuse`) — a service-role call from a browser origin.
   - Detectors 11 and 12 (anon reads, exposed `SECURITY DEFINER` functions) — an anon call to a
     seeded exposed surface.
   - Posture scan (decision 038) — a seeded table left without RLS, confirmed as a finding.
   No model drives the probes. The catalog is version-controlled and reviewed like detector rules.

2. **CDV rides the decision 016 authorization backbone.** A project runs CDV only after proven
   ownership and scope-lock, with the same denylist. No probe reaches a target the scan funnel would
   refuse.

3. **Probes run against isolation the customer provisions.** A dedicated test schema and seeded test
   identities. No probe reads or writes a real user's row. The probe set is fixed; CDV never composes
   new queries at run time.

4. **Reuse the poller; add no service.** A due CDV run is one more job on the existing cron and queue
   (`apps/poller`). This keeps decision 019's three-branch build and holds the standing "no new
   services" rule.

5. **A probe result is a validation, not an incident.** CDV writes to its own tables and matches each
   run to the incident it should have raised. A probe that raises its incident passes. A probe that
   succeeds without an incident is a **coverage gap**, shown red on a Detection-health panel in
   `apps/web`. CDV never emits a customer-facing alert; it reports to the project's own owners.

6. **Opt-in, rate-limited, logged, killable.** Off by default, per project. Every run is audited like
   a `detection_setting` change (decision 045). An owner stops a run mid-flight. A documented teardown
   removes all seeded test data.

7. **No ARTEX, no abliterated model.** If adaptive probe generation is ever wanted, it uses a
   safety-aligned model under the ZDR module (decisions 005, 043), constrained to the customer's own
   authorized, scope-locked project. The static catalog ships first and is enough.

## Alternatives considered

- **A continuous red-teaming service on ARTEX + an abliterated model (the tweet's stack).** Rejected
  outright. It means hosting jailbroken weights whose defining property is "no guardrails" and wrapping
  a product around a framework with a record of real-world attacks. A defensive label does not change
  what the infrastructure is. This decision records the rejection so the reasoning is on file.
- **An autonomous LLM red-team agent with a safety-aligned model.** Deferred, not refused. It adds
  cost and a larger blast radius for little gain over a curated catalog at this stage. Point 7 leaves
  the door open under the authorization backbone and the ZDR module.
- **Probe production data directly.** Rejected. It risks real rows and muddies the customer's own
  incident timeline. Isolation (point 3) is non-negotiable.
- **A one-shot scan only.** That is the existing scan funnel (decision 016). CDV is its continuous
  complement — the always-on proof that detection still works, which is exactly the "continuous, not
  one-time" need Chris named.

## Consequences

- CDV writes to a customer's live project (seeded test data in an isolated schema). That triggers the
  shared-environment write rule: active probes need legal review before they go public, the same gate
  the scan funnel's active milestone already waits on.
- CDV ships behind a feature flag and sits in the Coming-soon registry (decision 021), tied to its
  issue, until it has run against live traffic.
- Detection health becomes a sellable property: a customer can show, on a schedule, that supahound
  still catches the attacks it claims to. That answers Chris's gap defensibly, where the offensive
  stack cannot.
