import type { CurationStore, MaintenanceStatus, MaintenanceTask, TemporalBasis } from "./curation.js";
import type { QualityCursor } from "./quality-audit.js";
import { type StewardRunner, type StewardUsage } from "./steward-runner.js";
import type { WorkStore } from "./work-store.js";
export declare const MAINTENANCE_KIND = "steward_maintenance";
export declare const MAINTENANCE_DEFAULTS: {
    readonly intervalMinutes: 360;
    /** Maximum pending maintenance tasks processed per pass (`0` = unlimited). */
    readonly maxTasksPerRun: 0;
    /** Deterministic failures on unchanged model input before deferral (`0` = unlimited). */
    readonly maxTaskAttempts: 3;
    /** Maximum document characters sent to the model per task (`0` = unlimited). */
    readonly maxContextChars: 8000;
    /** Per model call timeout in ms (`0` = unlimited). */
    readonly timeoutMs: 0;
    /** Run incremental `quality_audit` pages before draining `maintenance_tasks` when `qualityAudit.enabled` + decision key exist. */
    readonly autoAuditQuality: true;
    /** Maximum `quality_audit` pages scanned per pass (`0` = until cursor exhausted). */
    readonly auditMaxPagesPerRun: 5;
};
type MaintenanceTaskWithPresence = MaintenanceTask & {
    indexPresence?: "present_in_index" | "not_present_in_index";
};
export type MaintenanceMemoryManager = {
    listMaintenanceTasks(params?: {
        status?: MaintenanceStatus;
        limit?: number;
        offset?: number;
    }): Promise<MaintenanceTaskWithPresence[]>;
    recordMaintenanceTaskFailure?: CurationStore["recordTaskFailure"];
    updateMaintenanceTask(params: {
        id: string;
        status: Exclude<MaintenanceStatus, "pending">;
        note?: string;
        annotation?: {
            scope: "chunk" | "document";
            eventTime: string;
            basis: TemporalBasis;
            evidence: string;
        };
    }): MaintenanceTask | undefined;
    readFile(params: {
        relPath: string;
        from?: number;
        lines?: number;
        signal?: AbortSignal;
    }): Promise<{
        status?: string;
        text: string;
        path: string;
    }>;
    auditQuality?(params: {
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
        status: string;
        done?: boolean;
        next?: QualityCursor;
        flagged?: number;
    }>;
};
type MaintenanceQualityAuditConfig = {
    enabled: boolean;
    corpora: readonly string[];
    minNoise: number;
    apiKey: string;
    endpoint?: string;
    model?: string;
    timeoutMs: number;
};
export type StewardMaintenancePassOptions = {
    agentId: string;
    owner: string;
    workStore: WorkStore;
    manager: MaintenanceMemoryManager;
    runner?: Pick<StewardRunner, "complete">;
    qualityAudit?: MaintenanceQualityAuditConfig;
    intervalMinutes?: number;
    maxTasksPerRun?: number;
    maxTaskAttempts?: number;
    maxContextChars?: number;
    timeoutMs?: number;
    /** Optional model fingerprint included in failure inputRevision so switching models resets failure counts. */
    modelId?: string;
    /** Stop model calls after this many provider failures or timeouts without a success (`0` = unlimited). */
    maxConsecutiveFailures?: number;
    /** Cooperative wall-clock budget for this pass in minutes (`0` = unlimited). */
    maxPassMinutes?: number;
    autoAuditQuality?: boolean;
    auditMaxPagesPerRun?: number;
    leaseMs?: number;
    heartbeatMs?: number;
    ignoreDueAt?: boolean;
    now?: () => number;
    signal?: AbortSignal;
};
export type StewardMaintenancePassResult = {
    status: "ok" | "not_due" | "already_running" | "failed" | "aborted" | "unavailable";
    auditedPages: number;
    tasksExamined: number;
    resolved: number;
    irrelevant: number;
    deferred: number;
    annotationsWritten: number;
    modelCalls: number;
    errors: string[];
    nextDueAt?: number;
    usage?: StewardUsage;
    reason?: string;
};
export declare function runStewardMaintenancePass(options: StewardMaintenancePassOptions): Promise<StewardMaintenancePassResult>;
export {};
