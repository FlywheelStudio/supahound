import { needsEnterprise, PRICE_LABEL } from "@supahound/core/billing/policy";
import { getPostureScan, listPostureFindings } from "@supahound/core/db/posture";
import { dashboardOnly } from "@supahound/core/alerts/email";
import { alertRecipients, listOpenIncidents, pendingAlerts } from "@supahound/core/db/repo";
import { publicTableSet } from "@supahound/core/db/detectionSettings";
import { acceptedAsPublic, countBySeverity } from "@supahound/core/posture/findings";
import { checkTitle } from "@supahound/core/posture/fix";
import Link from "../../../../../components/NavLink";
import { MonitoringPanel } from "../../../../../components/MonitoringStatus";
import { Notice, SeverityBadge, Shell } from "../../../../../components/Shell";
import { mode } from "../../../../../lib/billing";
import { crossTenantNote } from "../../../../../lib/coverage";
import { incidentPath, projectPath, utc } from "../../../../../lib/nav";
import { ROLE_LABEL } from "../../../../../lib/people";
import { countsText, postureState, sourceNotes, stateText } from "../../../../../lib/posture";
import { loadProjectPage } from "../../../../../lib/projectPage";
import { removalSentence } from "../../../../../lib/removal";
import { ALERT_DELAY_MS, projectStatus } from "../../../../../lib/status";

// The project dashboard (issue #98): monitoring status (#212), usage and plan, posture (#11), open
// incidents.

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-white p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-xl font-semibold">{value}</p>
      {detail && <p className="mt-1 text-xs text-slate-500">{detail}</p>}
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
  const d = await loadProjectPage(params, async (tx, p) => ({
    incidents: await listOpenIncidents(tx, 5, p.id),
    scan: await getPostureScan(tx, p.id),
    posture: await listPostureFindings(tx, p.id),
    publicTables: await publicTableSet(tx, p.id),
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
  const now = new Date();
  const status = projectStatus(p, now, billingOn);

  return (
    <Shell tenant={tenant} role={d.role} projects={d.projects} tiers={d.tiers} billingOn={billingOn} active={{ kind: "project", project: p, page: "dashboard" }}>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold">{p.name}</h1>
        <p className="font-mono text-xs text-slate-500">
          {p.supabaseRef} · <Link href={projectPath(tenant, p.id, "setup")} className="font-sans underline">Setup check</Link>
        </p>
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

      <section aria-label="Project status" className="mb-8 grid grid-cols-2 gap-3 md:grid-cols-3">
        <Stat label="Open incidents" value={String(p.openIncidents)} />
        <Stat
          label="Requests, 30 days"
          value={tier?.requests30d == null ? "—" : tier.requests30d.toLocaleString("en-US")}
          detail={tier?.requests30d == null ? "Counted daily" : undefined}
        />
        {billingOn && tier && (
          <Stat label="Plan" value={tier.tier === "pro" ? "Pro" : "Starter"} detail={`${PRICE_LABEL[tier.tier]} per month`} />
        )}
      </section>

      {tier && needsEnterprise(tier.requests30d) && (
        <p className="mb-6 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          This project sends more than 10 million requests a month. It stays on Pro, and we will contact you about Enterprise.
        </p>
      )}
      {note && (
        <p className="mb-6 rounded-md border border-slate-200 bg-white p-3 text-sm text-slate-700">{note.text}</p>
      )}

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

      <section>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold">Open incidents</h2>
          <Link href={projectPath(tenant, p.id, "incidents")} className="text-sm text-slate-600 hover:text-slate-950">All incidents</Link>
        </div>
        {d.extra.incidents.length === 0 ? (
          <p className="text-slate-600">No open incidents.</p>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {d.extra.incidents.map((i) => (
              <li key={i.id}>
                <Link href={incidentPath(tenant, p.id, i.id)} className="block px-4 py-3 hover:bg-slate-50">
                  <span className="flex flex-wrap items-center gap-3">
                    <SeverityBadge severity={i.severity} />
                    <span className="text-sm text-slate-500">{i.hits} requests · last {utc(i.lastSeenAt)}</span>
                  </span>
                  {i.summary?.summary && <span className="mt-1 block text-sm text-slate-700">{i.summary.summary}</span>}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Shell>
  );
}
