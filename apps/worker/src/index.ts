import { Queue, Worker, type Job } from "bullmq";
import { prisma } from "@inrent/db";
import { createErrorReporter, createLogger } from "@inrent/observability";
import { closeQueues, QUEUES, redisConnectionOptions, type BillingJob, type EmailJob, type UsageFinalizeJob, type WebhookDeliveryJob } from "@inrent/services/queue";
import { CACHE_KEYS, closeRedis, getRedis, WORKER_HEARTBEAT_INTERVAL_MS } from "@inrent/services/redis";
import { backfillInvoices, getServerEnv } from "@inrent/services";
import { checkBlocklists, checkGuestSetup, checkNetflowCollector, claimVpsJob, collectVpsMetrics, enforceSuspendedServerLifecycle, enforceVpsBalances, evaluateAbuseRisk, meterVpsTraffic, notifyVpsStorageAlerts, recoverStaleVpsJobs, runVpsJob, scheduleDailyBackups, sweepVpsBilling, sweepVpsDiscounts, VPS_JOB_PRIORITY, vpsJanitor } from "@inrent/services/vps";
import {
  handleAutoRecharge,
  handleUsageFinalize,
  handleWebhookDelivery,
  runFinOps,
  runProviderHealthChecks,
  runRetention,
  runUsageRollup,
  sweepAutoRecharge,
  sweepWebhookDeliveries,
} from "./jobs";
import { handleEmailJob } from "./jobs/email";

const logger = createLogger("worker");
const reporter = createErrorReporter("worker", logger);
const env = getServerEnv();
const connection = redisConnectionOptions();

function worker<T>(name: string, concurrency: number, fn: (job: Job<T>) => Promise<void>) {
  const w = new Worker<T>(name, fn, { connection, concurrency });
  w.on("failed", (job, err) => {
    reporter.captureException(err, { tags: { queue: name, job: job?.name ?? "unknown" } });
  });
  w.on("error", (err) => logger.error({ err, queue: name }, "worker error"));
  return w;
}

const workers = [
  worker<WebhookDeliveryJob>(QUEUES.webhooks, 20, (job) => handleWebhookDelivery(job.data.deliveryId, logger)),
  worker<UsageFinalizeJob>(QUEUES.usage, 5, (job) => handleUsageFinalize(job.data.payload)),
  worker<BillingJob>(QUEUES.billing, 5, async (job) => {
    if (job.data.kind === "auto_recharge") await handleAutoRecharge(job.data.organizationId, logger);
  }),
  worker<EmailJob>(QUEUES.email, 5, (job) => handleEmailJob(job)),
  worker<Record<string, never>>(QUEUES.maintenance, 1, async (job) => {
    const started = Date.now();
    switch (job.name) {
      case "provider-health":
        await runProviderHealthChecks(logger);
        break;
      case "webhook-sweeper":
        await sweepWebhookDeliveries();
        break;
      case "usage-rollup":
        await runUsageRollup();
        break;
      case "auto-recharge-sweep":
        await sweepAutoRecharge(logger);
        break;
      case "retention":
        await runRetention(logger);
        break;
      case "finops":
        await runFinOps(logger);
        break;
      case "invoice-backfill": {
        // Payments are invoiced when they succeed while invoices are on; this catches the ones made
        // while they were off (a no-op until "invoices.enabled" is switched on).
        const issued = await backfillInvoices();
        if (issued) logger.info({ issued }, "invoices issued for earlier payments");
        break;
      }
      default:
        logger.warn({ job: job.name }, "unknown maintenance job");
    }
    logger.debug({ job: job.name, ms: Date.now() - started }, "maintenance job done");
  }),
  // Cloud VPS maintenance has its own queues, so AI maintenance (a long retention purge, say)
  // cannot hold up VPS billing, and metrics (every 30 s, one call per node) cannot either.
  worker<Record<string, never>>(QUEUES.vpsMetrics, 1, async (job) => {
    const started = Date.now();
    if (job.name === "vps-setup") {
      // Servers finishing their first boot (cloud-init, Cloudbase-Init): each is asked at most every
      // 10-30 s, so this is a few quick calls, never a job slot held for minutes.
      const setup = await checkGuestSetup();
      if (setup.ready || setup.timedOut) logger.info({ ...setup, ms: Date.now() - started }, "vps first-boot setup finished");
      return;
    }
    const { nodes, servers } = await collectVpsMetrics();
    logger.debug({ job: job.name, nodes, servers, ms: Date.now() - started }, "vps metrics collected");
  }),
  worker<Record<string, never>>(QUEUES.vpsMaintenance, 1, async (job) => {
    const started = Date.now();
    switch (job.name) {
      case "vps-billing": {
        // Renews servers whose paid month is over, then the wallet rules: suspending unpaid servers,
        // reminders, and starting servers the wallet covers again. Only after that, servers left
        // suspended too long are deleted.
        const billed = await sweepVpsBilling();
        const balances = await enforceVpsBalances();
        const lifecycle = await enforceSuspendedServerLifecycle();
        if (lifecycle.reminded || lifecycle.deleted) logger.info(lifecycle, "vps lifecycle");
        if (billed.charged || balances.suspended || balances.resumed || balances.warned) logger.info({ ...balances, charged: billed.charged, totalNano: billed.totalNano.toString() }, "vps billing");
        break;
      }
      case "vps-janitor": {
        const cleaned = await vpsJanitor();
        if (cleaned.backupsPurged) logger.info(cleaned, "vps clean-up");
        break;
      }
      case "vps-recover": {
        const recovered = await recoverStaleVpsJobs();
        if (recovered.requeued || recovered.failed) logger.warn(recovered, "vps jobs recovered from a stopped worker");
        break;
      }
      case "vps-storage-alerts": {
        // Emails SUPER_ADMIN and ADMIN staff when a node storage level changes (OK / WARNING /
        // CRITICAL); each change is logged here as well.
        const changes = await notifyVpsStorageAlerts((msg, extra) => logger.warn(extra ?? {}, msg));
        if (changes.length) logger.info({ changes: changes.length }, "vps storage levels changed");
        break;
      }
      case "vps-traffic": {
        // Adds each server's network bytes to its month; warns at 80% of the allowance and slows
        // a server down once it is used up.
        const traffic = await meterVpsTraffic((msg, extra) => logger.warn(extra ?? {}, msg));
        if (traffic.warned || traffic.slowed || traffic.restored) logger.info(traffic, "vps transfer allowance");
        break;
      }
      case "vps-abuse": {
        // Abuse monitoring: tells staff when the host's connection collector goes silent or is back.
        const collector = await checkNetflowCollector((msg, extra) => logger.warn(extra ?? {}, msg));
        if (collector) logger.warn({ collector }, "vps abuse collector");
        // Scores every live server from the last minutes of samples; RED emails staff, a scan or
        // flood quarantines the server (unless "vps.abuse_auto_quarantine" is off).
        const risk = await evaluateAbuseRisk((msg, extra) => logger.warn(extra ?? {}, msg));
        if (risk.red || risk.quarantined) logger.warn(risk, "vps abuse risk");
        break;
      }
      case "vps-blocklist": {
        // Abuse monitoring: every public address on the IP blocklists; staff hear of a new listing.
        const bl = await checkBlocklists({ trigger: "schedule", log: (msg, extra) => logger.warn(extra ?? {}, msg) });
        if (!bl.ran) logger.info("vps blocklist check already running");
        else if (bl.listed || bl.cleared || bl.couldNotCheck) logger.info({ listed: bl.listed, cleared: bl.cleared, couldNotCheck: bl.couldNotCheck }, "vps blocklist check");
        break;
      }
      case "vps-discounts": {
        // Coupon and offer discounts of servers that do not renew (suspended, failed, deleted): a
        // renewal ends the others itself.
        const discounts = await sweepVpsDiscounts();
        if (discounts.ended) logger.info(discounts, "vps discounts ended");
        break;
      }
      case "vps-backups": {
        const queued = await scheduleDailyBackups();
        if (queued) logger.info({ queued }, "vps daily backups queued");
        break;
      }
      default:
        logger.warn({ job: job.name }, "unknown VPS maintenance job");
    }
    logger.debug({ job: job.name, ms: Date.now() - started }, "VPS maintenance job done");
  }),
];

/** VPS jobs that ran on the shared maintenance queue before VPS got its own queues. */
const LEGACY_VPS_SCHEDULERS = ["vps-metrics", "vps-billing", "vps-janitor", "vps-recover", "vps-backups"];

/** Recurring jobs (idempotent scheduler upserts — safe with multiple worker replicas). */
async function schedule() {
  const maintenance = new Queue(QUEUES.maintenance, { connection });
  const every = (ms: number) => ({ every: ms });
  await maintenance.upsertJobScheduler("provider-health", every(60_000), { name: "provider-health" });
  await maintenance.upsertJobScheduler("webhook-sweeper", every(60_000), { name: "webhook-sweeper" });
  await maintenance.upsertJobScheduler("usage-rollup", every(15 * 60_000), { name: "usage-rollup" });
  await maintenance.upsertJobScheduler("auto-recharge-sweep", every(5 * 60_000), { name: "auto-recharge-sweep" });
  await maintenance.upsertJobScheduler("retention", every(6 * 60 * 60_000), { name: "retention" });
  await maintenance.upsertJobScheduler("finops", every(60 * 60_000), { name: "finops" });
  await maintenance.upsertJobScheduler("invoice-backfill", every(30 * 60_000), { name: "invoice-backfill" });
  for (const id of LEGACY_VPS_SCHEDULERS) await maintenance.removeJobScheduler(id);
  await maintenance.close();

  const vpsMetrics = new Queue(QUEUES.vpsMetrics, { connection });
  await vpsMetrics.upsertJobScheduler("vps-metrics", every(30_000), { name: "vps-metrics" });
  await vpsMetrics.upsertJobScheduler("vps-setup", every(10_000), { name: "vps-setup" });
  await vpsMetrics.close();

  const vps = new Queue(QUEUES.vpsMaintenance, { connection });
  await vps.upsertJobScheduler("vps-billing", every(10 * 60_000), { name: "vps-billing" });
  await vps.upsertJobScheduler("vps-janitor", every(60 * 60_000), { name: "vps-janitor" });
  await vps.upsertJobScheduler("vps-recover", every(2 * 60_000), { name: "vps-recover" });
  // Every 5 minutes: each server's backup starts within minutes of its own slot in the window.
  await vps.upsertJobScheduler("vps-backups", every(5 * 60_000), { name: "vps-backups" });
  // Every 3 minutes: storage levels come from the per-minute metrics; staff are emailed on a change.
  await vps.upsertJobScheduler("vps-storage-alerts", every(3 * 60_000), { name: "vps-storage-alerts" });
  // Every minute: at 200 Mbit/s a server moves at most 3 GB between two readings (both ways).
  await vps.upsertJobScheduler("vps-traffic", every(60_000), { name: "vps-traffic" });
  // Every minute: abuse monitoring (collector watch; risk levels are evaluated from its samples).
  await vps.upsertJobScheduler("vps-abuse", every(60_000), { name: "vps-abuse" });
  // Every 2 hours: the IP blocklist check of abuse monitoring.
  await vps.upsertJobScheduler("vps-blocklist", every(2 * 60 * 60_000), { name: "vps-blocklist" });
  // Every 15 minutes: ends coupon and offer discounts whose time is up (billing also ends them).
  await vps.upsertJobScheduler("vps-discounts", every(15 * 60_000), { name: "vps-discounts" });
  await vps.close();
}

schedule()
  .then(() => logger.info({ env: env.runtime, queues: Object.values(QUEUES) }, "INRENT worker started"))
  .catch((err) => {
    reporter.captureException(err, { tags: { stage: "schedule" } });
    process.exit(1);
  });

/**
 * Heartbeat for uptime monitoring: the gateway's /ready fails when it goes stale, so an external
 * monitor notices a dead or stuck worker (VPS jobs, billing, backups and email all run here).
 * It is written only while the worker can also reach Postgres. shutdown() deletes it, so after a
 * deploy restarts the worker, /ready passes only once the NEW worker has started and beaten
 * (scripts/lib/compose-remote.sh relies on that to catch a worker that crashes at startup).
 */
let heartbeatStopped = false;
const beat = async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    if (heartbeatStopped) return;
    await getRedis().set(CACHE_KEYS.workerHeartbeat, String(Date.now()), "EX", 120);
  } catch (err) {
    logger.warn({ err }, "worker heartbeat failed");
  }
};
let beating = beat();
const heartbeat = setInterval(() => {
  beating = beat();
}, WORKER_HEARTBEAT_INTERVAL_MS);

/** Stops the heartbeat and removes it, waiting at most 3s so a hung Redis cannot block shutdown. */
async function clearHeartbeat() {
  clearInterval(heartbeat);
  heartbeatStopped = true;
  const removal = (async () => {
    await beating; // a beat already in flight must not rewrite the key after it is deleted
    await getRedis().del(CACHE_KEYS.workerHeartbeat);
  })().catch((err: unknown) => logger.warn({ err }, "could not remove the worker heartbeat"));
  await Promise.race([removal, new Promise((r) => setTimeout(r, 3000).unref())]);
}

/**
 * Cloud VPS jobs live in Postgres (VpsJob), written in the same transaction as the order or the
 * action, and are claimed with FOR UPDATE SKIP LOCKED. Each slot runs one job at a time, the
 * highest lane first (claimVpsJob). With more than one slot, the first only takes customer actions,
 * so a reboot or a new server never waits for backups running on several nodes at once.
 */
let stopping = false;
const vpsSlotCount = Math.max(1, Number(process.env.VPS_WORKER_CONCURRENCY ?? 4));
const vpsSlots = Array.from({ length: vpsSlotCount }, async (_, slot) => {
  const claimOpts = vpsSlotCount > 1 && slot === 0 ? { minPriority: VPS_JOB_PRIORITY.INTERACTIVE } : {};
  while (!stopping) {
    const job = await claimVpsJob(claimOpts).catch((err: unknown) => {
      logger.error({ err }, "cannot claim a VPS job");
      return null;
    });
    // One job whose outcome cannot be saved must not end the process: it is recovered as a stale job.
    if (job)
      await runVpsJob(job, (msg, extra) => logger.info(extra ?? {}, msg)).catch((err: unknown) =>
        logger.error({ err, jobId: job.id }, "VPS job outcome not saved"),
      );
    else await new Promise((r) => setTimeout(r, 1000));
  }
});

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "worker shutting down");
  await clearHeartbeat();
  await Promise.allSettled([...workers.map((w) => w.close()), ...vpsSlots]);
  await Promise.allSettled([closeQueues(), closeRedis(), prisma.$disconnect(), reporter.flush()]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
