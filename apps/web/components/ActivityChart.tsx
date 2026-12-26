import type { ActivityView } from "../lib/activity";

// Requests per hour (issue #219). Drawn with HTML and CSS only: no script and no chart library. The
// table under it holds the same numbers for keyboards, screen readers and touch.

const HATCH = "bg-[repeating-linear-gradient(135deg,#fecaca_0_3px,#ffffff_3px_7px)] outline outline-1 -outline-offset-1 outline-red-500";

export function ActivityChart({ view }: { view: ActivityView }) {
  const { bars } = view;
  return (
    <div className="rounded-md border border-slate-200 bg-white p-4">
      <p className="text-sm text-slate-700">{view.summary}</p>
      <div aria-hidden className="mt-8 grid h-28 grid-cols-[repeat(24,minmax(0,1fr))] gap-0.5 border-b border-slate-400">
        {bars.map((b, i) => (
          <div key={b.key} data-state={b.state} className={`group relative flex items-end ${b.state === "partly" || b.state === "unchecked" ? HATCH : "hover:bg-slate-100"}`}>
            {/* A counted hour keeps a visible sliver, so a quiet hour differs from an empty one. */}
            <span className="block w-full rounded-t-[3px] bg-slate-500" style={{ height: `${b.height}%`, minHeight: b.height > 0 ? 2 : 0 }} />
            <span className={`pointer-events-none absolute bottom-full z-10 mb-1 hidden whitespace-nowrap rounded bg-slate-950 px-2 py-1 text-xs text-white group-hover:block ${i < bars.length / 2 ? "left-0" : "right-0"}`}>
              {b.hour} UTC: {b.value}
            </span>
          </div>
        ))}
      </div>
      <div aria-hidden className="mt-1 flex justify-between text-xs text-slate-500">
        <span>{bars[0]?.hour} UTC</span>
        <span>{bars[Math.floor(bars.length / 2)]?.hour}</span>
        <span>Now</span>
      </div>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-x-6 gap-y-2 text-sm text-slate-600">
        <p aria-hidden className="flex flex-wrap gap-4">
          <span className="flex items-center gap-2"><span className="h-3 w-3 rounded-sm bg-slate-500" />Requests seen</span>
          {view.gaps && <span className="flex items-center gap-2"><span className={`h-3 w-3 ${HATCH}`} />Not checked</span>}
        </p>
        <details className="open:w-full">
          <summary className="cursor-pointer underline">Show as a table</summary>
          <table className="mt-2 w-full text-left">
            <caption className="sr-only">Requests per hour, last 24 hours</caption>
            <thead><tr><th scope="col" className="py-1 pr-4 font-medium">Hour (UTC)</th><th scope="col" className="py-1 font-medium">Requests</th></tr></thead>
            <tbody>
              {bars.map((b) => (
                <tr key={b.key} className="border-t border-slate-100"><td className="py-1 pr-4">{b.hour}</td><td className="py-1">{b.value}</td></tr>
              ))}
            </tbody>
          </table>
        </details>
      </div>
    </div>
  );
}
