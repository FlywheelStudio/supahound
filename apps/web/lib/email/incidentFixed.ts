import { cleanText } from "@supahound/core/alerts/email";
import { escapeHtml } from "../security";
import type { RenderedEmail } from "./magicLink";

// Sent to everyone on the project when someone uses an "I fixed this" email link (issue #211, decision
// 052). The link needs no sign-in, so the email says whose link it was and where to undo it. Project
// name and address are untrusted text: links stripped, capped, escaped. The only link is our own.

export interface FixedEmailInput {
  projectName: string;
  title: string;
  // The person the link was sent to; null when they have no address on file.
  linkOwner: string | null;
  incidentUrl: string;
}

export function renderFixedEmail(input: FixedEmailInput): RenderedEmail {
  const project = cleanText(input.projectName, 120);
  const whose = input.linkOwner ? `the email link sent to ${input.linkOwner}` : "an alert email link";
  const lead = `"${input.title}" on ${project} was marked fixed with ${whose}.`;
  const note = "If it comes back, Supahound opens a new incident and emails you. Not fixed? Open the incident and press Undo.";
  return {
    subject: `Marked fixed: ${input.title} on ${project}`.slice(0, 160),
    text: `${lead}\n\n${note}\n\nOpen the incident: ${input.incidentUrl}`,
    html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#0f172a">
<p>${escapeHtml(lead)}</p>
<p>${escapeHtml(note)}</p>
<p><a href="${escapeHtml(input.incidentUrl)}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none">Open the incident</a></p>
</body></html>`,
  };
}
