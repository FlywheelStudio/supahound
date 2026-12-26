import { listNormalMarks, MARK_DAYS, type Cause } from "@supahound/core/db/normalMarks";
import Link from "../../../../../../../components/NavLink";
import { Notice, Shell } from "../../../../../../../components/Shell";
import { mode } from "../../../../../../../lib/billing";
import { projectPath, utc } from "../../../../../../../lib/nav";
import { canMarkCause, canMarkNormal, causeText, normalNoticeFrom, normalPath } from "../../../../../../../lib/normal";
import { loadProjectPage } from "../../../../../../../lib/projectPage";
import { keepNormalAction, removeNormalAction } from "./actions";

// Everything this project's owners and admins marked normal (issue #223, decision 061), so quiet never
// looks the same as clean. The alert email links here.

function MarkForm({ action, tenant, project, mark, label, children }: {
  action: (formData: FormData) => Promise<void>; tenant: string; project: string; mark: Cause; label: string; children: React.ReactNode;
}) {
  return (
    <form action={action}>
      <input type="hidden" name="tenantId" value={tenant} />
      <input type="hidden" name="projectId" value={project} />
      <input type="hidden" name="kind" value={mark.kind} />
      <input type="hidden" name="name" value={mark.name} />
      <button aria-label={label} className="rounded-md border border-slate-300 px-3 py-1 font-medium hover:bg-slate-50">{children}</button>
    </form>
  );
}

export default async function MarkedNormal({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const d = await loadProjectPage(params, (tx, p) => listNormalMarks(tx, p.id), (t, p) => normalPath(t, p));
  const { tenant, project: p } = d;
  const marks = d.extra;
  const canMark = canMarkNormal(d.projectRole);
  const notice = normalNoticeFrom(await searchParams);

  return (
    <Shell tenant={tenant} role={d.role} projects={d.projects} tiers={d.tiers} billingOn={mode() !== "off"} active={{ kind: "project", project: p, page: "normal" }}>
      <h1 className="mb-1 text-2xl font-semibold">Marked normal</h1>
      <p className="mb-6 text-sm text-slate-600">
        What the owners and admins of {p.name} said is normal for this app. Supahound does not alert on it.
      </p>
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {marks.length > 0 ? (
        <ul aria-label="Marked normal" className="mb-6 divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
          {marks.map((m) => {
            const text = causeText(m);
            return (
              <li key={`${m.kind}:${m.name}`} className="flex flex-wrap items-start gap-3 px-4 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{text.type} <span className="font-mono">{text.label}</span></p>
                  <p className="mt-1 text-slate-600">No alert: {text.quiet}</p>
                  <p className="text-slate-600">Still alerts: {text.still}</p>
                  <p className="mt-1 text-slate-500">Marked by {m.by ?? "someone no longer in this workspace"} on {utc(m.markedAt)}. {m.endsAt ? `Ends ${utc(m.endsAt)}.` : "No end date."}</p>
                </div>
                {canMark && (
                  <div className="flex gap-2">
                    {m.endsAt && canMarkCause(d.projectRole, m) && (
                      <MarkForm action={keepNormalAction} tenant={tenant} project={p.id} mark={m} label={`Keep ${text.label}`}>Keep {MARK_DAYS} more days</MarkForm>
                    )}
                    <MarkForm action={removeNormalAction} tenant={tenant} project={p.id} mark={m} label={`Remove ${text.label}`}>Remove</MarkForm>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mb-6 text-slate-600">Nothing is marked normal.</p>
      )}
      <p className="text-sm text-slate-600">
        {canMark ? (
          <>
            To add one, open an incident and choose “This is normal for my app”, or mark a public table on{" "}
            <Link href={projectPath(tenant, p.id, "posture")} className="underline">Posture</Link>.
          </>
        ) : "Only the project's owners and admins can mark something normal or remove a mark."}
      </p>
    </Shell>
  );
}
