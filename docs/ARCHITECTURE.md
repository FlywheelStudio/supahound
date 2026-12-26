# Architecture

Updated 2026-11-12.

Supahound reads a customer's Supabase edge logs through read-only OAuth scopes. It runs
deterministic detectors on them every minute and groups findings into incidents per actor. A model
with zero data retention (ZDR) only writes the plain summary. Everything runs on Cloudflare Workers.
Supahound's own data lives in its own Supabase Postgres, reached through Hyperdrive (decision 008).

Where the PRD and a decision record disagree, the decision record wins. The PRD still names
Hetzner + Coolify, GPT-6 Luna and the slug `claude-haiku-5-5`. Decisions 008 and 011 replace all three.

## System

```mermaid
flowchart LR
  subgraph Customer["Customer's Supabase org"]
    LOGS["Edge logs<br/>(analytics endpoint)"]
    CAT["pg_policies, advisors<br/>(read-only SQL)"]
  end

  subgraph CF["Cloudflare"]
    CRON["Poller Worker: cron<br/>every minute"] -->|one message per project| Q[["Queue<br/>(DLQ, 3 retries)"]]
    Q --> CONS["Poller Worker: consumer<br/>pollProject()"]
    WEB["Web Worker<br/>Next.js via vinext"]
    EMAIL["Cloudflare Email Service"]
    GW["Vercel AI Gateway<br/>ZDR on every call"]
  end

  subgraph SB["Supahound's Supabase"]
    AUTH["Supabase Auth<br/>magic links"]
    PG[("Postgres, schema supahound<br/>forced RLS")]
  end

  CONS -->|OAuth token, analytics:read| LOGS
  CONS -->|database:read| CAT
  CONS -->|structured features only| GW
  CRON -->|scheduler role, IDs only| PG
  CONS -->|app role, withTenant| PG
  WEB -->|app role, withTenantForUser| PG
  WEB --> AUTH
  AUTH -->|Send Email Hook, signed| WEB
  WEB --> EMAIL
```

Both Workers reach Postgres through Hyperdrive with query caching off. Each request or queue
message creates its own `pg` pool. Workers never share I/O across requests.

## Packages

| Path | Runs on | Purpose |
| --- | --- | --- |
| `packages/core` | Node and workerd | All logic: detectors, tenancy, vault, incidents, explainer, poller, OAuth, CLI |
| `apps/poller` | Cloudflare Worker | Cron → queue → `pollProject`, through two Hyperdrive configs |
| `apps/web` | Cloudflare Worker | Next.js App Router via vinext: sign-in, onboarding, overview, Supabase connect, Send Email Hook |
| `apps/log-sink` | Cloudflare Worker | Tail consumer of web and poller: their own events to R2 for 90 days, personal data dropped (decision 047) |
| `supabase/migrations` | Postgres 17 | Schema `supahound`, roles, forced RLS |

`packages/core` exports its TypeScript source directly (`"./*": "./src/*.ts"`). The apps import it
by path, such as `@supahound/core/db/repo`. No build step sits between them.

## One poll, step by step

`packages/core/src/poller/pollProject.ts`. Transactions stay short and never span an external call.

1. **Claim.** A conditional update takes the project row lock. A second worker gets
   `claimed_elsewhere` and skips. Runs stuck in `running` for more than 10 minutes become
   `unable_to_assess` / `worker_lost`.
2. **Window.** It starts where the last `ok` run ended and ends at floor(now − 120 s) to the minute.
   The window is capped at 24 hours (`window_truncated`). Windows never overlap, so no request is
   counted twice. A log that lands more than 120 s late is missed.
3. **Token.** The vault opens the connection's sealed OAuth token. The poller refreshes it under the
   connection's row lock when it is near expiry.
   **Ownership.** On the first poll, then every 24 hours (1 hour after a failure), the poller audits
   and runs `POLICIES_SQL` on the read-only SQL endpoint and stores the owner columns (decision 024).
   A failed read keeps the last good map and never fails the poll.
   **Posture.** On the first poll, daily, 1 hour after a failure and on Scan now, the poller audits
   and runs `POSTURE_SQL` (catalog only) and calls the Security Advisor, in parallel. Each source
   that succeeds replaces its findings (decision 038). It never fails the poll.
4. **Audit, then query.** The SQL hash goes to `audit_log`. Then one ClickHouse query rolls the
   window up by request template (`packages/core/src/logs/sql.ts`). Supabase returns rollups, not raw rows.
   Anon traffic is left out, except anon GET/HEAD on the tables the stored posture shows readable by
   anon (at most 200 plain identifiers, issue #132). The SQL is fixed before that poll's posture scan, so
   a new scan's tables are watched from the next poll. Tables an Owner or Admin marked intentionally
   public (`public_tables`, decision 045) are dropped from that list, so their reads are never fetched;
   a mark or unmark takes effect from the next poll.
   The rollup keeps the busiest `ROLLUP_LIMIT` (5000) templates and the poller asks for one more. A
   full answer has dropped templates: anon ones first, then signed-in, then service-role. When only
   anon rows could be missing, the run is `ok` and lists the three anon detectors as unassessed.
   Otherwise the poller shortens the window, keeping its start, and asks again (at most
   `MAX_ROLLUP_QUERIES`, 4, queries a poll; the last asks for one minute). The run then covers that
   window and the next poll continues from its end. If one minute alone is full, its findings are
   saved, the run is `unable_to_assess` with `rollup_partial`, and the next poll goes on (issue #129,
   decision 051). Free-text fields are cut at `MAX_FIELD_BYTES`; a cut query string marks
   `cross_tenant` unassessed.
   A window whose poll crashes is recorded (`poll_crashed`) and tried again shorter; a single minute
   that crashed `MAX_WINDOW_ATTEMPTS` times is recorded as `window_skipped` and the poll goes on.
   Anon calls to `/rest/v1/rpc/<fn>` are kept too, for the functions the stored posture shows as
   SECURITY DEFINER and anon-executable (at most 200 plain identifiers, issue #131), on the same
   next-poll basis. Anon calls to Storage's list endpoint (`/storage/v1/object/list/`, one fixed
   prefix whatever the bucket) are kept too (#157). Signed-in calls to definer functions need no
   branch: every REST call with a user subject is already in.
   A second query (`pollCountSql`) counts the window's edge-log requests into
   `poll_runs.edge_requests`, and its `/graphql/v1` calls by anon and by authenticated into
   `graphql_anon_calls` and `graphql_authenticated_calls` (#157): three numbers, never a row. Its
   hash is in the same audit row. A failed count leaves them NULL. The project page shows a **log
   gap** when the newest 60 counted windows are all zero after earlier traffic (issue #133); the
   Posture page shows GraphQL findings only for a role with calls in the last 7 days (decision 038,
   addendum of #157).
5. **Detect.** Rows become `EdgeEvent`s (`logs/event.ts`; field paths only in `config/fields.ts`).
   Detector 2 checks cross-tenant access. If no ownership map has ever loaded, detector 2 does not
   run and the run lists it in `unassessed_detectors`. Detector 4 checks service-role misuse.
   An empty rollup is checked with one count query: REST traffic with no subject or role filled
   lists both detectors in `unassessed_detectors`, not zero findings (issue #130). REST traffic
   whose only auth signal is a key kind (below) lists detector 2 alone: a user subject only comes
   from a JWT (#154).
   **New API keys (#154).** `sb_secret_` and `sb_publishable_` keys are not JWTs, so their requests
   fill no `request.sb.jwt.*` field. Edge logs carry the first 15 characters of the `apikey` and
   Authorization headers instead (`request.sb.apikey.{apikey,authorization}.prefix`, seen live
   2026-11-22). That prefix holds key material, so it never leaves Supabase: the SQL maps it to a
   key kind (`secret`, `publishable`, `jwt`, `none`, `other`) inside ClickHouse (`keyKindSql`) and
   selects and groups by the kind only. `effectiveRole` reads the JWT role first, then the legacy
   key's role, then the kind: `secret` is service_role, `publishable` is anon. The rollup's
   service-role branch and its anon branches (table reads, RPC, Storage, GraphQL counts) read roles
   the same way. Detector 4's evidence names the key kind.
   A detector 2 finding on a table that posture shows exposed is raised one step (decision 038).
   `detectors/exposedRead.ts` (#132) flags anon reads of those anon-readable tables, one finding per
   table, ASN and caller class (actor `anon:asn:<n>`): rows from a critical-posture table rate high,
   1,000 rows or more in one poll critical; elsewhere low, or medium for 1,000 rows or more. It never
   sees a table marked intentionally public (decision 045).
   `detectors/rpcExposure.ts` (#131) flags anon calls to those functions, one finding per function,
   ASN and caller class (actor `anon:asn:<n>`): medium, or high (signal `rpc_burst`) at the project's
   RPC burst threshold or more in one poll. The threshold is `projects.rpc_burst_hits`: default 100,
   10 to 10,000, set by the project's Owners, Admins and Editors on its Notifications page; the
   finding records it as `burstThreshold` (decision 045).
   It also records signed-in calls to functions posture shows authenticated-executable (#157):
   always low, actor `definer:fn:<name>` (the function, never the user, so it never stacks onto a
   user's incident and never pages), evidence counts the distinct users.
   `detectors/storageListing.ts` (detector 13, #157) flags anon list calls per bucket, ASN and
   caller class: medium for a bucket posture flags `public_bucket_allows_listing`, high at 100 list
   calls in one poll; low for any other bucket, which evidence names only by fingerprint.
   Low signed-in definer calls and low anon listings of unflagged buckets are dashboard-only: they
   show in incidents and history but never email, at any alert threshold (`dashboardOnly`).
6. **Group.** The incident engine (`incidents/engine.ts`) groups findings per tenant + project +
   actor, in a 15-minute window. It pages on a new incident at high or above, or on an escalation to high.
   Activity after a person marked the incident fixed opens a new one (decision 052).
7. **Explain.** `explainer/features.ts` rebuilds a whitelist of structured features and replaces
   actor IDs with aliases. `explainer/llm.ts` calls Haiku 5.5, then Grok 4.20 non-reasoning, then
   template text. The validator rejects any number or entity not in the evidence. An incident is
   explained when the engine pages it, or when it will email and is new or changed severity.
8. **Record.** The run ends as `ok` or `unable_to_assess` with an error code. A Supabase failure
   never reads as an all-clear.
9. **Email.** After the save, `sendPendingAlerts` emails each open incident at or above the
   project's threshold that has not been emailed at its severity, one email per member, and marks it
   (decision 030; `alerts/email.ts` renders it). On a new
   project's first day, medium and low ones wait for one summary (decision 060). A failed send stays pending for the next poll.
   People who may mark incidents fixed get their own one-use link (decision 052).
   Owners and Admins also get a link to the "This is normal for my app" page; it needs sign-in
   (decision 061), and for one person's lookups only Owners do (decision 063). Incidents fully covered by marks are not open and do not email.

**Heartbeat** (issues #133 and #159, `poller/heartbeat.ts`). Two crons check Supahound's own
polling through the scheduler role, which reads `poll_runs (status, finished_at)` and no other
column: aggregates only. Each owns one check and emails `SUPAHOUND_STAFF_ALERT_EMAIL`:

- **Stale**, on the web Worker's cron (`apps/web/worker/index.ts`, `lib/heartbeat.ts`): no run has
  finished for 15 minutes while projects are due. It runs outside the poller, so a dead poller cron
  is still reported.
- **Failing**, on the poller's cron: half of the last hour's runs (10 or more) could not assess.

The throttle keeps no state: in each 6-hour slot only the first breached minute emails. Neither cron
can see whether the other has emailed, so one owner per check is what keeps a slot to one email per
condition. A dead web cron leaves staleness unreported; `docs/self-hosting.md` names the external
check that covers it.

## Detection rules

`packages/core/src/detectors/rules.ts` gives each detector signal a stable rule ID, MITRE ATT&CK
techniques (Enterprise v20.1), OWASP API Security Top 10 2023 categories, a confidence and the
known false positives. Rule IDs are derived from a finding's or incident's detector and signals
(`findingRuleIds`, `incidentRuleIds`), so nothing new is stored. IDs are never renumbered or reused.

| Rule | Detector / signal | ATT&CK | OWASP API | Confidence |
| --- | --- | --- | --- | --- |
| SH-D2-001 | cross_tenant / other_owner | T1078 | API1 | high |
| SH-D2-002 | cross_tenant / all_but_self | T1078, T1213 | API1 | high |
| SH-D2-003 | cross_tenant / excludes_other | T1078, T1213 | API1 | medium |
| SH-D2-004 | cross_tenant / pattern | T1078, T1213 | API1 | medium |
| SH-D2-005 | cross_tenant / range | T1078, T1213 | API1 | medium |
| SH-D2-006 | cross_tenant / any_owner | T1078, T1213 | API1 | medium |
| SH-D2-007 | cross_tenant / posture_exposed | T1078, T1213 | API1, API8 | high |
| SH-D4-001 | service_role_misuse / browser_caller | T1552.001, T1078.004 | API8, API5 | high |
| SH-D4-002 | service_role_misuse / mobile_app_caller | T1552.001, T1078.004 | API8, API5 | high |
| SH-D4-003 | service_role_misuse / non_hosting_network | T1078.004, T1552 | API2 | medium |
| SH-D4-004 | service_role_misuse / manual_tool | T1078.004 | API2 | low |
| SH-D4-005 | service_role_misuse / new_network | T1078.004 | API2 | low |
| SH-D11-001 | exposed_read / exposed_table_read | T1190, T1213 | API8, API1 | medium |
| SH-D11-002 | exposed_read / rows_returned | T1190, T1213 | API8, API1 | medium |
| SH-D11-003 | exposed_read / bulk_read | T1190, T1213 | API8, API1 | high |
| SH-D12-001 | rpc_exposure / definer_rpc_call | T1190 | API5, API8 | medium |
| SH-D12-002 | rpc_exposure / rpc_burst | T1190 | API5, API8 | high |
| SH-D12-003 | rpc_exposure / authenticated_definer_call | T1078 | API5 | low |
| SH-D13-001 | storage_listing / anon_bucket_list | T1530 | API8 | low |
| SH-D13-002 | storage_listing / listable_bucket | T1530, T1619 | API8, API3 | medium |
| SH-D13-003 | storage_listing / list_burst | T1530, T1619 | API8, API4 | medium |

A new signal or detector needs an entry: the registry's type fails the typecheck without one, and
`rules.test.ts` checks every signal at runtime. `incidents/ocsf.ts` turns an incident into an OCSF
1.5 Detection Finding (class 2004) for webhooks: a pure function, not yet wired to a transport. It
carries rule IDs, ATT&CK and OWASP tags, severity, counts and times. The actor is a fingerprint (plus
the ASN for the service-role key); the only UUIDs are the incident's own tenant, project and ID.

## Tenant isolation

Decision 004. Six layers, each tested:

| Layer | Where | Test |
| --- | --- | --- |
| Forced RLS on every table, keyed by `app.tenant_id` | `supabase/migrations/` | `core/test/db/isolation.test.ts` |
| `withTenant` / `withTenantForUser` / `withInvite` are the only DB handles; each names its actor, and a transaction without one sees nothing (decision 051) | `core/src/db/tenant.ts`, `user.ts`, migrations | `isolation`, `users`, `roleWrites` |
| Composite `(tenant_id, id)` foreign keys | migrations | `isolation` (mutation checks) |
| Per-tenant token keys: AES-256-GCM, HKDF, AAD bound to tenant + connection | `core/src/vault/` | `vault.test.ts`, `poller.test.ts` |
| In-memory state keyed by `scopeKey`, never by Supabase ref | `core/src/tenancy/scope.ts` | `scope.test.ts` |
| Scheduler role reads IDs only, through column grants (plus `poll_runs` status and finish time, for the heartbeat) | migrations, `poller/scheduler.ts` | `poller.test.ts`, `isolation.test.ts` |

The web app adds a seventh: membership is checked in the same transaction that reads the data. A
non-member gets the same 404 as a missing workspace (E2E UAT-W7). An eighth works inside the tenant
(decision 036): restrictive RLS hides a project's rows from a signed-in user without a role on that
project, and refuses settings and people writes the role does not allow (`people.test.ts`, UAT-W26).
Data controls (decision 037) add restrictive policies too: only a workspace owner closes or reopens,
only owners and admins change or delete a connection, and no transaction deletes a tenant row
(`dataControls.test.ts`). Decision 051 does the same for memberships, billing, connections, projects
and scan domains, and lets only the system write detection data (`roleWrites.test.ts`). A purge is checked against every tenant table in the catalog: the other
tenant's row counts stay the same.

## Security of the monitor

- **Read-only by construction.** OAuth scopes only (`analytics:read`, `database:read`,
  `projects:read`; decision 023). Supahound
  never asks for the service-role key.
- **No attacker text in prompts.** User agents, emails, query values and IPs never reach a model.
  Only `llm.ts` may call a model, and ESLint blocks model imports everywhere else (`zdrGuard.test.ts`).
- **ZDR on every call** (decision 005). `providerOptions.gateway.zeroDataRetention = true` is set
  after any merge, so nothing can override it. A routing report without ZDR discards the output.
- **US providers only** (decision 043). The same frozen options pin `only: ["anthropic", "xai"]`:
  Haiku 5.5 runs on Anthropic's API, the Grok fallback on xAI's, both in the US. No logs or
  derived data ever go to a Chinese model provider, or to any provider not on that list.
- **Web hardening.** Users come only from `getClaims()`. The middleware rejects cross-origin
  non-GET requests and sets `Cache-Control: private, no-store` on signed-in paths. It also sends
  security headers on every response (`apps/web/lib/security.ts`, #143): HSTS, `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy`, a minimal `Permissions-Policy`, and a CSP with a fresh
  nonce per response (`script-src 'self' 'nonce-…'`, `frame-ancestors 'none'`). vinext reads the
  nonce back from that header and puts it on its inline hydration scripts. The Send Email
  Hook checks its Standard Webhooks signature. The OAuth state is single-use, bound to the user and
  the workspace, and stored only as a hash.
- **Security events** (decision 044, ASVS 16.3). Sign-ins, invites, role changes, connections,
  project changes, closing and data deletion, with refusals by role, go to `security_events` in
  the transaction that makes the change; workspace owners read them on Settings → Security log.
  Events with no workspace (CSRF 403, bad hook signature, rejected OAuth state, non-member 404) go
  to Workers logs as one `security_event` line through `opsLog` (and on to R2, decision 047).
- **Logs hold no personal data** (decision 047). See the log inventory below.

## Log inventory

ASVS 16.1.1. Supahound's own Workers write log lines only through `opsLog`
(`packages/core/src/logging/opsLog.ts`). Each line is one JSON object: an event from the table below
and only that event's fields. Field values are checked: UUIDs for `tenant_id` and `project_id`,
lowercase words for `status`, `type` and `reason`, `evt_` IDs for `stripe_event`, numbers and
booleans for the rest. A value that fails its check is left out and counted in `dropped`. No line
holds an email, IP, user agent, token, query string, error text or row content.
`packages/core/test/opsLog.test.ts` fails if any other file in `apps/` or `packages/core/src` calls
`console`, or if an event is missing from this table.

**Where the lines go**

| Destination | What | Retention | Who reads it |
| --- | --- | --- | --- |
| Workers Logs (Cloudflare dashboard, `observability` in each `wrangler.jsonc`) | Every invocation of `supahound-web` and `supahound-poller` with its console lines, and Cloudflare's invocation record (method, URL, status) | 7 days (Workers Paid) | Flywheel staff with access to the Cloudflare account |
| R2 bucket `supahound-logs`, through the tail Worker `supahound-log-sink` (`apps/log-sink`) | One NDJSON line per invocation that logged an event, threw, ended other than `ok` or answered 5xx: time, Worker, trigger, outcome, CPU and wall time, method, scrubbed path (no query; a segment that is not a plain word or UUID becomes `:x`), HTTP status, cron or queue name and batch size, the `opsLog` events (checked again by the sink), exception names with only the plain words of their message, and a count of other console lines, which are dropped. Never headers, bodies, query strings or the `cf` object (client IP, location) | 90 days (bucket lifecycle rule) | Private bucket; Flywheel staff with R2 access in the Cloudflare account |
| Postgres `supahound.security_events` | Security events of a workspace (decision 044): actor, action, target, result; IDs and enums only | 90 days once the workspace stops paying | Workspace owners, through RLS |
| Postgres `supahound.audit_log` | Audit rows per tenant: queries and model calls (structured, append-only) | Not expired; the data job and a purge keep it (decision 037), its retention is a separate decision | Through RLS, per tenant |

Objects are keyed `logs/YYYY/MM/DD/HH/<ms>-<uuid>.ndjson` (UTC). Self-hosters may skip the sink
(docs/self-hosting.md); Workers Logs still holds the lines for its retention.

**Events**

| Event | Worker | Fields | When |
| --- | --- | --- | --- |
| `polls_enqueued` | poller (cron) | `count` | Every minute: project polls put on the queue |
| `usage_enqueued` | poller (cron) | `count` | 00:20 UTC with billing on: usage counts queued |
| `data_jobs_enqueued` | poller (cron) | `count` | 00:40 UTC: data jobs queued |
| `heartbeat` | poller and web (cron) | `status`, `sent`, `failed` | The staff heartbeat found a problem: email sent or throttled |
| `heartbeat_crashed` | poller and web (cron) | none | The heartbeat check threw |
| `poll_done` | poller (queue) | `project_id`, `status` | A project poll finished |
| `poll_crashed` | poller (queue) | `project_id` | A poll threw; its window is tried again |
| `poll_window_skipped` | poller (queue) | `project_id` | One minute crashed every try and was set aside |
| `poll_message_invalid` | poller (queue) | none | A malformed queue message was dropped |
| `rollup_saturated` | poller (queue) | `project_id`, `templates` | One minute alone hit the rollup's row limit |
| `posture_scan_crashed` | poller (queue) | `project_id` | The posture scan threw; the poll goes on |
| `alert_email_crashed` | poller (queue) | `project_id` | Sending incident alert emails threw |
| `usage_counted` | poller (queue) | `tenant_id`, `counted`, `failed` | Daily usage count of one workspace |
| `usage_done` | poller (queue) | `tenant_id` | Usage count and tier update finished |
| `usage_crashed` | poller (queue) | `tenant_id` | Usage count threw; retried |
| `data_job` | poller (queue) | `tenant_id`, `paying`, `purged`, `connections_deleted`, `projects_deleted`, `resolved`, `incidents`, `findings`, `pollRuns`, `oauthStates` | Daily data job: retention and purge counts |
| `data_job_done` | poller (queue) | `tenant_id` | Data job finished |
| `data_job_crashed` | poller (queue) | `tenant_id` | Data job threw; retried |
| `project_notice_email_failed` | web, poller | `project_id`, `failed` | Emails to a project's people about a mark (fixed by email link, normal, or ending soon) did not all send |
| `close_workspace_failed` | web | `tenant_id` | Closing a workspace failed before anything closed |
| `billing_return_failed` | web | `tenant_id` | The Stripe return page could not sync billing |
| `billing_sync_failed` | web | `tenant_id` | A billing sync after a change failed |
| `stripe_webhook_rejected` | web | `reason` (`missing_signature`, `invalid_signature`) | A Stripe webhook failed its signature check |
| `stripe_webhook_failed` | web | `stripe_event`, `type` | A verified Stripe webhook failed to process |
| `email_hook_rejected` | web | `reason` (`malformed_payload`, `unsupported_type`, `send_failed`), `http_status` | The Send Email Hook refused a signed call or could not send (a bad signature is a `security_event`) |
| `security_event` | web | `kind` (one of `TENANTLESS_EVENTS`: `csrf_rejected`, `email_hook_bad_signature`, `oauth_state_rejected`, `non_member`, `no_project_role`, `sign_in_failed`, `invite_token_invalid`), `method`, `reason` | A security event with no workspace to file it under (decision 044); events of a workspace go to `security_events` instead |
| `sign_in_record_failed` | web | none | A verified sign-in could not be written to `security_events` |

To add an event: add it to `OPS_EVENTS` with its fields, then a row here; the test enforces both.

## Data model

All tables live in schema `supahound` and carry `tenant_id`.

| Table | Holds |
| --- | --- |
| `tenants` | One Supahound account (an agency or a builder) |
| `memberships` | Supabase Auth user → tenant, with role owner / admin / member |
| `project_members` | A workspace member's role on one project: owner / admin / editor / viewer (decision 036) |
| `project_invites` | An email invite to one project: token hash, role, expiry, accepted or canceled |
| `connections` | One Supabase OAuth grant; sealed token |
| `projects` | One watched Supabase project; ownership map and when it last loaded; paused flag; email alert level and RPC burst threshold |
| `poll_runs` | One poll: window, status, error code, detectors it could not check, edge-log request count |
| `findings` | Detector output: structured evidence only |
| `incidents` | Grouped findings per actor; severity, hits, summary and its source |
| `service_role_networks` | Learned server ASNs per project (decision 003) |
| `service_role_network_names` | Learned server network names per project, for logs without an ASN; seeded on its own (decision 050) |
| `oauth_states` | Hashed OAuth state and browser value + PKCE verifier, 10-minute TTL, deleted on use |
| `posture_scans` | One per project: Scan now request, last attempt, status and time per source (decision 038) |
| `posture_findings` | Latest posture findings per source: check, severity, object, structured evidence |
| `scan_domains`, `scan_authorizations`, `scans`, `scan_findings`, `scan_jobs` | Scan funnel: verified domains, accepted scope, scan runs, findings, the queue (decision 016) |
| `scan_domain_links` | A verified scan domain → the one project it belongs to (decision 040) |
| `public_tables` | Tables in `public` a project's Owners or Admins marked intentionally public: detector 11 skips them, the Posture page shows their read findings as accepted (decision 045) |
| `expected_networks` | Networks a project's Owners or Admins marked as expected, by normalized name: detector 4 raises no network signal for them; a browser, app or manual tool still alerts (decision 050) |
| `normal_marks` | Functions and buckets a project's Owners or Admins marked normal, for at most 90 days: findings are still stored, incidents they fully cover do not email (decision 062). Also one person's single-customer lookups on one table, marked by an Owner; it holds a fingerprint, not the user ID (decision 063) |
| `incident_fixes`, `incident_fix_links` | "I fixed this" marks on incidents and whether the problem came back; the one-use email links, as token hashes, which only the system can read (decision 052) |
| `audit_log` | Every query and model call, append-only |
| `security_events` | Supahound's own security events: sign-ins, invites, role changes, connections, project changes, closing, data deletion; actor, action, target, result; IDs and enums only. Workspace owners read it (RLS); append-only for signed-in users; 90 days (a year on Enterprise, decision 048) once the workspace stops paying (decision 044) |
| `billing_accounts`, `stripe_events`, `project_usage` | Billing per workspace: Stripe customer, validated card, trial, standing, billing model (seats or per project), Enterprise flag (decision 048); processed Stripe events; requests per project per day (decisions 028, 041) |
| `project_subscriptions` | One Stripe subscription per watched project: tier, status, period end; kept as payment history when the project is removed (decision 041) |
| `account_closures` | A closed workspace: when it closed, when its paid period ends, when its history may be purged and when it was (decision 037). Never deleted after the purge |

Data controls (decision 037): once a day at 00:40 UTC the poller enqueues a `data` message per
tenant. For a workspace that does not pay, the job deletes incidents, findings and poll runs past
the plan's window (30 days, a year on Enterprise, decision 048), the history of a Supabase connection disconnected 30 days ago, and the logs and
history of a workspace closed and unpaid for 30 days. It never deletes the workspace record, its
billing and payment history or the audit log, and deletes nothing while a workspace pays.
`supahound_notifier` is a third NOLOGIN role: it reads owners' addresses across tenants for the
subprocessor notice, and nothing else.

## Decisions

The full list is in [INDEX.md](INDEX.md). For the architecture, read 004 (isolation), 005 (ZDR),
007 (patterns, not data, across tenants) and 008 (hosting) first.
