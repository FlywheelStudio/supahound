import type { Severity } from "../detectors/finding.js";
import { cleanText, detectorLabel, escapeHtml, type RenderedEmail } from "./email.js";

// A new project's first 24 hours (decision 060): medium and low incidents wait for one summary email.

export const QUIET_HOURS = 24;

export interface HeldIncident {
  id: string;
  severity: Severity;
  detectors: string[];
  signals: string[];
}

// Critical and high alerts, a rise in severity and a problem that came back never wait.
export function heldOnFirstDay(a: { severity: Severity; alertedSeverity: Severity | null; cameBack: boolean }): boolean {
  return (a.severity === "medium" || a.severity === "low") && a.alertedSeverity === null && !a.cameBack;
}

export function renderFirstDayEmail(input: { projectName: string; incidents: HeldIncident[]; incidentsUrl: string; settingsUrl: string }): RenderedEmail {
  const project = cleanText(input.projectName, 120) || "Your project";
  const n = input.incidents.length;
  const groups = new Map<string, number>();
  for (const i of input.incidents) {
    const key = `${i.severity === "medium" ? "Medium" : "Low"}: ${i.detectors.map(detectorLabel).join(" and ")}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const lines = [...groups].map(([label, count]) => (count > 1 ? `${label} (${count} incidents)` : label));
  const intro = `In its first day, Supahound found ${n} medium or low ${n === 1 ? "incident" : "incidents"} on ${project}. It held them for this one email:`;
  const after = "For each one, say you fixed it or that it is normal for your app. From now on, each new incident emails on its own.";
  const settings = "Change which severities email you in project settings";
  return {
    subject: `First day on ${project}: ${n} ${n === 1 ? "incident" : "incidents"} to review`.slice(0, 160),
    text: [intro, "", ...lines.map((l) => `- ${l}`), "", after, "", `Review the incidents: ${input.incidentsUrl}`, "", `${settings}: ${input.settingsUrl}`].join("\n"),
    html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#0f172a">
<p>${escapeHtml(intro)}</p>
<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
<p>${escapeHtml(after)}</p>
<p><a href="${escapeHtml(input.incidentsUrl)}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none">Review the incidents</a></p>
<p style="font-size:12px;color:#64748b"><a href="${escapeHtml(input.settingsUrl)}" style="color:#64748b">${escapeHtml(settings)}</a></p>
</body></html>`,
  };
}
