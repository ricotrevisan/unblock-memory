import type { QMDStore } from "@unblocklabs/qmd";
import type { CorpusMemorySearchResult } from "./contracts.js";
import { syncProjectedOwingPurge, type QmdMaintenanceOptions } from "./qmd-purge-debt.js";
import { type ExtractedKey, type ExtractedRecord } from "./extraction-store.js";
export declare const EXTRACTED_COLLECTION = "unblock-extracted";
export declare const EXTRACTED_PREFIX = "qmd://unblock-extracted/";
export declare function loadQmdEmbedding(): Promise<{
    generateEmbeddings(store: QMDStore["internal"], options: NonNullable<Parameters<QMDStore["embed"]>[0]> & {
        signal?: AbortSignal;
    }): ReturnType<QMDStore["embed"]>;
    getHashesNeedingEmbedding(db: QMDStore["internal"]["db"], collection: string, model?: string): number;
}>;
export declare function clearExtractedPublication(db: QMDStore["internal"]["db"]): void;
export declare function extractedPath(record: Pick<ExtractedRecord, "id" | "revision">): string;
export declare function extractedUri(record: ExtractedRecord): string;
/** Read-only (search hot path): never opens the production database writable. */
export declare function extractedRecords(storePath: string, paths?: readonly string[]): ExtractedRecord[];
/** Narrow allowlist lookup (`id`, `revision`, session metadata) for search scoping. */
export declare function extractedKeys(storePath: string, paths?: readonly string[]): ExtractedKey[];
export declare function extractedHit(record: ExtractedRecord, score: number): CorpusMemorySearchResult;
/**
 * Single adapter for QMD's projected-collection API: no Markdown and no private SQL writes. The complete
 * published set replaces the collection atomically; retracted plaintext and vectors are cleaned up, then
 * the collection is embedded (incremental, and repairs interruptions between publication and embedding). Every sync owes
 * `removed` purge debt before it mutates; a withdrawal keeps it (FTS optimize under `secure_delete`, plus a full VACUUM
 * only when the connection lacks `secure_delete`), an upsert-only publish settles to the `superseded` purge (FTS
 * optimize, no VACUUM), and either is securely purged before this resolves.
 */
export declare function syncExtractedIndex(store: Parameters<typeof syncProjectedOwingPurge>[0], records: ExtractedRecord[], signal?: AbortSignal, embed?: boolean, maintenance?: QmdMaintenanceOptions): Promise<{
    upserted: number;
    unchanged: number;
    retracted: number;
    embedded: number;
    generation: number;
}>;
/** Project and purge first; the caller writes the returned receipt only after embedding succeeds. */
export declare function prepareExtractedPublication(store: Parameters<typeof syncProjectedOwingPurge>[0] & Pick<QMDStore, "getCollectionGeneration">, revision: string | undefined, records: () => ExtractedRecord[], signal?: AbortSignal, embed?: boolean, maintenance?: QmdMaintenanceOptions): Promise<(() => void) | undefined>;
