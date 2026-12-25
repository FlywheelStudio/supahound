import type { AdminInvite, WorkspaceManager } from "@supahound/core/db/workspaceInvites";
import type { TenantId } from "@supahound/core/tenancy/scope";
import { cancelAdminInviteAction, inviteAdminAction, removeAdminAction } from "../app/w/[tenantId]/settings/adminActions";
import { canRemoveAdmin } from "../lib/admins";
import { utc } from "../lib/nav";

// Workspace settings → Admins (decision 058).

export function Admins({ tenant, owner, me, people, invites, closing }: {
  tenant: TenantId; owner: boolean; me: string; people: WorkspaceManager[]; invites: AdminInvite[]; closing: boolean;
}) {
  const hidden = <input type="hidden" name="tenantId" value={tenant} />;
  const list = "mb-4 divide-y divide-slate-200 rounded-md border border-slate-200 bg-white text-sm";
  return (
    <section id="admins" aria-labelledby="admins-heading" className="mb-10">
      <h2 id="admins-heading" className="mb-2 font-semibold">Owners and admins</h2>
      <p className="mb-3 text-sm text-slate-700">
        An admin can add the card, connect Supabase, choose projects and see every project. To share one project only, use that project&apos;s People page.
      </p>
      <ul aria-label="Owners and admins" className={list}>
        {people.map((p) => {
          const label = p.email ?? "Address not on file yet";
          return (
            <li key={p.userId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <span className="font-medium">{label}{p.userId === me && <span className="ml-2 font-normal text-slate-500">(you)</span>}</span>
              <span className="flex items-center gap-3">
                {p.role === "owner" ? "Owner" : "Admin"}
                {canRemoveAdmin(owner ? "owner" : "admin", p) && (
                  <form action={removeAdminAction}>
                    {hidden}
                    <input type="hidden" name="userId" value={p.userId} />
                    <button className="text-red-700 hover:text-red-900" aria-label={`Remove ${label}`}>Remove</button>
                  </form>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {invites.length > 0 && (
        <ul aria-label="Pending admin invites" className={list}>
          {invites.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <span>
                <span className="font-medium">{i.email}</span>
                <span className={`ml-2 text-xs ${i.expired ? "text-red-700" : "text-slate-500"}`}>{i.expired ? "Invite expired" : `Invited, expires ${utc(i.expiresAt)}`}</span>
              </span>
              {owner && (
                <span className="flex gap-3">
                  <form action={inviteAdminAction}>
                    {hidden}
                    <input type="hidden" name="email" value={i.email} />
                    <button className="underline" aria-label={`Resend invite to ${i.email}`}>Resend</button>
                  </form>
                  <form action={cancelAdminInviteAction}>
                    {hidden}
                    <input type="hidden" name="inviteId" value={i.id} />
                    <button className="text-red-700 hover:text-red-900" aria-label={`Cancel invite to ${i.email}`}>Cancel</button>
                  </form>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {!owner ? (
        <p className="text-sm text-slate-600">Only a workspace owner can invite or remove admins.</p>
      ) : !closing && (
        <form action={inviteAdminAction} className="flex flex-wrap items-end gap-3 text-sm">
          {hidden}
          <label className="flex flex-col gap-1">
            Invite an admin by email
            <input name="email" type="email" required autoComplete="off" placeholder="colleague@company.com" className="w-72 rounded-md border border-slate-300 bg-white px-3 py-2" />
          </label>
          <button className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">Send invite</button>
        </form>
      )}
    </section>
  );
}
