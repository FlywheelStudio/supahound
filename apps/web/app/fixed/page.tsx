import { previewFixLink } from "@supahound/core/db/incidentFixes";
import Link from "../../components/NavLink";
import { withPool } from "../../lib/db";
import { incidentTitle, LINK_ERRORS } from "../../lib/incidentFix";
import { incidentPath } from "../../lib/nav";
import { confirmFixedAction } from "./actions";

// The "I fixed this" link in an alert email lands here (issue #211, decision 052). No sign-in: the
// token is the credential, so the page shows only the project's name and the alert's title. Opening it
// changes nothing; the Confirm press does, so a mail scanner that follows links cannot close an incident.

function Frame({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-6">{children}</main>;
}

export default async function Fixed({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : "";
  const link = await withPool((pool) => previewFixLink(pool, token, new Date()));
  const state = link?.state ?? "invalid";

  if (!link || (state !== "open" && state !== "done")) {
    return (
      <Frame>
        <h1 className="text-2xl font-semibold">I fixed this</h1>
        <p role="alert" className="text-red-800">{LINK_ERRORS[state === "open" || state === "done" ? "invalid" : state]}</p>
        <Link href="/app" className="text-sm text-slate-600 underline">Go to Supahound</Link>
      </Frame>
    );
  }

  const incident = incidentPath(link.tenant, link.project, link.incident);
  if (state === "done") {
    return (
      <Frame>
        <h1 className="text-2xl font-semibold">Marked fixed</h1>
        <p role="status" className="text-slate-700">
          <strong>{incidentTitle(link.detectors)}</strong> on {link.projectName} is marked fixed. If it comes back, Supahound
          opens a new incident and emails you again.
        </p>
        <Link href={incident} className="text-sm text-slate-600 underline">Sign in to see it or undo this</Link>
      </Frame>
    );
  }

  return (
    <Frame>
      <h1 className="text-2xl font-semibold">Did you fix this?</h1>
      <p className="text-slate-700">
        <strong>{incidentTitle(link.detectors)}</strong> on {link.projectName}
      </p>
      <p className="text-sm text-slate-600">
        This closes this one incident and silences nothing. Everyone on the project gets an email about it.
      </p>
      <form action={confirmFixedAction}>
        <input type="hidden" name="token" value={token} />
        <button className="w-full rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">Confirm</button>
      </form>
      <Link href={incident} className="text-sm text-slate-600 underline">Sign in to see the details first</Link>
    </Frame>
  );
}
