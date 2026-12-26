import { createHash } from "node:crypto";

export type Severity = "critical" | "high" | "medium" | "low";

export const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

export function maxSeverity(list: Severity[]): Severity {
  return list.reduce<Severity>((a, b) => (SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a), "low");
}

export type EvidenceValue = string | number | boolean | null;

// A detector's output. Evidence holds structured features only (counts, enums, hashes, ASNs):
// the PRD bars raw attacker-controlled strings (user agents, query values) from later stages.
export interface Finding {
  detector: "cross_tenant" | "service_role_misuse" | "exposed_read" | "rpc_exposure" | "storage_listing" | "read_volume";
  severity: Severity;
  actor: string;
  signals: string[];
  firstSeen: string;
  lastSeen: string;
  hits: number;
  evidence: Record<string, EvidenceValue>;
}

// Short stable fingerprint for a value the alert must reference but not repeat.
export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

// A signed-in caller's incident key. A plain ID (a UUID, or another issuer's short ID) is kept; any
// other subject is fingerprinted, so the key always fits the column and never holds free text.
export function userActor(subject: string): string {
  return /^[A-Za-z0-9_|.:-]{1,64}$/.test(subject) ? `user:${subject}` : `user:h:${fingerprint(subject)}`;
}

// Request paths are attacker-controlled. A name taken from one is kept only when it is a plain
// Postgres identifier, so free text never reaches evidence, alerts or a prompt.
export function safeIdentifier(name: string | null): string | null {
  return name !== null && /^[a-z_][a-z0-9_]{0,62}$/.test(name) ? name : null;
}
