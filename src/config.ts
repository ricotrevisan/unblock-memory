import { DEFAULTS } from "./defaults.js";
import { isAbsolute } from "node:path";
import { isRecord } from "./guards.js";
import { MAX_TIMEOUT_MS } from "./long-timer.js";
import {
  DEFAULT_DECISIONS_ENDPOINT,
  DEFAULT_DECISIONS_MODEL,
  deriveExtractionsEndpoint,
  resolveDecisionConfig,
  validateDecisionEndpoint,
} from "@unblocklabs/decisions";
import { resolveExtraction, type ExtractionConfig } from "./extraction-config.js";
import { resolveFleetCommonsConfig, type FleetCommonsConfig } from "./fleet-commons.js";
import { resolveResponseAudit, type ResponseAuditConfig } from "./response-config.js";
import { resolvePeoplePrimer, type PeoplePrimerConfig } from "./people-primer-config.js";
import { DEFAULT_LEARNING, resolvePeopleLearning, type PeopleLearningConfig } from "./people-learning-config.js";
import { resolveInsideOut, type InsideOutConfig } from "./inside-out-config.js";
import { resolveSafetyWhisperer, type SafetyWhispererConfig } from "./safety-config.js";
import { resolveMyTurn, type MyTurnConfig } from "./my-turn.js";
import type { RecallLedgerConfig } from "./recall-ledger.js";
import type { QmdMaintenanceConfig } from "./manager.js";
import { resolveStewardConfig, type StewardConfig } from "./steward-config.js";
import { SYNTHETIC_INPUT_FAMILIES, type SyntheticInputFilterConfig } from "./synthetic-input.js";
import { EXPECTATIONS_WHISPERER_DEFAULTS, type ExpectationsWhispererConfig } from "./expectations-whisperer.js";
import { DEFAULT_DERIVED_MATCH_MIN_SHARED_TOKENS, DEFAULT_DERIVED_MATCH_MIN_TOKEN_OVERLAP } from "./deep-thought-store.js";
import {
  BRIGHTNESS_RECIPES, brightnessRecipeHash, DEFAULT_BRIGHTNESS_CONFIG, type BrightnessConfig, type BrightnessRecipe,
} from "./memory-brightness.js";
import {
  DEFAULT_CRYSTAL_LTM_RANK_BOOST, DEFAULT_CRYSTAL_MATCH_MIN_SHARED_TOKENS, DEFAULT_CRYSTAL_MATCH_MIN_TOKEN_OVERLAP,
} from "./memory-crystals.js";

const DEFAULT_PATHS = ["MEMORY.md", "USER.md", "memory/*.md", "memory/!(dreaming)/**/*.md"] as const;
const DEFAULT_SESSION_MAX_EXPANDED_TOKENS = 500;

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

const CHAT_TYPES = ["channel", "group", "direct"] as const;
export type ChatType = (typeof CHAT_TYPES)[number] | "internal";
const OODA_CHAT_TYPES = [...CHAT_TYPES, "internal"] as const;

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

export const DEFAULT_CORPORA: readonly FileCorpusConfig[] = [
  {
    name: "memory",
    kind: "files",
    paths: DEFAULT_PATHS,
  },
];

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

export const HOST_PROMPT_HOOK_TIMEOUT_MS = 15_000;
export const WHISPERER_NAMES = ["memory", "skill", "people", "myTurn", "expectations", "safety"] as const;
export type WhispererName = (typeof WHISPERER_NAMES)[number];
export type WhispererTriggersConfig = {
  cron: readonly WhispererName[];
  subagent: readonly WhispererName[];
  heartbeat: readonly WhispererName[];
};

const RETRIEVAL_DEFAULTS = DEFAULTS.retrieval;
const skill = DEFAULTS.skillWhisperer;
const SKILL_LIMITS = { maxCandidates: skill.maxCandidates, maxDirectCatalogSkills: skill.maxDirectCatalogSkills,
  maxMatchesPerTurn: skill.maxMatchesPerTurn, maxInjectedChars: skill.maxInjectedChars, timeoutMs: skill.timeoutMs };
const memory = DEFAULTS.memoryWhisperer;
const MEMORY_LIMITS = { maxJudgeCandidates: memory.maxJudgeCandidates, maxConcurrentJudgments: memory.maxConcurrentJudgments,
  minJudgePerCorpus: memory.minJudgePerCorpus, maxFinalists: memory.maxFinalists,
  minJudgeBudgetMs: memory.minJudgeBudgetMs, renderReserveMs: memory.renderReserveMs,
  judgeConversationMaxBytes: memory.judgeConversationMaxBytes, judgeConversationMaxTokens: memory.judgeConversationMaxTokens,
  maxInjectedChars: memory.maxInjectedChars, maxTopics: memory.maxTopics, planningTimeoutMs: memory.planningTimeoutMs,
  gateTimeoutMs: memory.gateTimeoutMs, extractTimeoutMs: memory.extractTimeoutMs };

export type UnblockMemoryConfig = {
  myTurn: MyTurnConfig;
  extraction: ExtractionConfig;
  /** Off by default: the sanitized fleet-wide Commons feed, projected into QMD as the searchable `"fleet"` corpus. */
  fleetCommons: FleetCommonsConfig;
  corpora: readonly CorpusConfig[];
  eventsTools: typeof DEFAULTS.eventsTools & { chatTypes: readonly ChatType[] };
  retrieval: typeof RETRIEVAL_DEFAULTS;
  keepEmbeddingModelWarm: boolean;
  /** Opt-in: register `before_agent_finalize` returning `finalize` to bypass OpenClaw's built-in `openclaw.plan-completion-check` nudge. */
  disablePlanCompletionCheck: boolean;
  syntheticInput?: SyntheticInputFilterConfig;
  analysis: { executable?: string };
  decisionModel: DecisionModelPluginConfig;
  extractionModel?: ExtractionModelPluginConfig;
  qualityAudit: { enabled: boolean; corpora: readonly string[]; minNoise: number };
  evidenceReview: { enabled: boolean; corpora: readonly string[] };
  responseAudit: ResponseAuditConfig;
  insideOut: InsideOutConfig;
  peoplePrimer: PeoplePrimerConfig;
  people: {
    enabled: boolean;
    whisperer: { enabled: boolean; maxChars: number; siblingChatTypes: readonly ChatType[] };
    slackDirectory?: { maxEntriesPerRun: number; autoSyncIntervalMinutes: number; autoSyncMaxEntriesPerRun: number };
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
    api: { endpoint: string; apiKeyFile?: string };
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

export const DEFAULT_PEOPLE_CONFIG: UnblockMemoryConfig["people"] = {
  enabled: false,
  whisperer: { enabled: false, maxChars: DEFAULTS.people.defaultWhispererMaxChars, siblingChatTypes: ["direct"] },
  slackDirectory: {
    maxEntriesPerRun: DEFAULTS.people.slackMaxEntriesPerRun,
    autoSyncIntervalMinutes: DEFAULTS.people.slackAutoSyncIntervalMinutes,
    autoSyncMaxEntriesPerRun: DEFAULTS.people.slackAutoSyncMaxEntriesPerRun,
  },
  todos: {
    maxOpen: DEFAULTS.people.defaultTodosMaxOpen,
    autoResolve: DEFAULTS.people.todosAutoResolve,
    incompleteIdentityExpireMinutes: DEFAULTS.people.todosIncompleteIdentityExpireMinutes,
    softDeleteReviewExpireMinutes: DEFAULTS.people.todosSoftDeleteReviewExpireMinutes,
  },
  learning: DEFAULT_LEARNING,
};

const DEFAULT_DECISION_MODEL_CONFIG: DecisionModelPluginConfig = {
  enabled: true,
  endpoint: DEFAULTS.decisionModel.endpoint,
  model: DEFAULTS.decisionModel.model,
  timeoutMs: DEFAULTS.decisionModel.timeoutMs,
};

const DEFAULT_QUALITY_AUDIT: UnblockMemoryConfig["qualityAudit"] = {
  enabled: false, corpora: [], minNoise: DEFAULTS.quality.defaultMinNoise,
};

/** The enabled flag plus explicit non-skill corpus approval shared by Quality Audit and Evidence Review. */
function resolveCorpusApproval(config: Record<string, unknown>, label: string, corpora: readonly CorpusConfig[]) {
  const enabled = boolean(config.enabled, false, `${label}.enabled`);
  const selected = config.corpora ?? [];
  if (!Array.isArray(selected) || !selected.every((name): name is string =>
    typeof name === "string" && corpora.some(corpus => corpus.name === name && corpus.kind !== "skills"))) {
    throw new Error(`${label}.corpora must list configured non-skill corpora`);
  }
  if (enabled && !selected.length) throw new Error(`enabled ${label} requires explicit corpora`);
  return { enabled, corpora: [...new Set(selected)] };
}

function resolveQualityAudit(value: unknown, corpora: readonly CorpusConfig[], defaultApproval?: { enabled: boolean; corpora: string[] }): UnblockMemoryConfig["qualityAudit"] {
  if (value === undefined && !defaultApproval) return { ...DEFAULT_QUALITY_AUDIT };
  const config: Record<string, unknown> = { ...defaultApproval, ...checkedConfig(value === undefined ? {} : value, ["enabled", "corpora", "minNoise"], "qualityAudit", "") };
  const approval = resolveCorpusApproval(config, "qualityAudit", corpora);
  const minNoise = probability(config.minNoise ?? DEFAULT_QUALITY_AUDIT.minNoise, "qualityAudit.minNoise");
  return { ...approval, minNoise };
}

function resolveEvidenceReview(value: unknown, corpora: readonly CorpusConfig[], defaultApproval?: { enabled: boolean; corpora: string[] }): UnblockMemoryConfig["evidenceReview"] {
  if (value === undefined && !defaultApproval) return { enabled: false, corpora: [] };
  const config = { ...defaultApproval, ...checkedConfig(value === undefined ? {} : value, ["enabled", "corpora"], "evidenceReview", "") };
  try { return resolveCorpusApproval(config, "evidenceReview", corpora); }
  catch { throw new Error("evidenceReview requires a boolean enabled and explicit configured non-skill corpora when enabled"); }
}

function resolveDecisionModel(value: unknown): DecisionModelPluginConfig {
  const label = "decisionModel";
  if (value === undefined) return { ...DEFAULT_DECISION_MODEL_CONFIG };
  const config = checkedConfig(value, ["enabled", "endpoint", "model", "apiKey", "apiKeyFile", "timeoutMs"], label);
  const enabled = boolean(config.enabled, true, `unblock-memory ${label}.enabled`);
  const timeoutMs = integer(config.timeoutMs, DEFAULT_DECISION_MODEL_CONFIG.timeoutMs, `${label}.timeoutMs`, 1, 60_000);
  let resolved;
  try {
    resolved = resolveDecisionConfig({
      endpoint: config.endpoint === undefined ? DEFAULTS.decisionModel.endpoint : config.endpoint as string,
      model: config.model === undefined ? DEFAULTS.decisionModel.model : config.model as string,
      apiKey: config.apiKey as string | undefined,
      apiKeyFile: config.apiKeyFile as string | undefined,
      timeoutMs,
    });
  } catch (error) {
    throw new Error(`unblock-memory ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    enabled,
    endpoint: resolved.endpoint,
    model: resolved.model,
    ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
    ...(resolved.apiKeyFile ? { apiKeyFile: resolved.apiKeyFile } : {}),
    timeoutMs: resolved.timeoutMs,
  };
}

const DEFAULT_EXTRACTIONS_ENDPOINT = deriveExtractionsEndpoint(DEFAULT_DECISIONS_ENDPOINT)!;

function resolveExtractionModel(
  value: unknown,
  decisionModel: DecisionModelPluginConfig,
): ExtractionModelPluginConfig | undefined {
  const label = "extractionModel";
  if (value === undefined) return undefined;
  const config = checkedConfig(value, ["endpoint", "model", "apiKey", "apiKeyFile", "timeoutMs"], label);
  const out: ExtractionModelPluginConfig = {};

  if (config.endpoint !== undefined) {
    let validated: string;
    try {
      validated = validateDecisionEndpoint(config.endpoint, "endpoint");
    } catch (error) {
      throw new Error(`unblock-memory ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const trimmedPath = new URL(validated).pathname.replace(/\/+$/u, "");
    if (trimmedPath.endsWith("/systemone")) {
      throw new Error(`unblock-memory ${label}: endpoint cannot use legacy /systemone path`);
    }
    out.endpoint = trimmedPath.endsWith("/decisions") ? deriveExtractionsEndpoint(validated)! : validated;
  }

  if (config.model !== undefined) {
    if (typeof config.model !== "string" || !config.model.trim()) {
      throw new Error(`unblock-memory ${label}: model must be a non-empty string`);
    }
    out.model = config.model.trim();
  }

  for (const field of ["apiKey", "apiKeyFile"] as const) {
    const raw = config[field];
    if (raw !== undefined && (typeof raw !== "string" || !raw.trim())) {
      throw new Error(`unblock-memory ${label}: ${field} must be a non-empty string`);
    }
  }
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : undefined;
  const apiKeyFile = typeof config.apiKeyFile === "string" ? config.apiKeyFile.trim() : undefined;
  if (apiKey && /\s/u.test(apiKey)) {
    throw new Error(`unblock-memory ${label}: apiKey must not contain whitespace`);
  }
  if (apiKey && apiKeyFile) {
    throw new Error(`unblock-memory ${label}: accepts apiKey or apiKeyFile, not both`);
  }
  if (apiKeyFile && !isAbsolute(apiKeyFile)) {
    throw new Error(`unblock-memory ${label}: apiKeyFile must be an absolute path`);
  }
  if (apiKey) out.apiKey = apiKey;
  if (apiKeyFile) out.apiKeyFile = apiKeyFile;

  if (config.timeoutMs !== undefined) {
    out.timeoutMs = integer(config.timeoutMs, decisionModel.timeoutMs, `${label}.timeoutMs`, 1, 60_000);
  }

  const effectiveEndpoint = out.endpoint ?? deriveExtractionsEndpoint(decisionModel.endpoint);
  const effectiveModel = out.model ?? decisionModel.model;
  if (effectiveEndpoint === DEFAULT_EXTRACTIONS_ENDPOINT && effectiveModel.startsWith(`${DEFAULT_DECISIONS_MODEL}-`)) {
    throw new Error(
      `unblock-memory ${label}: model must use the alias "${DEFAULT_DECISIONS_MODEL}" for ${DEFAULT_EXTRACTIONS_ENDPOINT}`,
    );
  }

  return Object.keys(out).length ? out : undefined;
}

const DEFAULT_RECIPE_HASH = "default";

function recipeHash(value: unknown, label: string): string {
  if (value === undefined) return DEFAULT_RECIPE_HASH;
  if (typeof value !== "string" || !value.trim()) throw new Error(`unblock-memory ${label}.recipeHash must be a non-empty string`);
  return value.trim();
}

const DEFAULT_SKILL_WHISPERER: UnblockMemoryConfig["skillWhisperer"] = {
  ...SKILL_LIMITS,
  enabled: true,
  historyMessages: DEFAULTS.skillWhisperer.defaultHistoryMessages,
  minScore: DEFAULTS.skillWhisperer.defaultMinScore,
  cooldownTurns: DEFAULTS.skillWhisperer.defaultCooldownTurns,
  recipeHash: DEFAULT_RECIPE_HASH,
};

export type MemoryWhispererMode = "v2" | "legacy";
const MEMORY_WHISPERER_MODES: readonly MemoryWhispererMode[] = ["v2", "legacy"];

const DEFAULT_MEMORY_WHISPERER: UnblockMemoryConfig["memoryWhisperer"] = {
  ...MEMORY_LIMITS,
  planningTurnShare: DEFAULTS.memoryWhisperer.planningTurnShare,
  enabled: false, complementaryHints: false, corpora: [], minUsefulness: DEFAULTS.memoryWhisperer.defaultMinUsefulness,
  maxHints: DEFAULTS.memoryWhisperer.defaultMaxHints, cooldownTurns: DEFAULTS.memoryWhisperer.defaultCooldownTurns,
  timeoutMs: DEFAULTS.memoryWhisperer.defaultTimeoutMs, mode: DEFAULTS.memoryWhisperer.mode as MemoryWhispererMode,
  api: { endpoint: DEFAULTS.memoryWhisperer.defaultApiEndpoint },
  recipeHash: DEFAULT_RECIPE_HASH, derivedObservations: true,
  derivedMaxHints: 2, derivedMinTokenOverlap: DEFAULT_DERIVED_MATCH_MIN_TOKEN_OVERLAP,
  derivedMinSharedTokens: DEFAULT_DERIVED_MATCH_MIN_SHARED_TOKENS,
  brightness: { ...DEFAULT_BRIGHTNESS_CONFIG },
  crystalsEnabled: true, crystalMaxHints: 2, crystalMinTokenOverlap: DEFAULT_CRYSTAL_MATCH_MIN_TOKEN_OVERLAP,
  crystalMinSharedTokens: DEFAULT_CRYSTAL_MATCH_MIN_SHARED_TOKENS, crystalLtmRankBoost: DEFAULT_CRYSTAL_LTM_RANK_BOOST,
};

function resolveBrightness(value: unknown): BrightnessConfig {
  if (value === undefined) return { ...DEFAULT_BRIGHTNESS_CONFIG };
  const config = checkedConfig(value, Object.keys(DEFAULT_BRIGHTNESS_CONFIG), "memoryWhisperer.brightness");
  const recipe = config.recipe ?? DEFAULT_BRIGHTNESS_CONFIG.recipe;
  if (typeof recipe !== "string" || !BRIGHTNESS_RECIPES.includes(recipe as BrightnessRecipe)) {
    throw new Error(`unblock-memory memoryWhisperer.brightness.recipe must be one of ${BRIGHTNESS_RECIPES.join(", ")}`);
  }
  const number = (key: "weight" | "decayRate" | "maxBoost" | "emotionDecayStretch" | "emotionMaxBonus", positive = false) => {
    // Only `undefined` takes the default; an explicit `null` is invalid, as in openclaw.plugin.json.
    const resolved = config[key] === undefined ? DEFAULT_BRIGHTNESS_CONFIG[key] : config[key];
    if (typeof resolved !== "number" || !Number.isFinite(resolved) || (positive ? resolved <= 0 : resolved < 0)) {
      throw new Error(`unblock-memory memoryWhisperer.brightness.${key} must be a ${positive ? "positive" : "non-negative"} number`);
    }
    return resolved;
  };
  const lookbackDays = config.lookbackDays ?? DEFAULT_BRIGHTNESS_CONFIG.lookbackDays;
  if (typeof lookbackDays !== "number" || !Number.isSafeInteger(lookbackDays) || lookbackDays < 0) {
    throw new Error("unblock-memory memoryWhisperer.brightness.lookbackDays must be a non-negative integer (0 = unlimited)");
  }
  return {
    recipe: recipe as BrightnessRecipe, weight: number("weight"), decayRate: number("decayRate", true), lookbackDays,
    maxBoost: number("maxBoost"), emotionDecayStretch: number("emotionDecayStretch"), emotionMaxBonus: number("emotionMaxBonus"),
  };
}

function resolveQueryApi(value: unknown): UnblockMemoryConfig["memoryWhisperer"]["api"] {
  if (value === undefined) value = {};
  const config = checkedConfig(value, ["endpoint", "apiKeyFile"], "memoryWhisperer.api", "");
  const endpoint = config.endpoint ?? DEFAULT_MEMORY_WHISPERER.api.endpoint;
  let url: URL | undefined;
  if (endpoint !== "") {
    try { url = new URL(typeof endpoint === "string" ? endpoint : ""); }
    catch { throw new Error("memoryWhisperer.api.endpoint must be an HTTP(S) URL or empty"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("memoryWhisperer.api.endpoint must be an HTTP(S) URL without credentials, query or fragment");
    }
  }
  const apiKeyFile = config.apiKeyFile;
  if (apiKeyFile !== undefined && (typeof apiKeyFile !== "string" || !isAbsolute(apiKeyFile))) {
    throw new Error("memoryWhisperer.api.apiKeyFile must be an absolute path");
  }
  return { endpoint: url?.href.replace(/\/$/u, "") ?? "", ...(apiKeyFile ? { apiKeyFile } : {}) };
}

function resolveMemoryWhisperer(value: unknown, corpora: readonly CorpusConfig[],
  extraction: Pick<ExtractionConfig, "enabled" | "publish">, fleetCommons: Pick<FleetCommonsConfig, "enabled">,
  importedCorpora: readonly string[]): UnblockMemoryConfig["memoryWhisperer"] {
  if (value === undefined) {
    return { ...DEFAULT_MEMORY_WHISPERER, api: resolveQueryApi(undefined), brightness: resolveBrightness(undefined) };
  }
  const config = checkedConfig(value, [...Object.keys(DEFAULT_MEMORY_WHISPERER), "mlx"], "memoryWhisperer");
  // Accept old fleet configs during migration, but never launch a local worker.
  if (config.mlx !== undefined) {
    const value = checkedConfig(config.mlx, ["pythonPath", "modelPath"], "memoryWhisperer.mlx", "");
    if (typeof value.pythonPath !== "string" || !isAbsolute(value.pythonPath) ||
        typeof value.modelPath !== "string" || !isAbsolute(value.modelPath)) {
      throw new Error("memoryWhisperer.mlx requires absolute pythonPath and modelPath");
    }
  }
  const enabled = boolean(config.enabled, false, "unblock-memory memoryWhisperer.enabled");
  const complementaryHints = boolean(config.complementaryHints, false, "memoryWhisperer.complementaryHints");
  const selected = config.corpora ?? [];
  // Published extracted facts are searchable exactly like `runtime.searchableCorpora()` exposes them.
  const extractedPublished = extraction.enabled && extraction.publish;
  if (Array.isArray(selected) && selected.includes("extracted") && !extractedPublished &&
      !corpora.some(corpus => corpus.name === "extracted")) {
    throw new Error('unblock-memory memoryWhisperer.corpora may list "extracted" only when extraction.enabled and extraction.publish are both true');
  }
  // Likewise the projected Fleet Commons feed is searchable as `"fleet"` exactly when `fleetCommons.enabled`.
  if (Array.isArray(selected) && selected.includes("fleet") && !fleetCommons.enabled &&
      !corpora.some(corpus => corpus.name === "fleet")) {
    throw new Error('unblock-memory memoryWhisperer.corpora may list "fleet" only when fleetCommons.enabled is true');
  }
  if (!Array.isArray(selected) || !selected.every((name): name is string => typeof name === "string" &&
    ((name === "extracted" && extractedPublished) || (name === "fleet" && fleetCommons.enabled) || importedCorpora.includes(name) ||
      corpora.some(corpus => corpus.name === name && corpus.kind !== "skills")))) {
    throw new Error("unblock-memory memoryWhisperer.corpora must list configured searchable non-skill corpora");
  }
  if (enabled && !selected.length) throw new Error("unblock-memory enabled memoryWhisperer requires explicit corpora");
  const cooldownTurns = integer(config.cooldownTurns, DEFAULT_MEMORY_WHISPERER.cooldownTurns, "memoryWhisperer.cooldownTurns");
  const minUsefulness = probability(config.minUsefulness ?? DEFAULT_MEMORY_WHISPERER.minUsefulness,
    "unblock-memory memoryWhisperer.minUsefulness");
  const derivedObservations = boolean(config.derivedObservations, true, "unblock-memory memoryWhisperer.derivedObservations");
  const derivedMaxHints = hintCount(config.derivedMaxHints ?? DEFAULT_MEMORY_WHISPERER.derivedMaxHints,
    "derivedMaxHints", 0);
  const derivedMinTokenOverlap = probability(config.derivedMinTokenOverlap ?? DEFAULT_MEMORY_WHISPERER.derivedMinTokenOverlap,
    "unblock-memory memoryWhisperer.derivedMinTokenOverlap");
  const derivedMinSharedTokens = hintCount(config.derivedMinSharedTokens ?? DEFAULT_MEMORY_WHISPERER.derivedMinSharedTokens,
    "derivedMinSharedTokens", 1);
  const brightness = resolveBrightness(config.brightness);
  const crystalsEnabled = boolean(config.crystalsEnabled, DEFAULT_MEMORY_WHISPERER.crystalsEnabled ?? true,
    "unblock-memory memoryWhisperer.crystalsEnabled");
  const crystalMaxHints = hintCount(config.crystalMaxHints ?? DEFAULT_MEMORY_WHISPERER.crystalMaxHints,
    "crystalMaxHints", 0);
  const crystalMinTokenOverlap = probability(config.crystalMinTokenOverlap ?? DEFAULT_MEMORY_WHISPERER.crystalMinTokenOverlap,
    "unblock-memory memoryWhisperer.crystalMinTokenOverlap");
  const crystalMinSharedTokens = hintCount(config.crystalMinSharedTokens ?? DEFAULT_MEMORY_WHISPERER.crystalMinSharedTokens,
    "crystalMinSharedTokens", 1);
  const crystalLtmRankBoost = config.crystalLtmRankBoost ?? DEFAULT_MEMORY_WHISPERER.crystalLtmRankBoost;
  if (typeof crystalLtmRankBoost !== "number" || !Number.isFinite(crystalLtmRankBoost) || crystalLtmRankBoost < 0) {
    throw new Error("unblock-memory memoryWhisperer.crystalLtmRankBoost must be a non-negative number");
  }
  const mode = config.mode ?? DEFAULT_MEMORY_WHISPERER.mode;
  if (typeof mode !== "string" || !MEMORY_WHISPERER_MODES.includes(mode as MemoryWhispererMode)) {
    throw new Error('unblock-memory memoryWhisperer.mode must be "v2" or "legacy"');
  }
  return {
    enabled, complementaryHints, corpora: [...new Set(selected)], cooldownTurns, minUsefulness,
    mode: mode as MemoryWhispererMode,
    maxHints: integer(config.maxHints, DEFAULT_MEMORY_WHISPERER.maxHints, "memoryWhisperer.maxHints"),
    timeoutMs: integer(config.timeoutMs, DEFAULT_MEMORY_WHISPERER.timeoutMs, "memoryWhisperer.timeoutMs", 0, MAX_TIMEOUT_MS),
    planningTurnShare: probability(config.planningTurnShare === undefined
      ? DEFAULTS.memoryWhisperer.planningTurnShare : config.planningTurnShare, "memoryWhisperer.planningTurnShare"),
    ...resolveLimits(config, MEMORY_LIMITS, "memoryWhisperer"),
    api: resolveQueryApi(config.api),
    // A/B lab: an active brightness recipe labels its own exposures unless the operator chose a label.
    recipeHash: config.recipeHash === undefined && brightness.recipe !== "off"
      ? brightnessRecipeHash(brightness.recipe) : recipeHash(config.recipeHash, "memoryWhisperer"),
    derivedObservations, derivedMaxHints, derivedMinTokenOverlap, derivedMinSharedTokens,
    brightness, crystalsEnabled, crystalMaxHints, crystalMinTokenOverlap, crystalMinSharedTokens, crystalLtmRankBoost,
  };
}

function resolveSkillWhisperer(value: unknown, corpora: readonly CorpusConfig[]): UnblockMemoryConfig["skillWhisperer"] {
  let skillWhisperer = DEFAULT_SKILL_WHISPERER;
  if (value !== undefined) {
    const config = checkedConfig(value, Object.keys(DEFAULT_SKILL_WHISPERER), "skillWhisperer");
    skillWhisperer = {
      enabled: boolean(config.enabled, DEFAULT_SKILL_WHISPERER.enabled, "unblock-memory skillWhisperer.enabled"),
      historyMessages: integer(config.historyMessages, DEFAULT_SKILL_WHISPERER.historyMessages, "skillWhisperer.historyMessages"),
      minScore: probability(config.minScore ?? DEFAULT_SKILL_WHISPERER.minScore, "unblock-memory skillWhisperer.minScore"),
      cooldownTurns: integer(config.cooldownTurns, DEFAULT_SKILL_WHISPERER.cooldownTurns, "skillWhisperer.cooldownTurns"),
      recipeHash: recipeHash(config.recipeHash, "skillWhisperer"),
      ...resolveLimits(config, SKILL_LIMITS, "skillWhisperer"),
    };
  }
  // Default-on means "on once skills exist": without a skills corpus it could never
  // hint, so it registers no prompt hook and reports inactive. An explicit true is
  // overridden too, never thrown; plugin registration warns about that case.
  return skillWhisperer.enabled && !corpora.some(corpus => corpus.kind === "skills")
    ? { ...skillWhisperer, enabled: false } : skillWhisperer;
}

function resolveExpectationsWhisperer(value: unknown): ExpectationsWhispererConfig {
  if (value === undefined) return { ...EXPECTATIONS_WHISPERER_DEFAULTS };
  const { enabled, includeWorkspaceBlockers, ...limits } = EXPECTATIONS_WHISPERER_DEFAULTS;
  const config = checkedConfig(value, Object.keys(EXPECTATIONS_WHISPERER_DEFAULTS), "expectationsWhisperer");
  // `0` is meaningful and preserved: unlimited hints/payload, no cooldown, overdue-only due window.
  return {
    enabled: boolean(config.enabled, enabled, "unblock-memory expectationsWhisperer.enabled"),
    includeWorkspaceBlockers: boolean(config.includeWorkspaceBlockers, includeWorkspaceBlockers,
      "unblock-memory expectationsWhisperer.includeWorkspaceBlockers"),
    ...resolveLimits(config, limits, "expectationsWhisperer"),
  };
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Error(`unblock-memory ${label} has unknown property: ${unknown}`);
}

function checkedConfig(value: unknown, allowed: readonly string[], label: string, objectPrefix = "unblock-memory ") {
  if (!isRecord(value)) throw new Error(`${objectPrefix}${label} must be an object`);
  assertOnlyKeys(value, allowed, label);
  return value;
}

function probability(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be between 0 and 1`);
  }
  return value;
}

function hintCount(value: unknown, label: string, minimum: 0 | 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`unblock-memory memoryWhisperer.${label} must be a ${minimum ? "positive integer" : "non-negative integer (0 = unlimited)"}`);
  }
  return value;
}

function corpusPaths(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.length || !value.every(path => typeof path === "string" && path.trim())) {
    throw new Error(`unblock-memory corpus ${name} paths must be a non-empty array of non-empty strings`);
  }
  return value.map(path => path.trim());
}

function resolveWhispererTriggers(value: unknown): WhispererTriggersConfig {
  if (value === undefined) return { cron: [], subagent: [], heartbeat: [] };
  const config = checkedConfig(value, ["cron", "subagent", "heartbeat"], "whispererTriggers");
  const namesFor = (surface: keyof WhispererTriggersConfig) => {
    const names = config[surface];
    if (names === undefined) return [];
    const error = `unblock-memory whispererTriggers.${surface} must be an array of: ${WHISPERER_NAMES.join(", ")}`;
    if (!Array.isArray(names)) throw new Error(error);
    const unique = new Set<WhispererName>();
    for (const name of names) {
      const valid = WHISPERER_NAMES.find(candidate => candidate === name);
      if (!valid) throw new Error(error);
      unique.add(valid);
    }
    return [...unique];
  };
  return { cron: namesFor("cron"), subagent: namesFor("subagent"), heartbeat: namesFor("heartbeat") };
}

function resolveSyntheticInput(value: unknown): SyntheticInputFilterConfig | undefined {
  if (value === undefined) return;
  const config = checkedConfig(value, ["enabled", "skipFamilies", "extraExactAliases", "extraPrefixes"], "syntheticInput");
  const { enabled, skipFamilies } = config;
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("unblock-memory syntheticInput.enabled must be a boolean");
  const families = skipFamilies === undefined ? undefined : (() => {
    const error = `unblock-memory syntheticInput.skipFamilies must be an array of: ${SYNTHETIC_INPUT_FAMILIES.join(", ")}`;
    if (!Array.isArray(skipFamilies)) throw new Error(error);
    const selected = SYNTHETIC_INPUT_FAMILIES.filter(family => skipFamilies.includes(family));
    if (new Set(skipFamilies).size !== selected.length) throw new Error(error);
    return selected;
  })();
  const strings = (key: "extraExactAliases" | "extraPrefixes") => {
    const values = config[key];
    if (values === undefined) return undefined;
    if (!Array.isArray(values)) throw new Error(`unblock-memory syntheticInput.${key} must be an array of non-blank strings`);
    const result = values.map(value => {
      if (typeof value !== "string" || !value.trim()) throw new Error(`unblock-memory syntheticInput.${key} must be an array of non-blank strings`);
      return value.trim();
    });
    return [...new Set(result)];
  };
  return { enabled, skipFamilies: families, extraExactAliases: strings("extraExactAliases"), extraPrefixes: strings("extraPrefixes") };
}

function resolveCorpora(value: unknown, ooda: boolean): readonly CorpusConfig[] {
  if (value === undefined) return DEFAULT_CORPORA;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("unblock-memory corpora must be a non-empty array");
  }

  const names = new Set<string>();
  const corpora = value.map((entry, index): CorpusConfig => {
    if (!isRecord(entry)) throw new Error(`unblock-memory corpora[${index}] must be an object`);
    const corpus = entry;
    if (typeof corpus.name !== "string" || !corpus.name.trim()) {
      throw new Error(`unblock-memory corpora[${index}].name must be a non-empty string`);
    }
    const name = corpus.name.trim();
    if (name === "all") {
      throw new Error(`unblock-memory corpus name is reserved: ${name}`);
    }
    if (names.has(name)) throw new Error(`unblock-memory corpus names must be unique: ${name}`);
    names.add(name);
    if (corpus.kind === "skills") {
      assertOnlyKeys(corpus, ["name", "kind", "paths"], `corpora[${index}]`);
      if (name !== "skills") {
        throw new Error('unblock-memory skills corpus must be named "skills"');
      }
      return { name: "skills", kind: "skills", paths: corpusPaths(corpus.paths, name) };
    }
    if (corpus.kind === "sessions") {
      assertOnlyKeys(
        corpus,
        ["name", "kind", "chatTypes", "maxExpandedTokens", "syncIntervalMinutes", "includeAutomation", "maxAgeDays"],
        `corpora[${index}]`,
      );
      if (name !== "sessions") {
        throw new Error('unblock-memory session corpus must be named "sessions"');
      }
      const allowed: readonly ChatType[] = ooda ? OODA_CHAT_TYPES : CHAT_TYPES;
      const chatTypes = corpus.chatTypes ?? (ooda ? OODA_CHAT_TYPES : ["channel", "group"]);
      if (
        !Array.isArray(chatTypes) ||
        chatTypes.length === 0 ||
        !chatTypes.every((chatType) => allowed.includes(chatType as ChatType))
      ) {
        throw new Error(
          `unblock-memory corpus sessions chatTypes must contain channel, group, or direct`,
        );
      }
      // The sync timer chunks long periods (`long-timer.ts`), so only the ms conversion bounds the interval.
      const syncIntervalMinutes = integer(corpus.syncIntervalMinutes, 5, "corpus sessions syncIntervalMinutes",
        0, Math.floor(Number.MAX_SAFE_INTEGER / 60_000));
      const includeAutomation = boolean(corpus.includeAutomation, DEFAULTS.sessionSync.includeAutomation,
        "unblock-memory corpus sessions includeAutomation");
      return {
        name: "sessions",
        syncIntervalMinutes,
        includeAutomation,
        maxAgeDays: integer(corpus.maxAgeDays, DEFAULTS.sessionSync.maxAgeDays, "corpus sessions maxAgeDays"),
        kind: "sessions",
        chatTypes: [...new Set(chatTypes)] as ChatType[],
        maxExpandedTokens: integer(
          corpus.maxExpandedTokens,
          DEFAULT_SESSION_MAX_EXPANDED_TOKENS,
          "corpus sessions maxExpandedTokens",
        ),
      };
    }
    assertOnlyKeys(corpus, ["name", "kind", "paths"], `corpora[${index}]`);
    if (name === "sessions") {
      throw new Error('unblock-memory corpus named "sessions" must have kind "sessions"');
    }
    if (name === "skills") {
      throw new Error('unblock-memory corpus named "skills" must have kind "skills"');
    }
    if (corpus.kind !== "files") {
      throw new Error(
        `unblock-memory corpus ${name} must have kind "files", "skills", or "sessions"`,
      );
    }
    return { name, kind: "files", paths: corpusPaths(corpus.paths, name) };
  });

  if (corpora.filter((corpus) => corpus.name === "memory").length !== 1) {
    throw new Error('unblock-memory corpora must contain exactly one corpus named "memory"');
  }
  return corpora;
}

function boolean(value: unknown, fallback: boolean, label: string): boolean {
  const resolved = value === undefined ? fallback : value;
  if (typeof resolved !== "boolean") throw new Error(`${label} must be a boolean`);
  return resolved;
}

function integer(value: unknown, fallback: number, label: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  const resolved = value === undefined ? fallback : value;
  if (
    typeof resolved !== "number" ||
    !Number.isSafeInteger(resolved) ||
    resolved < minimum ||
    resolved > maximum
  ) {
    throw new Error(
      `unblock-memory ${label} must be a ${minimum === 1 ? "positive" : "non-negative"} integer` +
        (maximum < Number.MAX_SAFE_INTEGER ? ` no greater than ${maximum}` : ""),
    );
  }
  return resolved;
}

function resolveLimits<K extends string>(config: Record<string, unknown>, defaults: Readonly<Record<K, number>>, label: string): Record<K, number> {
  return Object.fromEntries((Object.keys(defaults) as K[]).map(key => [key,
    integer(config[key], defaults[key], `${label}.${key}`, 0, /timeoutMs$/iu.test(key) ? MAX_TIMEOUT_MS : undefined),
  ])) as Record<K, number>;
}

function resolveRecallLedger(value: unknown): RecallLedgerConfig {
  const config = checkedConfig(value === undefined ? {} : value,
    ["enabled", "retentionDays", "maxQueueSize", "shutdownTimeoutMs", "fallbackPreviewMaxChars", "turnContextTtlMs", "maxTurnContexts", "maxBusyRetries"],
    "recallLedger");
  const enabled = boolean(config.enabled, false, "unblock-memory recallLedger.enabled");
  return { enabled, retentionDays: integer(config.retentionDays, DEFAULTS.recallLedger.defaultRetentionDays, "recallLedger.retentionDays"),
    // `0` = unbounded queue / drain every accepted event before shutdown; the writer handles both natively.
    maxQueueSize: integer(config.maxQueueSize, DEFAULTS.recallLedger.maxQueueSize, "recallLedger.maxQueueSize"),
    shutdownTimeoutMs: integer(config.shutdownTimeoutMs, DEFAULTS.recallLedger.shutdownTimeoutMs, "recallLedger.shutdownTimeoutMs", 0,
      MAX_TIMEOUT_MS),
    // `0` = unlimited preview / turn contexts never expire / unlimited turn contexts / unlimited busy retries.
    fallbackPreviewMaxChars: integer(config.fallbackPreviewMaxChars, DEFAULTS.recallLedger.defaultFallbackPreviewMaxChars,
      "recallLedger.fallbackPreviewMaxChars", 0),
    turnContextTtlMs: integer(config.turnContextTtlMs, DEFAULTS.recallLedger.defaultTurnContextTtlMs, "recallLedger.turnContextTtlMs", 0),
    maxTurnContexts: integer(config.maxTurnContexts, DEFAULTS.recallLedger.defaultMaxTurnContexts, "recallLedger.maxTurnContexts", 0),
    maxBusyRetries: integer(config.maxBusyRetries, DEFAULTS.recallLedger.maxBusyRetries, "recallLedger.maxBusyRetries", 0) };
}

function resolveQmdMaintenance(value: unknown): QmdMaintenanceConfig {
  const defaults = DEFAULTS.qmdMaintenance;
  const config = checkedConfig(value === undefined ? {} : value, Object.keys(defaults), "qmdMaintenance");
  const ratio = config.vacuumMinFreelistRatio ?? defaults.vacuumMinFreelistRatio;
  return {
    // `0` = optimize on every strict append, as before coalescing.
    supersededOptimizeIntervalMs: integer(config.supersededOptimizeIntervalMs, defaults.supersededOptimizeIntervalMs,
      "qmdMaintenance.supersededOptimizeIntervalMs"),
    // `0` = never VACUUM for freelist bloat alone (debt that owes a VACUUM still gets one).
    vacuumMinFreelistRatio: probability(ratio, "unblock-memory qmdMaintenance.vacuumMinFreelistRatio"),
    // `0` = no cooldown between freelist VACUUMs.
    vacuumCooldownMs: integer(config.vacuumCooldownMs, defaults.vacuumCooldownMs, "qmdMaintenance.vacuumCooldownMs"),
    // `0` = return every free page on each withdrawal.
    incrementalVacuumPages: integer(config.incrementalVacuumPages, defaults.incrementalVacuumPages,
      "qmdMaintenance.incrementalVacuumPages"),
    // `0` = close() waits for a deferred FTS optimize to finish.
    shutdownFlushTimeoutMs: integer(config.shutdownFlushTimeoutMs, defaults.shutdownFlushTimeoutMs,
      "qmdMaintenance.shutdownFlushTimeoutMs", 0, MAX_TIMEOUT_MS),
  };
}

function resolveChatTypes(value: unknown, ooda: boolean, field: string): ChatType[] {
  const allowed = ooda ? OODA_CHAT_TYPES : CHAT_TYPES;
  const isChatType = (type: unknown): type is ChatType => allowed.some(valid => valid === type);
  if (!Array.isArray(value) || !value.every(isChatType)) {
    throw new Error(`unblock-memory ${field} must be an array of: ${allowed.join(", ")}`);
  }
  return [...new Set<ChatType>(value)];
}

function resolvePeople(value: unknown, ooda: boolean): UnblockMemoryConfig["people"] {
  if (value === undefined) return DEFAULT_PEOPLE_CONFIG;
  const people = checkedConfig(value, ["enabled", "whisperer", "todos", "learning", "slackDirectory"], "people");
  const enabled = boolean(people.enabled, false, "unblock-memory people.enabled");
  const whispererRecord = checkedConfig(people.whisperer ?? {}, ["enabled", "maxChars", "siblingChatTypes"], "people.whisperer");
  const whispererEnabled = boolean(whispererRecord.enabled, false, "unblock-memory people.whisperer.enabled");
  const todosRecord = checkedConfig(people.todos ?? {},
    ["maxOpen", "autoResolve", "incompleteIdentityExpireMinutes", "softDeleteReviewExpireMinutes"], "people.todos");
  const directory = checkedConfig(people.slackDirectory === undefined ? {} : people.slackDirectory,
    ["maxEntriesPerRun", "autoSyncIntervalMinutes", "autoSyncMaxEntriesPerRun"], "people.slackDirectory");

  return {
    enabled,
    learning: resolvePeopleLearning(people.learning, enabled && whispererEnabled),
    whisperer: {
      enabled: whispererEnabled,
      // `0` = unlimited: every consumer (store, hooks, person view, primer tool) handles it natively.
      maxChars: integer(whispererRecord.maxChars, DEFAULT_PEOPLE_CONFIG.whisperer.maxChars, "people.whisperer.maxChars"),
      siblingChatTypes: whispererRecord.siblingChatTypes === undefined ? DEFAULT_PEOPLE_CONFIG.whisperer.siblingChatTypes
        : resolveChatTypes(whispererRecord.siblingChatTypes, ooda, "people.whisperer.siblingChatTypes"),
    },
    todos: {
      maxOpen: integer(todosRecord.maxOpen, DEFAULT_PEOPLE_CONFIG.todos.maxOpen, "people.todos.maxOpen"),
      autoResolve: boolean(todosRecord.autoResolve, DEFAULT_PEOPLE_CONFIG.todos.autoResolve, "unblock-memory people.todos.autoResolve"),
      incompleteIdentityExpireMinutes: integer(
        todosRecord.incompleteIdentityExpireMinutes,
        DEFAULT_PEOPLE_CONFIG.todos.incompleteIdentityExpireMinutes,
        "people.todos.incompleteIdentityExpireMinutes",
      ),
      softDeleteReviewExpireMinutes: integer(
        todosRecord.softDeleteReviewExpireMinutes,
        DEFAULT_PEOPLE_CONFIG.todos.softDeleteReviewExpireMinutes,
        "people.todos.softDeleteReviewExpireMinutes",
      ),
    },
    slackDirectory: {
      maxEntriesPerRun: integer(directory.maxEntriesPerRun, DEFAULTS.people.slackMaxEntriesPerRun,
        "people.slackDirectory.maxEntriesPerRun"),
      autoSyncIntervalMinutes: integer(directory.autoSyncIntervalMinutes, DEFAULTS.people.slackAutoSyncIntervalMinutes,
        "people.slackDirectory.autoSyncIntervalMinutes"),
      autoSyncMaxEntriesPerRun: integer(directory.autoSyncMaxEntriesPerRun, DEFAULTS.people.slackAutoSyncMaxEntriesPerRun,
        "people.slackDirectory.autoSyncMaxEntriesPerRun"),
    },
  };
}

function resolveEventsTools(value: unknown, corpora: readonly CorpusConfig[], ooda: boolean): UnblockMemoryConfig["eventsTools"] {
  const { enabled: fallbackEnabled, ...limits } = DEFAULTS.eventsTools;
  const config = checkedConfig(value === undefined ? {} : value, ["enabled", "chatTypes", ...Object.keys(limits)], "eventsTools");
  const enabled = boolean(config.enabled, fallbackEnabled, "unblock-memory eventsTools.enabled");
  const chatTypes = config.chatTypes === undefined
    ? ooda ? OODA_CHAT_TYPES : corpora.find(corpus => corpus.kind === "sessions")?.chatTypes ?? ["channel", "group"]
    : config.chatTypes;
  return {
    enabled, chatTypes: resolveChatTypes(chatTypes, ooda, "eventsTools.chatTypes"),
    ...resolveLimits(config, limits, "eventsTools"),
  };
}

export function resolveConfig(value: unknown, host: "openclaw" | "ooda" = "openclaw",
  importedCorpora: readonly string[] = []): UnblockMemoryConfig {
  if (value === undefined || value === null) value = {};
  const config = checkedConfig(
    value,
    ["corpora", "eventsTools", "retrieval", "keepEmbeddingModelWarm", "disablePlanCompletionCheck", "analysis", "people", "peoplePrimer", "skillWhisperer", "memoryWhisperer", "safetyWhisperer", "expectationsWhisperer", "myTurn", "decisionModel", "extractionModel", "qualityAudit", "evidenceReview", "responseAudit", "insideOut", "extraction", "fleetCommons", "recallLedger", "steward", "whispererTriggers", "whispererMaxInjectedChars", "syntheticInput", "qmdMaintenance"],
    "config",
  );
  const corpora = resolveCorpora(config.corpora, host === "ooda");
  const rawRetrieval = checkedConfig(config.retrieval === undefined ? {} : config.retrieval, Object.keys(RETRIEVAL_DEFAULTS), "retrieval");
  const retrieval = {
    defaultResults: integer(rawRetrieval.defaultResults, RETRIEVAL_DEFAULTS.defaultResults, "retrieval.defaultResults", 1),
    maxResults: integer(rawRetrieval.maxResults, RETRIEVAL_DEFAULTS.maxResults, "retrieval.maxResults"),
    candidatesPerLane: integer(rawRetrieval.candidatesPerLane, RETRIEVAL_DEFAULTS.candidatesPerLane, "retrieval.candidatesPerLane"),
    // `0` = unlimited: `searchMemory` opens one judgment per judged candidate at once.
    maxConcurrentJudgments: integer(rawRetrieval.maxConcurrentJudgments, RETRIEVAL_DEFAULTS.maxConcurrentJudgments,
      "retrieval.maxConcurrentJudgments"),
  };
  const people = resolvePeople(config.people, host === "ooda");
  const peoplePrimer = resolvePeoplePrimer(config.peoplePrimer, corpora, people.enabled);
  const reviewCorpora = corpora.filter(corpus => corpus.kind !== "skills").map(corpus => corpus.name);
  const approval = host === "ooda" ? { enabled: reviewCorpora.length > 0, corpora: reviewCorpora } : undefined;
  const evidenceReview = resolveEvidenceReview(config.evidenceReview, corpora, approval);
  const keepEmbeddingModelWarm = boolean(config.keepEmbeddingModelWarm, true, "unblock-memory keepEmbeddingModelWarm");
  const disablePlanCompletionCheck = boolean(config.disablePlanCompletionCheck, false, "unblock-memory disablePlanCompletionCheck");
  let analysisConfig: { executable?: string } = {};
  if (config.analysis !== undefined) {
    const analysis = checkedConfig(config.analysis, ["executable"], "analysis");
    const configured = analysis.executable;
    if (configured !== undefined) {
      if (typeof configured !== "string" || !configured.trim() || !isAbsolute(configured.trim())) {
        throw new Error("unblock-memory analysis.executable must be an absolute non-empty path");
      }
      analysisConfig = { executable: configured.trim() };
    }
  }

  const skillWhisperer = resolveSkillWhisperer(config.skillWhisperer, corpora);
  // Resolved before the Memory Whisperer, whose corpora may include the published `extracted` corpus.
  const extraction = resolveExtraction(config.extraction, corpora);
  let fleetCommons: FleetCommonsConfig;
  try { fleetCommons = resolveFleetCommonsConfig(config.fleetCommons); }
  catch (error) { throw new Error(`unblock-memory ${error instanceof Error ? error.message : String(error)}`); }
  if (fleetCommons.enabled && corpora.some(corpus => corpus.name === "fleet")) {
    throw new Error("unblock-memory fleetCommons reserves the derived corpus name fleet");
  }
  const decisionModel = resolveDecisionModel(config.decisionModel);
  const extractionModel = resolveExtractionModel(config.extractionModel, decisionModel);
  return { corpora, eventsTools: resolveEventsTools(config.eventsTools, corpora, host === "ooda"), retrieval,
    keepEmbeddingModelWarm, disablePlanCompletionCheck, analysis: analysisConfig, people, peoplePrimer, skillWhisperer,
    syntheticInput: resolveSyntheticInput(config.syntheticInput),
    myTurn: resolveMyTurn(config.myTurn, host === "ooda"),
    extraction,
    fleetCommons,
    qualityAudit: resolveQualityAudit(config.qualityAudit, corpora, approval),
    evidenceReview,
    responseAudit: resolveResponseAudit(config.responseAudit, corpora),
    insideOut: resolveInsideOut(config.insideOut),
    memoryWhisperer: resolveMemoryWhisperer(config.memoryWhisperer, corpora, extraction, fleetCommons, importedCorpora),
    safetyWhisperer: resolveSafetyWhisperer(config.safetyWhisperer),
    expectationsWhisperer: resolveExpectationsWhisperer(config.expectationsWhisperer),
    whispererTriggers: resolveWhispererTriggers(config.whispererTriggers),
    whispererMaxInjectedChars: integer(config.whispererMaxInjectedChars, 0, "whispererMaxInjectedChars", 0),
    recallLedger: resolveRecallLedger(config.recallLedger),
    qmdMaintenance: resolveQmdMaintenance(config.qmdMaintenance),
    steward: resolveStewardConfig(config.steward),
    decisionModel,
    ...(extractionModel ? { extractionModel } : {}) };
}
