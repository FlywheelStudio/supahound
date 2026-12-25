import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { exposureViews, type ExposurePage } from "../lib/nav";
import Link from "./NavLink";

// The head of a project's two Exposures views: Posture (the database) and Security scan (the website).
export function ExposuresHeader({ tenant, project, active }: { tenant: TenantId; project: ProjectId; active: ExposurePage }) {
  return (
    <>
      <h1 className="mb-1 text-2xl font-semibold">Exposures</h1>
      <p className="mb-4 text-sm text-slate-600">What someone outside could reach, and how to close it.</p>
      <nav aria-label="Exposures" className="mb-6 flex gap-6 border-b border-slate-200 text-sm">
        {exposureViews(tenant, project, active).map((v) => (
          <Link
            key={v.href} href={v.href} aria-current={v.current ? "page" : undefined}
            className={`-mb-px border-b-2 py-2 ${v.current ? "border-slate-950 font-medium text-slate-950" : "border-transparent text-slate-600 hover:text-slate-950"}`}
          >
            {v.label}
          </Link>
        ))}
      </nav>
    </>
  );
}
