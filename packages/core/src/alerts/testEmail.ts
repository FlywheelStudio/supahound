import { cleanText, escapeHtml, type AlertLevel, type RenderedEmail } from "./email.js";

// The test alert (decision 056): plainly a test, from the same sender as a real alert.

export function renderTestAlertEmail(i: { projectName: string; level: AlertLevel; confirmUrl: string }): RenderedEmail {
  const project = cleanText(i.projectName, 80) || "your project";
  const lead = `This is a test. Nothing happened on ${project}.`;
  const real = "A real alert comes from this same address. Its subject starts with the severity, for example [High].";
  const off = i.level === "off" ? "Email alerts are off for this project, so a real incident would not email you." : null;
  const ask = "Confirm that this email arrived:";
  const spam = "If you found it in spam, mark it as not spam so that real alerts reach your inbox.";
  const e = escapeHtml;
  return {
    subject: `[Test] Supahound alert for ${project}`,
    text: [lead, "", real, ...(off ? ["", off] : []), "", `${ask} ${i.confirmUrl}`, "", spam, "", "Supahound"].join("\n"),
    html: `<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;color:#0f172a">
<p><strong>${e(lead)}</strong></p>
<p>${e(real)}</p>
${off ? `<p>${e(off)}</p>\n` : ""}<p><a href="${e(i.confirmUrl)}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none">It arrived</a></p>
<p style="color:#475569;font-size:13px">${e(spam)}</p>
</body></html>`,
  };
}
