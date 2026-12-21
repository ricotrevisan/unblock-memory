import type { OpenClawConfig, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { MemoryAnalysisSummary, MemoryClusterDetail, MemoryClusterList, MemoryClusterSort } from "./analysis.js";
import type { UnblockMemoryConfig } from "./config.js";
import { type HostDecisionCredential } from "./decision-client.js";
import { type DeepThoughtDeps } from "./deep-thought.js";
import { type FleetCommonsSyncResult } from "./fleet-commons.js";
import type { SkillCatalogEntry } from "./manager.js";
import { type OutcomeLedgerPassResult } from "./outcome-ledger.js";
import { type SlackDirectoryReader } from "./people-directory.js";
import { type SkillSource } from "./skill-proposals-store.js";
import { type CaptainsLogPassResult } from "./steward-captains-log.js";
import type { StewardConfig } from "./steward-config.js";
import { type CrystalsPassResult } from "./steward-crystals.js";
import { type OnExpectationsResolved, type ExpectationsPassResult } from "./steward-expectations.js";
import { type PeopleInventoryContext, type PeopleShadowPassResult } from "./steward-people-shadow.js";
import { type OvernightThinkingPassOptions, type OvernightThinkingPassResult } from "./steward-overnight.js";
import type { StewardRunner } from "./steward-runner.js";
import { type MaintenanceMemoryManager, type StewardMaintenancePassResult } from "./steward-maintenance.js";
import { type StewardSkillsPassResult } from "./steward-skills.js";
import { WorkStore } from "./work-store.js";
import type { TranscriptSourceDescriptor } from "./transcript-source.js";
/** Process-wide (all agents, all plugin instances) background Steward slot; returns a one-shot release or undefined at capacity. */
export declare function tryAcquireBackgroundSlot(maxActive: number): (() => void) | undefined;
export declare function activeBackgroundStewards(): number;
/** Structural subset of `QmdMemoryManager` the Crystals and Overnight passes use. */
type StewardMemoryManager = {
    listClusters(limit?: number, offset?: number): Promise<MemoryClusterList>;
    fetchCluster(params: {
        clusterId: string;
        topK?: number;
        offset?: number;
        sort?: MemoryClusterSort;
    }): Promise<MemoryClusterDetail>;
    withClusterReader?<T>(fn: () => Promise<T>): Promise<T>;
    recluster(options?: undefined, signal?: AbortSignal): Promise<MemoryAnalysisSummary>;
    getCollectionGenerations(corpora?: readonly string[]): Promise<Record<string, number>>;
    currentCollectionGenerations?(corpora: readonly string[]): Record<string, number> | undefined;
    corpusForCollection(collection: string): string | undefined;
    /** `memory-steward fleet-commons --sync`: pull the Fleet Commons feed into this agent's cache and projected collection. */
    syncFleetCommons?(signal?: AbortSignal): Promise<FleetCommonsSyncResult>;
    listMaintenanceTasks?: MaintenanceMemoryManager["listMaintenanceTasks"];
    recordMaintenanceTaskFailure?: MaintenanceMemoryManager["recordMaintenanceTaskFailure"];
    updateMaintenanceTask?: MaintenanceMemoryManager["updateMaintenanceTask"];
    readFile?: MaintenanceMemoryManager["readFile"];
    auditQuality?: MaintenanceMemoryManager["auditQuality"];
};
/** Memory access for the Crystals and Overnight passes; supplied by the plugin once its QMD runtime exists. */
export type StewardMemoryAccess = {
    getMemorySearchManager(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }): Promise<{
        manager: StewardMemoryManager | null;
        error?: string;
    }>;
    /** Only when `analysis.executable` is configured: lets the Crystals pass recluster stale or missing analysis. */
    analysisExecutable?: boolean;
    /** Headless `deep_thought` dependencies for one agent; undefined (deep_thought disabled) skips Voltaire/pre-answering. */
    deepThought?(agentId: string, cfg: OpenClawConfig): DeepThoughtDeps | undefined;
    /** Close one agent's manager after a CLI `--run`, so its file watchers never keep the CLI process alive. */
    release?(agentId: string): Promise<void>;
    /**
     * The live skill catalog with canonical absolute `SKILL.md` paths (the paths `skill_open_events` / `memory_outcomes`
     * record), without starting a memory sync. Absent = the Skills pass skips.
     */
    skillCatalog?(params: {
        cfg: OpenClawConfig;
        agentId: string;
    }): Promise<SkillCatalogEntry[]>;
};
export type StewardRuntimeOptions = {
    config: StewardConfig;
    /** Full plugin config (needed by publish-mode People Learning inventory and Captain's Log). */
    pluginConfig?: UnblockMemoryConfig;
    /**
     * OODA's host provider key lookup, consulted only after explicit `decisionModel` config and the ambient Codex key
     * (Crystals worthiness gate, Skills replay, post-Captain's-Log expectation checks). OpenClaw leaves it unset.
     */
    hostCredential?: HostDecisionCredential;
    /**
     * Lazily built on the first background tick; undefined skips model-backed work (the Outcome Ledger and the
     * deterministic Expectations ingestion still run).
     */
    createRunner(): Pick<StewardRunner, "complete"> | undefined;
    /** Test seam; defaults to a dedicated `WorkStore` connection on the agent's memory database. */
    openWorkStore?(dbPath: string): WorkStore;
    dbPathForAgent?(agentId: string): string;
    transcriptDbForAgent?(cfg: OpenClawConfig, agentId: string): string;
    workspaceDirForAgent?(cfg: OpenClawConfig, agentId: string): string;
    listAgents?(cfg: OpenClawConfig): string[];
    transcriptSource?: TranscriptSourceDescriptor;
    resolveRecallAudience?: OvernightThinkingPassOptions["resolveRecallAudience"];
    timezone?: string;
    peopleInventory?(cfg: OpenClawConfig, agentId: string): PeopleInventoryContext | undefined;
    /** Optional Slack directory reader used to refresh stale/`is_bot IS NULL` identities before People Learning. */
    slackDirectory?(cfg: OpenClawConfig | undefined, agentId: string): SlackDirectoryReader | undefined;
    shutdownGraceMs?: number;
    /** The owning host closes (rather than replacing) its service only after all admitted work settles. */
    drainOnStop?: boolean;
    /** Window for the staggered first tick after `gateway_start` (default `startup.jitterMaxMs`; `0` starts at once). */
    startupJitterMaxMs?: number;
    /** Committed model resolutions (OODA: emitted onto the Signal Bus). */
    onExpectationsResolved?: OnExpectationsResolved;
    /** Memory runtime bridge (lazy: the plugin builds its runtime after registering the Steward). Absent = Crystals skip. */
    memory?(): StewardMemoryAccess | undefined;
};
/** Configured skills sources (root + glob) for one agent: the only places `skill-apply` may write a `SKILL.md`. */
export declare function skillSources(pluginConfig: UnblockMemoryConfig | undefined, workspaceDir: string): SkillSource[] | undefined;
type Paths = Required<Pick<StewardRuntimeOptions, "dbPathForAgent" | "transcriptDbForAgent" | "workspaceDirForAgent" | "listAgents" | "openWorkStore">>;
export declare function createStewardRuntime(api: Pick<OpenClawPluginApi, "config" | "on" | "logger" | "registrationMode">, options: StewardRuntimeOptions & Paths): {
    owner: string;
    tick: () => Promise<void>;
    stop: () => Promise<void>;
    runNow(agentId: string, signal: AbortSignal, kind?: string, dryRun?: boolean): Promise<unknown>;
    lastResults: () => Map<string, PeopleShadowPassResult>;
    lastCaptainsLogResults: () => Map<string, CaptainsLogPassResult>;
    lastOutcomeLedgerResults: () => Map<string, OutcomeLedgerPassResult>;
    lastExpectationsResults: () => Map<string, ExpectationsPassResult>;
    lastCrystalsResults: () => Map<string, CrystalsPassResult>;
    lastOvernightResults: () => Map<string, OvernightThinkingPassResult>;
    lastSkillsResults: () => Map<string, StewardSkillsPassResult>;
    lastMaintenanceResults: () => Map<string, StewardMaintenancePassResult>;
    enabled: boolean;
};
export declare function registerStewardCli(api: OpenClawPluginApi, options: StewardRuntimeOptions & Paths, dbPathForAgent: (agentId: string) => string, openWorkStore: (dbPath: string) => WorkStore, transcriptDbForAgent: (cfg: OpenClawConfig, agentId: string) => string, workspaceDirForAgent: (cfg: OpenClawConfig, agentId: string) => string): void;
export {};
