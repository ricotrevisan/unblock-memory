import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import type { CorpusConfig } from "./config.js";
import type { ExtractionConfig } from "./extraction-config.js";
import type { FleetCommonsConfig, FleetCommonsSyncResult } from "./fleet-commons.js";
import type { MemoryPluginRuntimeContract } from "./contracts.js";
import { QmdMemoryManager, type ManagerSessionConfig, type QmdMaintenanceConfig, type SkillCatalogEntry } from "./manager.js";
import { type SessionSyncResult } from "./session-sync.js";
import type { AgentEnv } from "./host-env.js";
export type SessionSyncStatus = {
    status: "idle";
} | {
    status: "running";
    phase: "queued" | "projecting" | "indexing";
    startedAt: string;
} | ({
    status: "completed";
    startedAt: string;
    completedAt: string;
} & SessionSyncResult) | {
    status: "failed";
    startedAt: string;
    completedAt: string;
    error: string;
};
export type SessionSyncStartResult = {
    status: "started";
    startedAt: string;
} | {
    status: "already_running";
    startedAt: string;
} | {
    status: "unavailable";
    error: string;
};
type SessionSyncOutcome = "completed" | "failed" | "interrupted";
type SessionSyncAdmission = Exclude<SessionSyncStartResult, {
    status: "started";
}> | {
    status: "started";
    startedAt: string;
    completion: Promise<SessionSyncOutcome>;
};
type FleetCommonsScheduleHooks = {
    onError: (error: unknown) => void;
    /** Receives one warning per sync that rejected feed entries (sanitized ids and fixed reasons only). */
    onRejected?: (message: string) => void;
    /** Gateway lifetime signal: aborting it stops the schedule and in-flight requests. */
    signal?: AbortSignal;
};
export type MemoryRuntimeHost = {
    stateRoot(): string;
    agentIds(cfg: OpenClawConfig): readonly string[];
    agentName(cfg: OpenClawConfig, agentId: string): string;
    workspace(cfg: OpenClawConfig, agentId: string): string;
    transcript(cfg: OpenClawConfig, agentId: string): AgentEnv["transcriptSource"];
};
export declare class QmdMemoryRuntime implements MemoryPluginRuntimeContract {
    #private;
    private readonly host;
    /** This runtime's Response Audit transcript threads (handed to its scheduler); shutdown drains them with the rest. */
    readonly responseTranscriptWorkers: {
        admit(): void;
        fence(reason: string): void;
        unfence(): void;
        track(exited: Promise<void>, cancel?: (reason: Error) => void): void;
        readonly size: number;
        drain(): Promise<void>;
    };
    /**
     * Periodic Fleet Commons sync (only when `fleetCommons.enabled`): every `syncIntervalMinutes`, each already-open agent
     * manager pulls the feed into its own cache and projected collection; unused agents are never cold-started. A run still
     * in flight skips the next tick. `close()` or the gateway `signal` stops the timer and aborts in-flight requests.
     */
    startFleetCommonsSchedule(onError: (error: unknown) => void, options?: Omit<FleetCommonsScheduleHooks, "onError">): void;
    stopFleetCommonsSchedule(): void;
    /** One Fleet Commons sync for one agent; `disabled` without touching the index when `fleetCommons.enabled` is false. */
    syncFleetCommons(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, signal?: AbortSignal): Promise<FleetCommonsSyncResult>;
    startSessionSyncSchedule(cfg: OpenClawConfig, onError: (error: unknown) => void): void;
    stopSessionSyncSchedule(): void;
    constructor(host: MemoryRuntimeHost, corpora: readonly CorpusConfig[], options?: {
        analysisExecutable?: string;
        keepEmbeddingModelWarm?: boolean;
        stateRoot?: string;
        agentEnv?: AgentEnv;
        embeddings?: boolean;
        legacyImport?: import("./qmd-legacy-import.js").LegacyImport;
        sessionCurrent?: ManagerSessionConfig["isCurrent"];
        sessionScope?: ManagerSessionConfig["scope"];
        legacyRecall?: (context: import("./contracts.js").MemoryRequestContext | undefined) => boolean;
        extraction?: ExtractionConfig;
        fleetCommons?: FleetCommonsConfig;
        syntheticInput?: ManagerSessionConfig["syntheticInput"];
        recallLedgerEnabled?: boolean;
        /** `retrieval.candidatesPerLane`: passages per lane before fusion (`0` = backend maximum). */
        candidatesPerLane?: number;
        /** `qmdMaintenance`: QMD purge maintenance policy for every agent's index. */
        qmdMaintenance?: QmdMaintenanceConfig;
        onError?: (error: unknown) => void;
    });
    memoryDatabasePath(agentId: string): string;
    get fleetCommonsAllowExpired(): boolean;
    searchableCorpora(): string[];
    getMemorySearchManager(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }): Promise<{
        manager: null;
        error: string | undefined;
    } | {
        manager: QmdMemoryManager;
        error?: undefined;
    }>;
    syncExtracted(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, signal: AbortSignal): Promise<void>;
    resolveMemoryBackendConfig(): {
        backend: "builtin";
    };
    startSessionSync(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, force?: boolean): Promise<SessionSyncStartResult>;
    /** Admission with the exact attempt's completion, even if a later attempt has already taken its slot. */
    beginSessionSync(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, force?: boolean): Promise<SessionSyncAdmission>;
    sessionSyncStatus(agentId: string): Promise<SessionSyncStatus>;
    /** Wait for an accepted local run; commit notifications can coalesce behind its real completion. */
    waitForSessionSync(agentId: string): Promise<SessionSyncOutcome> | undefined;
    prepareReload(change: Parameters<NonNullable<MemoryPluginRuntimeContract["prepareReload"]>>[0]): ReturnType<NonNullable<MemoryPluginRuntimeContract["prepareReload"]>>;
    closeMemorySearchManager(params: {
        agentId: string;
    }): Promise<void>;
    closeAllMemorySearchManagers(): Promise<void>;
    close(): Promise<void>;
    searchSkills(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, query: string, minScore: number, limit: number, signal?: AbortSignal): Promise<import("./manager.js").SkillSearchCandidate[]>;
    committedCollectionGenerations(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, corpora: readonly string[]): Promise<Record<string, number> | undefined>;
    listSkills(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }): Promise<SkillCatalogEntry[]>;
    resolveSkillPath(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }, path: string): string | undefined;
}
export {};
