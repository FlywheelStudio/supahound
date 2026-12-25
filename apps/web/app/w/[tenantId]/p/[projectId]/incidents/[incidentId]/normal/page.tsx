import { detectorLabel, neverNormal } from "@supahound/core/alerts/email";
import { historyWindow } from "@supahound/core/db/billing";
import { incidentCauses, offered } from "@supahound/core/db/normalMarks";
import { listPeople } from "@supahound/core/db/people";
import { getIncident } from "@supahound/core/db/repo";
import { notFound } from "next/navigation";
import Link from "../../../../../../../../components/NavLink";
import { Notice, SeverityBadge, Shell } from "../../../../../../../../components/Shell";
import { mode } from "../../../../../../../../lib/billing";
import { parseIncidentId } from "../../../../../../../../lib/incidents";
import { incidentPath, markNormalPath, projectPath } from "../../../../../../../../lib/nav";
import { canMarkCause, canMarkNormal, causeText, normalNoticeFrom } from "../../../../../../../../lib/normal";
import { loadProjectPage } from "../../../../../../../../lib/projectPage";
import { markNormalAction } from "../../../settings/normal/actions";

// "This is normal for my app" for one incident (issue #223, decision 061). The alert email and the
// incident page link here. Opening it changes nothing. Each cause is marked on its own, after the page
// says what goes quiet and what still alerts.

function Why({ children }: { children: React.ReactNode }) {
  return <p className="mb-6 rounded-md border border-slate-200 bg-white p-4 text-sm text-slate-700">{children}</p>;
}

export default async function MarkNormal({ params, searchParams }: {
  params: Promise<{ tenantId: string; projectId: string; incidentId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const notice = normalNoticeFrom(await searchParams);
  const id = parseIncidentId((await params).incidentId);
  if (!id) notFound();
  const d = await loadProjectPage(params, async (tx, p, role) => ({
    incident: await getIncident(tx, p.id, id, { now: new Date(), days: (await historyWindow(tx)).incidentDays }),
    causes: await incidentCauses(tx, p.id, id),
    // Who can, for someone who cannot.
    people: role === "owner" ? [] : (await listPeople(tx, p.id)).filter((x) => canMarkNormal(x.role) && x.email),
  }), (t, p) => markNormalPath(t, p, id));
  const { tenant, project: p } = d;
  const { incident: i, causes: found, people } = d.extra;
  if (!i) notFound();
  const causes = offered(i, found);
  // An incident about a person's lookups offers nothing else that an admin could mark.
  const mine = causes.filter((c) => canMarkCause(d.projectRole, c));
  const ask = people.filter((x) => causes.some((c) => canMarkCause(x.role, c)));
  const never = neverNormal(i);

  return (
    <Shell tenant={tenant} role={d.role} projects={d.projects} tiers={d.tiers} billingOn={mode() !== "off"} active={{ kind: "project", project: p, page: "incidents" }}>
      <Link href={incidentPath(tenant, p.id, i.id)} className="text-sm text-slate-600 hover:text-slate-950">← Back to the incident</Link>
      <h1 className="mt-2 text-2xl font-semibold">Is this normal for your app?</h1>
      <p className="mb-6 mt-2 flex flex-wrap items-center gap-3 text-sm text-slate-600">
        <SeverityBadge severity={i.severity} /> {i.detectors.map(detectorLabel).join(" and ")} on {p.name}
      </p>

      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {never === "leaked_key" ? (
        <Why>
          This can&apos;t be marked normal. The service-role key was used from a browser or a mobile app, where anyone can copy it,
          and it gives full access to your database. Supahound always alerts on that. Replace the key, then mark the incident fixed.
        </Why>
      ) : never === "critical" && causes.length === 0 && i.status !== "normal" ? (
        <Why>
          Critical incidents can&apos;t be marked normal from here, so nobody silences one in a hurry.
          {i.detectors.includes("cross_tenant") && (
            <> An owner can mark one person&apos;s lookups of single customers. This incident has something wider: a change, many people&apos;s rows at once, a table Posture shows as exposed, or a large number of lookups.</>
          )}
          {found.some((c) => c.kind === "table") && (
            <> If anyone is meant to read this table, an owner or admin can mark it on <Link href={`${projectPath(tenant, p.id, "posture")}#public-tables`} className="underline">Posture</Link>.</>
          )}
        </Why>
      ) : causes.length === 0 ? (
        <Why>
          {i.status === "normal" ? (
            <>Everything in this incident is already marked normal. <Link href={projectPath(tenant, p.id, "normal")} className="underline">Review the marks</Link></>
          ) : i.signals.includes("rpc_burst") ? (
            <>
              A burst of calls always alerts, so this can&apos;t be marked normal. If your app calls the function this often, raise the limit on{" "}
              <Link href={projectPath(tenant, p.id, "notifications")} className="underline">Notifications</Link>.
            </>
          ) : i.signals.includes("list_burst") ? (
            "Someone listed a storage bucket many times in a short while. That always alerts, so it can't be marked normal."
          ) : "Nothing in this incident can be marked normal. Supahound marks one named network, table, function, bucket or person, and it found none here."}
        </Why>
      ) : mine.length === 0 ? (
        <Why>
          {causes.every((c) => c.kind === "person_table")
            ? "Only the project's owners can mark a person's lookups normal."
            : "Only the project's owners and admins can mark something normal."}
          {ask.length > 0 && ` Ask ${ask.slice(0, 5).map((x) => x.email).join(", ")}.`}
        </Why>
      ) : (
        <ul aria-label="What to mark normal" className="mb-6 space-y-4">
          {mine.map((c) => {
            const text = causeText(c);
            return (
              <li key={`${c.kind}:${c.name}`} className="rounded-md border border-slate-200 bg-white p-4">
                <h2 className="font-semibold">{text.question}</h2>
                <dl className="mt-3 space-y-2 text-sm text-slate-700">
                  <div><dt className="font-medium text-slate-950">Goes quiet</dt><dd>{text.quiet}</dd></div>
                  <div><dt className="font-medium text-slate-950">Still alerts</dt><dd>{text.still}</dd></div>
                  <div><dt className="font-medium text-slate-950">How long</dt><dd>{text.lasts}</dd></div>
                </dl>
                <form action={markNormalAction} className="mt-4">
                  <input type="hidden" name="tenantId" value={tenant} />
                  <input type="hidden" name="projectId" value={p.id} />
                  <input type="hidden" name="kind" value={c.kind} />
                  <input type="hidden" name="name" value={c.name} />
                  <input type="hidden" name="incidentId" value={i.id} />
                  {c.kind === "person_table" && (
                    <label className="mb-4 block text-sm">
                      <span className="font-medium">Their Supabase user ID</span>
                      <span className="mt-1 block text-slate-600">Find it in Supabase under Authentication → Users. It must match the person in this incident, so you can&apos;t mark a stranger by mistake.</span>
                      <input name="userId" required autoComplete="off" spellCheck={false} maxLength={100} className="mt-2 w-full max-w-md rounded-md border border-slate-300 px-3 py-2 font-mono" />
                    </label>
                  )}
                  <button aria-label={`Confirm: ${text.label} is normal`} className="w-full rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800 md:w-auto">
                    Confirm, this is normal
                  </button>
                </form>
              </li>
            );
          })}
        </ul>
      )}
      {mine.length > 0 && (
        <p className="text-sm text-slate-600">An owner or admin can remove a mark at any time. Everyone on the project gets an email about it.</p>
      )}
    </Shell>
  );
}
