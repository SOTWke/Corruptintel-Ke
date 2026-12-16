import { getPool, getAiPool } from "@corruptintel/database";
import type { SourceConnector } from "../connectors/SourceConnector";

export interface IngestJobOptions {
  maxDocuments?: number;
  deadline?: number;
  minimumFetchBudgetMs?: number;
}

function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Unexpected ingestion error.";
  return error.message.replace(/\b(?:https?|postgres(?:ql)?):\/\/\S+/gi, "[redacted URL]");
}

/**
 * Runs one ingestion pass for a single connector: discover new documents,
 * store them idempotently, and hand normalized text off for AI
 * extraction. Writes go through the AI-restricted pool for the parts of the
 * pipeline that touch `documents`/`document_versions` (per Security
 * Architecture §5, the worker's ingestion role can write those two tables
 * but not published intelligence tables), and the full pool only for the
 * one-time source lookup, which is a read.
 */
export async function runIngestJob(
  connector: SourceConnector,
  options: IngestJobOptions = {}
): Promise<{
  found: number;
  new: number;
  changed: number;
  unchanged: number;
  errors: number;
}> {
  const meta = connector.metadata();
  const stats = { found: 0, new: 0, changed: 0, unchanged: 0, errors: 0 };

  const pool = getPool();
  const sourceResult = await pool.query(
    `SELECT id FROM sources WHERE connector_key = $1 LIMIT 1`,
    [meta.sourceKey]
  );
  const sourceId = sourceResult.rows[0]?.id;
  if (!sourceId) {
    throw new Error(
      `No source row found for connector_key='${meta.sourceKey}'. ` +
        `Register it first (see packages/database/migrations/003_seed_reference_data.sql for the pattern).`
    );
  }

  const monitorRun = await pool.query(
    `INSERT INTO source_monitor_runs (source_id, status) VALUES ($1, 'RUNNING') RETURNING id`,
    [sourceId]
  );
  const runId = monitorRun.rows[0].id;

  try {
    const aiPool = getAiPool();
    if (
      options.deadline &&
      options.deadline - Date.now() <= (options.minimumFetchBudgetMs ?? 20_000)
    ) {
      throw new Error("Ingestion work budget exhausted before feed discovery.");
    }
    const refs = await connector.discover();
    stats.found = refs.length;

    let newDocumentsStarted = 0;
    for (const ref of refs) {
      if (
        options.deadline &&
        options.deadline - Date.now() <= (options.minimumFetchBudgetMs ?? 20_000)
      ) {
        break;
      }
      if (newDocumentsStarted >= (options.maxDocuments ?? Number.POSITIVE_INFINITY)) break;

      try {
        // Avoid downloading article bodies already present in the corpus.
        const existingDoc = await aiPool.query(
          `SELECT id FROM documents WHERE source_id = $1 AND canonical_url = $2`,
          [sourceId, ref.url]
        );
        if (existingDoc.rows.length > 0) {
          stats.unchanged++;
          continue;
        }
        if (options.deadline && Date.now() >= options.deadline) break;

        newDocumentsStarted++;
        const raw = await connector.fetch(ref);
        const parsed = await connector.parse(raw);
        const normalized = await connector.normalize(parsed);
        const identity = await connector.identify(normalized);

        const inserted = await aiPool.query(
          `INSERT INTO documents (source_id, title, document_type, canonical_url)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [sourceId, ref.title ?? null, "unclassified", ref.url]
        );
        const documentId = inserted.rows[0].id;

        const existingVersion = await aiPool.query(
          `SELECT id FROM document_versions WHERE document_id = $1 AND content_hash = $2`,
          [documentId, identity.contentHash]
        );

        if (existingVersion.rows.length > 0) {
          stats.unchanged++;
          continue;
        }

        // NOTE: storage_path below is a placeholder key — a production
        // build writes raw.bytes and normalized.normalizedText to the
        // S3-compatible object store here and stores the resulting keys.
        // That object-storage client is a Phase 3 addition (Evidence
        // Engine); this job already has the correct shape to slot it in.
        await aiPool.query(
          `INSERT INTO document_versions
             (document_id, content_hash, published_date, storage_path, mime_type, ocr_applied, normalized_text)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            documentId,
            identity.contentHash,
            ref.publishedDate ?? null,
            `pending-object-storage/${documentId}/${identity.contentHash}`,
            raw.mimeType,
            parsed.ocrApplied,
            normalized.normalizedText,
          ]
        );

        stats.new++;

        // Extraction Agent hand-off happens here in a later phase — this
        // job's job is done once the version is durably, idempotently
        // stored. See AI Agent Architecture doc §4 for what comes next.
      } catch (perDocErr) {
        stats.errors++;
        console.error(
          `Error processing a document from source '${meta.sourceKey}':`,
          safeErrorMessage(perDocErr)
        );
      }
    }

    await pool.query(
      `UPDATE source_monitor_runs
       SET finished_at = now(), documents_found = $1, documents_new = $2,
           documents_changed = $3, status = $5,
           error_detail = CASE WHEN $5 = 'FAILED' THEN $6 ELSE NULL END
       WHERE id = $4`,
      [
        stats.found,
        stats.new,
        stats.changed,
        runId,
        stats.errors > 0 ? "FAILED" : "SUCCESS",
        stats.errors > 0 ? `${stats.errors} document(s) failed` : null,
      ]
    );
  } catch (err) {
    await pool.query(
      `UPDATE source_monitor_runs
       SET finished_at = now(), status = 'FAILED', error_detail = $1
       WHERE id = $2`,
      [safeErrorMessage(err), runId]
    );
    throw err;
  }

  return stats;
}

export async function runIngestionPass(
  connectors: SourceConnector[],
  options: { maxDocumentsPerFeed?: number; budgetMs?: number } = {}
): Promise<
  Array<{ sourceKey: string; stats?: Awaited<ReturnType<typeof runIngestJob>>; error?: string }>
> {
  const deadline = Date.now() + (options.budgetMs ?? 45_000);
  const maxDocumentsPerFeed = options.maxDocumentsPerFeed ?? 2;
  const results: Array<{
    sourceKey: string;
    stats?: Awaited<ReturnType<typeof runIngestJob>>;
    error?: string;
  }> = new Array(connectors.length);
  let nextConnector = 0;
  const concurrency = Math.min(9, connectors.length);

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextConnector < connectors.length) {
        const index = nextConnector++;
        const connector = connectors[index];
        const sourceKey = connector.metadata().sourceKey;
        try {
          const stats = await runIngestJob(connector, {
            maxDocuments: maxDocumentsPerFeed,
            deadline,
            minimumFetchBudgetMs: 20_000,
          });
          results[index] = { sourceKey, stats };
        } catch (error) {
          console.error(
            `Ingestion failed for source ${sourceKey}:`,
            safeErrorMessage(error)
          );
          results[index] = { sourceKey, error: "Source ingestion failed." };
        }
      }
    })
  );
  return results;
}
