import type { MarkOutcome } from "@supahound/core/db/detectionSettings";
import { parseCause, type Cause } from "@supahound/core/db/normalMarks";
import type { ProjectRole } from "@supahound/core/db/people";
import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { projectPath } from "./nav";
import { can } from "./people";

// "This is normal for my app" (issue #223, decision 061) as pure functions, so every branch is testable.
// The server actions check the role in the same transaction as the write; RLS refuses the same writes
// again (decisions 045 and 050).

export const canMarkNormal = (role: ProjectRole | null): boolean => can(role, "mark_normal");

// What a mark covers, in the words the confirm page, the list and the email all use.
export interface CauseText {
  // A table shows with its schema.
  label: string;
  question: string;
  quiet: string;
  still: string;
}

export function causeText(cause: Cause): CauseText {
  if (cause.kind === "network") {
    return {
      label: cause.name,
      question: `Do your own servers use the network ${cause.name}?`,
      quiet: `The service-role key being used from ${cause.name}.`,
      still: "The key in a browser, a mobile app or a manual tool, on any network, and the key used from any other unfamiliar network.",
    };
  }
  return {
    label: `public.${cause.name}`,
    question: `Is the table public.${cause.name} meant to be read by anyone?`,
    quiet: `Signed-out visitors reading public.${cause.name}, however many rows.`,
    still: "Signed-out visitors reading any other exposed table, and settings that let anyone change this one.",
  };
}

export type NormalNotice = Exclude<MarkOutcome, "invalid"> | "removed" | "not_marked" | "role" | "invalid";

const NOTICES: Record<NormalNotice, { tone: "ok" | "error"; text: string }> = {
  marked: { tone: "ok", text: "Marked normal. It stops alerting from the next check. Everyone on the project gets an email about it." },
  already: { tone: "ok", text: "That was already marked normal." },
  removed: { tone: "ok", text: "Mark removed. It alerts again from the next check." },
  not_marked: { tone: "error", text: "That is not marked normal." },
  role: { tone: "error", text: "Only the project's owners and admins can mark something normal." },
  invalid: { tone: "error", text: "Supahound cannot mark that." },
};

export function normalPath(tenant: TenantId, project: ProjectId, notice?: NormalNotice): string {
  return `${projectPath(tenant, project, "normal")}${notice ? `?normal=${notice}` : ""}`;
}

export function normalNoticeFrom(query: Record<string, string | undefined>): { tone: "ok" | "error"; text: string } | null {
  const n = query.normal;
  return n && Object.hasOwn(NOTICES, n) ? NOTICES[n as NormalNotice] : null;
}

export interface NormalDeps<T> {
  // Inside the project transaction: null when the role may not, else the outcome.
  apply: (cause: Cause) => Promise<T | null>;
}

// `announce` runs after the mark is saved, and only for a new one.
export async function handleMarkNormal(
  tenant: TenantId, project: ProjectId, raw: { kind: unknown; name: unknown },
  deps: NormalDeps<MarkOutcome> & { announce: (cause: Cause) => Promise<void> },
): Promise<string> {
  const cause = parseCause(raw.kind, raw.name);
  if (!cause) return normalPath(tenant, project, "invalid");
  const outcome = await deps.apply(cause);
  if (outcome === "marked") await deps.announce(cause);
  return normalPath(tenant, project, outcome ?? "role");
}

export async function handleRemoveNormal(
  tenant: TenantId, project: ProjectId, raw: { kind: unknown; name: unknown }, deps: NormalDeps<boolean>,
): Promise<string> {
  const cause = parseCause(raw.kind, raw.name);
  if (!cause) return normalPath(tenant, project, "invalid");
  const removed = await deps.apply(cause);
  return normalPath(tenant, project, removed === null ? "role" : removed ? "removed" : "not_marked");
}
