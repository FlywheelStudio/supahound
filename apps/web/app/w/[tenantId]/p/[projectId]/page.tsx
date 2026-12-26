import { alertsEmailed, checkedSeconds, hourlyActivity, incidentStats } from "@supahound/core/db/activity";
import { getPostureScan, listPostureFindings } from "@supahound/core/db/posture";
import { dashboardOnly, detectorLabel } from "@supahound/core/alerts/email";
import { alertRecipients, INCIDENT_HISTORY_DAYS, listOpenIncidents, pendingAlerts } from "@supahound/core/db/repo";
import { publicTableSet } from "@supahound/core/db/detectionSettings";
import { acceptedAsPublic, countBySeverity } from "@supahound/core/posture/findings";
import { checkTitle } from "@supahound/core/posture/fix";
import Link from "../../../../../components/NavLink";
import { ActivityChart } from "../../../../../components/ActivityChart";
import { MonitoringPanel } from "../../../../../components/MonitoringStatus";
import { Notice, SeverityBadge, Shell } from "../../../../../components/Shell";
import { activityView, agoText, monitoredSince, monitoredText } from "../../../../../lib/activity";
import { mode } from "../../../../../lib/billing";
import { crossTenantNote } from "../../../../../lib/coverage";
import { incidentPath, projectPath, utc } from "../../../../../lib/nav";
import { ROLE_LABEL } from "../../../../../lib/people";
import { countsText, postureState, sourceNotes, stateText } from "../../../../../lib/posture";
import { loadProjectPage } from "../../../../../lib/projectPage";
import { removalSentence } from "../../../../../lib/removal";
import { ALERT_DELAY_MS, projectStatus } from "../../../../../lib/status";

// The project dashboard (issues #98 and #219), in the order an owner asks: is monitoring working
// (#212), did anything happen, what was seen in the last 24 hours, what is exposed (#11), and the
// last 30 days. The plan is on Plan & billing.

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="bg-white p-4">
      <dt className="text-sm text-slate-600">{label}</dt>
      <dd className="mt-1 text-xl font-semibold">{value}{detail && <span className="mt-1 block text-xs font-normal text-slate-500">{detail}</span>}</dd>
    </div>
  );
}

export default async function ProjectDashboard({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const now = new Date();
  const d = await loadProjectPage(params, async (tx, p) => ({
    incidents: await listOpenIncidents(tx, 5, p.id),
    scan: await getPostureScan(tx, p.id),
    posture: await listPostureFindings(tx, p.id),
    publicTables: await publicTableSet(tx, p.id),
    hours: await hourlyActivity(tx, p.id, now),
    stats: await incidentStats(tx, p.id, INCIDENT_HISTORY_DAYS, now),
    checked: await checkedSeconds(tx, p.id, monitoredSince(p.monitoring.createdAt, INCIDENT_HISTORY_DAYS, now), now),
    emailed: await alertsEmailed(tx, p.id, INCIDENT_HISTORY_DAYS, now),
    recipients: (await alertRecipients(tx, p.id)).length,
    waiting: (await pendingAlerts(tx, p.id)).filter((a) => a.alertedSeverity === null && !dashboardOnly(a)),
  }));
  const posture = postureState(d.extra.scan);
  // Findings accepted by an intentionally public mark (decision 045) are not open: not counted, not listed here.
  const openPosture = d.extra.posture.filter((f) => !acceptedAsPublic(f, d.extra.publicTables));
  const joined = (await searchParams).joined === "1";
  const { tenant, project: p } = d;
  const billingOn = mode() !== "off";
  const tier = d.tiers.find((t) => t.id === p.id);
  // The status panel already lists a check that cannot run; only "nothing to check" is left to say.
  const note = p.crossTenant === "no_owned_tables" ? crossTenantNote(p.crossTenant) : null;
  const status = projectStatus(p, now, billingOn);
  const monitored = monitoredText(d.extra.checked, monitoredSince(p.monitoring.createdAt, INCIDENT_HISTORY_DAYS, now), now);

  return (
    <Shell tenant={tenant} role={d.role} projects={d.projects} tiers={d.tiers} billingOn={billingOn} active={{ kind: "project", project: p, page: "dashboard" }}>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold">{p.name}</h1>
        <p className="font-mono text-xs text-slate-500">{p.supabaseRef}</p>
      </header>
      {joined && <Notice tone="ok">You joined {p.name} as {ROLE_LABEL[d.projectRole]}.</Notice>}
      {p.removal && (
        <p data-testid="removal-scheduled" className="mb-6 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          <strong>Removal scheduled.</strong> {removalSentence(p.removal, now)}{" "}
          <Link href={projectPath(tenant, p.id, "plan")} className="underline">Plan &amp; billing</Link>
        </p>
      )}

      <MonitoringPanel
        tenant={tenant}
        project={p.id}
        status={status}
        alerts={{
          level: p.emailAlerts,
          recipients: d.extra.recipients,
          delayed: d.extra.waiting.some((a) => now.getTime() - a.openedAt.getTime() > ALERT_DELAY_MS),
        }}
      />

      <section aria-labelledby="incidents-heading" className="mb-8">
        <div className="mb-3 flex items-center justify-between">
          <h2 id="incidents-heading" className="font-semibold">Open incidents{p.openIncidents > 0 && ` (${p.openIncidents})`}</h2>
          <Link href={projectPath(tenant, p.id, "incidents")} className="text-sm text-slate-600 hover:text-slate-950">All incidents</Link>
        </div>
        {(status.state === "not_monitoring" || status.state === "stopped") && status.checkedThrough && (
          <p className="mb-3 text-sm font-medium text-red-700">Only covers activity up to {utc(status.checkedThrough)}.</p>
        )}
        {d.extra.incidents.length === 0 ? (
          <div className="rounded-md border border-slate-200 bg-white p-4">
            <p className="font-medium">{status.checkedThrough ? "No open incidents" : "No results yet"}</p>
            <p className="mt-1 text-sm text-slate-700">
              {!status.checkedThrough ? "Incidents show here once Supahound has checked this project's logs."
                : `${d.extra.stats.lastSeenAt ? `The last one was active on ${utc(d.extra.stats.lastSeenAt)}.` : `There were none in the last ${INCIDENT_HISTORY_DAYS} days.`} Supahound looks for specific attack patterns, so this does not rule out every attack.`}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {d.extra.incidents.map((i) => (
              <li key={i.id}>
                <Link href={incidentPath(tenant, p.id, i.id)} className="block px-4 py-3 hover:bg-slate-50">
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <SeverityBadge severity={i.severity} />
                    <span className="font-medium">{i.detectors.map(detectorLabel).join(" and ") || "Unusual activity"}</span>
                  </span>
                  {i.summary?.summary && <span className="mt-1 block text-sm text-slate-700">{i.summary.summary}</span>}
                  <span className="mt-1 block text-sm text-slate-500">
                    Last active <time dateTime={i.lastSeenAt.toISOString()} title={utc(i.lastSeenAt)}>{agoText(i.lastSeenAt, now)}</time> · {i.hits.toLocaleString("en-US")} requests
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="activity-heading" className="mb-8">
        <h2 id="activity-heading" className="mb-3 font-semibold">Last 24 hours</h2>
        <ActivityChart view={activityView(d.extra.hours, p.monitoring.createdAt, now)} />
      </section>

      <section aria-labelledby="posture-heading" className="mb-8">
        <div className="mb-3 flex items-center justify-between">
          <h2 id="posture-heading" className="font-semibold">Posture</h2>
          <Link href={projectPath(tenant, p.id, "posture")} className="text-sm text-slate-600 hover:text-slate-950">All posture findings</Link>
        </div>
        <div className="rounded-md border border-slate-200 bg-white">
          <p className={`px-4 py-3 text-sm ${posture.kind === "unable" ? "text-amber-900" : "text-slate-700"}`}>
            {stateText(posture)}
            {posture.kind === "scanned" && ` ${countsText(countBySeverity(d.extra.posture, d.extra.publicTables))}.`}
          </p>
          {sourceNotes(d.extra.scan).map((n) => <p key={n} className="px-4 pb-3 text-sm text-amber-900">{n}</p>)}
          {openPosture.length > 0 && (
            <ul className="divide-y divide-slate-200 border-t border-slate-200">
              {openPosture.slice(0, 3).map((f) => (
                <li key={f.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <SeverityBadge severity={f.severity} />
                  <span className="text-sm font-medium">{checkTitle(f)}</span>
                  <span className="font-mono text-sm text-slate-600">{f.schema && f.object ? `${f.schema}.${f.object}` : f.object ?? ""}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {note && (
        <p className="mb-6 rounded-md border border-slate-200 bg-white p-3 text-sm text-slate-700">{note.text}</p>
      )}

      <section aria-labelledby="month-heading">
        <h2 id="month-heading" className="mb-3 font-semibold">Last 30 days</h2>
        <dl className="grid gap-px overflow-hidden rounded-md border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Time monitored" value={monitored.value} detail={monitored.detail} />
          <Stat
            label="Requests seen"
            value={tier?.requests30d == null ? "Not counted yet" : tier.requests30d.toLocaleString("en-US")}
            detail={tier?.requests30d == null ? "Counted once a day" : undefined}
          />
          <Stat label="Incidents opened" value={d.extra.stats.opened.toLocaleString("en-US")} />
          <Stat label="Alerts emailed" value={d.extra.emailed.toLocaleString("en-US")} />
        </dl>
      </section>
    </Shell>
  );
}
