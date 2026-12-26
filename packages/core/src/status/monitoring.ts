import type { Detector } from "../detectors/rules.js";

// One answer to "is Supahound watching this project?" (issue #212). It is about Supahound's own
// monitoring, never about whether the customer's app is up. Pure: the facts come from
// `listProjects`, the clock and the billing mode from the caller, so every state is unit-tested.

export type MonitoringState = "monitoring" | "partial" | "no_traffic" | "not_monitoring" | "starting" | "stopped";

export type MonitoringCause =
  // stopped
  | "removed" | "disconnected" | "billing"
  // not_monitoring
  | "access_revoked" | "access_refused" | "rate_limited" | "query_failed" | "network_error" | "too_much_traffic" | "internal" | "delayed"
  // no_traffic
  | "traffic_stopped" | "no_traffic_yet"
  // partial
  | "checks_blind";

// Why a check cannot work: never a clean result (decision 024).
export type BlindReason = "ownership_not_loaded" | "caller_not_in_logs" | "not_all_read" | "posture_not_loaded" | "posture_stale";

export interface MonitoringFacts {
  createdAt: Date;
  paused: boolean;
  disconnectReason: "user" | "revoked" | null;
  // Decision 042: a removed project is watched until this time.
  activeUntil: Date | null;
  // Billing lets the poller visit this workspace. Ignored when billing is off.
  pollable: boolean;
  // End of the newest window whose logs were read and checked. Unlike last_polled_at, a failed or
  // unfinished poll does not move it.
  checkedThrough: Date | null;
  // The newest poll that finished, either way.
  lastFinished: { status: "ok" | "unable_to_assess"; errorCode: string | null; at: Date | null } | null;
  // The newest counted windows all held no request: "stopped" after earlier traffic, "never" without.
  quiet: "stopped" | "never" | null;
  ownershipLoaded: boolean;
  // Checks whose caller fields keep arriving empty in this project's logs (issue #130).
  callerBlind: Detector[];
  // Checks that several of the latest polls, though they saw traffic, could not run on all of it
  // (decision 051: caps on what one poll reads).
  notAllRead: Detector[];
  postureLoadedAt: Date | null;
}

export interface MonitoringStatus {
  state: MonitoringState;
  cause: MonitoringCause | null;
  checkedThrough: Date | null;
  blind: { detector: Detector; reason: BlindReason }[];
}

// A healthy poll runs every minute and ends about two minutes behind now (LAG_SECONDS). The staff
// heartbeat uses the same 15 minutes.
export const STALE_AFTER_MS = 15 * 60_000;
// The posture scan runs daily and retries hourly, so two days without one is a failure.
export const POSTURE_STALE_MS = 48 * 60 * 60_000;

// Every check, in the order the pages list them. The type makes a new detector a compile error here.
const CHECKS: Record<Detector, true> = {
  cross_tenant: true, service_role_misuse: true, exposed_read: true, rpc_exposure: true, storage_listing: true,
};
export const ALL_CHECKS = Object.keys(CHECKS) as Detector[];
const POSTURE_CHECKS: readonly Detector[] = ["exposed_read", "rpc_exposure", "storage_listing"];

const CAUSE_OF: Readonly<Record<string, MonitoringCause>> = {
  grant_revoked: "access_revoked",
  unauthorized: "access_refused",
  token_refresh_failed: "network_error",
  rate_limited: "rate_limited",
  query_failed: "query_failed",
  network_error: "network_error",
  rollup_partial: "too_much_traffic",
  // Before decision 051.
  rollup_saturated: "too_much_traffic",
};

// Codes that are Supahound's own fault (token_unavailable, worker_lost), and codes added later.
export function causeOf(errorCode: string | null): MonitoringCause {
  return (errorCode !== null && Object.hasOwn(CAUSE_OF, errorCode) ? CAUSE_OF[errorCode] : undefined) ?? "internal";
}

export function blindChecks(f: MonitoringFacts, now: Date): MonitoringStatus["blind"] {
  const blind = new Map<Detector, BlindReason>();
  if (!f.ownershipLoaded) blind.set("cross_tenant", "ownership_not_loaded");
  for (const d of f.callerBlind) if (!blind.has(d)) blind.set(d, "caller_not_in_logs");
  for (const d of f.notAllRead) if (!blind.has(d)) blind.set(d, "not_all_read");
  const posture = f.postureLoadedAt === null ? "posture_not_loaded"
    : now.getTime() - f.postureLoadedAt.getTime() > POSTURE_STALE_MS ? "posture_stale" : null;
  if (posture) for (const d of POSTURE_CHECKS) blind.set(d, posture);
  return ALL_CHECKS.flatMap((detector) => {
    const reason = blind.get(detector);
    return reason ? [{ detector, reason }] : [];
  });
}

// The first match wins, worst news first, so a project never reads better than it is. A poll in
// progress is not a state: it hid the failure before it.
export function monitoringStatus(f: MonitoringFacts, now: Date, billingOn: boolean): MonitoringStatus {
  const base = { checkedThrough: f.checkedThrough, blind: blindChecks(f, now) };
  const is = (state: MonitoringState, cause: MonitoringCause | null): MonitoringStatus => ({ ...base, state, cause });
  const old = (d: Date) => now.getTime() - d.getTime() > STALE_AFTER_MS;

  if (f.activeUntil && f.activeUntil <= now) return is("stopped", "removed");
  if (f.paused) return f.disconnectReason === "revoked" ? is("not_monitoring", "access_revoked") : is("stopped", "disconnected");
  if (billingOn && !f.pollable) return is("stopped", "billing");

  if (f.checkedThrough === null && !old(f.createdAt)) return is("starting", null);
  if (f.checkedThrough === null || old(f.checkedThrough)) {
    // A cause is only as good as its age: an hour-old error does not explain why nothing ran since.
    const last = f.lastFinished;
    const recent = last?.status === "unable_to_assess" && last.at !== null && !old(last.at);
    return is("not_monitoring", recent ? causeOf(last.errorCode) : "delayed");
  }
  if (f.quiet) return is("no_traffic", f.quiet === "stopped" ? "traffic_stopped" : "no_traffic_yet");
  if (base.blind.length > 0) return is("partial", "checks_blind");
  return is("monitoring", null);
}
