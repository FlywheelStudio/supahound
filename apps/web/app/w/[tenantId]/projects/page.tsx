import { listConnections, listProjects, type ProjectSummary } from "@supahound/core/db/repo";
import { NotAMemberError } from "@supahound/core/db/user";
import { accessTokenInTx } from "@supahound/core/supabase/credentials";
import { isPickable, listSupabaseProjects, ManagementApiError, type SupabaseProject } from "@supahound/core/supabase/management";
import { OAuthError } from "@supahound/core/supabase/oauth";
import { tenantId as parseTenantId, type ConnectionId } from "@supahound/core/tenancy/scope";
import { env } from "cloudflare:workers";
import Link from "../../../../components/NavLink";
import { notFound } from "next/navigation";
import { withPool } from "../../../../lib/db";
import { mode, paidTenant, toBillingIfUnpaid } from "../../../../lib/billing";
import { canRemoveProject } from "../../../../lib/people";
import { oauthClient, vault } from "../../../../lib/oauth";
import { messageFor } from "../../../../lib/security";
import { requireUser } from "../../../../lib/supabase";
import { startConnect } from "../actions";
import { keepProjectAction, removeProjectAction, watchProjectsAction } from "./actions";
import { Notice, Shell } from "../../../../components/Shell";
import { projectPath } from "../../../../lib/nav";
import { PRICE_LABEL, PRO_FROM_REQUESTS, TRIAL_DAYS, USAGE_WINDOW_DAYS } from "@supahound/core/billing/policy";
import { trialEndsAt, trialWaitsUntil } from "@supahound/core/billing/projects";
import { getBilling, projectTiers } from "@supahound/core/db/billing";
import { removalPreview } from "@supahound/core/db/removal";
import { projectId as parseProjectId } from "@supahound/core/tenancy/scope";
import { keepNote, removalPreviewSentence, removalSentence } from "../../../../lib/removal";

const ERRORS: Record<string, string> = {
  none: "Select at least one running project.",
  role: "Only workspace owners and admins add projects. To remove one, you also need to be a workspace owner or admin, or the project's Owner.",
  connection: "That Supabase connection is not in this workspace.",
  reconnect: "Supabase refused the request. Reconnect Supabase, then try again.",
  supabase: "Supabase did not answer. Try again in a minute.",
  mismatch: "The name did not match. Nothing was removed.",
  missing: "That project is not watched in this workspace, or its removal is no longer scheduled.",
  alerts_missing: "That project is not watched in this workspace.",
  burst_missing: "That project is not watched in this workspace.",
};

type Listing =
  | { connectionId: ConnectionId; label: string; projects: SupabaseProject[]; error: null }
  | { connectionId: ConnectionId; label: string; projects: null; error: "reconnect" | "supabase" };

function statusLabel(p: SupabaseProject): string {
  return (p.status ?? "").toLowerCase().replace(/_/g, " ");
}

export default async function Projects({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const user = await requireUser();
  const { tenantId } = await params;
  let tenant;
  try {
    tenant = parseTenantId(tenantId);
  } catch {
    notFound();
  }

  const query = await searchParams;
  let removeId: ReturnType<typeof parseProjectId> | null = null;
  try {
    removeId = query.remove ? parseProjectId(query.remove) : null;
  } catch {
    removeId = null;
  }
  const now = new Date();

  // Membership, watched projects and connection tokens in one transaction. Members get no token,
  // so their visit never calls Supabase. The Supabase calls run after the transaction commits.
  const data = await withPool((pool) =>
    paidTenant(pool, user.id, tenant, async (tx, role) => {
      const watched = await listProjects(tx);
      const connections = await listConnections(tx);
      const tokens: { connectionId: ConnectionId; label: string; token: string | null }[] = [];
      if (role !== "member") {
        for (const c of connections) {
          let token: string | null = null;
          try {
            token = await accessTokenInTx(tx, vault(), c.id, oauthClient(), new Date());
          } catch (err) {
            // A failed refresh writes nothing; show "reconnect" for this connection only.
            if (!(err instanceof OAuthError)) throw err;
          }
          tokens.push({ connectionId: c.id, label: c.label, token });
        }
      }
      const billing = await getBilling(tx);
      // Decision 042: the dates a removal would get, shown before the user confirms.
      const preview = removeId && watched.some((p) => p.id === removeId && !p.removal) ? await removalPreview(tx, removeId, now) : null;
      return {
        role, watched, tiers: await projectTiers(tx), connections: connections.length, tokens, preview,
        trialEnd: trialEndsAt(billing, now), trialWaits: trialWaitsUntil(billing, now) !== null, priced: mode() !== "off" && !billing.exempt,
        perProject: billing.model === "project", billedPerProject: billing.model === "project" && !billing.exempt,
      };
    }),
  ).catch((err: unknown) => {
    toBillingIfUnpaid(err);
    if (err instanceof NotAMemberError) notFound();
    throw err;
  });

  const listings: Listing[] = await Promise.all(
    data.tokens.map(async (t): Promise<Listing> => {
      if (t.token === null) return { connectionId: t.connectionId, label: t.label, projects: null, error: "reconnect" };
      try {
        return { connectionId: t.connectionId, label: t.label, projects: await listSupabaseProjects(t.token, { baseUrl: env.SUPABASE_API_URL }), error: null };
      } catch (err) {
        const error = err instanceof ManagementApiError && err.needsReconnect ? "reconnect" : "supabase";
        return { connectionId: t.connectionId, label: t.label, projects: null, error };
      }
    }),
  );

  const canEdit = data.role !== "member";
  // A project whose removal is scheduled can be picked again: that keeps it (decision 042).
  const watchedRefs = new Set(data.watched.filter((p) => !p.removal).map((p) => p.supabaseRef));
  const mayRemove = (p: ProjectSummary) => canRemoveProject(p.role, data.role);
  const removing: ProjectSummary | undefined = query.remove ? data.watched.find((p) => p.id === query.remove && mayRemove(p) && !p.removal) : undefined;
  const plural = query.added === "1" ? "" : "s";
  const errorText = messageFor(ERRORS, query.error);
  const notice = query.connected ? { tone: "ok", text: "Supabase connected. Choose the projects to watch." }
    : query.added === "0" ? { tone: "ok", text: "Those projects are already watched." }
    : query.added ? { tone: "ok", text: `Watching ${query.added} new project${plural}. The first poll runs within a few minutes.` }
    : query.removed ? { tone: "ok", text: "Removal scheduled. The project's dates are below; you can keep it until it is deleted." }
    : query.kept ? { tone: "ok", text: "Project kept. Its removal is canceled." }
    : errorText ? { tone: "error", text: errorText }
    : undefined;

  return (
    <Shell tenant={tenant} role={data.role} projects={data.watched} tiers={data.tiers} billingOn={mode() !== "off"} active={{ kind: "workspace", page: "projects" }}>
      <h1 className="mb-8 text-2xl font-semibold">Projects</h1>

      {notice && <Notice tone={notice.tone as "ok" | "error"}>{notice.text}</Notice>}

      {removing && (
        <section aria-labelledby="remove-heading" className="mb-10 rounded-md border border-red-300 bg-red-50 p-6">
          <h2 id="remove-heading" className="mb-2 font-semibold text-red-900">Remove {removing.name}?</h2>
          {data.preview && (
            <p className="mb-2 text-sm font-medium text-red-900" data-testid="removal-preview">{removalPreviewSentence(data.preview, now)}</p>
          )}
          <p className="mb-4 text-sm text-red-900">
            On the deletion date Supahound permanently deletes its incidents, findings and poll history. Until then, an
            Owner or Admin can keep it. Audit log entries for the project are kept.
            {mode() !== "off" && data.perProject && " Its subscription stops at the end of its paid period: nothing more is charged for it, and nothing is refunded."}
          </p>
          <form action={removeProjectAction} className="flex flex-wrap items-end gap-3">
            <input type="hidden" name="tenantId" value={tenant} />
            <input type="hidden" name="projectId" value={removing.id} />
            <label className="flex flex-col gap-1 text-sm">
              Type <strong>{removing.name}</strong> to confirm
              <input name="confirmName" autoComplete="off" required className="rounded-md border border-slate-300 bg-white px-3 py-2" />
            </label>
            <button className="rounded-md bg-red-700 px-4 py-2 font-medium text-white hover:bg-red-800">Remove project</button>
            <Link href={`/w/${tenant}/projects`} className="px-2 py-2 text-sm text-slate-700">Cancel</Link>
          </form>
        </section>
      )}

      <section className="mb-10">
        <h2 className="mb-3 font-semibold">Watched</h2>
        {data.watched.length === 0 ? (
          <p className="text-slate-600">No projects watched yet.</p>
        ) : (
          <ul aria-label="Watched projects" className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {data.watched.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <span>
                  <Link href={projectPath(tenant, p.id)} className="font-medium hover:underline">{p.name}</Link>
                  <span className="ml-2 font-mono text-xs text-slate-500">{p.supabaseRef}</span>
                  {p.removal && (
                    <span className="mt-1 block text-sm text-amber-900" data-testid="removal-scheduled">
                      <strong>Removal scheduled.</strong> {removalSentence(p.removal, now)}
                      {mayRemove(p) && keepNote(p.removal, now, mode() !== "off" && data.billedPerProject) !== null && (
                        <> {keepNote(p.removal, now, true)}</>
                      )}
                    </span>
                  )}
                </span>
                <span className="flex flex-wrap items-center gap-4">
                  <Link href={projectPath(tenant, p.id, "general")} className="text-sm text-slate-700 hover:text-slate-950">
                    Settings<span className="sr-only"> for {p.name}</span>
                  </Link>
                  {mayRemove(p) && p.removal && (
                    <form action={keepProjectAction}>
                      <input type="hidden" name="tenantId" value={tenant} />
                      <input type="hidden" name="projectId" value={p.id} />
                      <button className="text-sm font-medium text-slate-950 underline" aria-label={`Keep ${p.name}`}>Keep project</button>
                    </form>
                  )}
                  {mayRemove(p) && !p.removal && (
                    <Link href={`/w/${tenant}/projects?remove=${p.id}`} className="text-sm text-red-700 hover:text-red-900" aria-label={`Remove ${p.name}`}>
                      Remove
                    </Link>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {!canEdit ? (
        <p className="text-slate-600">Only workspace owners and admins can choose projects.</p>
      ) : data.connections === 0 ? (
        <p className="text-slate-600">
          Connect Supabase from the <Link href={`/w/${tenant}`} className="underline">overview</Link> first.
        </p>
      ) : (
        <>
        {data.priced && (
          <p className="mb-6 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700" data-testid="project-price">
            Each project costs {PRICE_LABEL.starter} a month, or {PRICE_LABEL.pro} a month above {PRO_FROM_REQUESTS.toLocaleString("en-US")} requests
            in {USAGE_WINDOW_DAYS} days. {data.trialWaits ? `Your ${TRIAL_DAYS}-day free trial starts with the first project you add.` : data.trialEnd ? `Free until your trial ends on ${data.trialEnd.toISOString().slice(0, 10)}.` : "Billing starts the day you add it."}
          </p>
        )}
        {listings.map((l) => (
          <section key={l.connectionId} className="mb-10">
            <h2 className="mb-3 font-semibold">Add from {l.label}</h2>
            {l.error ? (
              <>
                <p role="alert" className="text-red-800">{ERRORS[l.error]}</p>
                {l.error === "reconnect" && (
                  <form action={startConnect} className="mt-3">
                    <input type="hidden" name="tenantId" value={tenant} />
                    <button className="rounded-md bg-slate-950 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">Reconnect Supabase</button>
                  </form>
                )}
              </>
            ) : l.projects.filter((p) => !watchedRefs.has(p.ref)).length === 0 ? (
              <p className="text-slate-600">Every project on this connection is already watched.</p>
            ) : (
              <form action={watchProjectsAction}>
                <input type="hidden" name="tenantId" value={tenant} />
                <input type="hidden" name="connectionId" value={l.connectionId} />
                <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
                  {l.projects.filter((p) => !watchedRefs.has(p.ref)).map((p) => (
                    <li key={p.ref} className="px-4 py-3">
                      <label className={`flex items-center gap-3 ${isPickable(p) ? "" : "text-slate-400"}`}>
                        <input type="checkbox" name="ref" value={p.ref} disabled={!isPickable(p)} />
                        <span className="font-medium">{p.name}</span>
                        <span className="font-mono text-xs">{p.ref}</span>
                        {!isPickable(p) && <span className="text-xs">({statusLabel(p)}; cannot be watched)</span>}
                      </label>
                    </li>
                  ))}
                </ul>
                <button className="mt-4 rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">Watch selected projects</button>
              </form>
            )}
          </section>
        ))}
        <section className="mb-10">
          <h2 className="mb-1 font-semibold">Projects in another Supabase organization?</h2>
          <p className="mb-3 text-sm text-slate-600">
            Connect that organization too. One of its Owners or Administrators must approve it.
          </p>
          <form action={startConnect}>
            <input type="hidden" name="tenantId" value={tenant} />
            <button className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium hover:border-slate-500">Connect another organization</button>
          </form>
        </section>
        </>
      )}
    </Shell>
  );
}
