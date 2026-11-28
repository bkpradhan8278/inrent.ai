import { Queue, Worker, type Job } from "bullmq";
import { prisma } from "@inrent/db";
import { createErrorReporter, createLogger } from "@inrent/observability";
import { closeQueues, QUEUES, redisConnectionOptions, type BillingJob, type EmailJob, type UsageFinalizeJob, type WebhookDeliveryJob } from "@inrent/services/queue";
import { CACHE_KEYS, closeRedis, getRedis, WORKER_HEARTBEAT_INTERVAL_MS } from "@inrent/services/redis";
import { getServerEnv } from "@inrent/services";
import { claimVpsJob, collectVpsMetrics, enforceVpsBalances, recoverStaleVpsJobs, runVpsJob, scheduleDailyBackups, sweepVpsBilling, vpsJanitor } from "@inrent/services/vps";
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
      case "vps-metrics":
        await collectVpsMetrics();
        break;
      case "vps-billing": {
        const billed = await sweepVpsBilling();
        const balances = await enforceVpsBalances();
        if (billed.charged || balances.suspended || balances.resumed || balances.warned) logger.info({ ...balances, charged: billed.charged, totalNano: billed.totalNano.toString() }, "vps billing");
        break;
      }
      case "vps-janitor": {
        const lifecycle = await vpsJanitor();
        if (lifecycle.reminded || lifecycle.deleted || lifecycle.backupsPurged) logger.info(lifecycle, "vps lifecycle");
        break;
      }
      case "vps-recover": {
        const recovered = await recoverStaleVpsJobs();
        if (recovered.requeued || recovered.failed) logger.warn(recovered, "vps jobs recovered from a stopped worker");
        break;
      }
      case "vps-backups": {
        const queued = await scheduleDailyBackups();
        if (queued) logger.info({ queued }, "vps daily backups queued");
        break;
      }
      default:
        logger.warn({ job: job.name }, "unknown maintenance job");
    }
    logger.debug({ job: job.name, ms: Date.now() - started }, "maintenance job done");
  }),
];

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
  await maintenance.upsertJobScheduler("vps-metrics", every(30_000), { name: "vps-metrics" });
  await maintenance.upsertJobScheduler("vps-billing", every(10 * 60_000), { name: "vps-billing" });
  await maintenance.upsertJobScheduler("vps-janitor", every(60 * 60_000), { name: "vps-janitor" });
  await maintenance.upsertJobScheduler("vps-recover", every(2 * 60_000), { name: "vps-recover" });
  await maintenance.upsertJobScheduler("vps-backups", every(60 * 60_000), { name: "vps-backups" });
  await maintenance.close();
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
 * It is written only while the worker can also reach Postgres.
 */
const beat = async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    await getRedis().set(CACHE_KEYS.workerHeartbeat, String(Date.now()), "EX", 120);
  } catch (err) {
    logger.warn({ err }, "worker heartbeat failed");
  }
};
void beat();
const heartbeat = setInterval(() => void beat(), WORKER_HEARTBEAT_INTERVAL_MS);

/**
 * Cloud VPS jobs live in Postgres (VpsJob), written in the same transaction as the order or the
 * action, and are claimed with FOR UPDATE SKIP LOCKED. Each slot runs one job at a time.
 */
let stopping = false;
const vpsSlots = Array.from({ length: Math.max(1, Number(process.env.VPS_WORKER_CONCURRENCY ?? 4)) }, async () => {
  while (!stopping) {
    const job = await claimVpsJob().catch((err: unknown) => {
      logger.error({ err }, "cannot claim a VPS job");
      return null;
    });
    if (job) await runVpsJob(job, (msg, extra) => logger.info(extra ?? {}, msg));
    else await new Promise((r) => setTimeout(r, 1000));
  }
});

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  logger.info({ signal }, "worker shutting down");
  await Promise.allSettled([...workers.map((w) => w.close()), ...vpsSlots]);
  await Promise.allSettled([closeQueues(), closeRedis(), prisma.$disconnect(), reporter.flush()]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
