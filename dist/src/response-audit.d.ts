import type { UnblockMemoryConfig } from "./config.js";
import type { ResolvedSource } from "./sources.js";
import { type HostDecisionCredential } from "./decision-client.js";
import type { WorkerTracker } from "./worker-threads.js";
export declare function configuredResponseCohort(pluginConfig?: Pick<UnblockMemoryConfig, "responseAudit" | "decisionModel">): string | undefined;
export declare function responseCohort(config: UnblockMemoryConfig["responseAudit"], model?: string, endpoint?: string): string;
export type ResponseAuditOptions = {
    agentId: string;
    databasePath: string;
    storePath: string;
    indexPath: string;
    transcriptSource?: import("./transcript-source.js").TranscriptSourceDescriptor;
    config: UnblockMemoryConfig;
    sources: readonly ResolvedSource[];
    signal?: AbortSignal;
    dryRun?: boolean;
    peoplePath?: string;
    /** The owning runtime's transcript worker tracker (default: one module-wide tracker for CLI and tests). */
    workers?: WorkerTracker;
    /** OODA host provider key, consulted only after explicit `decisionModel` config and the ambient Codex key. */
    hostCredential?: HostDecisionCredential;
};
/** All inference is outside memory's mutation queue and outside transcript DB transactions. */
export declare function auditResponses(options: ResponseAuditOptions): Promise<{
    status: "disabled";
    reason?: undefined;
    cohort?: undefined;
    coverage?: undefined;
} | {
    status: "unavailable";
    reason: string;
    cohort?: undefined;
    coverage?: undefined;
} | {
    status: "already_running";
    reason?: undefined;
    cohort?: undefined;
    coverage?: undefined;
} | {
    status: "ok" | "dry_run";
    cohort: string;
    coverage: ResponseAuditCoverage;
    reason?: undefined;
} | {
    status: "unavailable";
    reason: string;
    cohort: string;
    coverage: ResponseAuditCoverage;
}>;
type ResponseAuditCoverage = {
    sessions: number;
    sessionLimitReached: boolean;
    sessionsOverBudget: number;
    completedResponses: number;
    reconciledSessions: number;
    reconciliationDeferred: number;
    unavailableSessions: {
        stale: number;
        cold: number;
        unreadable: number;
    };
    extractedSessions: number;
    unchangedSessions: number;
    stageAttempts: number;
    stageCacheHits: number;
    eligible: number;
    noFeedback: number;
    pendingFeedback: number;
    oversized: number;
    filteredEvents: number;
    outsideLookback: number;
    attempted: number;
    evaluated: number;
    cachedOrBackoff: number;
    deferredByLimit: number;
    failed: number;
    stale: number;
};
export {};
