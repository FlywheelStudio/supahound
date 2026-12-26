import { escapeHtml } from "../security";
import type { RenderedEmail } from "./magicLink";

// The workspace admin invite (decision 058). Any new account can send one before it adds a card, so it
// holds no text the sender typed: not the workspace's name, only their verified address.

export function renderAdminInviteEmail(i: { inviterEmail: string | null; link: string; expiresInDays: number }): RenderedEmail {
  const lead = `${i.inviterEmail ? i.inviterEmail.replace(/\s+/g, " ").slice(0, 320) : "Someone"} asked you to help set up their Supahound workspace, as Admin.`;
  const what = "Supahound watches Supabase apps for attacks. An Admin can add the card, connect Supabase and choose the projects to watch.";
  const note = `Sign in with this email address to accept. The link works once and expires in ${i.expiresInDays} days. If you did not expect this, ignore this email.`;
  return {
    subject: "You are invited to a Supahound workspace",
    text: `${lead}\n\n${what}\n\nAccept the invite:\n${i.link}\n\n${note}`,
    html: `<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;color:#0f172a">
<p>${escapeHtml(lead)}</p>
<p>${escapeHtml(what)}</p>
<p><a href="${escapeHtml(i.link)}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#fff;border-radius:6px;text-decoration:none">Accept the invite</a></p>
<p style="color:#475569;font-size:13px">${escapeHtml(note)}</p>
</body></html>`,
  };
}
