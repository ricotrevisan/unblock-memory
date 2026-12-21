import type { QMDStore } from "@unblocklabs/qmd";
import type { ChatType } from "./config.js";
import { type TemporalAnnotation } from "./curation.js";
type AnalysisDatabase = QMDStore["internal"]["db"];
/** Display alias caps (`0` = unlimited). Aliases are display-only; never use them for access control. */
export type AliasDisplayOptions = {
    /** Default 5. */
    maxAliasesPerMember?: number;
    /** Shared across one page. Default 50. */
    maxTotalAliases?: number;
};
export type TemporalReadOptions = AliasDisplayOptions & {
    sessionCollection?: string;
    /** Also return every active `qmd://` alias per member (`allSourcePaths`, uncapped) for path-scoped authorization. */
    includeAllSourcePaths?: boolean;
};
export type MemoryReclusterOptions = {
    space?: {
        method?: "umap" | "none";
        nComponents?: number;
        nNeighbors?: number;
        minDist?: number;
    };
    hdbscan?: {
        minClusterSize?: number;
        minSamples?: number;
        clusterSelectionMethod?: "eom" | "leaf";
        clusterSelectionEpsilon?: number;
        allowSingleCluster?: boolean;
    };
    seed?: number;
};
export type AnalysisRunner = (params: {
    executable: string;
    dbPath: string;
    collections: readonly string[];
    options?: MemoryReclusterOptions;
    signal?: AbortSignal;
}) => Promise<void>;
type MemoryAnalysisMember = {
    hash: string;
    seq: number;
    probability: number;
    outlierScore: number;
    x: number;
    y: number;
    representativeRank: number | null;
    sourceModifiedAt: string;
    eventTime: string | null;
    eventTimeBasis: "path" | "frontmatter" | "session" | "agent_verified" | null;
    eventTimeSource: string;
    contentFingerprint: string;
    text: string;
    /** Display aliases, capped per member and per page. Never use for access control. */
    sourcePaths: string[];
    /** EVERY active alias (uncapped), only when `includeAllSourcePaths` is requested: the path-scoped ACL input. */
    allSourcePaths?: string[];
    /** UTF-16 offset/length of this chunk inside the indexed document (`content.doc`). */
    chunkPos: number;
    chunkLen: number;
    startLine?: number;
    endLine?: number;
    /** EVERY distinct active `documents.collection` holding this hash (uncapped): the ACL input. */
    sourceCollections: string[];
};
export type MemoryClusterSort = "representative" | "score_desc" | "score_asc" | "date_desc" | "date_asc";
export type MemoryAnalysisSummary = {
    status: "ok";
    runId: string;
    createdAt: string;
    completedAt: string;
    inputDigest: string;
    model: string;
    embeddingFingerprint: string;
    dimensions: number;
    clusters: number;
    members: number;
    noise: number;
    stale: boolean;
    staleSince: string | null;
};
type MemoryClusterSummary = {
    clusterId: string;
    size: number;
    availableSize: number;
    meanProbability: number;
    preview?: Pick<MemoryAnalysisMember, "hash" | "seq" | "probability" | "text" | "sourcePaths">;
};
type AnalysisReadMetadata = {
    stale: boolean;
    staleSince: string | null;
    analyzedAt: string | null;
    hint?: string;
};
type AnalysisPage = {
    offset: number;
    returned: number;
    total: number;
    hasMore: boolean;
    nextOffset?: number;
};
export type MemoryClusterList = AnalysisReadMetadata & {
    status: "ok" | "not_analyzed";
    runId?: string;
    clusters: MemoryClusterSummary[];
    noise: MemoryClusterSummary | null;
    /** Size-ordered cluster page; pass `nextOffset` back to read the rest. */
    page?: AnalysisPage;
};
export type MemoryClusterDetail = AnalysisReadMetadata & {
    status: "ok" | "not_found" | "not_analyzed";
    runId?: string;
    cluster?: Omit<MemoryClusterSummary, "preview">;
    members?: MemoryAnalysisMember[];
    page?: AnalysisPage;
};
export declare function ensureMemoryAnalysisSchema(db: AnalysisDatabase): void;
export declare function ensureTemporalTable(db: AnalysisDatabase): void;
export declare function markMemoryAnalysisStale(db: AnalysisDatabase): void;
export declare function clusterReference(runId: string, clusterId: number): string;
export declare function runAnalysisWorker(params: {
    executable: string;
    dbPath: string;
    collections: readonly string[];
    options?: MemoryReclusterOptions;
    signal?: AbortSignal;
}): Promise<void>;
export declare function latestAnalysisRunId(db: AnalysisDatabase): string | undefined;
export declare function latestAnalysisCollections(db: AnalysisDatabase): readonly string[] | undefined;
export declare function readAnalysisSummary(db: AnalysisDatabase): MemoryAnalysisSummary | undefined;
/** Binds `(keysJson, runId, clusterId, sessionCollection)`. Exported for query-plan regression tests. */
export declare const MEMBER_HYDRATION_SQL: string;
/**
 * Run one page read (count, key selection, hydration, aliases) on a single SQLite read snapshot, so a concurrent
 * recluster/sync commit can never mix orderings or counts across its queries. Joins an outer transaction as-is.
 */
export declare function readSnapshot<T>(db: AnalysisDatabase, read: () => T): T;
export declare function readClusters(db: AnalysisDatabase, requestedLimit?: number, requestedOffset?: number, display?: AliasDisplayOptions): MemoryClusterList;
export declare function readCluster(db: AnalysisDatabase, clusterReferenceId: string, requestedLimit?: number, requestedOffset?: number, sort?: MemoryClusterSort, temporal?: TemporalReadOptions): MemoryClusterDetail;
export type ClusterSessionPolicy = {
    collection: string;
    chatTypes: readonly ChatType[];
    /** Manifest types take precedence over the projected path. Most paths need no override. */
    pathOverrides: ReadonlyMap<string, ChatType>;
};
export declare function sessionPathAllowed(sessions: ClusterSessionPolicy, path: string): boolean;
export declare function sessionUriAllowed(sessions: ClusterSessionPolicy, uri: string): boolean;
export type ClusterRead = {
    clusterId: string;
    topK?: number;
    offset?: number;
    sort?: MemoryClusterSort;
    sessions?: ClusterSessionPolicy;
    sessionCollections: readonly string[];
    maxDuplicateGroups: number;
};
/** Resolve annotations, uncapped policy holders, page and duplicate groups against one QMD snapshot. */
export declare function inspectCluster(db: AnalysisDatabase, request: ClusterRead, annotations: TemporalAnnotation[]): {
    detail: MemoryClusterDetail;
    duplicates: {
        startLine?: number | undefined;
        endLine?: number | undefined;
        collection: string;
        path: string;
        content_fingerprint: string;
        occurrence_count: number;
    }[];
    locations: {
        annotation: TemporalAnnotation;
        qmdHash: string | null;
        qmdSeq: number | null;
    }[];
};
export {};
