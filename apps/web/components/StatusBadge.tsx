import type { IncidentStatus } from "@supahound/core/db/repo";

// What happened to an incident (issue #44, decision 052). "Went quiet" is the poller closing it because
// the activity stopped; only a person makes it "Marked fixed".
const STATUS: Record<IncidentStatus, { label: string; className: string }> = {
  open: { label: "Open", className: "border-red-300 text-red-800" },
  fixed: { label: "Marked fixed", className: "border-emerald-300 text-emerald-800" },
  normal: { label: "Marked normal", className: "border-sky-300 text-sky-800" },
  resolved: { label: "Went quiet", className: "border-slate-300 text-slate-600" },
};

export function StatusBadge({ status }: { status: IncidentStatus }) {
  const s = STATUS[status];
  return <span className={`rounded border px-2 py-0.5 text-xs font-semibold ${s.className}`}>{s.label}</span>;
}

// It repeats an incident someone marked fixed.
export function CameBackBadge() {
  return <span className="rounded border border-amber-400 px-2 py-0.5 text-xs font-semibold text-amber-900">Came back</span>;
}
