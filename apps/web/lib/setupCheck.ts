import { ALERT_TEST_EXPIRY_SECONDS, type AlertTest } from "@supahound/core/db/alertTests";
import type { MonitoringState } from "@supahound/core/status/monitoring";
import { projectId, type ProjectId, type TenantId } from "@supahound/core/tenancy/scope";
import { projectPath } from "./nav";
import type { PostureState } from "./posture";
import type { StatusTone } from "./status";

// The Setup check page (decision 056) as pure functions. The monitoring status itself comes from
// lib/status.ts, so this page and the dashboard never disagree.

// The project's poll sends the test, so a project that is not polled cannot send one.
export const canTest = (state: MonitoringState): boolean => state !== "stopped";

export type TestState = "none" | "sending" | "failed" | "sent" | "confirmed";

export function testState(test: AlertTest | null, now: Date): TestState {
  if (!test) return "none";
  if (test.confirmedAt) return "confirmed";
  if (test.sentAt) return "sent";
  return now.getTime() - test.requestedAt.getTime() > ALERT_TEST_EXPIRY_SECONDS * 1000 ? "failed" : "sending";
}

export const TEST_VIEW: Record<TestState, { tone: StatusTone; label: string; text: string }> = {
  none: { tone: "idle", label: "Not tested yet", text: "Supahound sends you an email the same way as a real alert. Open the link in it to finish the test." },
  sending: { tone: "idle", label: "Sending", text: "The test goes out with this project's next check, usually within 2 minutes." },
  failed: { tone: "bad", label: "Not sent", text: "The test did not go out within an hour. Check the monitoring status above, then send another one." },
  sent: { tone: "warn", label: "Sent, not confirmed", text: "Open the email and use the link in it. If it is not in your inbox, look in spam and mark it as not spam." },
  confirmed: { tone: "ok", label: "Alerts reach you", text: "You confirmed that the test alert arrived." },
};

// Keep refreshing while a first result is still on its way.
export function stillStarting(monitoring: MonitoringState, posture: PostureState["kind"], test: TestState): boolean {
  if (monitoring === "stopped") return false;
  return monitoring === "starting" || posture === "waiting" || posture === "queued" || test === "sending";
}

export const allSet = (monitoring: MonitoringState, test: TestState): boolean => monitoring === "monitoring" && test === "confirmed";

export function setupPath(tenant: TenantId, project: ProjectId, notice?: "requested" | "too_soon" | "confirmed" | "old_test" | "stopped"): string {
  const base = projectPath(tenant, project, "setup");
  return notice ? `${base}?notice=${notice}` : base;
}

export const SETUP_NOTICES: Record<string, { tone: "ok" | "error"; text: string }> = {
  requested: { tone: "ok", text: "Test alert requested." },
  too_soon: { tone: "error", text: "You asked for a test less than 5 minutes ago. Wait a little, then try again." },
  confirmed: { tone: "ok", text: "Confirmed. Alerts reach you." },
  old_test: { tone: "error", text: "That link belongs to an older test, or to someone else's. Use the newest test email, or send another one." },
  stopped: { tone: "error", text: "Supahound is not watching this project now, so it cannot send a test." },
};

// Test IDs are UUIDs, like project IDs.
export function parseTestId(v: unknown): string | null {
  try {
    return projectId(String(v ?? ""));
  } catch {
    return null;
  }
}
