import { getAlertTest } from "@supahound/core/db/alertTests";
import { publicTableSet } from "@supahound/core/db/detectionSettings";
import { getPostureScan, listPostureFindings } from "@supahound/core/db/posture";
import { alertRecipients } from "@supahound/core/db/repo";
import { countBySeverity } from "@supahound/core/posture/findings";
import { AutoRefresh } from "../../../../../../components/AutoRefresh";
import { MonitoringPanel, StatusWord } from "../../../../../../components/MonitoringStatus";
import Link from "../../../../../../components/NavLink";
import { Notice, Shell } from "../../../../../../components/Shell";
import { mode } from "../../../../../../lib/billing";
import { projectPath } from "../../../../../../lib/nav";
import { can } from "../../../../../../lib/people";
import { countsText, postureState, sourceNotes, stateText } from "../../../../../../lib/posture";
import { loadProjectPage } from "../../../../../../lib/projectPage";
import { messageFor } from "../../../../../../lib/security";
import { allSet, canTest, parseTestId, SETUP_NOTICES, stillStarting, TEST_VIEW, testState } from "../../../../../../lib/setupCheck";
import { projectStatus, statusLine, statusView } from "../../../../../../lib/status";
import { requireUser } from "../../../../../../lib/supabase";
import { confirmTestAction, sendTestAction } from "./actions";

// Setup check (decision 056): the last screen of sign-up. It shows the first checks finish, the first
// security scan, and that an alert email reaches this person.

export default async function SetupCheck({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const user = await requireUser();
  const d = await loadProjectPage(params, async (tx, p) => ({
    test: await getAlertTest(tx, p.id, user.id),
    recipients: (await alertRecipients(tx, p.id)).length,
    scan: await getPostureScan(tx, p.id),
    posture: await listPostureFindings(tx, p.id),
    publicTables: await publicTableSet(tx, p.id),
  }));
  const query = await searchParams;
  const { tenant, project: p } = d;
  const now = new Date();
  const billingOn = mode() !== "off";
  const status = projectStatus(p, now, billingOn);
  const posture = postureState(d.extra.scan);
  const test = testState(d.extra.test, now);
  const view = TEST_VIEW[test];
  // Set by the link in the test email.
  const fromEmail = test === "confirmed" ? null : parseTestId(query.test);
  const added = /^[1-9]\d{0,2}$/.test(query.added ?? "") ? Number(query.added) : 0;
  const others = d.projects.filter((o) => o.id !== p.id && !o.removal);
  const notice = added > 0
    ? { tone: "ok" as const, text: `Watching ${added} new project${added === 1 ? "" : "s"}. The first check runs within a few minutes.` }
    : messageFor(SETUP_NOTICES, query.notice);
  const hidden = (
    <>
      <input type="hidden" name="tenantId" value={tenant} />
      <input type="hidden" name="projectId" value={p.id} />
    </>
  );

  return (
    <Shell tenant={tenant} role={d.role} projects={d.projects} tiers={d.tiers} billingOn={billingOn} active={{ kind: "project", project: p, page: "setup" }}>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold">Setup check</h1>
        <p className="text-slate-600">{p.name}</p>
      </header>
      {notice && !(query.notice === "confirmed" && allSet(status.state, test)) && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {allSet(status.state, test) && (
        <section aria-label="Setup complete" className="mb-6 rounded-md border border-emerald-200 bg-emerald-50 p-4">
          <p className="font-semibold text-emerald-900">You are being monitored</p>
          <p className="mt-1 text-sm text-emerald-900">
            Supahound is watching {p.name}, and its alerts reach you.{" "}
            <Link href={projectPath(tenant, p.id)} className="font-medium underline">Open the dashboard</Link>
          </p>
        </section>
      )}
      {stillStarting(status.state, posture.kind, test) && <AutoRefresh />}

      <MonitoringPanel tenant={tenant} project={p.id} status={status} alerts={{ level: p.emailAlerts, recipients: d.extra.recipients, delayed: false }} />
      {status.cause === "no_traffic_yet" && (
        <p className="mb-6 text-sm text-slate-700">Open your app and use it for a minute. Its requests show up here a few minutes later.</p>
      )}

      <section aria-labelledby="scan-heading" className="mb-6 rounded-md border border-slate-200 bg-white p-6">
        <h2 id="scan-heading" className="mb-1 font-semibold">First security scan</h2>
        <p className={`text-sm ${posture.kind === "unable" ? "text-amber-900" : "text-slate-700"}`}>
          {posture.kind === "scanned"
            ? <>Found: {countsText(countBySeverity(d.extra.posture, d.extra.publicTables))}.{" "}<Link href={projectPath(tenant, p.id, "posture")} className="font-medium underline">See the scan results</Link></>
            : stateText(posture)}
        </p>
        {sourceNotes(d.extra.scan).map((n) => <p key={n} className="mt-2 text-sm text-amber-900">{n}</p>)}
      </section>

      <section aria-labelledby="test-heading" data-state={test} className="mb-6 rounded-md border border-slate-200 bg-white p-6">
        <h2 id="test-heading" className="mb-2 font-semibold">Test alert</h2>
        <StatusWord tone={view.tone}>{view.label}</StatusWord>
        {fromEmail ? (
          <form action={confirmTestAction} className="mt-3">
            {hidden}
            <input type="hidden" name="test" value={fromEmail} />
            <button className="rounded-md bg-slate-950 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">Yes, the test alert arrived</button>
          </form>
        ) : (
          <>
            <p className="mt-1 text-sm text-slate-600">{view.text}</p>
            {test !== "sending" && canTest(status.state) && (
              <form action={sendTestAction} className="mt-3">
                {hidden}
                <button className={test === "none" || test === "failed"
                  ? "rounded-md bg-slate-950 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
                  : "rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium hover:border-slate-500"}
                >
                  {test === "none" ? "Send me a test alert" : "Send another test"}
                </button>
              </form>
            )}
          </>
        )}
      </section>

      {others.length > 0 && (
        <section aria-labelledby="others-heading" className="mb-6">
          <h2 id="others-heading" className="mb-3 font-semibold">Your other projects</h2>
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {others.map((o) => {
              const s = projectStatus(o, now, billingOn);
              return (
                <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <Link href={projectPath(tenant, o.id, "setup")} className="font-medium hover:underline">{o.name}</Link>
                  <StatusWord tone={statusView(s).tone}>{statusLine(s)}</StatusWord>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {can(d.projectRole, "manage_people") && (
        <p className="text-sm text-slate-600">
          Someone else should get these alerts too? <Link href={projectPath(tenant, p.id, "people")} className="underline">Invite them to {p.name}</Link>
        </p>
      )}
    </Shell>
  );
}
