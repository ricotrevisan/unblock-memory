import type { UnblockMemoryConfig } from "./config.js";
import type { HostDecisionCredential } from "./decision-client.js";
import { emitFleetEvent } from "./fleet-events.js";
import { FallbackSearchTracker } from "./fallback-search.js";
import type { SkillCatalogEntry } from "./manager.js";
import type { MemoryWhispererOptions } from "./memory-whisperer.js";
import type { RecallLedgerSink } from "./memory-tools.js";
import { RecallLedgerWriter } from "./recall-ledger.js";
import { type WhispererTurnObserver } from "./whisperer-prompt.js";
type FleetEventHost = Parameters<typeof emitFleetEvent>[0];
/**
 * Shared recall-ledger, Brightness recipe, and fallback-search turn telemetry wiring for both OpenClaw and OODA hosts.
 * Keeps `onDrop` queue-full reporting and `brightness.recipe !== "off"` filtering identical across hosts.
 */
export declare function createRecallTelemetry(options: {
    config: UnblockMemoryConfig;
    host: FleetEventHost;
    dbPathForAgent: (agentId: string) => string;
    /** Fixed agent ID for single-agent hosts (OODA); falls back to `context.agentId ?? ""`. */
    agentId?: string;
    /** Optional host lifetime signal: suppresses write-failure fleet events after shutdown begins. */
    signal?: AbortSignal;
    /** OpenClaw events may carry a `display` flag for synthetic-input classification; OODA wake events do not. */
    includeEventDisplay?: boolean;
}): {
    trackCrystals: boolean;
    writer: RecallLedgerWriter | undefined;
    recallLedger: RecallLedgerSink | undefined;
    brightness: import("./memory-brightness.js").BrightnessConfig | undefined;
    searchLedger: RecallLedgerSink | undefined;
    fallbackSearch: FallbackSearchTracker | undefined;
    observeTurn: WhispererTurnObserver | undefined;
};
/** Build shared `registerMemoryWhisperer` options for OpenClaw and OODA hosts, preserving host-specific audience hooks. */
export declare function buildMemoryWhispererOptions(options: {
    config: UnblockMemoryConfig;
    dbPathForAgent: (agentId: string) => string;
    getCollectionGenerations: NonNullable<MemoryWhispererOptions["derivedObservations"]>["getCollectionGenerations"];
    telemetry: Pick<ReturnType<typeof createRecallTelemetry>, "trackCrystals" | "writer" | "brightness">;
    derivedAudienceKey?: NonNullable<MemoryWhispererOptions["derivedObservations"]>["audienceKey"];
    crystalAudience?: Pick<NonNullable<MemoryWhispererOptions["crystals"]>, "allAudiences" | "audienceKey">;
    hostCredential?: HostDecisionCredential;
}): MemoryWhispererOptions;
type SkillCatalogRuntime<P> = {
    listSkills(params: P): Promise<SkillCatalogEntry[]>;
    resolveSkillPath(params: P, path: string): string | undefined;
};
/** Canonical skill paths only (what `skill_open_events` records), first entry per canonical file. */
export declare function canonicalSkillCatalog<P>(runtime: SkillCatalogRuntime<P>, params: P): Promise<SkillCatalogEntry[]>;
/** Expand the repo-wide `0 = unlimited` convention for session expansion tokens before handing corpora to the runtime. */
export declare function normalizeRuntimeCorpora(corpora: UnblockMemoryConfig["corpora"]): UnblockMemoryConfig["corpora"];
/** Expand `0 = inherit host deadline` and `0 = unlimited hints` consistently across OpenClaw and OODA hosts. */
export declare function normalizeWhispererBudgets(config: UnblockMemoryConfig, whispererDeadlineMs: number): {
    memory: {
        maxHints: number;
        timeoutMs: number;
        minJudgeBudgetMs: number | undefined;
        maxJudgeCandidates?: number | undefined;
        maxConcurrentJudgments?: number | undefined;
        minJudgePerCorpus?: number | undefined;
        maxFinalists?: number | undefined;
        renderReserveMs?: number | undefined;
        judgeConversationMaxBytes?: number | undefined;
        judgeConversationMaxTokens?: number | undefined;
        maxInjectedChars?: number | undefined;
        maxTopics?: number | undefined;
        planningTimeoutMs?: number | undefined;
        gateTimeoutMs?: number | undefined;
        extractTimeoutMs?: number | undefined;
        enabled: boolean;
        complementaryHints: boolean;
        corpora: readonly string[];
        minUsefulness: number;
        cooldownTurns: number;
        planningTurnShare?: number;
        mode?: import("./config.js").MemoryWhispererMode;
        api: {
            endpoint: string;
            apiKeyFile?: string;
        };
        recipeHash?: string;
        derivedObservations?: boolean;
        derivedMaxHints?: number;
        derivedMinTokenOverlap?: number;
        derivedMinSharedTokens?: number;
        brightness?: import("./memory-brightness.js").BrightnessConfig;
        crystalsEnabled?: boolean;
        crystalMaxHints?: number;
        crystalMinTokenOverlap?: number;
        crystalMinSharedTokens?: number;
        crystalLtmRankBoost?: number;
    };
    safetyConfig: UnblockMemoryConfig;
};
export {};
