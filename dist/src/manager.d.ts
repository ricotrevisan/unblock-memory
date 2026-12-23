import type { ExtractionConfig } from "./extraction-config.js";
import { type FleetCommonsConfig, type FleetCommonsSyncResult } from "./fleet-commons.js";
import type { QMDStore } from "@unblocklabs/qmd";
import { type AnalysisRunner, type MemoryAnalysisSummary, type MemoryClusterDetail, type MemoryClusterList, type MemoryClusterSort, type MemoryReclusterOptions } from "./analysis.js";
import type { CorpusMemorySearchResult, CorpusSearchOptions, MemoryEmbeddingProbeResult, MemoryProviderStatus, MemoryReadCursor, MemoryReadResult, MemoryRequestContext, MemorySearchManagerContract, MemorySyncParams } from "./contracts.js";
import type { ChatType } from "./config.js";
import { CurationStore, type MaintenanceStatus, type MaintenanceTask, type TemporalBasis } from "./curation.js";
import { type SessionSyncResult, type SessionSyncWorkerTracker } from "./session-sync.js";
import { type IndexedSession, type SessionManifest } from "./session-sync-state.js";
import { type SessionMetadata } from "./session-projector.js";
import { type ResolvedSource } from "./sources.js";
import { type QualityCursor } from "./quality-audit.js";
import { qualityTaskPresence } from "./quality-triage.js";
import { reviewIndexedClaim } from "./evidence-review.js";
import { reviewClusterIngestion } from "./cluster-review.js";
import type { QueryPair } from "./query-contract.js";
import { type SessionHashHit } from "./memory-search.js";
import { type QmdMaintenancePolicy } from "./qmd-purge-worker.js";
import { type LegacyImport } from "./qmd-legacy-import.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
export { expandSessionSearchHit } from "./memory-passage.js";
/**
 * QMD purge maintenance policy (`qmdMaintenance.*`, bundled from `defaults.json`): coalesced FTS optimize for strict
 * appends, freelist-driven VACUUM cooldown, incremental-vacuum batch and the bounded shutdown flush.
 */
export type QmdMaintenanceConfig = QmdMaintenancePolicy & {
    /** How long `close()` waits for a deferred FTS optimize before leaving it to the next start (`0` = until done). */
    shutdownFlushTimeoutMs: number;
};
type MemoryReadParams = {
    relPath: string;
    docid?: boolean;
    from?: number;
    lines?: number;
    cursor?: MemoryReadCursor;
    requestContext?: MemoryRequestContext;
    signal?: AbortSignal;
};
type CancellableEmbedOptions = NonNullable<Parameters<QMDStore["embed"]>[0]> & {
    signal?: AbortSignal;
};
export type ManagerStore = Pick<QMDStore, "update" | "getStatus" | "listCollections" | "vsearch" | "get" | "close" | "upsertDocument" | "retractDocument" | "syncProjectedCollection" | "getCollectionGeneration"> & Partial<Pick<QMDStore, "addCollection">> & {
    embed(options?: CancellableEmbedOptions): ReturnType<QMDStore["embed"]>;
};
export type ManagerSessionConfig = {
    agentId: string;
    agentName: string;
    chatTypes: readonly ChatType[];
    maxExpandedTokens: number;
    includeAutomation?: boolean;
    maxAgeDays?: number;
    collection: string;
    databasePath: string;
    transcriptSource?: TranscriptSourceDescriptor;
    isCurrent?: (session: IndexedSession) => boolean;
    scope?: (context: MemoryRequestContext | undefined) => ((session: SessionMetadata) => boolean) | undefined;
    /** `unblock-memory.sqlite`: holds the session manifest (QMD holds the projected documents). */
    statePath: string;
    /** Pre-0.18 state directory whose `sessions-manifest.json` is imported once on upgrade. */
    legacyStateDir?: string;
    timezone: string;
    syntheticInput?: import("./synthetic-input.js").SyntheticInputFilterConfig;
    /** Per-session transcript read limits (`0`/omitted = unlimited); over-limit windows fail as `oversized`. */
    transcriptLimits?: import("./agent-transcript.js").TranscriptReadLimits;
};
export type SkillCatalogEntry = {
    name: string;
    description: string;
    path: string;
    /** Cached-catalog only: the realpath the catalog already validated against its skill source. */
    canonicalPath?: string;
    /** Cached-catalog only: hash of the whole catalog's canonical paths and descriptions. */
    catalogRevision?: string;
};
/** Stable catalog fingerprint: sorted canonical paths with their descriptions (first entry per path wins). */
export declare function skillCatalogRevision(entries: Iterable<readonly [string, Pick<SkillCatalogEntry, "description">]>): string;
export type SkillSearchCandidate = SkillCatalogEntry & {
    score: number;
};
/** Ignore dependency and dot-directories below a watch root (the root itself may live under a dot-directory). */
export declare function ignoredWatchPath(roots: readonly string[], path: string, isDirectory: boolean | undefined): boolean;
export declare function readSkillCatalogEntry(path: string): SkillCatalogEntry;
/**
 * Every QMD connection unblock-memory mutates zeroes the pages it frees, so deleted or superseded plaintext never
 * survives in the freelist and a withdrawal needs no full VACUUM. A caller that explicitly turns it off afterwards is
 * still detected (`secureDeleteEnabled`) and owes `vacuum` debt for its mutations.
 */
export declare function enableSecureDelete(store: Pick<QMDStore, "internal">): void;
/**
 * A brand-new (empty) file-backed index switches to `auto_vacuum = INCREMENTAL`, so `removed` purges can return freed
 * pages to the OS with `incremental_vacuum` instead of a full VACUUM. QMD creates its schema on open, so the switch
 * needs a VACUUM, which on an empty index only rewrites the schema pages. Best effort: a busy index stays as it is (a
 * later full VACUUM converts it). Returns whether the index now runs incremental auto-vacuum.
 */
export declare function enableIncrementalAutoVacuum(store: Pick<QMDStore, "internal">): boolean;
export { cleanupRemovedDocuments } from "./qmd-purge-worker.js";
export { purgeWithDebt, readPurgeDebt, recordPurgeDebt, updateOwingPurge } from "./qmd-purge-debt.js";
export declare function buildReadResult({ content, path, from: start, lines, cursor }: {
    content: string;
    path: string;
    from?: number;
    lines?: number;
    cursor?: MemoryReadCursor;
}): MemoryReadResult;
export declare class QmdMemoryManager implements MemorySearchManagerContract {
    #private;
    diagnostics(): Promise<{
        projectorVersion: number;
        semanticChunkingVersion: number | null | undefined;
        sessionsNeedingProjection: number;
        needsEmbedding: number;
        embeddingReady: boolean;
        structuralChunksOmitted: number | null;
        retrieval: {
            scope: string;
            operations: {
                [k: string]: {
                    calls: number;
                    outcomes: {
                        ok?: number | undefined;
                        partial?: number | undefined;
                        cancelled?: number | undefined;
                        skipped?: number | undefined;
                        empty?: number | undefined;
                        degraded?: number | undefined;
                        timed_out?: number | undefined;
                        failed?: number | undefined;
                    };
                    slowestRecent: {
                        outcome: "ok" | "partial" | "cancelled" | "skipped" | "empty" | "degraded" | "timed_out" | "failed";
                        setupMs?: number | undefined;
                        queueWaitMs?: number | undefined;
                        metadataMs?: number | undefined;
                        storeSetupMs?: number | undefined;
                        bm25Ms?: number | undefined;
                        vectorMs?: number | undefined;
                        vectorIndexCheckMs?: number | undefined;
                        vectorScopeMs?: number | undefined;
                        embeddingMs?: number | undefined;
                        vectorScanMs?: number | undefined;
                        hydrationMs?: number | undefined;
                        vectorMappingMs?: number | undefined;
                        vectorOtherMs?: number | undefined;
                        passageMs?: number | undefined;
                        candidatePrepMs?: number | undefined;
                        retrievalOtherMs?: number | undefined;
                        brightnessMs?: number | undefined;
                        activeCheckMs?: number | undefined;
                        redundancyMs?: number | undefined;
                        renderMs?: number | undefined;
                        derivedWaitMs?: number | undefined;
                        otherMs?: number | undefined;
                        retrievalMs?: number | undefined;
                        judgeMs?: number | undefined;
                        generationMs?: number | undefined;
                        metadataReloads?: number | undefined;
                        vectorScanAttempts?: number | undefined;
                        elapsedMs?: number | undefined;
                        topicsPlanned?: number | undefined;
                        topicsCompleted?: number | undefined;
                        candidates?: number | undefined;
                        eligible?: number | undefined;
                        results?: number | undefined;
                        contextChars?: number | undefined;
                        requestsSucceeded?: number | undefined;
                        requestsFailed?: number | undefined;
                        skippedBeforeDispatch?: number | undefined;
                        abortedInFlight?: number | undefined;
                        providerTimeout?: number | undefined;
                        judgmentsDeadline?: number | undefined;
                        remainingJudgeBudgetMs?: number | undefined;
                        fallbackKeyUnavailable?: number | undefined;
                        fallbackAllJudgmentsFailed?: number | undefined;
                    }[];
                    measurements: {
                        [k: string]: {
                            total: number;
                            samples: number;
                            recentSamples: number;
                            p50: number | null;
                            p95: number | null;
                        };
                    };
                };
            };
        };
        lastSyncPhases: {
            updateMs: number;
            purgeMs: number;
            embedMs: number;
        } | undefined;
        scope: string;
    }>;
    constructor(params: {
        dbPath: string;
        curationPath?: string;
        extraction?: ExtractionConfig;
        fleetCommons?: FleetCommonsConfig;
        workspaceDir: string;
        sources: readonly ResolvedSource[];
        storeFactory?: () => Promise<ManagerStore>;
        keepModelsWarm?: boolean;
        embeddings?: boolean;
        legacyImport?: LegacyImport;
        legacyRecall?: (context: MemoryRequestContext | undefined) => boolean;
        oodaAgentId?: string;
        analysisExecutable?: string;
        analysisRunner?: AnalysisRunner;
        sessions?: ManagerSessionConfig;
        trackRecallLocators?: boolean;
        /** `retrieval.candidatesPerLane`: passages per lane before fusion (default 10; `0` = backend maximum). */
        candidatesPerLane?: number;
        /** Retries of a failed watch-triggered sync before waiting for the next change (default 1; `0` = none). */
        watchRetries?: number;
        /** Exact-duplicate groups turned into review tasks per cluster page (default 10; `0` = unlimited). */
        maxDuplicateGroups?: number;
        /** QMD purge maintenance policy (`qmdMaintenance`); unset fields take {@link DEFAULT_QMD_MAINTENANCE}. */
        maintenance?: Partial<QmdMaintenanceConfig>;
    });
    start(): Promise<void>;
    /**
     * Current QMD generation of every collection behind `corpora` (omitted or `["all"]` = every indexed collection), for
     * caches that must invalidate on any indexed change. Unknown corpora throw. Reads committed state without waiting
     * behind queued indexing, so a snapshot is never newer than what a search issued now could observe.
     * A snapshot covering sessions also records the current `sessions.chatTypes` policy (`<collection>#chatTypes=…` at 0), so
     * removing a chat type invalidates every answer cached under the wider policy (Deep Thought, Whisperer, Overnight).
     */
    getCollectionGenerations(corpora?: readonly string[]): Promise<Record<string, number>>;
    /** No store creation, watcher, indexing, or model work: only committed counters from an existing DB. */
    committedCollectionGenerations(corpora: readonly string[]): Promise<Record<string, number> | undefined>;
    /** Synchronous delivery check on an already-started store; never opens an index. */
    currentCollectionGenerations(corpora: readonly string[]): Record<string, number> | undefined;
    syncExtracted(callerSignal?: AbortSignal): Promise<void>;
    /** Fetch and embed outside the foreground queue; serialize projection, embedding and acknowledgement with other writers. */
    syncFleetCommons(callerSignal?: AbortSignal): Promise<FleetCommonsSyncResult>;
    /**
     * Delivery-time recheck of already-selected hits (a raw Fleet entry can be retired or expire while a caller judges it):
     * Fleet hits not in the live cache under the running `allowExpired` policy are dropped. A cache that cannot be read
     * fails closed for Fleet hits only.
     */
    activeFleetHits<T extends Pick<CorpusMemorySearchResult, "path">>(hits: readonly T[]): T[];
    /** Drop withdrawn revisions or changed session bodies/scopes without starting the store or waiting on maintenance. */
    activeMemoryHits(hits: readonly SessionHashHit[]): SessionHashHit[];
    sync(params?: MemorySyncParams): Promise<void>;
    syncSessions(force?: boolean, onPhase?: (phase: "projecting" | "indexing") => void, options?: {
        persist?: (manifest: SessionManifest) => void;
        signal?: AbortSignal;
        beforeWrite?: () => void;
        workers?: SessionSyncWorkerTracker;
    }): Promise<SessionSyncResult>;
    /** Trusted corpus name behind a native QMD collection id (`source-…`); skills and unknown ids are `undefined`. */
    corpusForCollection(collection: string): string | undefined;
    /**
     * Runs the external HDBSCAN worker OUTSIDE `#operationChain`: only the short preflight and the result read are
     * queued, so foreground `memory_search` / Memory Whisperer turns never wait behind a minutes-long child process.
     * Concurrent reclusters still run one at a time (`#reclusterInFlight`), and `close()` waits for a running worker.
     * Input that changed while the worker ran (a sync marked analysis stale) leaves the new run marked stale too.
     */
    recluster(options?: MemoryReclusterOptions, callerSignal?: AbortSignal): Promise<MemoryAnalysisSummary>;
    listClusters(limit?: number, offset?: number): Promise<MemoryClusterList>;
    reviewClaim(params: Omit<Parameters<typeof reviewIndexedClaim>[0], "db" | "sources" | "read"> & {
        corpora: readonly string[];
    }): Promise<{
        status: "unavailable";
        verdict: "insufficient_evidence";
        needsReview: boolean;
        reason: string;
    } | {
        evidence: {
            path: string;
            from: number;
            lines: number;
            documentHash: string;
            excerptHash: string;
        }[];
        policy: string;
        scope: string;
        verdict: "supports" | "contradicts" | "insufficient_evidence";
        confidence: number;
        probabilities: Record<"supports" | "contradicts" | "insufficient_evidence", number>;
        background: {
            backgroundOnly: number;
            explicitSupport: number;
        };
        needsReview: boolean;
        status: "ok";
    } | {
        evidence: {
            path: string;
            from: number;
            lines: number;
            documentHash: string;
            excerptHash: string;
        }[];
        policy: string;
        scope: string;
        verdict: "supports" | "contradicts" | "insufficient_evidence";
        confidence: number;
        probabilities: Record<"supports" | "contradicts" | "insufficient_evidence", number>;
        needsReview: boolean;
        background?: undefined;
        status: "ok";
    }>;
    reviewCluster(params: Omit<Parameters<typeof reviewClusterIngestion>[0], "db" | "sources" | "read"> & {
        corpora: readonly string[];
    }): Promise<{
        status: "unavailable";
        reason: string;
        sample?: undefined;
        considered?: undefined;
        runId?: undefined;
        clusterSize?: undefined;
    } | {
        status: "ok";
        runId: string;
        clusterId: string;
        members: {
            flagged: boolean;
            defect: "encoding" | "wrapper" | "boilerplate" | "none_or_uncertain";
            confidence: number;
            path: string;
            hash: string;
            seq: number;
            from: number;
            fingerprint: string;
        }[];
        recurring: {
            defect: string;
            examples: {
                path: string;
                from: number;
                fingerprint: string;
            }[];
        }[];
        sampled: number;
        considered: number;
        clusterSize: number | undefined;
        policy: string;
        scope: string;
        reason?: undefined;
    }>;
    fetchCluster(params: {
        clusterId: string;
        topK?: number;
        offset?: number;
        sort?: MemoryClusterSort;
    }): Promise<MemoryClusterDetail>;
    /**
     * Hold one caller-scoped warm `cluster-read-worker` across a multi-cluster pass (e.g. Steward Crystals) instead of
     * spawning and tearing down a fresh worker thread on every `fetchCluster` page. Scoped via `AsyncLocalStorage` and
     * FIFO-serialized so concurrent callers (such as agent cluster tools) never collide on the leased worker.
     */
    withClusterReader<T>(fn: () => Promise<T>): Promise<T>;
    listMaintenanceTasks(params?: {
        status?: MaintenanceStatus;
        limit?: number;
        offset?: number;
    }): Promise<(MaintenanceTask & {
        indexPresence?: ReturnType<typeof qualityTaskPresence>;
    })[]>;
    auditQuality(params: {
        corpora: readonly string[];
        apiKey: string;
        endpoint?: string;
        model?: string;
        timeoutMs: number;
        minNoise: number;
        limit?: number;
        after?: QualityCursor;
        signal: AbortSignal;
    }): Promise<{
        status: "ok" | "partial";
        done: boolean;
        next: QualityCursor | undefined;
        scanned: number;
        judged: number;
        cached: number;
        skippedOversized: number;
        skippedStale: number;
        flagged: number;
        groups: {
            corpus: string;
            source: string;
            reason: string;
            pending: number;
            examples: MaintenanceTask[];
            triage: ReturnType<typeof import("./quality-triage.js").qualityTriage>;
        }[];
        policy: string;
        scope: string;
    } | {
        status: "busy";
    } | {
        status: "unavailable";
    }>;
    recordMaintenanceTaskFailure(params: Parameters<CurationStore["recordTaskFailure"]>[0]): {
        failedAttempts: number;
        deferred: boolean;
    } | undefined;
    updateMaintenanceTask(params: {
        id: string;
        onlyIfPending?: boolean;
        status: Exclude<MaintenanceStatus, "pending">;
        note?: string;
        annotation?: {
            scope: "chunk" | "document";
            eventTime: string;
            basis: TemporalBasis;
            evidence: string;
        };
    }): MaintenanceTask | undefined;
    search(query: string, opts?: CorpusSearchOptions): Promise<CorpusMemorySearchResult[]>;
    /** Shared discovery: exact trained recipe, scoped before either retrieval lane. */
    searchCandidates(queries: QueryPair, opts: CorpusSearchOptions): Promise<CorpusMemorySearchResult[]>;
    /**
     * Multi-topic discovery in ONE serialized job: one queue slot behind background indexing, one metadata refresh
     * and store setup, then each topic's lanes in order. A failed topic settles alone; cancellation fails the job.
     */
    searchCandidateTopics(topics: readonly QueryPair[], opts: CorpusSearchOptions): Promise<PromiseSettledResult<CorpusMemorySearchResult[]>[]>;
    listSkills(): Promise<SkillCatalogEntry[]>;
    skillAliases(canonicalPath: string): readonly string[];
    searchSkills(query: string, minScore: number, limit: number, signal?: AbortSignal): Promise<SkillSearchCandidate[]>;
    readFile(params: MemoryReadParams & {
        cursor?: undefined;
    }): Promise<Exclude<MemoryReadResult, {
        status: "stale_cursor";
    }>>;
    readFile(params: MemoryReadParams): Promise<MemoryReadResult>;
    status(): MemoryProviderStatus;
    probeEmbeddingAvailability(): Promise<MemoryEmbeddingProbeResult>;
    probeVectorAvailability(): Promise<boolean>;
    close(): Promise<void>;
}
