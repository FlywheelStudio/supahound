import type { MonitoringStatus } from "@supahound/core/status/monitoring";
import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { projectPath, workspacePath } from "../lib/nav";
import { blindLines, checkedThroughText, statusChain, statusView, type AlertFacts, type StatusAction, type StatusTone } from "../lib/status";
import Link from "./NavLink";

// The status of one project (issue #212): the state, why, what to do, and the chain a detection
// passes through. Every tone has its own icon and word, so nothing depends on color alone.

const TONE: Record<StatusTone, { icon: string; text: string; box: string }> = {
  ok: { icon: "✓", text: "text-emerald-700", box: "border-emerald-200 bg-emerald-50" },
  warn: { icon: "!", text: "text-amber-800", box: "border-amber-300 bg-amber-50" },
  bad: { icon: "✕", text: "text-red-700", box: "border-red-300 bg-red-50" },
  idle: { icon: "–", text: "text-slate-600", box: "border-slate-200 bg-slate-50" },
};

const ACTION_LABEL: Record<StatusAction, string> = {
  connections: "Supabase connections",
  plan: "Plan & billing",
  notifications: "Notification settings",
};

function ToneIcon({ tone }: { tone: StatusTone }) {
  return (
    <span aria-hidden className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-current text-xs font-bold ${TONE[tone].text}`}>
      {TONE[tone].icon}
    </span>
  );
}

export function MonitoringPanel({ tenant, project, status, alerts }: {
  tenant: TenantId; project: ProjectId; status: MonitoringStatus; alerts: AlertFacts;
}) {
  const view = statusView(status);
  const href = (a: StatusAction) => (a === "connections" ? workspacePath(tenant, "settings") : projectPath(tenant, project, a));
  // A stopped project's checks are not running for a reason the text already gives.
  const blind = view.state === "stopped" || view.state === "starting" ? [] : blindLines(status);
  return (
    <section aria-label="Monitoring status" data-state={view.state} className="mb-6 overflow-hidden rounded-md border border-slate-200 bg-white">
      <div className={`border-b p-4 ${TONE[view.tone].box}`}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <p className="flex items-center gap-2 text-lg font-semibold"><ToneIcon tone={view.tone} />{view.label}</p>
          <p className="text-sm text-slate-700">{checkedThroughText(status)}</p>
        </div>
        <p className="mt-1 text-sm text-slate-800">
          {view.text}
          {view.action && <>{" "}<Link href={href(view.action)} className="font-medium underline">{ACTION_LABEL[view.action]}</Link></>}
        </p>
      </div>
      <ol className="grid gap-px bg-slate-200 sm:grid-cols-2 lg:grid-cols-4">
        {statusChain(status, alerts).map((l) => (
          <li key={l.name} className="bg-white p-4">
            <p className="flex items-center gap-2 text-sm font-medium"><ToneIcon tone={l.tone} />{l.name}</p>
            <p className="mt-1 text-xs text-slate-600">
              {l.value}
              {l.action && <>{". "}<Link href={href(l.action)} className="whitespace-nowrap underline">{ACTION_LABEL[l.action]}</Link></>}
            </p>
          </li>
        ))}
      </ol>
      {blind.length > 0 && (
        <ul className="space-y-1 border-t border-slate-200 p-4 text-sm text-amber-900">
          {blind.map((t) => <li key={t}>{t}</li>)}
        </ul>
      )}
    </section>
  );
}

export function StatusWord({ tone, children }: { tone: StatusTone; children: React.ReactNode }) {
  return <span className={`inline-flex items-center gap-1.5 text-sm ${TONE[tone].text}`}><ToneIcon tone={tone} />{children}</span>;
}
