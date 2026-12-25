import { previewInvite } from "@supahound/core/db/people";
import { previewAdminInvite } from "@supahound/core/db/workspaceInvites";
import Link from "../../components/NavLink";
import { withPool } from "../../lib/db";
import { ACCEPT_ERRORS, invitePagePath, ROLE_HELP, ROLE_LABEL } from "../../lib/people";
import { messageFor } from "../../lib/security";
import { currentUser } from "../../lib/supabase";
import { acceptAdminInviteAction, acceptInviteAction } from "./actions";

// The link in a project invite email lands here (issue #24, decision 036). Opening it changes
// nothing: the invitee signs in (magic link), checks what they join, then presses Accept.

function Frame({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-6">{children}</main>;
}

export default async function Invite({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const query = await searchParams;
  const token = query.token ?? "";
  const user = await currentUser();
  // The token names either a project invite or a workspace admin invite (decision 058).
  const { project, admin } = await withPool(async (pool) => {
    const project = await previewInvite(pool, token, new Date());
    return { project, admin: project ? null : await previewAdminInvite(pool, token, new Date()) };
  });
  const preview = project ?? admin;
  const error = messageFor(ACCEPT_ERRORS, query.error);

  if (!preview) {
    return (
      <Frame>
        <h1 className="text-2xl font-semibold">Invite</h1>
        <p role="alert" className="text-red-800">{ACCEPT_ERRORS.invalid}</p>
      </Frame>
    );
  }

  if (!user) {
    return (
      <Frame>
        <h1 className="text-2xl font-semibold">{project ? "You are invited to a project on Supahound" : "You are invited to a Supahound workspace"}</h1>
        <p className="text-slate-700">Sign in with the address the invite was sent to. Then you can accept it.</p>
        <Link href={`/login?next=${encodeURIComponent(invitePagePath(token))}`}
          className="inline-block rounded-md bg-slate-950 px-4 py-2 text-center font-medium text-white hover:bg-slate-800">
          Sign in to accept
        </Link>
      </Frame>
    );
  }

  const blocked =
    preview.state === "accepted" ? ACCEPT_ERRORS.used
      : preview.state === "expired" ? ACCEPT_ERRORS.expired
        : preview.state === "canceled" ? ACCEPT_ERRORS.canceled
          : (user.email ?? "").trim().toLowerCase() !== preview.email ? ACCEPT_ERRORS.wrong_email
            : null;

  return (
    <Frame>
      <h1 className="text-2xl font-semibold">Join {project ? project.projectName : admin!.workspaceName}</h1>
      <p className="text-slate-700">
        {project
          ? <>You are invited as <strong>{ROLE_LABEL[project.role]}</strong>. {ROLE_HELP[project.role]}</>
          : <>You are invited as a workspace <strong>Admin</strong>. You can add the card, connect Supabase and choose the projects to watch.</>}
      </p>
      {error && <p role="alert" className="text-red-800">{error}</p>}
      {blocked ? (
        <>
          {!error && <p role="alert" className="text-red-800">{blocked}</p>}
          {preview.state === "open" && (
            <form action="/auth/signout" method="post">
              <button className="rounded-md border border-slate-300 px-4 py-2 font-medium hover:bg-slate-50">Sign out</button>
            </form>
          )}
          <Link href="/app" className="text-sm text-slate-600 underline">Go to Supahound</Link>
        </>
      ) : (
        <form action={project ? acceptInviteAction : acceptAdminInviteAction}>
          <input type="hidden" name="token" value={token} />
          <button className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">Accept invite</button>
        </form>
      )}
    </Frame>
  );
}
