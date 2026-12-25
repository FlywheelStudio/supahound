import { cleanText } from "@supahound/core/alerts/email";
import type { CauseText } from "../normal";
import { escapeHtml } from "../security";
import type { RenderedEmail } from "./magicLink";

// Emails to everyone on a project about a mark someone made. The project's name, addresses and the
// marked name are untrusted text: links stripped, capped, escaped. The only link is our own.

function render(subject: string, lines: string[], button: string, url: string): RenderedEmail {
  return {
    subject: subject.slice(0, 160),
    text: `${lines.join("\n\n")}\n\n${button}: ${url}`,
    html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#0f172a">
${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("\n")}
<p><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none">${escapeHtml(button)}</a></p>
</body></html>`,
  };
}

// Someone used an "I fixed this" email link (issue #211, decision 052). The link needs no sign-in, so
// the email says whose link it was and where to undo it.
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
  return render(`Marked fixed: ${input.title} on ${project}`, [
    `"${input.title}" on ${project} was marked fixed with ${whose}.`,
    "If it comes back, Supahound opens a new incident and emails you. Not fixed? Open the incident and press Undo.",
  ], "Open the incident", input.incidentUrl);
}

// Someone marked a cause normal (issue #223, decision 057).
export interface NormalEmailInput {
  projectName: string;
  cause: CauseText;
  by: string | null;
  // True when a mark was kept for longer, not made.
  kept?: boolean;
  listUrl: string;
}

export function renderNormalEmail(input: NormalEmailInput): RenderedEmail {
  const project = cleanText(input.projectName, 120);
  const label = cleanText(input.cause.label, 120);
  return render(`${input.kept ? "Kept" : "Marked"} normal: ${label} on ${project}`, [
    `${input.by ?? "Someone on the project"} ${input.kept ? "kept" : "marked"} ${label} normal for ${project}.`,
    `No longer alerts: ${cleanText(input.cause.quiet, 400)}`,
    `Still alerts: ${cleanText(input.cause.still, 400)}`,
    `How long: ${input.cause.lasts}`,
    "Not normal? An owner or admin can remove the mark.",
  ], "Review what is marked normal", input.listUrl);
}
