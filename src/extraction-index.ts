import type { QMDStore } from "@unblocklabs/qmd";
import type { CorpusMemorySearchResult } from "./contracts.js";
import { readPurgeDebt, syncProjectedOwingPurge, type QmdMaintenanceOptions } from "./qmd-purge-debt.js";
import { readExtractedKeys, readExtractedRecords, type ExtractedKey, type ExtractedRecord } from "./extraction-store.js";

export const EXTRACTED_COLLECTION = "unblock-extracted";
export const EXTRACTED_PREFIX = `qmd://${EXTRACTED_COLLECTION}/`;
const PUBLICATION_TABLE = "unblock_memory_extracted_publication";

// QMD 3.3.1 exposes neither a collection-scoped readiness check nor a signal-aware
// embed wrapper at its package root. Use the implementation shipped with that same pin.
export function loadQmdEmbedding(): Promise<{
  generateEmbeddings(store: QMDStore["internal"], options: NonNullable<Parameters<QMDStore["embed"]>[0]> & { signal?: AbortSignal }):
    ReturnType<QMDStore["embed"]>;
  getHashesNeedingEmbedding(db: QMDStore["internal"]["db"], collection: string, model?: string): number;
}> {
  return import(new URL("./store.js", import.meta.resolve("@unblocklabs/qmd")).href);
}

export function clearExtractedPublication(db: QMDStore["internal"]["db"]): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(PUBLICATION_TABLE)) {
    db.exec(`DELETE FROM ${PUBLICATION_TABLE}`);
  }
}
export function extractedPath(record: Pick<ExtractedRecord, "id" | "revision">): string { return `${record.id}/${record.revision}`; }
export function extractedUri(record: ExtractedRecord): string { return `${EXTRACTED_PREFIX}${extractedPath(record)}`; }
/** Read-only (search hot path): never opens the production database writable. */
export function extractedRecords(storePath: string, paths?: readonly string[]): ExtractedRecord[] {
  if (paths?.length === 0) return [];
  return readExtractedRecords(storePath, paths ? { paths } : {});
}
/** Narrow allowlist lookup (`id`, `revision`, session metadata) for search scoping. */
export function extractedKeys(storePath: string, paths?: readonly string[]): ExtractedKey[] {
  return readExtractedKeys(storePath, { paths });
}
export function extractedHit(record: ExtractedRecord, score: number): CorpusMemorySearchResult {
  return { path: extractedUri(record), startLine: 1, endLine: 1, score,
    snippet: record.text, corpus: "extracted", source: "memory", session: record.metadata,
    extracted: { id: record.id, revision: record.revision, observedAt: new Date(record.observedAt).toISOString() },
    citation: `session:${record.sessionId}#${record.evidence.map(e => e.messageId).join(",")}` };
}

/**
 * Single adapter for QMD's projected-collection API: no Markdown and no private SQL writes. The complete
 * published set replaces the collection atomically; retracted plaintext and vectors are cleaned up, then
 * the collection is embedded (incremental, and repairs interruptions between publication and embedding). Every sync owes
 * `removed` purge debt before it mutates; a withdrawal keeps it (FTS optimize under `secure_delete`, plus a full VACUUM
 * only when the connection lacks `secure_delete`), an upsert-only publish settles to the `superseded` purge (FTS
 * optimize, no VACUUM), and either is securely purged before this resolves.
 */
export async function syncExtractedIndex(store: Parameters<typeof syncProjectedOwingPurge>[0], records: ExtractedRecord[],
  signal?: AbortSignal, embed = true, maintenance?: QmdMaintenanceOptions) {
  const documents = records.map(record => {
    const date = new Date(record.observedAt).toISOString();
    return { path: extractedPath(record), content: record.text, createdAt: date, modifiedAt: date };
  });
  return syncProjectedOwingPurge(store, EXTRACTED_COLLECTION, documents, { embed, chunkStrategy: "semantic", cleanup: true, signal },
    maintenance);
}

/** Project and purge first; the caller writes the returned receipt only after embedding succeeds. */
export async function prepareExtractedPublication(
  store: Parameters<typeof syncProjectedOwingPurge>[0] & Pick<QMDStore, "getCollectionGeneration">,
  revision: string | undefined, records: () => ExtractedRecord[], signal?: AbortSignal, embed = true,
  maintenance?: QmdMaintenanceOptions,
) {
  const db = store.internal.db;
  db.exec(`CREATE TABLE IF NOT EXISTS ${PUBLICATION_TABLE} (
    id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, generation INTEGER NOT NULL
  )`);
  const receipt = db.prepare(`SELECT revision, generation FROM ${PUBLICATION_TABLE} WHERE id=1`).get() as
    { revision: string; generation: number } | undefined;
  if (revision !== undefined && receipt?.revision === revision &&
      receipt.generation === await store.getCollectionGeneration(EXTRACTED_COLLECTION) &&
      !readPurgeDebt(db)) {
    if (!embed) return;
    const { getHashesNeedingEmbedding } = await loadQmdEmbedding();
    if (!getHashesNeedingEmbedding(db, EXTRACTED_COLLECTION, store.internal.llm?.embedModelName)) return;
  }
  signal?.throwIfAborted();
  // Purge may clear the last reason to retry this same revision before embedding fails.
  if (receipt) db.exec(`DELETE FROM ${PUBLICATION_TABLE} WHERE id=1`);
  const result = await syncExtractedIndex(store, records(), signal, false, maintenance);
  return () => {
    if (revision !== undefined) {
      db.prepare(`INSERT OR REPLACE INTO ${PUBLICATION_TABLE} VALUES(1, ?, ?)`).run(revision, result.generation);
    }
  };
}
