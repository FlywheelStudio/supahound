import { cleanText, escapeHtml, type RenderedEmail } from "../alerts/email.js";
import { PRICE_CENTS, PRICE_LABEL, TRIAL_DAYS, type Seats } from "../billing/policy.js";
import type { SeverityCounts } from "../posture/findings.js";

// The follow-up emails (decision 057). Counts and Supahound's own words only: no table, policy or
// person's name. Project and workspace names are text people typed, so they are cleaned.

const day = (d: Date) => d.toISOString().slice(0, 10);
const plural = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

function compose(subject: string, blocks: (string | string[])[], button: { label: string; url: string }, footer: string): RenderedEmail {
  const e = escapeHtml;
  return {
    subject,
    text: [...blocks.flatMap((b) => [...(typeof b === "string" ? [b] : b.map((i) => `- ${i}`)), ""]), `${button.label}: ${button.url}`, "", footer, "", "Supahound"].join("\n"),
    html: `<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;color:#0f172a">
${blocks.map((b) => (typeof b === "string" ? `<p>${e(b)}</p>` : `<ul>${b.map((i) => `<li>${e(i)}</li>`).join("")}</ul>`)).join("\n")}
<p><a href="${e(button.url)}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none">${e(button.label)}</a></p>
<p style="color:#475569;font-size:13px">${e(footer)}</p>
</body></html>`,
  };
}

export function countsLine(c: SeverityCounts): string | null {
  const parts = (["critical", "high", "medium", "low"] as const).filter((s) => c[s] > 0).map((s) => `${c[s]} ${s}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

export function renderFirstScanEmail(i: {
  projectName: string; counts: SeverityCounts;
  // checkTitle texts, worst first.
  top: string[]; advisorMissing: boolean; url: string;
}): RenderedEmail {
  const project = cleanText(i.projectName, 80) || "your project";
  const counts = countsLine(i.counts);
  return compose("Your first Supahound security scan is ready", [
    `Supahound finished the first security scan of ${project} and now watches its traffic.`,
    ...(counts ? [`It found: ${counts}. Start with:`, i.top.slice(0, 3)] : ["The scan found nothing to fix."]),
    ...(i.advisorMissing ? ["Supabase's Security Advisor did not answer, so its results are not in this scan. Supahound tries again every day."] : []),
  ], { label: counts ? "See what to fix" : "See the scan", url: i.url }, "You get this email once, for the first project of this workspace.");
}

export type SetupStep = "card" | "connect" | "projects";
const STEP: Record<SetupStep, { left: string; label: string }> = {
  card: { left: `The next step is to add a card. Nothing is charged now, and your ${TRIAL_DAYS} free days start only when you watch your first project.`, label: "Add a card" },
  connect: { left: "The next step is to connect Supabase. An Owner or Administrator of the Supabase organization must approve it. If that is not you, ask one of them.", label: "Connect Supabase" },
  projects: { left: "Supabase is connected. The last step is to choose the projects to watch.", label: "Choose projects" },
};

export function renderUnfinishedEmail(i: { workspaceName: string; step: SetupStep; url: string }): RenderedEmail {
  const ws = cleanText(i.workspaceName, 80) || "your workspace";
  return compose("Finish setting up Supahound", [
    `You created ${ws} on Supahound, but no project is being watched yet.`, STEP[i.step].left,
  ], { label: STEP[i.step].label, url: i.url }, "This is the only reminder. If you do not want to continue, you can ignore it.");
}

export function monthlyPrice(seats: Seats): string {
  const cents = seats.starter * PRICE_CENTS.starter + seats.pro * PRICE_CENTS.pro;
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 === 0 ? 0 : 2 })}`;
}

export function renderTrialEndingEmail(i: {
  workspaceName: string; trialEnd: Date; seats: Seats; incidents: number; toFix: number; url: string;
}): RenderedEmail {
  const ws = cleanText(i.workspaceName, 80) || "your workspace";
  const lines = [
    ...(i.seats.starter > 0 ? [`${i.seats.starter} × Starter at ${PRICE_LABEL.starter}`] : []),
    ...(i.seats.pro > 0 ? [`${i.seats.pro} × Pro at ${PRICE_LABEL.pro}`] : []),
  ];
  return compose(`Your Supahound trial ends on ${day(i.trialEnd)}`, [
    `The free trial of ${ws} ends on ${day(i.trialEnd)}. From then on it costs ${monthlyPrice(i.seats)} a month at today's traffic, plus tax where it applies:`,
    lines,
    `During the trial, Supahound opened ${plural(i.incidents, "incident")}. Its security scans now list ${plural(i.toFix, "thing")} to fix.`,
    "To keep watching, do nothing. To pay nothing, remove your projects or close the workspace before that date.",
  ], { label: "Review plan and projects", url: i.url }, "You get this email once, because you are an owner or admin of this workspace.");
}
