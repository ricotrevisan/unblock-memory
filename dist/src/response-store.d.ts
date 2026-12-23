import type { DatabaseSync } from "node:sqlite";
import type { ResponseEpisode } from "./response-episodes.js";
import { type ResponseJudgment, type ResponseStageContracts, type ResponseStages, type judgeMemoryOpportunity, type judgeResponseFollowup } from "./response-judge.js";
import { responseOutcome } from "./response-outcome.js";
import type { ResponseHuman } from "./response-identity.js";
import { ResponseReviews } from "./response-reviews.js";
export type ResponseResult = ResponseJudgment & {
    references: {
        sessionId: string;
        request: number[];
        answer: number[];
        feedback: number[];
        followup: number[];
        inputHash: string;
    };
    retrospective: Awaited<ReturnType<typeof judgeResponseFollowup>>;
    agentModel: string;
    human?: ResponseHuman;
    contextLimited: boolean;
    memorySearchCalls: number;
    memory: {
        status: "not_requested" | "unavailable" | "checked";
        candidates: Awaited<ReturnType<typeof judgeMemoryOpportunity>>;
    };
};
export type ResponseReportOptions = {
    until?: number;
    bucket?: "day" | "week";
    senderId?: string;
    accountScope?: string;
    personId?: string;
    taskType?: string;
    agentModel?: string;
    maxRows?: number;
};
/** Operator-only tables: not a memory corpus and never injected into agent prompts. */
export declare class ResponseAuditStore {
    #private;
    readonly reviews: ResponseReviews;
    constructor(path: string | DatabaseSync);
    /** Claim one bounded scheduled attempt, never replay every missed interval. */
    claimScheduled(now: number, intervalMs: number): boolean;
    acquire(now: number): string | undefined;
    renew(token: string, now?: number, options?: {
        busyTimeoutMs?: number;
    }): void;
    release(token: string): void;
    refreshReviews(cohort: string, since: number): number;
    activeSessions(cohort: string, since: number): string[];
    observe(cohort: string, sessionId: string, episodes: readonly ResponseEpisode[]): void;
    needsJudgment(cohort: string, e: ResponseEpisode, now: number): boolean;
    memoryRetryResult(cohort: string, e: ResponseEpisode): ResponseResult | undefined;
    attempted(cohort: string, e: ResponseEpisode, now: number): void;
    stale(cohort: string, e: ResponseEpisode): void;
    /**
     * Cancellation is not a provider failure: refund the episode attempt and the stage attempts still in flight
     * when it fired, in one transaction on this connection. Stages that already settled keep their attempt.
     */
    refundCancelled(cohort: string, e: ResponseEpisode, inFlightStageKeys?: readonly string[]): void;
    save(cohort: string, e: ResponseEpisode, result: ResponseResult, now: number): void;
    cursor(cohort: string): string;
    advance(cohort: string, cursor: string): void;
    checkpoint(cohort: string, session: string): {
        revision: string;
        coverage: ReturnType<typeof import("./response-episodes.js").responseEpisodes>["coverage"];
    } | undefined;
    checkpointSave(cohort: string, session: string, revision: string, coverage: object): void;
    checkpointForget(cohort: string, session: string): void;
    sessionWork(cohort: string, session: string, since: number, now: number): {
        total: number;
        due: number;
    };
    pendingWork(cohort: string, since: number, now: number): number;
    /** Retry eligibility is not completion: include backoff and exhausted work. */
    unresolvedWork(cohort: string, since: number, until: number): number;
    stage<K extends keyof ResponseStages>(cohort: string, e: ResponseEpisode, stage: K, key: string, contract?: ResponseStageContracts[K]): ResponseStages[K] | undefined;
    /** `episode` scopes the begun keys to that episode's attempt for `refundCancelled`; unscoped begins are not tracked. */
    stageBegin(keys: string[], now: number, episode?: {
        cohort: string;
        e: ResponseEpisode;
    }): void;
    /**
     * Forget a finished episode attempt's in-flight stage scope, so a long pass never accumulates one per episode (and
     * {@link stageSettled} stays proportional to the episodes still running).
     */
    releaseScope(cohort: string, e: ResponseEpisode): void;
    /** Mark begun stage attempts as settled with their own failure so cancellation will not refund them. */
    stageSettled(keys: readonly string[]): void;
    stageSave<K extends keyof ResponseStages>(key: string, result: ResponseStages[K], now: number): void;
    retryFailed(cohort: string): {
        stages: number;
        episodes: number;
    };
    scan(cohort: string, coverage: object, now: number): void;
    report(cohort: string, since: number, id?: string, options?: ResponseReportOptions): {
        limitations: string[];
        episode?: {
            result: any;
        } | null | undefined;
        cohort: string;
        reportVersion: string;
        reviewPolicy: string;
        bucket: "day" | "week";
        since: number;
        until: number;
        annotations: Record<string, import("node:sqlite").SQLOutputValue>[];
        stages: Record<string, import("node:sqlite").SQLOutputValue>[];
        stageCountsScope: string;
        rubricScope: string;
        coverage: any;
        stored: number;
        reportCapped: boolean;
        failedOrPending: number;
        groups: {
            periodStart: string;
            fulfillmentMean: number | null;
            deliverableFitMean: number | null;
            sentimentNotAssessed: number;
            sentimentUnknown: number;
            sentimentCoverage: number;
            dissatisfactionRate: number | null;
            sentimentUnknownRate: number | null;
            annoyanceRate: number | null;
            frustrationRate: number | null;
            dissatisfactionIntensityMean: number | null;
            observedSuccessRate: number | null;
            observedSuccessRate95Interval: number[] | null;
            outcomeUnknown: number;
            outcomeCoverage: number;
            acknowledgedRate: number;
            reportedShortfallRate: number;
            unknownRate: number;
            underdeliveryRate: number | null;
            underdeliveryRate95Interval: number[] | null;
            reworkRate: number | null;
            reworkRate95Interval: number[] | null;
            smallSample: boolean;
            week: string;
            human: ResponseHuman | null;
            taskType: string;
            agentModel: string;
            evaluated: number;
            assessable: number;
            fitAssessable: number;
            fulfillmentScored: number;
            deliverableFitScored: number;
            feedbackCertain: number;
            accepted: number;
            reworkCertain: number;
            rework: number;
            memoryGap: number;
            dissatisfied: number;
            sentimentAssessed: number;
            sentimentCertain: number;
            emotionAssessed: number;
            annoyed: number;
            frustrated: number;
            annoyanceUncertain: number;
            frustrationUncertain: number;
            dissatisfactionIntensityScored: number;
            underdeliveryCertain: number;
            underdelivery: number;
            failureReasons: Record<string, number>;
            feedbackTargets: Record<string, number>;
            retrospectiveAssessed: number;
            laterCorrections: number;
            deliveryAdmissions: number;
            outcomeKnown: number;
            acknowledgedSuccess: number;
            reportedShortfall: number;
            outcomeReasons: Record<string, number>;
        }[];
        trends: {
            fromWeek: string;
            toWeek: string;
            taskType: string;
            agentModel: string;
            fromPeriod: string;
            toPeriod: string;
            human: ResponseHuman | null;
            dimension: "fulfillment" | "deliverableFit" | "dissatisfactionIntensity" | "acknowledgedRate" | "reportedShortfallRate" | "unknownRate" | "dissatisfactionRate" | "sentimentUnknownRate" | "annoyanceRate" | "frustrationRate";
            beforeN: number;
            afterN: number;
            status: string;
            before: number | null;
            after: number | null;
            beforeEvaluated: number;
            afterEvaluated: number;
            beforeCoverage: number;
            afterCoverage: number;
            coverageChanged: boolean;
            denominator: "confident_assessable_exchanges" | "all_evaluated_exchanges" | "sentiment_assessed_exchanges" | "emotion_assessed_exchanges" | "confident_intensity_exchanges";
            scale: "0_to_3_visible_quality" | "0_to_1_observed_rate" | "0_to_3_expressed_dissatisfaction";
            delta: number | null;
        }[];
        examples: {
            id: string;
            episodeAt: number;
            assessedAt: number;
            signals: string[];
            outcome: ReturnType<typeof responseOutcome>;
        }[];
    };
    close(): void;
}
