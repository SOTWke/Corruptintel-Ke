import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { buildDefaultConnectors, runExtractionJob, runIngestJob } from "@corruptintel/jobs";
import { closeAll } from "@corruptintel/database";

const redisUrl = process.env.REDIS_URL || (process.env.NODE_ENV === "production" ? "" : "redis://localhost:6379");
if (!redisUrl) throw new Error("REDIS_URL must be configured in production.");
const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
const INGEST_QUEUE_NAME = "corruptintel-ingest";
const EXTRACT_QUEUE_NAME = "corruptintel-extract";
const ingestQueue = new Queue(INGEST_QUEUE_NAME, { connection });
const extractQueue = new Queue(EXTRACT_QUEUE_NAME, { connection });

const connectors = buildDefaultConnectors();

async function scheduleRecurringJobs() {
  for (const connector of connectors) {
    const meta = connector.metadata();
    await ingestQueue.add(`ingest:${meta.sourceKey}`, { sourceKey: meta.sourceKey }, {
      repeat: { every: meta.pollIntervalMinutes * 60_000 },
      jobId: `recurring:${meta.sourceKey}`,
      attempts: 3,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 50 },
    });
    await ingestQueue.add(`ingest-now:${meta.sourceKey}`, { sourceKey: meta.sourceKey }, {
      jobId: `startup:${meta.sourceKey}:${Date.now()}`, removeOnComplete: true, attempts: 2,
    });
    console.log(`Scheduled ${meta.sourceName} every ${meta.pollIntervalMinutes}m`);
  }
  await extractQueue.add("extract:pending", {}, { repeat: { every: 15 * 60_000 }, jobId: "recurring:extract-pending" });
}

const worker = new Worker(INGEST_QUEUE_NAME, async (job) => {
  const connector = connectors.find((c) => c.metadata().sourceKey === job.data.sourceKey);
  if (!connector) throw new Error(`Unknown connector sourceKey: ${job.data.sourceKey}`);
  const stats = await runIngestJob(connector);
  console.log(`Ingested ${connector.metadata().sourceName}:`, stats);
  return stats;
}, { connection, concurrency: 2 });
worker.on("failed", (job, err) => console.error(`Ingest job ${job?.id} failed:`, err.message));

const extractWorker = new Worker(EXTRACT_QUEUE_NAME, () => runExtractionJob(), { connection, concurrency: 1 });
extractWorker.on("failed", (job, err) => console.error(`Extraction job ${job?.id} failed:`, err.message));

scheduleRecurringJobs().then(() => console.log("CorruptIntel worker running. Waiting for jobs...")).catch((err) => { console.error("Worker failed to start:", err); process.exit(1); });

async function shutdown() {
  await Promise.all([worker.close(), extractWorker.close(), ingestQueue.close(), extractQueue.close(), connection.quit(), closeAll()]);
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
