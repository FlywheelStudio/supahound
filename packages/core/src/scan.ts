import type { EdgeEvent } from "./logs/event.js";
import { MAX_FIELD_BYTES } from "./logs/sql.js";
import type { OwnershipMap } from "./ownership/ownership.js";
import { detectCrossTenant } from "./detectors/crossTenant.js";
import { detectServiceRoleMisuse, type ServiceRoleContext } from "./detectors/serviceRole.js";
import { detectExposedReads } from "./detectors/exposedRead.js";
import { detectRpcExposure } from "./detectors/rpcExposure.js";
import { detectStorageListing } from "./detectors/storageListing.js";
import { SEVERITY_RANK, type Finding } from "./detectors/finding.js";
import type { AnonReadable, DefinerExposure } from "./posture/findings.js";

export interface ScanContext extends ServiceRoleContext {
  ownership: OwnershipMap;
  // Tables posture shows readable by anon (issue #132). Absent or empty: no anon-read findings.
  anonReadable?: ReadonlyMap<string, AnonReadable>;
  // SECURITY DEFINER functions posture shows anon-executable (issue #131). Absent or empty: no
  // RPC findings.
  anonDefiners?: ReadonlyMap<string, DefinerExposure>;
  // SECURITY DEFINER functions posture shows authenticated-executable (issue #157). Absent or
  // empty: no signed-in definer findings.
  authenticatedDefiners?: ReadonlyMap<string, DefinerExposure>;
  // Buckets posture shows anyone may list (issue #157). Anon listings of other buckets stay low.
  listableBuckets?: ReadonlySet<string>;
  // Detector 12's paging threshold for this project (decision 045). Absent: RPC_BURST_HITS.
  rpcBurstHits?: number;
}

// Query-string characters one poll parses. Far above real traffic; bounds the Worker's CPU time.
export const MAX_PARSED_CHARS = 8_000_000;

export interface ScanResult {
  findings: Finding[];
  // Detectors that could not read every event. The poll records them, so a gap never reads as clean.
  unassessed: Finding["detector"][];
}

// Runs the baseline-free detectors over one poll. Scoring, deduplication across polls and
// alerting belong to the incident engine. One event, or one detector, that fails costs only itself.
export function scanAll(events: EdgeEvent[], ctx: ScanContext): ScanResult {
  const findings: Finding[] = [];
  const unassessed = new Set<Finding["detector"]>();
  let parsed = 0;
  for (const event of events) {
    parsed += event.search.length;
    // Over the budget, or cut short by the rollup: the filters were not read in full.
    if (parsed > MAX_PARSED_CHARS || event.search.length >= MAX_FIELD_BYTES.search!) unassessed.add("cross_tenant");
    if (parsed > MAX_PARSED_CHARS) break;
    try {
      const f = detectCrossTenant(event, ctx.ownership);
      if (f) findings.push(f);
    } catch {
      unassessed.add("cross_tenant");
    }
  }
  const run = (detector: Finding["detector"], detect: () => Finding[]) => {
    try {
      for (const f of detect()) findings.push(f);
    } catch {
      unassessed.add(detector);
    }
  };
  run("service_role_misuse", () => detectServiceRoleMisuse(events, ctx));
  run("rpc_exposure", () => detectRpcExposure(events, ctx.anonDefiners ?? new Map(), ctx.authenticatedDefiners ?? new Map(), ctx.rpcBurstHits));
  run("storage_listing", () => detectStorageListing(events, ctx.listableBuckets ?? new Set()));
  run("exposed_read", () => detectExposedReads(events, ctx.anonReadable ?? new Map()));
  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.hits - a.hits);
  return { findings, unassessed: [...unassessed] };
}

export const scan = (events: EdgeEvent[], ctx: ScanContext): Finding[] => scanAll(events, ctx).findings;
