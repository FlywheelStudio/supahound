import { listWorkspaces } from "@supahound/core/db/user";
import { env } from "cloudflare:workers";
import { redirect } from "next/navigation";
import { Checklist } from "../../components/Checklist";
import { mode } from "../../lib/billing";
import { withPool } from "../../lib/db";
import { onboardingSteps } from "../../lib/onboarding";
import { messageFor } from "../../lib/security";
import { asksQuestions, QUESTIONS, suggestedWorkspaceName } from "../../lib/signupQuestions";
import { requireUser } from "../../lib/supabase";
import { createWorkspaceAction } from "./actions";

const ERRORS: Record<string, string> = {
  name: "Enter a name up to 200 characters.",
  answers: "Answer all three questions to continue.",
};

export default async function Onboarding({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requireUser();
  const workspaces = await withPool((pool) => listWorkspaces(pool, user.id));
  if (workspaces.length > 0) redirect(`/w/${workspaces[0]!.tenantId}`);
  const error = messageFor(ERRORS, (await searchParams).error);
  const questions = asksQuestions(env.SUPAHOUND_SIGNUP_QUESTIONS) ? QUESTIONS : [];

  return (
    <main className="mx-auto grid max-w-4xl gap-10 px-6 py-16 md:grid-cols-[1fr_1.4fr]">
      {/* On a phone the form comes first. */}
      <div className="order-last md:order-first">
        <Checklist steps={onboardingSteps({ hasWorkspace: false, hasCard: mode() === "off" ? null : false, connections: 0, projects: 0 })} />
      </div>
      <section>
        <h1 className="text-2xl font-semibold">Create your workspace</h1>
        <p className="mt-2 text-slate-600">
          A workspace holds your Supabase connections, projects and alerts. Agencies use one workspace for all
          client projects.
        </p>
        <form action={createWorkspaceAction} className="mt-6 flex flex-col gap-6">
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          {questions.map((q) => (
            <fieldset key={q.name}>
              <legend className="mb-2 text-sm font-medium">{q.title}</legend>
              <div className="flex flex-wrap gap-2">
                {q.options.map((o) => (
                  <label key={o.value} className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-2 text-sm hover:border-slate-500 has-checked:border-slate-950 has-checked:bg-slate-950 has-checked:text-white has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-slate-950">
                    <input type="radio" name={q.name} value={o.value} required className="sr-only" />
                    {o.label}
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
          <div className="flex flex-col gap-2">
            <label htmlFor="name" className="text-sm font-medium">Workspace name</label>
            <input id="name" name="name" required maxLength={200} placeholder="Acme Studio" defaultValue={suggestedWorkspaceName(user.email)}
              className="rounded-md border border-slate-300 bg-white px-3 py-2" />
          </div>
          <button type="submit" className="rounded-md bg-slate-950 px-4 py-2 font-medium text-white hover:bg-slate-800">
            Create workspace
          </button>
          {questions.length > 0 && (
            <p className="text-sm text-slate-500">
              Your answers tell us who Supahound is for. They never change what it detects or what you pay.
            </p>
          )}
        </form>
        <p className="mt-4 text-sm text-slate-500">Signed in as {user.email}</p>
      </section>
    </main>
  );
}
