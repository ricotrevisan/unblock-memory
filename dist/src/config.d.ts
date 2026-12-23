import { DEFAULTS } from "./defaults.js";
import { type ExtractionConfig } from "./extraction-config.js";
import { type FleetCommonsConfig } from "./fleet-commons.js";
import { type ResponseAuditConfig } from "./response-config.js";
import { type PeoplePrimerConfig } from "./people-primer-config.js";
import { type PeopleLearningConfig } from "./people-learning-config.js";
import { type InsideOutConfig } from "./inside-out-config.js";
import { type SafetyWhispererConfig } from "./safety-config.js";
import { type MyTurnConfig } from "./my-turn.js";
import type { RecallLedgerConfig } from "./recall-ledger.js";
import type { QmdMaintenanceConfig } from "./manager.js";
import { type StewardConfig } from "./steward-config.js";
import { type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { type ExpectationsWhispererConfig } from "./expectations-whisperer.js";
import { type BrightnessConfig } from "./memory-brightness.js";
export type FileCorpusConfig = {
    name: string;
    kind: "files";
    paths: readonly string[];
};
export type SkillCorpusConfig = {
    name: "skills";
    kind: "skills";
    paths: readonly string[];
};
declare const CHAT_TYPES: readonly ["channel", "group", "direct"];
export type ChatType = (typeof CHAT_TYPES)[number] | "internal";
type SessionCorpusConfig = {
    name: "sessions";
    kind: "sessions";
    chatTypes: readonly ChatType[];
    maxExpandedTokens: number;
    syncIntervalMinutes: number;
    includeAutomation?: boolean;
    maxAgeDays?: number;
};
export type CorpusConfig = FileCorpusConfig | SkillCorpusConfig | SessionCorpusConfig;
export declare const DEFAULT_CORPORA: readonly FileCorpusConfig[];
export type DecisionModelPluginConfig = {
    enabled: boolean;
    endpoint: string;
    model: string;
    apiKey?: string;
    apiKeyFile?: string;
    timeoutMs: number;
};
export type ExtractionModelPluginConfig = {
    endpoint?: string;
    model?: string;
    apiKey?: string;
    apiKeyFile?: string;
    timeoutMs?: number;
};
export declare const HOST_PROMPT_HOOK_TIMEOUT_MS = 15000;
export declare const WHISPERER_NAMES: readonly ["memory", "skill", "people", "myTurn", "expectations", "safety"];
export type WhispererName = (typeof WHISPERER_NAMES)[number];
export type WhispererTriggersConfig = {
    cron: readonly WhispererName[];
    subagent: readonly WhispererName[];
    heartbeat: readonly WhispererName[];
};
declare const RETRIEVAL_DEFAULTS: {
    readonly defaultResults: number;
    readonly maxResults: number;
    readonly candidatesPerLane: number;
    readonly maxConcurrentJudgments: number;
};
declare const SKILL_LIMITS: {
    maxCandidates: number;
    maxDirectCatalogSkills: number;
    maxMatchesPerTurn: number;
    maxInjectedChars: number;
    timeoutMs: number;
};
declare const MEMORY_LIMITS: {
    maxJudgeCandidates: number;
    maxConcurrentJudgments: number;
    minJudgePerCorpus: number;
    maxFinalists: number;
    minJudgeBudgetMs: number;
    renderReserveMs: number;
    judgeConversationMaxBytes: number;
    judgeConversationMaxTokens: number;
    maxInjectedChars: number;
    maxTopics: number;
    planningTimeoutMs: number;
    gateTimeoutMs: number;
    extractTimeoutMs: number;
};
export type UnblockMemoryConfig = {
    myTurn: MyTurnConfig;
    extraction: ExtractionConfig;
    /** Off by default: the sanitized fleet-wide Commons feed, projected into QMD as the searchable `"fleet"` corpus. */
    fleetCommons: FleetCommonsConfig;
    corpora: readonly CorpusConfig[];
    eventsTools: typeof DEFAULTS.eventsTools & {
        chatTypes: readonly ChatType[];
    };
    retrieval: typeof RETRIEVAL_DEFAULTS;
    keepEmbeddingModelWarm: boolean;
    /** Opt-in: register `before_agent_finalize` returning `finalize` to bypass OpenClaw's built-in `openclaw.plan-completion-check` nudge. */
    disablePlanCompletionCheck: boolean;
    syntheticInput?: SyntheticInputFilterConfig;
    analysis: {
        executable?: string;
    };
    decisionModel: DecisionModelPluginConfig;
    extractionModel?: ExtractionModelPluginConfig;
    qualityAudit: {
        enabled: boolean;
        corpora: readonly string[];
        minNoise: number;
    };
    evidenceReview: {
        enabled: boolean;
        corpora: readonly string[];
    };
    responseAudit: ResponseAuditConfig;
    insideOut: InsideOutConfig;
    peoplePrimer: PeoplePrimerConfig;
    people: {
        enabled: boolean;
        whisperer: {
            enabled: boolean;
            maxChars: number;
            siblingChatTypes: readonly ChatType[];
        };
        slackDirectory?: {
            maxEntriesPerRun: number;
            autoSyncIntervalMinutes: number;
            autoSyncMaxEntriesPerRun: number;
        };
        todos: {
            maxOpen: number;
            autoResolve: boolean;
            incompleteIdentityExpireMinutes: number;
            softDeleteReviewExpireMinutes: number;
        };
        learning: PeopleLearningConfig;
    };
    skillWhisperer: Partial<typeof SKILL_LIMITS> & {
        enabled: boolean;
        historyMessages: number;
        minScore: number;
        /** Legacy fleet setting; active skills no longer cool down. */
        cooldownTurns: number;
        /** Retrieval recipe label stamped on skill routing exposures (A/B experiments). Resolved default: `"default"`. */
        recipeHash?: string;
    };
    memoryWhisperer: Partial<typeof MEMORY_LIMITS> & {
        enabled: boolean;
        complementaryHints: boolean;
        corpora: readonly string[];
        minUsefulness: number;
        maxHints: number;
        cooldownTurns: number;
        timeoutMs: number;
        planningTurnShare?: number;
        /**
         * `v2`: d1.2 recall gate + grounded topic extraction. `legacy`: the optional query-model API path.
         * Always set by `resolveConfig`; hand-built configs that omit it get the operational default (`v2`).
         */
        mode?: MemoryWhispererMode;
        /** Only used by `mode: "legacy"`; still accepted in `v2` so existing fleet configs keep loading. */
        api: {
            endpoint: string;
            apiKeyFile?: string;
        };
        /** Retrieval recipe label stamped on memory exposures (whisperer + `memory_search`). Resolved default: `"default"`. */
        recipeHash?: string;
        /** Whisper fresh, generation-verified `deep_thought` syntheses matching the turn. Resolved default: `true`. */
        derivedObservations?: boolean;
        /** Verified syntheses whispered per turn. Resolved default: `2`; `0` = unlimited. */
        derivedMaxHints?: number;
        /** Minimum share (0..1) of a stored question's meaningful tokens the turn must cover. Resolved default: `0.45`. */
        derivedMinTokenOverlap?: number;
        /** Minimum shared meaningful tokens for a non-exact question match. Resolved default: `2`. */
        derivedMinSharedTokens?: number;
        /**
         * Brightness A/B recipe: re-orders usefulness-qualified finalists by recall, outcome, or emotion evidence. Resolved default:
         * `recipe: "off"` (no lookup). A non-`off` recipe also stamps `brightness:<recipe>` as `recipeHash` unless one is set.
         */
        brightness?: BrightnessConfig;
        /** Whisper active Memory Crystals (`memory_crystals`) matching the turn. Resolved default: `true`. */
        crystalsEnabled?: boolean;
        /** Crystals whispered per turn. Resolved default: `2`; `0` = unlimited. */
        crystalMaxHints?: number;
        /** Minimum overlap coefficient (0..1) between the turn and a crystal's title + summary. Resolved default: `0.35`. */
        crystalMinTokenOverlap?: number;
        /** Minimum shared meaningful tokens for a crystal match. Resolved default: `2`. */
        crystalMinSharedTokens?: number;
        /** Additive rank boost for long-term (`ltm`) crystals. Resolved default: `0.01`. */
        crystalLtmRankBoost?: number;
    };
    safetyWhisperer: SafetyWhispererConfig;
    /** On by default: open commitments, blockers and todos from the `expectations` table (read-only, zero model cost). */
    expectationsWhisperer: ExpectationsWhispererConfig;
    whispererTriggers: WhispererTriggersConfig;
    /** Optional aggregate character cap across all `<unblock_memory>` whisperer sections (`0` = unlimited). */
    whispererMaxInjectedChars: number;
    recallLedger: RecallLedgerConfig;
    /** QMD index purge maintenance (FTS optimize coalescing, VACUUM policy); never weakens what a purge erases. */
    qmdMaintenance: QmdMaintenanceConfig;
    /** Off unless configured: `deep_thought` curator and People shadow adjudication. */
    steward: StewardConfig;
};
export declare const DEFAULT_PEOPLE_CONFIG: UnblockMemoryConfig["people"];
export type MemoryWhispererMode = "v2" | "legacy";
export declare function resolveConfig(value: unknown, host?: "openclaw" | "ooda", importedCorpora?: readonly string[]): UnblockMemoryConfig;
export {};
