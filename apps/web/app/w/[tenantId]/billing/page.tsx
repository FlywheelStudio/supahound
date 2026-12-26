import { accessFor, accessForAccount, isExemptEmail, needsEnterprise, PRICE_LABEL, REJECTION_TEXT, TRIAL_DAYS } from "@supahound/core/billing/policy";
import { termsText } from "@supahound/core/billing/stripeMap";
import { trialEndsAt, trialWaitsUntil } from "@supahound/core/billing/projects";
import { getBilling, grantExemption, listProjectSubscriptions, projectTiers, trialAvailable } from "@supahound/core/db/billing";
import { getClosure, isClosedNow } from "@supahound/core/db/closure";
import { listProjects } from "@supahound/core/db/repo";
import { NotAMemberError, withTenantForUser } from "@supahound/core/db/user";
import { tenantId as parseTenantId } from "@supahound/core/tenancy/scope";
import { env } from "cloudflare:workers";
import { notFound, redirect } from "next/navigation";
import { exemptDomains, mode } from "../../../../lib/billing";
import { ENTERPRISE_DETAIL } from "../../../../lib/history";
import { dollars, monthlyTotalCents, subscriptionLine, summaryRows, tierLabel } from "../../../../lib/projectBilling";
import { removalSentence } from "../../../../lib/removal";
import { brandFrom } from "../../../../lib/brand";
import { withPool } from "../../../../lib/db";
import { messageFor } from "../../../../lib/security";
import { requireUser } from "../../../../lib/supabase";
import { openPortalAction, startCheckoutAction } from "./actions";
import { Shell } from "../../../../components/Shell";

// The billing page (decision 028). The one workspace page that opens before a card is validated,
// so it uses withTenantForUser; every other tenant page goes through the paid gate.
// It also grants the staff exemption (decision 029): when the sole owner signs in with an email on
// an exempt domain, the workspace needs no card. The gate sends a new staff workspace here first.

const ERRORS: Record<string, string> = {
  ...REJECTION_TEXT,
  terms: "Tick the box to accept the terms before you add a card.",
  role: "Only workspace owners and admins can manage billing.",
  pending: "Stripe has not finished checking your card yet. Refresh this page in a moment.",
};

const TIER_TABLE = [
  { name: "Starter", price: `${PRICE_LABEL.starter} per project per month`, detail: "Up to 1 million requests per project in 30 days." },
  { name: "Pro", price: `${PRICE_LABEL.pro} per project per month`, detail: "1 to 10 million requests per project in 30 days. SMS alerts (coming soon)." },
  { name: "Enterprise", price: "Contact us", detail: ENTERPRISE_DETAIL },
];

export default async function Billing({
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
  if (mode() === "off") redirect(`/w/${tenant}`);

  const staff = isExemptEmail(user.email, exemptDomains());
  const data = await withPool((pool) =>
    withTenantForUser(pool, user.id, tenant, async (tx, role) => {
      // A closed workspace has no billing page; its closed page explains what happens (decision 037).
      if (isClosedNow(await getClosure(tx), new Date())) return { closed: true as const };
      let billing = await getBilling(tx);
      if (!billing.exempt && staff && role === "owner") {
        const blocked = accessForAccount(billing) === "blocked";
        if (await grantExemption(tx, user.id, new Date())) {
          if (blocked) return { closed: false as const, granted: true as const };
          billing = await getBilling(tx);
        }
      }
      const projects = await listProjects(tx);
      const names = new Map(projects.map((p) => [p.id, p.name]));
      const tiers = (await projectTiers(tx)).map((t) => ({ ...t, name: names.get(t.id) ?? "Project" }));
      return {
        closed: false as const, granted: false as const, role, billing, tiers, projects, trial: await trialAvailable(tx, user.id),
        subs: await listProjectSubscriptions(tx),
      };
    }),
  ).catch((err: unknown) => {
    if (err instanceof NotAMemberError) notFound();
    throw err;
  });

  if (data.closed) redirect(`/w/${tenant}/closed`);
  const trial = "trial" in data ? data.trial : true;
  // A new staff workspace: straight on to the overview, after the transaction committed.
  if (data.granted) redirect(`/w/${tenant}`);

  const query = await searchParams;
  const error = query.error ? messageFor(ERRORS, query.error) ?? ERRORS.error : undefined;
  const { billing, role, tiers } = data;
  const access = accessForAccount(billing);
  const liveSubscription = billing.subscriptionId !== null && accessFor(billing.status) !== "blocked";
  const brand = brandFrom(env);
  const canManage = role !== "member";
  const now = new Date();
  const trialEnd = trialEndsAt(billing, now);
  const trialWaits = trialWaitsUntil(billing, now);
  const rows = summaryRows(data.subs, new Map(tiers.map((t) => [t.id, t.name])));
  // Decision 042: projects whose removal is scheduled, with their dates.
  const removals = data.projects.filter((p) => p.removal);
  const portal = (
    <form action={openPortalAction} className="mt-6">
      <input type="hidden" name="tenantId" value={tenant} />
      <button className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">
        Manage card and invoices
      </button>
    </form>
  );

  const content = (
    <>
      <h1 className="mb-8 text-2xl font-semibold">Billing</h1>

      {error && query.error === "canceled" && <p role="status" className="mb-6 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">{error} You can add one when you are ready.</p>}
      {error && query.error !== "canceled" && <p role="alert" className="mb-6 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-900">{error}</p>}

      {access !== "blocked" && (
        <section aria-label="Prices" className="mb-6 grid gap-3 sm:grid-cols-3">
          {TIER_TABLE.map((t) => (
            <div key={t.name} className="rounded-md border border-slate-200 bg-white p-4">
              <h2 className="font-semibold">{t.name}</h2>
              <p className="text-sm font-medium">{t.price}</p>
              <p className="mt-1 text-xs text-slate-600">{t.detail}</p>
            </div>
          ))}
        </section>
      )}

      {billing.exempt ? (
        <section aria-label="Complimentary workspace" className="rounded-md border border-slate-200 bg-white p-6">
          <dl className="grid grid-cols-[10rem_1fr] gap-y-2 text-sm">
            <dt className="text-slate-500">Status</dt>
            <dd>Complimentary</dd>
          </dl>
          <p className="mt-4 text-sm text-slate-600">
            This workspace needs no card while its only owner signs in with a staff email. If ownership moves to anyone
            else, the workspace needs a card.
          </p>
          {liveSubscription && canManage && (
            <form action={openPortalAction} className="mt-6">
              <input type="hidden" name="tenantId" value={tenant} />
              <p className="mb-3 text-sm text-slate-700">This workspace still has a Stripe subscription. Cancel it to stop charges.</p>
              <button className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">
                Manage card, invoices or cancellation
              </button>
            </form>
          )}
        </section>
      ) : access !== "blocked" && billing.model === "project" ? (
        <section aria-label="Project subscriptions" className="rounded-md border border-slate-200 bg-white p-6">
          <dl className="grid grid-cols-[10rem_1fr] gap-y-2 text-sm">
            <dt className="text-slate-500">Status</dt>
            <dd>{access === "grace" ? "Payment failed, retrying" : trialWaits ? `Free trial not started: it starts with your first project, or on ${trialWaits.toISOString().slice(0, 10)}` : trialEnd ? `Free trial until ${trialEnd.toISOString().slice(0, 10)}` : "Active"}</dd>
            <dt className="text-slate-500">Monthly total</dt>
            <dd>{dollars(monthlyTotalCents(data.subs))} for {rows.filter((r) => !r.sub.cancelAtPeriodEnd && r.sub.status !== "canceled").length} projects</dd>
          </dl>
          <p className="mt-4 text-sm text-slate-600">
            Each project has its own subscription. A project added after the trial is billed from the day you add it. Removing a
            project stops its charges at the end of its paid period: it stays active until then and is deleted 7 days later
            unless you keep it.
          </p>
          {rows.length === 0 ? (
            <p className="mt-6 text-sm text-slate-600">No project is billed yet. Add a project to start watching it.</p>
          ) : (
            <table aria-label="Subscriptions by project" className="mt-6 w-full text-left text-sm">
              <thead className="text-slate-500">
                <tr><th className="py-2 font-medium">Project</th><th className="font-medium">Plan</th><th className="font-medium">Status</th><th className="font-medium">Next</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {rows.map(({ sub, name }) => {
                  const line = subscriptionLine(sub, now);
                  const t = tiers.find((x) => x.id === sub.projectId);
                  return (
                    <tr key={sub.subscriptionId}>
                      <td className="py-2">{sub.projectId ? <a href={`/w/${tenant}/p/${sub.projectId}/settings/plan`} className="underline">{name}</a> : name}</td>
                      <td>{tierLabel(sub.tier)} · {line.price}{t && needsEnterprise(t.requests30d) ? " · Enterprise: we will contact you" : ""}</td>
                      <td>{line.status}</td>
                      <td className="text-slate-600">{line.next}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {canManage && portal}
        </section>
      ) : access !== "blocked" ? (
        <section className="rounded-md border border-slate-200 bg-white p-6">
          <dl className="grid grid-cols-[10rem_1fr] gap-y-2 text-sm">
            <dt className="text-slate-500">Status</dt>
            <dd>{billing.status === "trialing" ? "Free trial" : billing.status === "past_due" ? "Payment failed, retrying" : "Active"}</dd>
            {billing.status === "trialing" && billing.trialEnd && (<>
              <dt className="text-slate-500">Trial ends</dt>
              <dd>{billing.trialEnd.toISOString().slice(0, 10)}</dd>
            </>)}
            <dt className="text-slate-500">Billed projects</dt>
            <dd>{billing.seats ? `${billing.seats.starter} Starter, ${billing.seats.pro} Pro` : "1 Starter"}</dd>
            {billing.cancelAtPeriodEnd && (<>
              <dt className="text-slate-500">Cancels</dt>
              <dd>At the end of this period</dd>
            </>)}
          </dl>
          {tiers.length > 0 && (
            <ul aria-label="Projects and their tier" className="mt-6 divide-y divide-slate-200 rounded-md border border-slate-200 text-sm">
              {tiers.map((t) => (
                <li key={t.id} className="flex justify-between px-3 py-2">
                  <span>{t.name}</span>
                  <span className="text-slate-600">
                    {t.tier === "pro" ? "Pro" : "Starter"} · {t.requests30d === null ? "usage counted daily" : `${t.requests30d.toLocaleString("en-US")} requests in 30 days`}
                    {needsEnterprise(t.requests30d) ? " · Enterprise: we will contact you" : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <form action={openPortalAction} className="mt-6">
              <input type="hidden" name="tenantId" value={tenant} />
              <button className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">
                Manage card, invoices or cancellation
              </button>
            </form>
          )}
        </section>
      ) : !canManage ? (
        <p className="rounded-md border border-slate-200 bg-white p-6 text-slate-700">
          This workspace needs a card before anyone can use it. Ask a workspace owner or admin to add one.
        </p>
      ) : (
        <section className="rounded-md border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold">
            {trial ? `Add a card to get your ${TRIAL_DAYS}-day free trial` : "Add a card to start your subscription"}
          </h2>
          <p className="mt-2 text-sm text-slate-600">
            Every Supahound workspace needs a card that your bank confirms. Stripe handles the card; Supahound never sees
            the number.
          </p>
          <dl aria-label="What it costs" className="mt-4 grid grid-cols-[7rem_1fr] gap-y-2 text-sm">
            <dt className="text-slate-500">Today</dt>
            <dd>{trial ? "Nothing. A $1 hold confirms the card and is released at once." : "The first month of each project you watch."}</dd>
            {trial && (<>
              <dt className="text-slate-500">Free trial</dt>
              <dd>{TRIAL_DAYS} days, from the first project you watch.</dd>
            </>)}
            <dt className="text-slate-500">{trial ? "After the trial" : "Each month"}</dt>
            <dd>{PRICE_LABEL.starter} a month for each project you watch, or {PRICE_LABEL.pro} above 1 million requests in 30 days.</dd>
            <dt className="text-slate-500">Cancel</dt>
            <dd>Any time, from this page.</dd>
          </dl>
          <p id="billing-terms" className="mt-4 rounded-md bg-slate-50 p-3 text-xs text-slate-600">{termsText(trial)}</p>
          <form action={startCheckoutAction} className="mt-6 flex flex-col gap-4">
            <input type="hidden" name="tenantId" value={tenant} />
            <label className="flex gap-3 text-sm">
              <input type="checkbox" name="terms" required aria-describedby="billing-terms" />
              <span>
                I agree to the{" "}
                {brand.termsUrl ? <a href={brand.termsUrl} className="underline">Terms</a> : "Terms"} and authorize Supahound to
                place a $1 hold now and to charge my card each month{trial ? " after the trial" : ", starting today"}, as described above, until I cancel.
              </span>
            </label>
            <button type="submit" className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">
              {trial ? "Add card and continue" : "Add card and subscribe"}
            </button>
          </form>
          {billing.model === "project" && billing.customerId && data.subs.some((x) => x.status === "unpaid" || x.status === "past_due") && (
            <div className="mt-6 border-t border-slate-200 pt-6">
              <p className="text-sm text-slate-700">A project subscription has an unpaid invoice. Pay it with a working card in the portal.</p>
              {portal}
            </div>
          )}
          {role === "owner" && (
            <p className="mt-6 text-sm text-slate-600">
              Someone else has the card? <a href={`/w/${tenant}/settings#admins`} className="underline">Invite them as an admin</a>. They can add it and connect Supabase too.
            </p>
          )}
          {canManage && (
            <p className="mt-6 text-sm text-slate-600">
              To disconnect Supabase or close this workspace instead, open <a href={`/w/${tenant}/settings`} className="underline">Workspace settings</a>.
            </p>
          )}
        </section>
      )}

      {access !== "blocked" && removals.length > 0 && (
        <section aria-label="Removals scheduled" className="mt-6 rounded-md border border-amber-300 bg-amber-50 p-6 text-sm text-amber-950">
          <h2 className="mb-2 font-semibold">Removals scheduled</h2>
          <ul className="space-y-2">
            {removals.map((p) => (
              <li key={p.id} data-testid="removal-scheduled">
                <a href={`/w/${tenant}/p/${p.id}/settings/plan`} className="font-medium underline">{p.name}</a>: {removalSentence(p.removal!, now)}
              </li>
            ))}
          </ul>
          <p className="mt-3">To keep a project, open it or the Projects page and choose Keep project.</p>
        </section>
      )}
    </>
  );

  // Before a card is validated every other page sends the user back here, so the sidebar would
  // only bounce; the page stands alone until then.
  if (access === "blocked") {
    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        {content}
        <form action="/auth/signout" method="post" className="mt-6 flex flex-wrap gap-x-3 text-sm text-slate-500">
          <span>Signed in as {user.email}</span>
          <button className="underline underline-offset-2">Sign out</button>
        </form>
      </main>
    );
  }
  return (
    <Shell tenant={tenant} role={role} projects={data.projects} tiers={tiers} billingOn active={{ kind: "workspace", page: "billing" }}>
      <div className="max-w-2xl">{content}</div>
    </Shell>
  );
}
