import { DEFAULTS } from "./defaults.js";
import { scanVectorInWorker } from "./vector-read-worker.js";
/** Per-lane discovery depth when a caller omits `retrieval.candidatesPerLane` (`defaults.json`; bundled 10). */
const DEFAULT_CANDIDATES_PER_LANE = DEFAULTS.retrieval.candidatesPerLane;
/** QMD's maximum exact discovery depth; `candidatesPerLane: 0` asks for it. */
const MAX_CANDIDATES_PER_LANE = 1500;
// Mirrors @unblocklabs/qmd's discoverCandidates query/intent contract (UTF-16 length).
const MAX_QMD_LANE_QUERY_CHARS = 12_000;
export class QmdLaneQueryError extends RangeError {
}
export function validateLaneQuery(query, lane) {
    if (query.length > MAX_QMD_LANE_QUERY_CHARS) {
        throw new QmdLaneQueryError(`memory_search ${lane === "lex" ? "bm25Query" : "vectorQuery"} exceeds QMD's ${MAX_QMD_LANE_QUERY_CHARS}-character limit`);
    }
}
function laneDepth(candidatesPerLane = DEFAULT_CANDIDATES_PER_LANE) {
    if (candidatesPerLane === 0)
        return MAX_CANDIDATES_PER_LANE;
    if (!Number.isSafeInteger(candidatesPerLane) || candidatesPerLane < 0)
        throw new RangeError("candidatesPerLane must be a non-negative integer");
    return Math.min(candidatesPerLane, MAX_CANDIDATES_PER_LANE);
}
/** Embeds a vec-lane query; `undefined` for a cold index (no vectors, so no model load) or a failed embed. */
async function embedQueryVector(store, query, { signal, trace } = {}) {
    signal?.throwIfAborted();
    // Match QMD's cold-index fast path: don't load an embedding model for an index with no vectors.
    if (!store.internal.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vectors_vec'").get())
        return undefined;
    const { formatQueryForEmbedding } = await import("@unblocklabs/qmd");
    const llm = store.internal.llm;
    signal?.throwIfAborted();
    const start = performance.now();
    const result = await llm.embed(formatQueryForEmbedding(query, llm.embedModelName), { isQuery: true });
    trace?.({ stage: "embedding", durationMs: performance.now() - start });
    signal?.throwIfAborted();
    return result ? { embedding: result.embedding, model: llm.embedModelName } : undefined;
}
/**
 * Starts the worker-path vec embedding ahead of the lex lane, after the same validation {@link discoverLaneCandidates}
 * applies, so an invalid query never loads the model. The returned promise is pre-observed: a rejection surfaces only
 * where the vec lane awaits it, never as an unhandled rejection when the lex lane throws or the caller aborts first.
 */
export function startQueryEmbedding(store, query, options = {}) {
    const pending = (async () => {
        validateLaneQuery(query, "vec");
        laneDepth(options.candidatesPerLane);
        if (!query.trim())
            throw new Error("discovery query must not be blank");
        return embedQueryVector(store, query, options);
    })();
    pending.catch(() => { });
    return pending;
}
export async function scanQueryVector(store, dbPath, query, limit, collections, { signal, allowedPaths, trace, queryEmbedding }) {
    const embedded = await (queryEmbedding ?? embedQueryVector(store, query, { signal, trace }));
    signal?.throwIfAborted();
    return embedded ? scanVectorInWorker(dbPath, { ...embedded, limit, collections, allowedPaths, signal, trace }) : [];
}
async function discoverWorkerCandidates(store, dbPath, query, limit, collections, options) {
    if (!query.trim())
        throw new Error("discovery query must not be blank");
    const hits = await scanQueryVector(store, dbPath, query, limit, collections, options);
    const seen = new Set();
    return hits.flatMap(({ filepath: file, body = "", chunkPos: pos, chunkLen: len, ref, score, modifiedAt }, rank) => {
        if (pos === undefined || len === undefined || pos < 0 || len <= 0 || pos + len > body.length)
            return [];
        const bestChunk = body.slice(pos, pos + len);
        const key = JSON.stringify([file, bestChunk.trim()]);
        if (!bestChunk.trim() || bestChunk.length > MAX_QMD_LANE_QUERY_CHARS || seen.has(key))
            return [];
        seen.add(key);
        return [{ file, body, bestChunk, bestChunkPos: pos, ref, score, rank, method: "vector",
                ...(modifiedAt ? { modifiedAt } : {}) }];
    });
}
/** Discover the top passages for one lane before fusing lane rankings; each carries only its own lane's rank. */
export async function discoverLaneCandidates(qmd, query, collection, lane, options = {}) {
    validateLaneQuery(query, lane);
    const limit = laneDepth(options.candidatesPerLane);
    const hits = lane === "vec" && options.vectorDbPath
        ? await discoverWorkerCandidates(qmd, options.vectorDbPath, query, limit, collection, options)
        : await qmd.discoverCandidates({ query, lane, collection, limit,
            signal: options.signal,
            // Preserve keyword chunk tie-breaking against this lane's own query.
            intent: query, allowedPaths: options.allowedPaths, trace: options.trace });
    return hits.map(({ method, rank, score, file, body, bestChunk, bestChunkPos, ref, modifiedAt }) => {
        const retrieval = {
            [method]: { score, rank: rank + 1 },
        };
        return { file, body, bestChunk, bestChunkPos, ...(ref ? { ref } : {}), ...(modifiedAt ? { modifiedAt } : {}), ...retrieval };
    });
}
