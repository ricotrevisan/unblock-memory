import type { DatabaseSync } from "node:sqlite";
import { SqliteWriteFailure, type WriteReply } from "./sqlite-write-lane.js";
import type { SyntheticInputFamily } from "./synthetic-input.js";
/**
 * Stays 1: skill event tables, token columns, and recipe stamps are purely additive, so a rollback to v0.16.0
 * (which rejects any other version) still opens the ledger. Opens self-heal missing additive objects.
 */
export declare const RECALL_LEDGER_SCHEMA_VERSION = 1;
export type RecallLedgerConfig = {
    enabled: boolean;
    retentionDays: number;
    maxQueueSize?: number;
    shutdownTimeoutMs?: number;
    /** Local-only `fallback_search_events.query_preview` length after secret redaction; `0` = unlimited. */
    fallbackPreviewMaxChars?: number;
    /** How long a turn's whisperer context stays joinable to later memory tool calls; `0` = never expires. */
    turnContextTtlMs?: number;
    /** Turn contexts kept in memory (oldest evicted first); `0` = unlimited. */
    maxTurnContexts?: number;
    /** SQLite BUSY/LOCKED retries before dropping a write; `0` = unlimited (still cancelled on shutdown). */
    maxBusyRetries?: number;
};
/** Who started a turn: a person, a scheduled/heartbeat automation, or a parent agent. */
export declare const TURN_SOURCES: readonly ["interactive", "cron", "subagent"];
export type TurnSource = typeof TURN_SOURCES[number];
/** Memory Whisperer's part in a turn: it emitted context, considered the turn and emitted nothing, or never ran. */
export declare const WHISPERER_STATES: readonly ["injected", "skipped", "not_run"];
export type WhispererState = typeof WHISPERER_STATES[number];
/** Manual memory tools counted as a fallback when proactive recall did not already answer. */
export declare const FALLBACK_TOOLS: readonly ["memory_search", "memory_get"];
export type FallbackTool = typeof FALLBACK_TOOLS[number];
type RecallSource = "whisperer" | "tool" | "drift_rerun";
type RecallRankingMode = "decision" | "retrieval";
type RecallFallbackReason = "key_unavailable" | "all_judgments_failed";
export type RecallQueryOutcome = "emitted" | "rejected" | "empty" | "tool_ok" | "degraded" | "partial" | "missing_key" | "unavailable" | "timed_out" | "cancelled" | "skipped" | "failed";
export type RecallHitDisposition = "emitted" | "returned" | "rank_limit" | "below_threshold" | "judge_failed" | "unjudged_cap" | "unjudged_deadline" | "cooldown" | "redundant" | "payload_limit";
type ObservedAtBasis = "extracted" | "session_message" | "filename_date" | "unknown";
export type RecallHitLocator = {
    rawLeafId: string;
    docHash?: string;
    qmdSeq?: number;
    chunkPos?: number;
    chunkLen?: number;
    observedAtMs?: number;
    observedAtBasis: ObservedAtBasis;
};
export type RecallBrightnessTrace = {
    /** Baseline score order among candidates eligible for ranking, before brightness or finalist selection. */
    preBrightnessRank?: number;
    brightnessScore?: number;
    brightnessBoost?: number;
    emotionSalience?: number;
    emotionBonus?: number;
};
export type RecallHitRecord = RecallBrightnessTrace & {
    rawLeafId: string;
    passageId: string;
    docHash?: string;
    qmdSeq?: number;
    chunkPos?: number;
    chunkLen?: number;
    corpus: string;
    sourcePath: string;
    startLine: number;
    endLine: number;
    targetSessionId?: string;
    extractedId?: string;
    extractedRevision?: number;
    observedAtMs?: number;
    observedAtBasis: ObservedAtBasis;
    retrievalRank: number;
    retrievalScore?: number;
    usefulnessScore?: number;
    disposition: RecallHitDisposition;
    finalRank?: number;
};
export type RecallQueryRecord = {
    eventKey: string;
    createdAtMs: number;
    agentId: string;
    source: RecallSource;
    sessionId?: string;
    sessionKey?: string;
    runId?: string;
    provider?: string;
    accountId?: string;
    senderId?: string;
    channelId?: string;
    threadId?: string;
    chatType?: string;
    inputFamily?: SyntheticInputFamily;
    lexQuery?: string;
    vecQuery?: string;
    queryFallback: boolean;
    corpora: readonly string[];
    sessionFilterJson?: string;
    rankingMode: RecallRankingMode;
    fallbackReason?: RecallFallbackReason;
    decisionModel?: string;
    minUsefulness?: number;
    outcome: RecallQueryOutcome;
    parentQueryId?: number;
    inputTokens?: number;
    outputTokens?: number;
    recipeHash?: string;
    hits: readonly RecallHitRecord[];
};
type RecallReadRecord = {
    eventKey: string;
    readAtMs: number;
    agentId: string;
    sessionId?: string;
    runId?: string;
    sourcePath: string;
    startLine?: number;
    lineCount?: number;
    status: "ok" | "not_found" | "unavailable";
};
type SkillEventContext = {
    createdAtMs: number;
    agentId: string;
    sessionId?: string;
    sessionKey?: string;
    runId?: string;
};
export type SkillRoutingRecord = SkillEventContext & {
    eventKey: string;
    recipeHash?: string;
    surface?: string;
    catalogRevision?: string;
    mode: "direct" | "search" | "fallback";
    candidateCount: number;
    emitted: readonly string[];
    fresh?: readonly string[];
    scores: readonly {
        path: string;
        name: string;
        score: number;
    }[];
    inputTokens?: number;
    outputTokens?: number;
    elapsedMs?: number;
    outcome: string;
    /**
     * The exact request the router judged (secret-redacted and bounded by the whisperer), so the offline description
     * optimizer replays what routing really saw. Absent on historical rows.
     */
    requestText?: string;
    /** Host chat type of the routed turn (`direct` / `group` / `channel` / ...), for replay privacy filtering. */
    chatType?: string;
    /** Host-supplied sender identity of the routed turn, so person erasure reaches this row directly. */
    provider?: string;
    accountId?: string;
    senderId?: string;
};
type SkillOpenRecord = SkillEventContext & {
    skillPath: string;
    toolName: "read" | "skills_read";
    wasWhispered: boolean;
    wasPinned: boolean;
};
type TurnScope = {
    eventKey: string;
    createdAtMs: number;
    agentId: string;
    sessionKey?: string;
    sessionId?: string;
    runId?: string;
    turnSource: TurnSource;
    whispererState: WhispererState;
    recipeHash?: string;
    /**
     * Host-supplied sender of the turn / tool call (provider and account lowercased, sender verbatim), so person erasure
     * reaches these rows directly. Local-only: never exported to telemetry.
     */
    provider?: string;
    accountId?: string;
    senderId?: string;
};
/** One agent turn (prompt build), the denominator of fallback searches per 100 turns. */
export type RecallTurnRecord = TurnScope & {
    /** Sources Memory Whisperer emitted on this turn. Local-only: never exported to telemetry. */
    injectedPaths?: readonly string[];
};
/** One manual `memory_search` / `memory_get` call joined to its turn's whisperer context. */
export type FallbackSearchEventRecord = TurnScope & {
    tool: FallbackTool;
    /** Matched telemetry context only; never used as sender or run attribution. */
    turnEventKey?: string;
    /** Secret-redacted, length-bounded query (search) or path (get). Local-only: never exported to telemetry. */
    queryPreview?: string;
    resultCount: number;
    /** What the whisperer injected on the joined turn, for local miss analysis. */
    whispererPaths?: readonly string[];
    /** What the tool returned. */
    resultPaths?: readonly string[];
};
export type RecallLedgerEvent = {
    kind: "query";
    record: RecallQueryRecord;
} | {
    kind: "read";
    record: RecallReadRecord;
} | {
    kind: "skill_routing";
    record: SkillRoutingRecord;
} | {
    kind: "skill_open";
    record: SkillOpenRecord;
} | {
    kind: "turn";
    record: RecallTurnRecord;
} | {
    kind: "fallback_search";
    record: FallbackSearchEventRecord;
};
export type RecallPersonIdentity = {
    provider: string;
    senderId: string;
    accountId?: string;
};
/** Parses YYYY-MM-DD.md filenames (both `2026-11-20.md` under a rooted `memory/` source and `memory/2026-11-20.md`). */
export declare function parseDailyFilenameDateMs(path: string): number | undefined;
export declare function openRecallLedger(path: string, busyTimeoutMs?: number): DatabaseSync;
/** Direct synchronous batch committer (also used in tests and standalone scripts). */
export declare function writeRecallBatch(path: string, events: readonly RecallLedgerEvent[], options?: {
    retentionDays?: number;
    nowMs?: number;
    prune?: boolean;
}): {
    written: number;
    pruned: number;
};
type ByWhispererState<T> = Record<WhispererState, T>;
type SearchCounts = Record<TurnSource, Record<FallbackTool, ByWhispererState<number>>>;
/** Turn and manual memory-tool counts for one population (all recipes, or one recipe). */
export type FallbackSearchCounts = {
    turnsBySource: Record<TurnSource, number>;
    turnsBySourceAndState: Record<TurnSource, ByWhispererState<number>>;
    /** Manual memory tool calls by the joined turn's source, the tool, and Memory Whisperer's state on that turn. */
    searches: SearchCounts;
    /** `memory_search` calls per 100 turns of each source; `null` when that source recorded no turns. */
    fallbackPer100TurnsBySource: Record<TurnSource, number | null>;
    /** The same rate within each state; `null` when that source and state recorded no turns. */
    fallbackPer100TurnsBySourceAndState: Record<TurnSource, ByWhispererState<number | null>>;
};
export type FallbackSearchSummary = FallbackSearchCounts & {
    byRecipe: Record<string, FallbackSearchCounts>;
};
/**
 * Read-only fallback-search rollup for one agent over `[sinceMs, untilMs)`. Never creates tables: a ledger that predates
 * `recall_turns` / `fallback_search_events` (or has no ledger at all) reads as zeros. `normalizeRecipe` maps a stored
 * recipe label to the reported key (fleet telemetry hashes arbitrary operator labels); default: the stored label.
 */
export declare function summarizeFallbackSearchMetrics(db: DatabaseSync, options: {
    agentId: string;
    sinceMs: number;
    untilMs: number;
    normalizeRecipe?: (recipeHash: string) => string;
}): FallbackSearchSummary;
export type RecallPurgeResult = {
    queries: number;
    skillEvents: number;
    turns: number;
    fallbackSearches: number;
};
/**
 * Operator erasure for one person's recall history (queries, hits, linked skill events, turns and fallback searches);
 * never creates tables.
 */
export declare function purgeRecallPerson(path: string, identity: RecallPersonIdentity, busyTimeoutMs?: number): RecallPurgeResult;
type WorkerRequestPayload = {
    kind: "batch";
    path: string;
    events: readonly RecallLedgerEvent[];
    options: {
        retentionDays: number;
        nowMs: number;
        prune: boolean;
    };
} | {
    kind: "crystal_hits";
    path: string;
    counts: Map<string, Map<string, number>>;
} | {
    kind: "purge";
    path: string;
    identity: RecallPersonIdentity;
} | {
    kind: "shutdown";
};
type WorkerRequest = WorkerRequestPayload & {
    id: number;
};
type WorkerResponse = {
    id: number;
} & WriteReply<{
    written: number;
} | RecallPurgeResult | null>;
/**
 * Persistent worker handler exported by name so the single background worker thread
 * reuses open SQLite connections across batches without spinning up a V8 isolate per event.
 * @public loaded by name from the persistent worker thread
 */
export declare function createRecallWorkerHandler(): {
    handle: (request: WorkerRequest) => WorkerResponse;
    closeAll: () => void;
};
type CrystalHitDrop = {
    operation: "crystal_hits";
    dbPath: string;
    count: number;
    reason: "overflow" | SqliteWriteFailure["reason"];
    errcode?: number;
    primaryErrcode?: number;
    message?: string;
};
/**
 * Per-path SQLite write lane backed by a single lazy persistent Worker thread.
 * `enqueue` is strictly O(1) and synchronous with zero SQLite I/O on the Gateway thread.
 */
export declare class RecallLedgerWriter {
    #private;
    constructor(options?: Pick<RecallLedgerConfig, "maxQueueSize" | "shutdownTimeoutMs"> & {
        retentionDays?: number;
        pruneIntervalMs?: number;
        maxBusyRetries?: number;
        onCrystalDrop?: (drop: CrystalHitDrop) => void;
        onError?: (error: unknown) => void;
        onDrop?: () => void;
    });
    incrementCrystalHits(dbPath: string, agentId: string, ids: readonly string[]): void;
    enqueue(dbPath: string, event: RecallLedgerEvent): boolean;
    /** One turn (prompt build); non-blocking, written by the background worker. */
    recordTurn(dbPath: string, record: RecallTurnRecord): void;
    /** One manual `memory_search` / `memory_get` call; non-blocking, written by the background worker. */
    recordFallbackSearch(dbPath: string, record: FallbackSearchEventRecord): void;
    /** Orders person erasure behind any previously accepted writes so queued events cannot resurrect deleted rows. */
    purgePerson(dbPath: string, identity: RecallPersonIdentity): Promise<RecallPurgeResult>;
    flush(): Promise<void>;
    /** Timeout 0 drains all accepted work before shutting down the worker. */
    close(timeoutMs?: number): Promise<void>;
    stats(): {
        enqueued: number;
        written: number;
        dropped: number;
        errors: number;
    };
}
export {};
