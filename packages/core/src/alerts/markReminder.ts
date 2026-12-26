import type { Pool } from "pg";
import { claimEndingMarks, MARK_DAYS, markLabel, releaseEndingMarks, type EndingMarks } from "../db/normalMarks.js";
import { alertPeople, appendAudit } from "../db/repo.js";
import { withTenant } from "../db/tenant.js";
import { opsLog } from "../logging/opsLog.js";
import type { TenantId } from "../tenancy/scope.js";
import { cleanText, escapeHtml, type RenderedEmail } from "./email.js";

// "Still normal?" (decision 062): one email per project, a week before its marks end, to the people who
// can keep them. Doing nothing is safe: the alerts come back.

export function renderStillNormalEmail(input: { projectName: string; marks: EndingMarks["marks"]; listUrl: string }): RenderedEmail {
  const project = cleanText(input.projectName, 120);
  const items = input.marks.map((m) => `${cleanText(markLabel(m), 120)}: ends ${m.endsAt.toISOString().slice(0, 10)}`);
  const intro = `You marked ${items.length === 1 ? "this" : "these"} normal for ${project}, so ${items.length === 1 ? "it sends" : "they send"} no alerts:`;
  const after = `Still normal? Keep a mark for ${MARK_DAYS} more days. If you do nothing, it ends and Supahound alerts on it again.`;
  return {
    subject: `Still normal? ${items.length === 1 ? "A mark ends" : `${items.length} marks end`} soon on ${project}`.slice(0, 160),
    text: [intro, "", ...items.map((i) => `- ${i}`), "", after, "", `Review marks: ${input.listUrl}`].join("\n"),
    html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#0f172a">
<p>${escapeHtml(intro)}</p>
<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>
<p>${escapeHtml(after)}</p>
<p><a href="${escapeHtml(input.listUrl)}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none">Review marks</a></p>
</body></html>`,
  };
}

export interface ReminderMailer {
  send: (message: { to: string; from: { email: string; name: string }; subject: string; text: string; html: string }) => Promise<unknown>;
  from: { email: string; name: string };
  appUrl: string;
}

// Part of the daily data job. The marks are claimed first, so a retried job never emails twice; a mark
// that no sent email named is released for the next day. Returns the emails sent.
export async function sendMarkReminders(pool: Pool, tenant: TenantId, mailer: ReminderMailer): Promise<number> {
  let total = 0;
  for (const e of await withTenant(pool, tenant, claimEndingMarks)) {
    // Each person reads only about marks they can keep: a person's lookups are the Owners' (decision 063).
    const people = (await withTenant(pool, tenant, (tx) => alertPeople(tx, e.project)))
      .map((p) => ({ email: p.email, marks: e.marks.filter((m) => (m.kind === "person_table" ? p.owner : p.mayMark)) }))
      .filter((p) => p.marks.length > 0);
    const listUrl = new URL(`/w/${tenant}/p/${e.project}/settings/normal`, mailer.appUrl).toString();
    const results = await Promise.allSettled(people.map(async (p) =>
      mailer.send({ to: p.email, from: mailer.from, ...renderStillNormalEmail({ projectName: e.projectName, marks: p.marks, listUrl }) })));
    const told = new Set(people.flatMap((p, i) => (results[i]!.status === "fulfilled" ? p.marks.map((m) => m.id) : [])));
    const untold = e.marks.map((m) => m.id).filter((id) => !told.has(id));
    const sent = results.filter((r) => r.status === "fulfilled").length;
    const failed = results.length - sent;
    await withTenant(pool, tenant, async (tx) => {
      if (untold.length > 0) await releaseEndingMarks(tx, untold);
      await appendAudit(tx, { projectId: e.project, action: "alert_email", detail: { kind: "still_normal", marks: e.marks.length, recipients: people.length, sent, failed } });
    });
    if (failed > 0) opsLog("project_notice_email_failed", { project_id: e.project, failed });
    total += sent;
  }
  return total;
}
