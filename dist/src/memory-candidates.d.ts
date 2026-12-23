import type { AllowedDocumentPaths, QMDStore, VectorSearchTrace } from "@unblocklabs/qmd";
import type { QueryLane } from "./query-contract.js";
export declare class QmdLaneQueryError extends RangeError {
}
export declare function validateLaneQuery(query: string, lane: QueryLane): void;
/** A vec-lane query embedding for the file-backed worker scan. */
export type QueryEmbedding = {
    embedding: number[];
    model: string;
};
export type LaneCandidateOptions = {
    signal?: AbortSignal;
    allowedPaths?: AllowedDocumentPaths;
    trace?: VectorSearchTrace;
    /** Set only for a native, file-backed store. */
    vectorDbPath?: string;
    /** Passages per lane before fusing lane rankings (default 10; `0` = the backend maximum). */
    candidatesPerLane?: number;
    /** Worker path only: this vec query's embedding, already started by {@link startQueryEmbedding}. */
    queryEmbedding?: Promise<QueryEmbedding | undefined>;
};
/**
 * Starts the worker-path vec embedding ahead of the lex lane, after the same validation {@link discoverLaneCandidates}
 * applies, so an invalid query never loads the model. The returned promise is pre-observed: a rejection surfaces only
 * where the vec lane awaits it, never as an unhandled rejection when the lex lane throws or the caller aborts first.
 */
export declare function startQueryEmbedding(store: QMDStore, query: string, options?: LaneCandidateOptions): Promise<QueryEmbedding | undefined>;
export declare function scanQueryVector(store: QMDStore, dbPath: string, query: string, limit: number, collections: string | string[], { signal, allowedPaths, trace, queryEmbedding }: LaneCandidateOptions): Promise<never[] | import("@unblocklabs/qmd").SearchResult[]>;
/** Discover the top passages for one lane before fusing lane rankings; each carries only its own lane's rank. */
export declare function discoverLaneCandidates(qmd: QMDStore, query: string, collection: string | string[], lane: QueryLane, options?: LaneCandidateOptions): Promise<{
    vector?: {
        score: number;
        rank: number;
    } | undefined;
    bm25?: {
        score: number;
        rank: number;
    } | undefined;
    modifiedAt?: string | undefined;
    ref?: import("@unblocklabs/qmd").PassageRef | undefined;
    file: string;
    body: string;
    bestChunk: string;
    bestChunkPos: number;
}[]>;
