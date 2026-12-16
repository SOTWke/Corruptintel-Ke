import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { getPool } from "@corruptintel/database";
import { buildDefaultConnectors, runExtractionJob, runIngestionPass } from "@corruptintel/jobs";
import { ApiError } from "../middleware/errorHandler";

const router = Router();
const INGEST_LOCK_ID = "73102941001";
const EXTRACT_LOCK_ID = "73102941002";

function assertInternalSecret(received: string | undefined): void {
  const expected = process.env.INTERNAL_JOBS_SECRET;
  if (!expected) {
    throw new ApiError(503, "JOB_TRIGGER_UNAVAILABLE", "Scheduled jobs are not configured.");
  }
  if (!received) {
    throw new ApiError(401, "UNAUTHORIZED", "Invalid internal job credentials.");
  }

  const expectedDigest = createHash("sha256").update(expected).digest();
  const receivedDigest = createHash("sha256").update(received).digest();
  if (!timingSafeEqual(expectedDigest, receivedDigest)) {
    throw new ApiError(401, "UNAUTHORIZED", "Invalid internal job credentials.");
  }
}

async function runWithAdvisoryLock<T>(
  lockId: string,
  run: () => Promise<T>
): Promise<{ acquired: false } | { acquired: true; result: T }> {
  const client = await getPool().connect();
  let lock: { locked: boolean };
  try {
    const result = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1::bigint) AS locked",
      [lockId]
    );
    lock = { locked: result.rows[0]?.locked ?? false };
  } catch (error) {
    client.release(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }

  if (!lock.locked) {
    client.release();
    return { acquired: false };
  }

  try {
    return { acquired: true, result: await run() };
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [lockId]);
      client.release();
    } catch (error) {
      client.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
}

router.post("/run-ingest", async (req, res, next) => {
  try {
    assertInternalSecret(req.header("x-internal-secret"));
    const run = await runWithAdvisoryLock(INGEST_LOCK_ID, () =>
      runIngestionPass(buildDefaultConnectors(), {
        maxDocumentsPerFeed: 2,
        budgetMs: 45_000,
      })
    );
    if (!run.acquired) {
      res.status(409).json({
        error: { code: "JOB_ALREADY_RUNNING", message: "An ingestion run is already in progress." },
      });
      return;
    }
    res.json({ data: { feeds: run.result } });
  } catch (error) {
    next(error);
  }
});

router.post("/run-extract", async (req, res, next) => {
  try {
    assertInternalSecret(req.header("x-internal-secret"));
    const run = await runWithAdvisoryLock(EXTRACT_LOCK_ID, () => runExtractionJob(5));
    if (!run.acquired) {
      res.status(409).json({
        error: { code: "JOB_ALREADY_RUNNING", message: "An extraction run is already in progress." },
      });
      return;
    }
    res.json({ data: run.result });
  } catch (error) {
    next(error);
  }
});

export default router;
