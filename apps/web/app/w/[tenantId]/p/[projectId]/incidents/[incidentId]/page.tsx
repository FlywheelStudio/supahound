import { actorAlias, detectorLabel, neverNormal, signalLabel } from "@supahound/core/alerts/email";
import { historyWindow } from "@supahound/core/db/billing";
import { incidentNetworkNames } from "@supahound/core/db/detectionSettings";
import { incidentCauses } from "@supahound/core/db/normalMarks";
import { getIncident } from "@supahound/core/db/repo";
import Link from "../../../../../../../components/NavLink";
import { notFound } from "next/navigation";
import { SeverityBadge, Shell } from "../../../../../../../components/Shell";
import { CameBackBadge, StatusBadge } from "../../../../../../../components/StatusBadge";
import { mode } from "../../../../../../../lib/billing";
import { canMarkFixed, fixedLine, fixNoticeFrom } from "../../../../../../../lib/incidentFix";
import { codeSegments, durationLabel, explanationOf, fallbackSummary, parseIncidentId } from "../../../../../../../lib/incidents";
import { incidentPath, markNormalPath, projectPath, utc } from "../../../../../../../lib/nav";
import { canMarkNormal } from "../../../../../../../lib/normal";
import { loadProjectPage } from "../../../../../../../lib/projectPage";
import { markFixedAction, undoFixedAction } from "./actions";

// One incident (issue #44, decision 035). The incident is read in the same paid-gate transaction
// as the project list, filtered by tenant, project and the 30-day window. Anything else (another
// project's or workspace's incident, a made-up or malformed ID, an old resolved incident) is a 404.
// The actor shows as an alias, never as the raw user ID (as in the alert email).

function Prose({ text }: { text: string }) {
  return (
    <>
      {codeSegments(text).map((s, n) =>
        s.code ? <code key={n} className="rounded bg-slate-100 px-1 font-mono text-[13px]">{s.text}</code> : <span key={n}>{s.text}</span>,
      )}
    </>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-sm text-slate-900">{children}</dd>
    </div>
  );
}

export default async function IncidentDetail({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; projectId: string; incidentId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const id = parseIncidentId((await params).incidentId);
  if (!id) notFound();
  const d = await loadProjectPage(params, async (tx, p) => {
    const incident = await getIncident(tx, p.id, id, { now: new Date(), days: (await historyWindow(tx)).incidentDays });
    // The service-role detector's network names (decision 050), and what "normal" could cover (decision 057).
    const service = incident?.detectors.includes("service_role_misuse") ?? false;
    return {
      incident,
      networks: service ? await incidentNetworkNames(tx, p.id, id) : [],
      causes: incident ? await incidentCauses(tx, p.id, id) : [],
    };
  }, (t, p) => incidentPath(t, p, id));
  const i = d.extra.incident;
  if (!i) notFound();
  const networks = d.extra.networks;
  const mayNormal = canMarkNormal(d.projectRole) && !i.fix && neverNormal(i) === null && d.extra.causes.length > 0;
  const { tenant, project: p } = d;
  const e = explanationOf(i.summary);
  const mayFix = canMarkFixed(d.projectRole);
  const notice = fixNoticeFrom(await searchParams, i, p.emailAlerts);
  const ids = (
    <>
      <input type="hidden" name="tenantId" value={d.tenant} />
      <input type="hidden" name="projectId" value={p.id} />
      <input type="hidden" name="incidentId" value={i.id} />
    </>
  );
  const what = i.detectors.map(detectorLabel).join(" and ") || "Unusual activity";

  return (
    <Shell tenant={tenant} role={d.role} projects={d.projects} tiers={d.tiers} billingOn={mode() !== "off"} active={{ kind: "project", project: p, page: "incidents" }}>
      <Link href={projectPath(tenant, p.id, "incidents")} className="text-sm text-slate-600 hover:text-slate-950">← All incidents</Link>
      <header className="mb-6 mt-2">
        <h1 className="text-2xl font-semibold">{what}</h1>
        <p className="mt-2 flex flex-wrap items-center gap-3">
          <SeverityBadge severity={i.severity} />
          <StatusBadge status={i.status} />
          {i.cameBack && <CameBackBadge />}
          <span className="text-sm text-slate-600">{p.name}</span>
        </p>
      </header>

      {notice && (
        <p role="status" className={`mb-6 rounded-md border p-3 text-sm ${notice.tone === "ok" ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-red-200 bg-red-50 text-red-900"}`}>
          {notice.text}
        </p>
      )}

      {i.cameBackFrom && (
        <p className="mb-6 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          This came back after someone marked it fixed.{" "}
          <Link href={incidentPath(tenant, p.id, i.cameBackFrom)} className="underline">See the earlier incident</Link>
        </p>
      )}

      {i.fix ? (
        <section aria-label="Fixed" className="mb-6 flex flex-wrap items-center gap-3 rounded-md border border-slate-200 bg-white p-4 text-sm text-slate-700">
          <p>
            {fixedLine(i.fix)}
            {i.fix.returned && (
              <>
                {" "}It came back.{" "}
                {i.fix.returned.incidentId && (
                  <Link href={incidentPath(tenant, p.id, i.fix.returned.incidentId)} className="underline">See the new incident</Link>
                )}
              </>
            )}
          </p>
          {mayFix && !i.fix.returned && (
            <form action={undoFixedAction}>
              {ids}
              <button className="rounded-md border border-slate-300 px-3 py-1 font-medium hover:bg-slate-50">Undo</button>
            </form>
          )}
        </section>
      ) : i.status === "normal" ? (
        <p className="mb-6 rounded-md border border-slate-200 bg-white p-4 text-sm text-slate-700">
          Everything in this incident is marked normal for this project, so it sends no email.{" "}
          <Link href={projectPath(tenant, p.id, "normal")} className="underline">Review what is marked normal</Link>
        </p>
      ) : mayFix ? (
        // On a phone the buttons stay in reach at the bottom of the screen.
        <div className="fixed inset-x-0 bottom-0 z-10 flex items-center gap-3 border-t border-slate-200 bg-white p-3 md:static md:mb-6 md:border-0 md:bg-transparent md:p-0">
          <form action={markFixedAction} className="flex-1 md:flex-none">
            {ids}
            <button className="w-full rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">I fixed this</button>
          </form>
          {mayNormal && (
            <Link href={markNormalPath(tenant, p.id, i.id)} className="flex-1 rounded-md border border-slate-300 bg-white px-4 py-2 text-center font-medium hover:bg-slate-50 md:flex-none">
              This is normal<span className="hidden md:inline"> for my app</span>
            </Link>
          )}
          <span className="hidden text-sm text-slate-600 md:inline">“Fixed” closes this incident and silences nothing.</span>
        </div>
      ) : (
        <p className="mb-6 text-sm text-slate-600">The project&apos;s owners, admins and editors can mark this incident fixed.</p>
      )}

      <section aria-label="Incident facts" className="mb-6 rounded-md border border-slate-200 bg-white p-4">
        <dl className="grid grid-cols-2 gap-4 md:grid-cols-3">
          <Fact label="Actor">{actorAlias(i.actor)}</Fact>
          <Fact label="Requests">{i.hits.toLocaleString("en-US")}</Fact>
          <Fact label="Findings">{i.findingCount.toLocaleString("en-US")}</Fact>
          <Fact label="First seen">{utc(i.openedAt)}</Fact>
          <Fact label="Last seen">{utc(i.lastSeenAt)}</Fact>
          <Fact label="Duration">{durationLabel(i.openedAt, i.lastSeenAt)}</Fact>
          {networks.length > 0 && <Fact label={networks.length === 1 ? "Network" : "Networks"}>{networks.join(", ")}</Fact>}
        </dl>
      </section>

      <section aria-label="Signals" className="mb-6">
        <h2 className="mb-2 font-semibold">Detectors and signals</h2>
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
          {i.detectors.map((x) => <li key={`d-${x}`}>{detectorLabel(x)}</li>)}
          {i.signals.map((x) => <li key={`s-${x}`}>{signalLabel(x)}</li>)}
        </ul>
      </section>

      <section aria-label="Summary" className="mb-6">
        <h2 className="mb-2 font-semibold">Summary</h2>
        <p className="text-sm text-slate-700">{e ? <Prose text={e.summary} /> : fallbackSummary(i)}</p>
        {e?.likelyImpact && (
          <p className="mt-2 text-sm text-slate-700"><span className="font-medium">Likely impact: </span><Prose text={e.likelyImpact} /></p>
        )}
      </section>

      {e && e.nextSteps.length > 0 && (
        <section aria-label="Suggested fix">
          <h2 className="mb-2 font-semibold">Suggested fix</h2>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-700">
            {e.nextSteps.map((s, n) => <li key={n}><Prose text={s} /></li>)}
          </ol>
        </section>
      )}
      {!i.fix && i.status !== "normal" && mayFix && <div aria-hidden className="h-24 md:hidden" />}
    </Shell>
  );
}
