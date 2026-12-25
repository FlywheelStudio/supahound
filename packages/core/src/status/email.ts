import { cleanText, escapeHtml, MAX_NAME, oneLine, type RenderedEmail } from "../alerts/email.js";
import type { Span } from "../db/outage.js";
import type { MonitoringCause } from "./monitoring.js";

// The two emails about Supahound's own monitoring of a project (issue #225, decision 054). Plain
// facts: since when, why, who has to act, and what was not checked. Never about whether the
// customer's app is up.

interface Links {
  projectUrl: string;
  settingsUrl: string;
}

export interface StoppedEmailInput extends Links {
  projectName: string;
  // The logs were checked through this time; null when nothing was ever checked.
  checkedThrough: Date | null;
  createdAt: Date;
  cause: MonitoringCause;
}

export interface ResumedEmailInput extends Links {
  projectName: string;
  since: Date;
  // Logs after `since` that Supahound never read.
  unchecked: Span[];
}

const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const NOTHING_TO_DO = "There is nothing for you to do.";
const OUR_SIDE = `The checks fail on Supahound's side. ${NOTHING_TO_DO}`;

// The same facts as the project page (apps/web/lib/status.ts), worded for an outage of half an hour.
const WHY: Partial<Record<MonitoringCause, string>> = {
  access_refused: "Supabase refuses Supahound's access to this project. Check that the project still exists in Supabase. If it does, an owner or admin can disconnect Supabase in Supahound and connect it again.",
  rate_limited: `Supabase is limiting how often Supahound may read these logs. ${NOTHING_TO_DO}`,
  query_failed: "Supabase could not return this project's logs. If the project is paused in Supabase, restore it there.",
  network_error: `Supahound cannot reach Supabase. ${NOTHING_TO_DO}`,
  too_much_traffic: `This project sends more traffic than Supahound can read in one check. ${NOTHING_TO_DO}`,
};

function render(subject: string, paragraphs: string[], links: Links): RenderedEmail {
  const e = escapeHtml;
  const rows: [string, string][] = [["Project status:", links.projectUrl], ["Change which emails you get:", links.settingsUrl]];
  return {
    subject: oneLine(subject),
    text: [...paragraphs.flatMap((p) => [p, ""]), ...rows.map(([label, url]) => `${label} ${url}`), "", "Supahound"].join("\n"),
    html: [
      ...paragraphs.map((p) => `<p>${e(p)}</p>`),
      ...rows.map(([label, url]) => `<p>${e(label)} <a href="${e(url)}">${e(url)}</a></p>`),
      "<p>Supahound</p>",
    ].join("\n"),
  };
}

const nameOf = (raw: string) => cleanText(raw, MAX_NAME) || "your project";

export function renderStoppedEmail(i: StoppedEmailInput): RenderedEmail {
  const name = nameOf(i.projectName);
  return render(`Supahound cannot check ${name}`, [
    i.checkedThrough
      ? `Supahound has not been able to check the logs of ${name} since ${utc(i.checkedThrough)}. Until it can, it will not detect an attack on this project or alert you to one.`
      : `Supahound has not been able to check the logs of ${name} since the project was added on ${utc(i.createdAt)}. Until it can, it will not detect an attack on this project or alert you to one.`,
    WHY[i.cause] ?? OUR_SIDE,
    "Supahound keeps trying. When it gets through, it reads the logs it missed, up to the last 24 hours, and emails you again.",
    "This is about Supahound's monitoring, not about whether your app is up.",
  ], i);
}

export function renderResumedEmail(i: ResumedEmailInput): RenderedEmail {
  const name = nameOf(i.projectName);
  const spans = i.unchecked.map((s) => `${utc(s.from)} to ${utc(s.to)}`).join(", and from ");
  return render(`Supahound is checking ${name} again`, [
    `Supahound is checking the logs of ${name} again. The checks had stopped at ${utc(i.since)}.`,
    spans === ""
      ? "It has read the logs it missed. Anything it found is on the project page and in the usual alert emails."
      : `It did not read the logs from ${spans}, so an attack in that time would not have been detected. It has read everything after that.`,
  ], i);
}
