import type { MarkOutcome } from "@supahound/core/db/detectionSettings";
import { isPerson, MARK_DAYS, markLabel, parseCause, personTable, type Cause } from "@supahound/core/db/normalMarks";
import type { ProjectRole } from "@supahound/core/db/people";
import { LIST_BURST_HITS } from "@supahound/core/detectors/storageListing";
import { LOOKUP_BURST } from "@supahound/core/db/fixSql";
import type { ProjectId, TenantId } from "@supahound/core/tenancy/scope";
import { parseIncidentId } from "./incidents";
import { markNormalPath, projectPath } from "./nav";
import { can } from "./people";

// "This is normal for my app" (issue #223, decision 061) as pure functions, so every branch is testable.
// The server actions check the role in the same transaction as the write; RLS refuses the same writes
// again (decisions 045 and 050).

// Removing a mark needs only mark_normal: it brings alerts back.
export const canMarkCause = (role: ProjectRole | null, cause: Cause): boolean => can(role, cause.kind === "person_table" ? "mark_person" : "mark_normal");
export const canMarkNormal = (role: ProjectRole | null): boolean => can(role, "mark_normal");

// What a mark covers, in the words the confirm page, the list and the email all use.
export interface CauseText {
  type: string;
  label: string;
  question: string;
  quiet: string;
  still: string;
  lasts: string;
}

const UNTIL_REMOVED = "Until an owner or admin removes the mark.";
const ENDS = `${MARK_DAYS} days. Owners and admins get an email a week before, and can keep it. The activity is still recorded.`;
const BURST = "a burst of calls from one network, at the limit set on Notifications";

export function causeText(cause: Cause): CauseText {
  const label = markLabel(cause);
  switch (cause.kind) {
    case "network":
      return {
        type: "Network", label, lasts: UNTIL_REMOVED,
        question: `Do your own servers use the network ${label}?`,
        quiet: `The service-role key being used from ${label}.`,
        still: "The key in a browser, a mobile app or a manual tool, on any network, and the key used from any other unfamiliar network.",
      };
    case "table":
      return {
        type: "Table", label, lasts: UNTIL_REMOVED,
        question: `Is the table ${label} meant to be read by anyone?`,
        quiet: `Signed-out visitors reading ${label}, however many rows.`,
        still: "Signed-out visitors reading any other exposed table, and settings that let anyone change this one.",
      };
    case "function":
      return {
        type: "Function", label, lasts: ENDS,
        question: `Is the function ${label} meant to be called by anyone?`,
        quiet: `Calls to ${label}, by signed-out visitors and signed-in users.`,
        still: `For signed-out visitors, ${BURST}. Calls to any other exposed function.`,
      };
    case "user_function":
      return {
        type: "Function", label, lasts: ENDS,
        question: `Is the function public.${cause.name}() meant to be called by any signed-in user?`,
        quiet: `Signed-in users calling public.${cause.name}().`,
        still: "Signed-out visitors calling it, and calls to any other exposed function.",
      };
    case "person_table":
      return {
        type: "Person", label, lasts: ENDS.replace("Owners and admins", "Owners"),
        question: `Does this person look up customers in ${personTable(cause)} for you?`,
        quiet: `User ${cause.name.slice(0, 8)} reading one other person's rows at a time in ${personTable(cause)}.`,
        still: `The same person changing data, reading many people's rows with one request, reading another table, or making ${LOOKUP_BURST} lookups or more in one check. Anyone else reading ${personTable(cause)}.`,
      };
    case "bucket":
      return {
        type: "Storage", label, lasts: ENDS,
        question: `Is the bucket ${cause.name} meant to be listed by anyone?`,
        quiet: `Signed-out visitors listing the files in ${label}.`,
        still: `${LIST_BURST_HITS} listings or more from one network in one check, and signed-out visitors listing any other bucket.`,
      };
  }
}

export type NormalNotice = Exclude<MarkOutcome, "invalid"> | "removed" | "kept" | "not_marked" | "role" | "owner_role" | "person" | "invalid";

const NOTICES: Record<NormalNotice, { tone: "ok" | "error"; text: string }> = {
  marked: { tone: "ok", text: "Marked normal. It stops alerting from the next check. Everyone on the project gets an email about it." },
  already: { tone: "ok", text: "That was already marked normal." },
  removed: { tone: "ok", text: "Mark removed. It alerts again from the next check." },
  kept: { tone: "ok", text: `Kept for ${MARK_DAYS} more days. Everyone on the project gets an email about it.` },
  not_marked: { tone: "error", text: "That is not marked normal." },
  role: { tone: "error", text: "Only the project's owners and admins can mark something normal." },
  owner_role: { tone: "error", text: "Only the project's owners can mark a person's lookups normal." },
  person: { tone: "error", text: "That user ID is not the person in this incident. Nothing was marked." },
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

// A person's lookups: the owner must also enter that person's Supabase user ID, so nobody marks a stranger
// from an alias. Checked before any database call.
export function refusePerson(cause: Cause, userId: unknown): "person" | null {
  return cause.kind === "person_table" && !isPerson(cause, userId) ? "person" : null;
}

const refused = (cause: Cause) => (cause.kind === "person_table" ? "owner_role" as const : "role" as const);

// `announce` runs after the mark is saved, and only for a new one.
export async function handleMarkNormal(
  tenant: TenantId, project: ProjectId, raw: { kind: unknown; name: unknown; userId?: unknown; incidentId?: unknown },
  deps: NormalDeps<MarkOutcome> & { announce: (cause: Cause) => Promise<void> },
): Promise<string> {
  const cause = parseCause(raw.kind, raw.name);
  if (!cause) return normalPath(tenant, project, "invalid");
  const wrong = refusePerson(cause, raw.userId);
  if (wrong) {
    // Back to the page with the field, when the form came from it.
    const incident = typeof raw.incidentId === "string" ? parseIncidentId(raw.incidentId) : null;
    return incident ? `${markNormalPath(tenant, project, incident)}?normal=${wrong}` : normalPath(tenant, project, wrong);
  }
  const outcome = await deps.apply(cause);
  if (outcome === "marked") await deps.announce(cause);
  return normalPath(tenant, project, outcome ?? refused(cause));
}

export async function handleRemoveNormal(
  tenant: TenantId, project: ProjectId, raw: { kind: unknown; name: unknown }, deps: NormalDeps<boolean>,
): Promise<string> {
  const cause = parseCause(raw.kind, raw.name);
  if (!cause) return normalPath(tenant, project, "invalid");
  const removed = await deps.apply(cause);
  return normalPath(tenant, project, removed === null ? "role" : removed ? "removed" : "not_marked");
}

// Keeps a mark that ends for 90 more days. Everyone is told, as for a new mark.
export async function handleKeepNormal(
  tenant: TenantId, project: ProjectId, raw: { kind: unknown; name: unknown },
  deps: NormalDeps<boolean> & { announce: (cause: Cause) => Promise<void> },
): Promise<string> {
  const cause = parseCause(raw.kind, raw.name);
  if (!cause) return normalPath(tenant, project, "invalid");
  const kept = await deps.apply(cause);
  if (kept) await deps.announce(cause);
  return normalPath(tenant, project, kept === null ? refused(cause) : kept ? "kept" : "not_marked");
}
