import { adminUrl } from "../../dashboardUrl";
import { sendTemplateEmail } from "../../email";
import { vpsStaffRecipients } from "../storage";

export type AbuseLog = (msg: string, extra?: Record<string, unknown>) => void;

/**
 * Emails the INRENT platform administrators about abuse monitoring. True when at least one got it
 * (or there is no one to tell), so the caller can mark the notice as sent; false means retry later.
 */
export async function emailAbuseStaff(
  subject: string,
  title: string,
  intro: string,
  body: string[],
  log: AbuseLog,
  action: { label: string; path: `/${string}` } = { label: "Open the abuse monitor", path: "/abuse" },
): Promise<boolean> {
  const recipients = await vpsStaffRecipients();
  let sent = 0;
  for (const to of recipients) {
    try {
      await sendTemplateEmail(to, {
        subject,
        title,
        intro,
        body,
        action: { label: action.label, url: adminUrl(action.path) },
        footer: "You receive this because you are an INRENT platform administrator.",
      });
      sent++;
    } catch (err) {
      log("abuse monitor email failed", { to, error: String(err) });
    }
  }
  return !recipients.length || sent > 0;
}
