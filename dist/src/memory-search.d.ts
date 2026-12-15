import type { CorpusMemorySearchResult, CorpusSearchOptions } from "./contracts.js";
import type { QueryConversation, QueryPair } from "./query-contract.js";
import { selectJudgeConversation } from "./judge-context.js";
import { type BrightnessRecipe, type BrightnessScore } from "./memory-brightness.js";
import { type TurnBudget } from "./decision-client.js";
import { type RetrievalTimings } from "./retrieval-timing.js";
import { type RecallBrightnessTrace, type RecallHitDisposition, type RecallHitLocator, type RecallHitRecord } from "./recall-ledger.js";
export type CandidateSearchOptions = CorpusSearchOptions & {
    /** Stop admitting work, but let the current topic finish under the hard signal. */
    judgmentSignal?: AbortSignal;
    /** Absolute performance.now() deadline, including time spent blocking the timer callback. */
    turnDeadlineAt?: number;
};
export type MemoryCandidateManager = {
    searchCandidates(queries: QueryPair, options: CandidateSearchOptions): Promise<CorpusMemorySearchResult[]>;
    /**
     * Optional: run every topic inside one serialized job (one queue slot, one metadata/store setup) instead of
     * queueing each topic separately behind background indexing. Settles per topic, in topic order.
     */
    searchCandidateTopics?(topics: readonly QueryPair[], options: CandidateSearchOptions): Promise<PromiseSettledResult<CorpusMemorySearchResult[]>[]>;
    /**
     * Optional: `hits` minus any Fleet Commons hit no longer servable from the live cache under the running `allowExpired`
     * policy (retired, superseded or expired since retrieval). Non-Fleet hits always pass through unchanged.
     */
    activeFleetHits?<T extends Pick<CorpusMemorySearchResult, "path">>(hits: readonly T[]): T[];
    activeMemoryHits?(hits: readonly CorpusMemorySearchResult[]): CorpusMemorySearchResult[];
    currentCollectionGenerations?(corpora: readonly string[]): Record<string, number> | undefined;
};
/** Internal delivery check; copied with a hit but never serialized into tool or prompt output. */
export declare const SESSION_HIT_HASH: unique symbol;
export type SessionHashHit = CorpusMemorySearchResult & {
    [SESSION_HIT_HASH]?: string;
};
export declare function memoryPassageId(text: string): string;
export type MemorySearchObservation = RetrievalTimings & {
    retrievalMs: number;
    judgeMs: number;
    candidates: number;
    eligible: number;
    requestsSucceeded: number;
    requestsFailed: number;
    /** Judgments interrupted or never dispatched because the soft stage deadline elapsed. */
    judgmentsDeadline: number;
    skippedBeforeDispatch: number;
    abortedInFlight: number;
    providerTimeout: number;
    remainingJudgeBudgetMs?: number;
    /** Multi-topic searches only: topic searches that failed while at least one other topic succeeded. */
    topicsFailed?: number;
    /** Decision-model tokens summed across every judged candidate that reported usage. */
    inputTokens?: number;
    outputTokens?: number;
};
export type MemoryRanking = {
    rankingMode: "decision" | "retrieval";
    fallbackReason?: "key_unavailable" | "all_judgments_failed" | "input_too_large";
};
export type RecallCandidateTrace = RecallBrightnessTrace & {
    hit: CorpusMemorySearchResult;
    passageId: string;
    locator: RecallHitLocator;
    retrievalRank: number;
    retrievalScore: number;
    usefulnessScore?: number;
    disposition: RecallHitDisposition | "passed";
    finalRank?: number;
};
export declare function recallTracesToHits(traces: readonly RecallCandidateTrace[], resolvePassed: (trace: RecallCandidateTrace) => {
    disposition: RecallHitDisposition;
    finalRank?: number;
}): RecallHitRecord[];
type SearchBrightnessEvidence = Pick<BrightnessScore, "normalized" | "samples" | "emotionSalience" | "emotionBonus">;
type BrightnessEvidenceMap = Map<string, SearchBrightnessEvidence> | undefined;
type SearchBrightness = {
    recipe: BrightnessRecipe;
    weight?: number;
    maxBoost?: number;
    lookup?: (subjects: readonly string[]) => BrightnessEvidenceMap | Promise<BrightnessEvidenceMap>;
};
/**
 * Both entry points use the same complete passages and independent usefulness judgments.
 * A single query pair (or one-element list) searches exactly as before; 2+ topic pairs search together (one
 * manager job when supported) and fuse with passage-level RRF, reserving a judge slot and a finalist slot per topic.
 */
/** Default judgments in flight per search: an unlimited candidate pool must not open thousands of requests at once. */
export declare const DEFAULT_MAX_CONCURRENT_JUDGMENTS = 8;
export declare function searchMemory(manager: MemoryCandidateManager, queries: QueryPair | readonly QueryPair[], options: CandidateSearchOptions & {
    apiKey?: string;
    endpoint?: string;
    model?: string;
    timeoutMs: number;
    turnBudget?: TurnBudget;
    minJudgeBudgetMs?: number;
    conversation: QueryConversation | ReturnType<typeof selectJudgeConversation>;
    asOf?: string;
    /** Only explicit, agent-requested search opts in. Automatic injection stays strict. */
    allowRetrievalFallback?: boolean;
    /** Cap top retrieval-ranked candidates sent to the decision endpoint (after dedup and cooldown filtering). */
    maxJudgeCandidates?: number;
    /**
     * With a judge cap, reserve this many judge slots for every corpus that has candidates before filling by fused
     * score, so one large corpus cannot take the whole cap. Unset or `0` keeps pure fused-score selection.
     */
    minJudgePerCorpus?: number;
    /** Judgments in flight at once (default 8; `0` = unlimited). Every judged candidate is still judged. */
    maxConcurrentJudgments?: number;
    minUsefulness?: number;
    excludedPassages?: ReadonlyMap<string, number>;
    /** Adjust finalist order only, after usefulness gating. Returned scores remain unadjusted. */
    brightness?: SearchBrightness;
    onCandidates?: (observation: MemorySearchObservation) => void;
    onJudgment?: (event: {
        candidateIndex: number;
        elapsedMs: number;
        error?: unknown;
    }) => void;
    onTrace?: (candidates: RecallCandidateTrace[]) => void;
}): Promise<MemorySearchObservation & MemoryRanking & {
    results: CorpusMemorySearchResult[];
}>;
export {};
