import type { QualityJudgment } from "./decision-ranking.js";
declare const TEMPORAL_BASES: readonly ["path", "frontmatter", "session", "agent_verified"];
export type TemporalBasis = typeof TEMPORAL_BASES[number];
declare const MAINTENANCE_TASK_TYPES: readonly ["ambiguous_event_time", "exact_duplicate", "quality_review"];
export type MaintenanceTaskType = typeof MAINTENANCE_TASK_TYPES[number];
declare const MAINTENANCE_STATUSES: readonly ["pending", "resolved", "deferred", "irrelevant"];
export type MaintenanceStatus = typeof MAINTENANCE_STATUSES[number];
export type TemporalAnnotation = {
    corpus: string;
    collection: string;
    path: string;
    contentFingerprint: string;
    eventTime: string;
    basis: TemporalBasis;
    evidence: string;
    qmdHash: string | null;
    qmdSeq: number | null;
    createdAt: string;
    updatedAt: string;
};
export type MaintenanceTask = {
    id: string;
    type: MaintenanceTaskType;
    corpus: string;
    collection: string;
    path: string;
    reason: string;
    contentFingerprint: string;
    detail: string | null;
    resolutionNote: string | null;
    failedAttempts: number;
    status: MaintenanceStatus;
    createdAt: string;
    updatedAt: string;
};
type TaskAnnotation = {
    scope: "chunk" | "document";
    eventTime: string;
    basis: TemporalBasis;
    evidence: string;
};
export declare function chunkFingerprint(text: string): string;
export declare class CurationStore {
    #private;
    constructor(path: string);
    close(): void;
    qualityJudgment(key: string): QualityJudgment | undefined;
    cacheQualityJudgment(key: string, judgment: QualityJudgment): void;
    inTransaction<T>(fn: () => T): T;
    annotations(): TemporalAnnotation[];
    addTask(candidate: {
        type: MaintenanceTaskType;
        corpus: string;
        collection: string;
        path: string;
        reason: string;
        contentFingerprint?: string;
        detail?: string;
    }): MaintenanceTask;
    /** Priority-ordered page: `limit` defaults to 5 (`0` = all), `offset` skips that many tasks. */
    listTasks(params?: {
        status?: MaintenanceStatus;
        limit?: number;
        offset?: number;
    }): MaintenanceTask[];
    recordTaskFailure(params: {
        id: string;
        inputRevision: string;
        maxAttempts: number;
        note: string;
    }): {
        failedAttempts: number;
        deferred: boolean;
    } | undefined;
    updateTask(params: {
        onlyIfPending?: boolean;
        id: string;
        status: Exclude<MaintenanceStatus, "pending">;
        note?: string;
        annotation?: TaskAnnotation;
    }): MaintenanceTask | undefined;
    updateAnnotationLocation(params: {
        annotation: TemporalAnnotation;
        qmdHash: string | null;
        qmdSeq: number | null;
    }): void;
}
export {};
