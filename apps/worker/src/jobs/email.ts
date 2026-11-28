import type { Job } from "bullmq";
import { sendTemplateEmail, type AntiPhishingMode } from "@inrent/services/email";
import { emailFromJob, type EmailJob } from "@inrent/services/queue";

type EmailAttempt = Pick<Job<EmailJob>, "data" | "attemptsMade" | "opts">;

/**
 * Every attempt but the last requires the anti-phishing lookup, so a slow or failing database makes
 * BullMQ retry (with backoff) instead of sending a genuine email without the box. The last attempt
 * sends without it rather than dropping an important notice.
 */
export function antiPhishingModeForAttempt(job: Pick<Job, "attemptsMade" | "opts">): AntiPhishingMode {
  return job.attemptsMade + 1 < (job.opts.attempts ?? 1) ? "required" : "best-effort";
}

export async function handleEmailJob(job: EmailAttempt): Promise<void> {
  await sendTemplateEmail(job.data.to, emailFromJob(job.data), { antiPhishing: antiPhishingModeForAttempt(job) });
}
