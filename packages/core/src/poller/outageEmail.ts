import type { Pool } from "pg";
import { withTenant } from "../db/tenant.js";
import { closeOutage, openOutage, outageFacts, restoreOutage, uncheckedSpans, type OutageFacts } from "../db/outage.js";
import * as repo from "../db/repo.js";
import type { RenderedEmail } from "../alerts/email.js";
import { opsLog } from "../logging/opsLog.js";
import { renderResumedEmail, renderStoppedEmail } from "../status/email.js";
import { causeOf, STALE_AFTER_MS } from "../status/monitoring.js";
import type { ProjectScope } from "../tenancy/scope.js";
import type { AlertDeps } from "./pollProject.js";

// Emails a project's people once when monitoring stops and once when it recovers (issue #225,
// decision 054). Runs after each finished poll, so a poller that does not run sends nothing: the
// staff heartbeat (issue #133) covers that.

// Longer than the 15 minutes after which the dashboard says "Not monitoring": an email is louder.
export const OUTAGE_EMAIL_AFTER_MS = 30 * 60_000;
// Polls must have kept failing for that long too. A project reconnected after days away has old
// logs, and one failed poll must not email.
export const OUTAGE_LOOKBACK_MS = 60 * 60_000;
export const MIN_FAILED_POLLS = 3;
// A project that fails on and off sends at most one pair of emails in this time.
export const OUTAGE_REPEAT_MS = 6 * 60 * 60_000;

// The failures counted are newer than the last checked window, so a first failure this old also means
// no logs were checked since. `openOutage` makes sure an outage emails once.
export function outageDue(f: OutageFacts, now: Date): boolean {
  const ago = (d: Date) => now.getTime() - d.getTime();
  return !f.emailsOff && f.failures >= MIN_FAILED_POLLS && f.firstFailure !== null && ago(f.firstFailure) >= OUTAGE_EMAIL_AFTER_MS
    && (f.notifiedAt === null || ago(f.notifiedAt) >= OUTAGE_REPEAT_MS);
}

type Finished = { status: "ok" } | { status: "unable_to_assess"; errorCode: string };

interface Claimed {
  kind: "monitoring_stopped" | "monitoring_resumed";
  was: OutageFacts;
  email: RenderedEmail;
  cause: string | null;
  recipients: string[];
}

// Never throws: the poll's own results are already saved.
export async function sendOutageEmails(app: Pool, scope: ProjectScope, alerts: AlertDeps, outcome: Finished, now: Date): Promise<void> {
  const page = (path: string) => new URL(`/w/${scope.tenantId}/p/${scope.projectId}${path}`, alerts.appUrl).toString();
  const links = { projectUrl: page(""), settingsUrl: page("/settings/notifications") };
  try {
    const claimed = await withTenant(app, scope.tenantId, async (tx): Promise<Claimed | null> => {
      const f = await outageFacts(tx, scope.projectId, now, OUTAGE_LOOKBACK_MS);
      if (!f) return null;
      if (outcome.status === "ok") {
        // Still catching up: the logs are not fresh yet.
        if (!f.outageSince || !f.checkedThrough || now.getTime() - f.checkedThrough.getTime() > STALE_AFTER_MS) return null;
        if (!(await closeOutage(tx, scope.projectId)) || f.emailsOff) return null;
        const unchecked = await uncheckedSpans(tx, scope.projectId, f.outageSince);
        return {
          kind: "monitoring_resumed", was: f, cause: null, recipients: await repo.alertRecipients(tx, scope.projectId),
          email: renderResumedEmail({ projectName: f.projectName, since: f.outageSince, unchecked, ...links }),
        };
      }
      // Revoked access has its own email (decision 037), which says what to do; it ends this outage.
      if (outcome.errorCode === "grant_revoked") {
        await closeOutage(tx, scope.projectId);
        return null;
      }
      if (!outageDue(f, now) || !(await openOutage(tx, scope.projectId, f.checkedThrough ?? f.createdAt, now))) return null;
      const cause = causeOf(outcome.errorCode);
      return {
        kind: "monitoring_stopped", was: f, cause, recipients: await repo.alertRecipients(tx, scope.projectId),
        email: renderStoppedEmail({ projectName: f.projectName, checkedThrough: f.checkedThrough, createdAt: f.createdAt, cause, ...links }),
      };
    });
    if (!claimed) return;

    const total = claimed.recipients.length;
    let sent = 0;
    // One email each: members never see each other's addresses.
    for (const to of claimed.recipients) {
      try {
        await alerts.send({ to, from: alerts.from, ...claimed.email });
        sent += 1;
      } catch {
        // Counted below.
      }
    }
    const outcomeOf = total === 0 ? "no_recipients" : sent === 0 ? "failed" : sent < total ? "partial" : "sent";
    await withTenant(app, scope.tenantId, async (tx) => {
      if (outcomeOf === "failed") await restoreOutage(tx, scope.projectId, claimed.was);
      await repo.appendAudit(tx, {
        projectId: scope.projectId,
        action: "alert_email",
        detail: { kind: claimed.kind, cause: claimed.cause, recipients: total, sent, failed: total - sent, outcome: outcomeOf },
      });
    });
  } catch {
    // IDs only, never error text (it can hold addresses or SQL).
    opsLog("outage_email_crashed", { project_id: scope.projectId });
  }
}
