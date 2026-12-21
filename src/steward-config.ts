import type { ChatType, DecisionModelPluginConfig } from "./config.js";
import { resolveDecisionCredential, sharesDecisionCredential, type HostDecisionCredential } from "./decision-client.js";
import type { ExpectationChatType } from "./expectations-store.js";
import { isAbsolute } from "node:path";
import { DEFAULT_EMOTIONAL_SALIENCE_OPTIONS } from "./emotional-salience.js";
import { isHttpsOrLoopbackUrl, isRecord } from "./guards.js";
import { MAX_TIMEOUT_MS } from "./long-timer.js";
import { CRYSTALS_DEFAULTS } from "./steward-crystals.js";
import { MAINTENANCE_DEFAULTS } from "./steward-maintenance.js";
import { SKILLS_DEFAULTS } from "./steward-skills.js";
import { SKILL_PROPOSAL_KINDS, type SkillProposalKind } from "./skill-proposals-store.js";
import { DEFAULTS } from "./defaults.js";

const efforts = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const searchRankings = ["retrieval", "decision"] as const;
const peopleModes = ["publish", "shadow"] as const;
const confidences = ["high", "medium", "low"] as const;
const chatTypes = ["channel", "group", "direct"] as const;
const expectationChatTypes = ["workspace", "channel", "group", "direct"] as const;
/** `recall_queries.chat_type` values a skills replay may quote; `"unknown"` covers rows recorded without one. */
const skillReplayChatTypes = ["workspace", "channel", "group", "direct", "unknown"] as const;

type StewardDeepThoughtConfig = {
  enabled: boolean;
  /** Maximum investigation turns (`0` = unlimited). */
  maxTurns: number;
  /** Maximum tool calls per investigation (`0` = unlimited). */
  maxToolCalls: number;
  /** Maximum concurrent deep_thought investigations (`0` = unlimited). */
  maxConcurrent: number;
  /** Wall-clock timeout in milliseconds (`0` = unlimited). */
  timeoutMs: number;
  /** How long each tool call waits synchronously before handing off a running `jobId` (`0` = wait until completion). */
  syncWaitMs: number;
  /** How long finished background `deep_thought` jobs remain collectible in memory (`0` = until process exit). */
  jobRetentionMs: number;
  /** When `timeoutMs > 0`, reserve this many ms to force a final wrap-up submission (`0` = disabled). */
  wrapUpReserveMs: number;
  /** Maximum characters returned per tool result (`0` = unlimited). */
  maxToolResultChars: number;
  /** Maximum client-side input tokens per model turn (`0` = unlimited). */
  maxInputTokens: number;
  /** Search ranking inside deep_thought: local hybrid retrieval (`"retrieval"`) or decision model (`"decision"`). */
  searchRanking: "retrieval" | "decision";
  /** Minimum usefulness threshold (0..1) when `searchRanking` is `"decision"`. */
  searchMinUsefulness: number;
  /** Default results returned per `search_memory` call when the curator omits `maxResults`. */
  defaultSearchResults: number;
  /** Maximum characters per `search_memory` snippet (`0` = unlimited). */
  maxSnippetChars: number;
  /** Maximum characters per citation quote (`0` = unlimited). */
  maxQuoteChars: number;
  /** Maximum people returned by `lookup_person` (`0` = unlimited). */
  maxPeopleMatches: number;
  /** Optional reasoning effort override for `deep_thought` (defaults to `steward.reasoning`). */
  reasoning?: typeof efforts[number];
};
type StewardPeopleShadowConfig = {
  enabled: boolean;
  /** `"publish"` (default) applies verified dossier updates and retires legacy people-learning crons; `"shadow"` is proposal-only. */
  mode: typeof peopleModes[number];
  intervalMinutes: number;
  /** Maximum items per pass (`0` = unlimited). */
  maxItemsPerRun: number;
  /** Per-item model timeout in ms (`0` = unlimited). */
  timeoutMs: number;
  /** Lowest proposal confidence that may mutate/verify a dossier in publish mode. */
  minConfidence: typeof confidences[number];
  /** Evidence handles per packet (`0` = unlimited). */
  maxHandles: number;
  /** Characters per evidence excerpt (`0` = unlimited). */
  maxExcerptChars: number;
  /** Largest export file read in bytes (`0` = unlimited). */
  maxExportBytes: number;
  /** Net-new claim discovery on nightly manifests. Unset = runtime default: ON in `"publish"`, OFF in `"shadow"`. */
  includeInteractionLearning?: boolean;
  /** New claims published per person per manifest, highest confidence first (`0` = unlimited). */
  maxNewClaimsPerPerson: number;
  /** Evidence handles per interaction packet (`0` = unlimited; a packet that drops excerpts never completes a review). */
  maxInteractionHandles: number;
  /** Annotate interaction excerpts with Response Audit outcome signals when that table exists. */
  includeResponseAudit: boolean;
};
type StewardCaptainsLogConfig = {
  enabled: boolean;
  intervalMinutes: number;
  /** Session window per run (`0` = all history). */
  lookbackMinutes: number;
  /** Maximum eligible sessions distilled per run (`0` = unlimited). */
  maxSessionsPerRun: number;
  /** Character budget per session transcript excerpt (`0` = unlimited). */
  maxCharsPerSession: number;
  /** Character budget for existing daily log tail (`0` = unlimited). */
  maxExistingLogChars: number;
  /** Model timeout in ms (`0` = unlimited). */
  timeoutMs: number;
  /** Chat types excluded from Captain's Log distillation (default: `["direct"]`). */
  excludeChatTypes: ChatType[];
  /**
   * Audience chat types written to the shared workspace `memory/YYYY-MM-DD.md` file (default: `["workspace", "channel"]`;
   * add `"group"` / `"direct"` on a 1:1 personal assistant to opt in). Entries outside this list still persist in the
   * private `captains_log_entries` ledger under their strict `audience_key`.
   */
  dailyLogChatTypes: ExpectationChatType[];
  /** Cue emotionally salient human messages (Inside Out grades) to Steward and rank salient entries behind blockers. */
  includeEmotionalSalience: boolean;
  /** 0..1 salience score at which a graded message is cued as high-salience. */
  minSalienceScore: number;
  /** 0..3 absolute Inside Out intensity at which a message is always high-salience, regardless of the person's history. */
  minAbsoluteIntensity: number;
  /** 0..3 absolute intensity below which a person-relative spike never counts (a rare-but-trivial blip stays quiet). */
  minRelativeIntensity: number;
};
/** @deprecated Accepted for rolling upgrades only. No settings in this section affect runtime. */
type StewardOutcomeLedgerConfig = {
  enabled: boolean;
  intervalMinutes: number;
  /** First-sweep history and Inside Out personal-baseline window in ms (`0` = all history); later sweeps resume from the watermark. */
  lookbackMs: number;
  /** Exposures scored per pass; a capped pass resumes from its cursor next pass (`0` = unlimited). */
  maxRowsPerPass: number;
  publicationChunkSize: number;
  /** How long after an exposure its use/outcome evidence may arrive, in ms. */
  matchWindowMs: number;
  /** Days `memory_outcomes` rows are kept (`0` = unlimited). */
  retentionDays: number;
  /** History re-scored behind the watermark for late audit/Inside Out evidence, in ms (`0` = full `lookbackMs`; unset = up to 2 days). */
  lateEvidenceRescanMs?: number;
};
/**
 * The Expectations pass (6th primitive). Deterministic people-todo sync and source-agnostic TTL expiry always run with
 * no model; unified per-audience session extraction + judgment additionally needs the Steward runner.
 */
type StewardExpectationsConfig = {
  enabled: boolean;
  intervalMinutes: number;
  /** Session window per run (`0` = all history). */
  lookbackMinutes: number;
  /** Lead window stored in `triggerSpec.dueLeadMs` for due-soon expectation whispers. */
  dueLeadMinutes: number;
  /** Maximum eligible sessions read per run (`0` = unlimited). */
  maxSessionsPerRun: number;
  /** Character budget per session transcript excerpt (`0` = unlimited). */
  maxCharsPerSession: number;
  /** Per model call timeout in ms (`0` = unlimited). */
  timeoutMs: number;
  /** Chat types excluded from session extraction/judgment (default: `["direct"]`). Opted-in DMs stay in strict per-person audiences. */
  excludeChatTypes: ChatType[];
  /** Model-backed unified extraction and judgment of commitments/predictions/blockers/decision outcomes from sessions. */
  extract: boolean;
  /** Auto-expire open non-manual blockers without fresh evidence within this many minutes (default 4320 = 72h; `0` = never). */
  blockerAutoExpireMinutes: number;
  /** Auto-expire open undated non-blocker expectations without fresh evidence within this many minutes (default 20160 = 14d; `0` = never). */
  undatedExpireMinutes: number;
  /** Auto-expire open overdue expectations after `dueAt` and last evidence are both older than this many minutes (default 10080 = 7d; `0` = never). */
  overdueGraceMinutes: number;
  /** Expectation chat types eligible for d1.2 Signal Bus verification (default: `["workspace", "channel"]`; add `"group"` / `"direct"` to opt in). */
  decisionResolveChatTypes: ExpectationChatType[];
  /** Minimum probability of the chosen `resolved` / `broken` option before d1.2 Signal Bus verification applies it (`0..1`). */
  decisionResolveMinConfidence: number;
  /** d1.2 request timeout in ms (`0` = no plugin-side limit; the decisions SDK still caps a request at 60 s). */
  decisionResolveTimeoutMs: number;
  /** Open expectations per d1.2 verdict call (OODA Signal Bus checks; `0` = all in one call). */
  decisionBatchSize: number;
  /** Track the agent's own commitments/blockers in expectations (OpenClaw default `true`; OODA default `false`: objectives own them). */
  mirrorSelfWork: boolean;
  /** Under OODA with `host.signals`: verify open expectations against Signal Bus signals and emit `expectation.resolved`. */
  signalBridge: boolean;
};
/** Memory Crystals: cluster → STM crystal synthesis, STM→LTM promotion and STM decay (`steward-crystals.ts`). */
type StewardCrystalsConfig = {
  enabled: boolean;
  intervalMinutes: number;
  /** Minimum minutes between automatic reclusters (only with `analysis.executable`). */
  reclusterMinIntervalMinutes: number;
  /** Recluster stale/missing analysis before synthesis (only with `analysis.executable`). */
  autoRecluster: boolean;
  minClusterSize: number;
  /** Distinct evidence paths or calendar days after noise filtering (0 = disabled). */
  minDistinctSources: number;
  /** Minimum d1.2 worthiness score, when available (0 = disabled). */
  minClusterWorthiness: number;
  /** Synthesis model calls per pass (`0` = unlimited); unchanged, private or ineligible clusters never count. */
  maxClustersPerRun: number;
  /** Evidence members sent per cluster, gathered across analysis pages (`0` = every member). */
  maxMembersPerCluster: number;
  /** Cluster members fetched per analysis read while auditing a cluster (`0` = the whole cluster in one read). */
  readPageSize: number;
  /** STM lifetime, renewed by new evidence or by verifying a crystal with hits (`0` = never). */
  stmStaleAfterMinutes: number;
  /** Enable hit-based STM → LTM promotion. */
  autoPromoteLtm: boolean;
  /** Deprecated compatibility setting. The outcome ledger does not record crystal verdicts. */
  ltmPromoteMinHelped: number;
  /** Minimum whispered hits for promotion when enabled (0 = disabled). */
  ltmPromoteMinHits: number;
  /**
   * Corpora crystals may draw evidence from — the ONLY source of truth (default `["memory","knowledge"]`; list
   * `"sessions"` to opt session transcripts in, e.g. on a 1:1 personal-assistant node). Unresolved native ids never pass.
   */
  allowedCorpora: string[];
  /** Per model call timeout in ms (`0` = unlimited). */
  timeoutMs: number;
  /**
   * Let high-salience (Flashbulb) evidence take a bounded share (≤ 1/4, at least one) of a cluster's member slots and
   * nudge synthesis order; representative members keep the remaining slots.
   */
  prioritizeEmotionalSalience: boolean;
};
/** Overnight Thinking: Voltaire Drift, Shortfall Post-Mortems and Anticipatory Pre-Answering (`steward-overnight.ts`). */
type StewardOvernightConfig = {
  enabled: boolean;
  intervalMinutes: number;
  /** Both set → run only inside `[start, end)` local hours (wraps midnight). Both unset → normal schedule. */
  quietHoursStartHour?: number;
  quietHoursEndHour?: number;
  voltaireEnabled: boolean;
  postmortemsEnabled: boolean;
  includeResponseExcerpts: boolean;
  maxExcerptChars: number;
  preAnswerEnabled: boolean;
  /** Recall history window (`0` = unlimited). */
  lookbackDays: number;
  minRecurrence: number;
  /** Pre-answer window (`0` = every weekday/hour slot). */
  lookaheadMinutes: number;
  /** Per-run caps (`0` = unlimited). */
  maxVoltairePerRun: number;
  maxPostmortemsPerRun: number;
  maxPreAnswersPerRun: number;
  /** Lowest diff confidence that records a shift. */
  minConfidence: typeof confidences[number];
  /** `recall_queries.chat_type` values mined for recurring questions. */
  recallChatTypes: ChatType[];
  saveDerivedObservations: boolean;
  /** Append ❔/✅ Voltaire notes to `<workspace>/memory/YYYY-MM-DD.md` (filtered by `dailyLogChatTypes` + `dailyLogCorpora`). */
  writeDailyLogNotes: boolean;
  /**
   * Audience kinds whose Voltaire shifts may reach the daily log or an audience-less `core_memories` anchor
   * (default: `["workspace", "channel"]`; add `"group"` / `"direct"` to opt in).
   */
  dailyLogChatTypes: ExpectationChatType[];
  /**
   * Corpora a shift must draw ALL of its evidence from to reach the daily log or an audience-less `core_memories` anchor
   * (default: `["memory", "knowledge"]`; add `"sessions"` / `"extracted"` to opt in).
   */
  dailyLogCorpora: string[];
  /** Distinct citation sources listed per daily-log note (`0` = unlimited). */
  dailyLogMaxSources: number;
  /** Minimum minutes before re-investigating an observation when corpus generations advance (`0` = unlimited). */
  minReinvestigateMinutes: number;
  /** Per model call and per investigation timeout in ms (`0` = unlimited). */
  timeoutMs: number;
};
/**
 * Self-writing skills (`steward-skills.ts`): replay-validated description updates, grounded pitfall patches and
 * crystal-mined new skills, with optional zero-human-review background auto-apply (capturing `base_content` rollback
 * snapshots before writing any live `SKILL.md`). Every field mirrors `SKILLS_DEFAULTS`; `0` = unlimited for caps,
 * budgets and timeouts.
 */
type StewardSkillsConfig = { enabled: boolean } & {
  -readonly [K in keyof typeof SKILLS_DEFAULTS]: K extends "autoApplyKinds" ? SkillProposalKind[]
    : (typeof SKILLS_DEFAULTS)[K] extends readonly string[] ? string[]
    : (typeof SKILLS_DEFAULTS)[K] extends boolean ? boolean : number;
};
/** Autonomous background consumer for `maintenance_tasks` + incremental `quality_audit` (`steward-maintenance.ts`). */
type StewardMaintenanceConfig = { enabled: boolean } & {
  -readonly [K in keyof typeof MAINTENANCE_DEFAULTS]: (typeof MAINTENANCE_DEFAULTS)[K] extends boolean ? boolean : number;
};
export type StewardConfig = {
  enabled: boolean; model: string; reasoning: typeof efforts[number]; endpoint: string;
  apiKey?: string; apiKeyFile?: string; maxActiveBackground: number;
  /** Cooperative wall-clock budget per background pass in minutes (`0` = unlimited). Checked between audience calls. */
  maxPassMinutes: number;
  shutdownGraceMs: number;
  work: { maxStrikes: number };
  provider: {
    stream: boolean; maxTransientRetries: number; maxConsecutiveFailures: number;
    retryBaseMs: number; maxSchemaRetries: number; maxResponseBytes: number;
  };
  deepThought: StewardDeepThoughtConfig; peopleShadow: StewardPeopleShadowConfig;
  captainsLog: StewardCaptainsLogConfig; outcomeLedger: StewardOutcomeLedgerConfig;
  expectations: StewardExpectationsConfig; crystals: StewardCrystalsConfig; overnight: StewardOvernightConfig;
  skills: StewardSkillsConfig;
  maintenance: StewardMaintenanceConfig;
};

const DEFAULT_STEWARD_CONFIG: StewardConfig = {
  enabled: true, model: "gpt-6.2-sol", reasoning: "medium", endpoint: "https://codex.unblocklabs.ai/v1/responses",
  maxActiveBackground: DEFAULTS.steward.maxActiveBackground,
  maxPassMinutes: DEFAULTS.steward.maxPassMinutes,
  shutdownGraceMs: DEFAULTS.steward.shutdownGraceMs,
  work: DEFAULTS.steward.work,
  provider: DEFAULTS.steward.provider,
  deepThought: {
    enabled: true,
    maxTurns: 0,
    maxToolCalls: 0,
    maxConcurrent: 0,
    timeoutMs: 0,
    syncWaitMs: 65_000,
    jobRetentionMs: 1_800_000,
    wrapUpReserveMs: 20_000,
    maxToolResultChars: 0,
    maxInputTokens: 0,
    searchRanking: "retrieval",
    searchMinUsefulness: 0,
    defaultSearchResults: 10,
    maxSnippetChars: 0,
    maxQuoteChars: 0,
    maxPeopleMatches: 0,
  },
  peopleShadow: {
    enabled: true,
    mode: "publish",
    intervalMinutes: 60,
    maxItemsPerRun: 0,
    timeoutMs: 0,
    minConfidence: "medium",
    maxHandles: 0,
    maxExcerptChars: 0,
    maxExportBytes: 0,
    maxNewClaimsPerPerson: 0,
    maxInteractionHandles: 0,
    includeResponseAudit: true,
  },
  captainsLog: {
    enabled: true,
    intervalMinutes: 180,
    lookbackMinutes: 190,
    maxSessionsPerRun: 0,
    maxCharsPerSession: 0,
    maxExistingLogChars: 0,
    timeoutMs: 0,
    excludeChatTypes: ["direct"],
    dailyLogChatTypes: ["workspace", "channel"],
    includeEmotionalSalience: true,
    minSalienceScore: DEFAULT_EMOTIONAL_SALIENCE_OPTIONS.minSalienceScore,
    minAbsoluteIntensity: DEFAULT_EMOTIONAL_SALIENCE_OPTIONS.minAbsoluteIntensity,
    minRelativeIntensity: DEFAULT_EMOTIONAL_SALIENCE_OPTIONS.minRelativeIntensity,
  },
  outcomeLedger: {
    enabled: true,
    intervalMinutes: 60,
    lookbackMs: 604_800_000,
    maxRowsPerPass: 0,
    publicationChunkSize: DEFAULTS.steward.outcomePublicationChunkSize,
    matchWindowMs: 1_800_000,
    retentionDays: 0,
  },
  expectations: {
    enabled: true,
    intervalMinutes: 60,
    lookbackMinutes: 70,
    dueLeadMinutes: 60,
    maxSessionsPerRun: 0,
    maxCharsPerSession: 0,
    timeoutMs: 0,
    excludeChatTypes: ["direct"],
    extract: true,
    blockerAutoExpireMinutes: 4320,
    undatedExpireMinutes: 20160,
    overdueGraceMinutes: 10080,
    decisionResolveChatTypes: ["workspace", "channel"],
    decisionResolveMinConfidence: 0.85,
    decisionResolveTimeoutMs: 15_000,
    decisionBatchSize: 24,
    mirrorSelfWork: true,
    signalBridge: true,
  },
  crystals: { enabled: true, ...CRYSTALS_DEFAULTS, allowedCorpora: [...CRYSTALS_DEFAULTS.allowedCorpora] },
  overnight: {
    enabled: true,
    intervalMinutes: 720,
    voltaireEnabled: true,
    postmortemsEnabled: true,
    includeResponseExcerpts: DEFAULTS.steward.overnightIncludeResponseExcerpts,
    maxExcerptChars: DEFAULTS.steward.overnightMaxExcerptChars,
    preAnswerEnabled: true,
    lookbackDays: 30,
    minRecurrence: 2,
    lookaheadMinutes: 720,
    maxVoltairePerRun: 5,
    maxPostmortemsPerRun: 5,
    maxPreAnswersPerRun: 3,
    minConfidence: "medium",
    recallChatTypes: ["channel", "group"],
    saveDerivedObservations: true,
    writeDailyLogNotes: true,
    dailyLogChatTypes: ["workspace", "channel"],
    dailyLogCorpora: ["memory", "knowledge"],
    dailyLogMaxSources: DEFAULTS.steward.overnightDailyLogMaxSources,
    minReinvestigateMinutes: 1440,
    timeoutMs: 0,
  },
  skills: {
    enabled: true, ...SKILLS_DEFAULTS, allowedCorpora: [...SKILLS_DEFAULTS.allowedCorpora],
    allowedAudiences: [...SKILLS_DEFAULTS.allowedAudiences], allowedChatTypes: [...SKILLS_DEFAULTS.allowedChatTypes],
    autoApplyKinds: [...SKILLS_DEFAULTS.autoApplyKinds],
  },
  maintenance: { enabled: true, ...MAINTENANCE_DEFAULTS },
};

function section(value: unknown = {}, defaults: object, label: string, optional: string[] = []) {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(defaults, key) && !optional.includes(key)) throw new Error(`Unknown ${label} property: ${key}`);
  }
  return { ...defaults, ...value };
}

function integer(value: unknown, min: number, key: string, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`steward.${key} must be an integer >= ${min}` +
      (max < Number.MAX_SAFE_INTEGER ? ` and <= ${max}` : ""));
  }
  return value;
}
function numberBetweenZeroAnd(max: number, value: unknown, key: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new Error(`steward.${key} must be a number between 0 and ${max}`);
  }
  return value;
}
const unitInterval = (value: unknown, key: string) => numberBetweenZeroAnd(1, value, key);
/** Percentage-point gate (`-100..100`). */
function percentagePoints(value: unknown, key: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < -100 || value > 100) {
    throw new Error(`steward.${key} must be a number between -100 and 100`);
  }
  return value;
}
/** Inside Out intensity scale, 0 (none) to 3 (overwhelming). */
const intensity = (value: unknown, key: string) => numberBetweenZeroAnd(3, value, key);
function boolean(value: unknown, label: string) {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}
function oneOf<T>(allowed: readonly T[], value: unknown, key: string): T {
  const matched = allowed.find(entry => entry === value);
  if (matched === undefined) throw new Error(`Invalid steward.${key}`);
  return matched;
}
/** De-duplicated, in first-seen order; every entry must be one of `allowed`. */
function enumList<T>(allowed: readonly T[], value: unknown, key: string): T[] {
  if (!Array.isArray(value)) throw new Error(`steward.${key} must be an array`);
  const out: T[] = [];
  for (const entry of value) {
    const matched = allowed.find(t => t === entry);
    if (matched === undefined) throw new Error(`Invalid steward.${key} entry`);
    if (!out.includes(matched)) out.push(matched);
  }
  return out;
}
const chatTypeList = (value: unknown, key: string): ChatType[] => enumList(chatTypes, value, key);
const expectationChatTypeList = (value: unknown, key: string): ExpectationChatType[] => enumList(expectationChatTypes, value, key);
function nameList(value: unknown, key: string, noun: string): string[] {
  if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && entry.trim())) {
    throw new Error(`steward.${key} must be an array of non-empty ${noun}`);
  }
  return [...new Set(value.map(entry => (entry as string).trim()))];
}
const corpusList = (value: unknown, key: string) => nameList(value, key, "corpus names");
function hour(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 23) {
    throw new Error(`steward.${key} must be an integer between 0 and 23`);
  }
  return value;
}
function text(value: unknown, key: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`steward.${key} must be a non-empty string`);
  return value.trim();
}
function absolutePath(value: unknown) {
  const path = text(value, "apiKeyFile");
  if (!isAbsolute(path)) throw new Error("steward.apiKeyFile must be an absolute path");
  return path;
}
function endpoint(value: unknown) {
  const url = typeof value === "string" && /^https?:\/\//iu.test(value) && !/[\s?#\\]/u.test(value) &&
    !value.split("/")[2]?.includes("@") && URL.canParse(value) ? new URL(value) : undefined;
  // Plain HTTP would expose the bearer credential: allow it for loopback only, matching decisionModel.endpoint.
  if (!url || url.username || url.password || !isHttpsOrLoopbackUrl(url)) {
    throw new Error("steward.endpoint must be an HTTPS (or loopback HTTP) URL without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/u, "");
}

function sectionFields(obj: Record<string, unknown>, prefix: string) {
  const path = (key: string) => `${prefix}.${key}`;
  return {
    bool: (key: string) => boolean(obj[key], `steward.${path(key)}`),
    int: (key: string, min = 0, max = Number.MAX_SAFE_INTEGER) => integer(obj[key], min, path(key), max),
    unit: (key: string) => unitInterval(obj[key], path(key)),
    intensity: (key: string) => intensity(obj[key], path(key)),
    pp: (key: string) => percentagePoints(obj[key], path(key)),
    hour: (key: string) => hour(obj[key], path(key)),
    oneOf: <T>(key: string, allowed: readonly T[]) => oneOf(allowed, obj[key], path(key)),
    enumList: <T>(key: string, allowed: readonly T[]) => enumList(allowed, obj[key], path(key)),
    chatTypes: (key: string) => chatTypeList(obj[key], path(key)),
    expectationChatTypes: (key: string) => expectationChatTypeList(obj[key], path(key)),
    corpora: (key: string) => corpusList(obj[key], path(key)),
    names: (key: string, noun: string) => nameList(obj[key], path(key), noun),
  };
}

function resolveProvider(value: unknown): StewardConfig["provider"] {
  const f = sectionFields(section(value, DEFAULT_STEWARD_CONFIG.provider, "steward.provider"), "provider");
  return {
    stream: f.bool("stream"),
    maxTransientRetries: f.int("maxTransientRetries"),
    maxConsecutiveFailures: f.int("maxConsecutiveFailures"),
    retryBaseMs: f.int("retryBaseMs", 0, MAX_TIMEOUT_MS),
    maxSchemaRetries: f.int("maxSchemaRetries"),
    maxResponseBytes: f.int("maxResponseBytes"),
  };
}

function resolveDeepThought(value: unknown): StewardDeepThoughtConfig {
  const d = section(value, DEFAULT_STEWARD_CONFIG.deepThought, "steward.deepThought", ["reasoning"]);
  const f = sectionFields(d, "deepThought");
  const reasoning = d.reasoning === undefined ? undefined : f.oneOf("reasoning", efforts);
  return {
    enabled: f.bool("enabled"),
    maxTurns: f.int("maxTurns"),
    maxToolCalls: f.int("maxToolCalls"),
    maxConcurrent: f.int("maxConcurrent"),
    timeoutMs: f.int("timeoutMs"),
    syncWaitMs: f.int("syncWaitMs"),
    jobRetentionMs: f.int("jobRetentionMs"),
    wrapUpReserveMs: f.int("wrapUpReserveMs"),
    maxToolResultChars: f.int("maxToolResultChars"),
    maxInputTokens: f.int("maxInputTokens"),
    searchRanking: f.oneOf("searchRanking", searchRankings),
    searchMinUsefulness: f.unit("searchMinUsefulness"),
    defaultSearchResults: f.int("defaultSearchResults", 1),
    maxSnippetChars: f.int("maxSnippetChars"),
    maxQuoteChars: f.int("maxQuoteChars"),
    maxPeopleMatches: f.int("maxPeopleMatches"),
    ...(reasoning ? { reasoning } : {}),
  };
}

function resolvePeopleShadow(value: unknown): StewardPeopleShadowConfig {
  const p = section(value, DEFAULT_STEWARD_CONFIG.peopleShadow, "steward.peopleShadow", ["includeInteractionLearning"]);
  const f = sectionFields(p, "peopleShadow");
  return {
    enabled: f.bool("enabled"),
    mode: f.oneOf("mode", peopleModes),
    intervalMinutes: f.int("intervalMinutes", 1),
    maxItemsPerRun: f.int("maxItemsPerRun"),
    timeoutMs: f.int("timeoutMs"),
    minConfidence: f.oneOf("minConfidence", confidences),
    maxHandles: f.int("maxHandles"),
    maxExcerptChars: f.int("maxExcerptChars"),
    maxExportBytes: f.int("maxExportBytes"),
    ...(p.includeInteractionLearning === undefined ? {} : { includeInteractionLearning: f.bool("includeInteractionLearning") }),
    maxNewClaimsPerPerson: f.int("maxNewClaimsPerPerson"),
    maxInteractionHandles: f.int("maxInteractionHandles"),
    includeResponseAudit: f.bool("includeResponseAudit"),
  };
}

function resolveCaptainsLog(value: unknown): StewardCaptainsLogConfig {
  const f = sectionFields(section(value, DEFAULT_STEWARD_CONFIG.captainsLog, "steward.captainsLog"), "captainsLog");
  return {
    enabled: f.bool("enabled"),
    intervalMinutes: f.int("intervalMinutes", 1),
    lookbackMinutes: f.int("lookbackMinutes"),
    maxSessionsPerRun: f.int("maxSessionsPerRun"),
    maxCharsPerSession: f.int("maxCharsPerSession"),
    maxExistingLogChars: f.int("maxExistingLogChars"),
    timeoutMs: f.int("timeoutMs"),
    excludeChatTypes: f.chatTypes("excludeChatTypes"),
    dailyLogChatTypes: f.expectationChatTypes("dailyLogChatTypes"),
    includeEmotionalSalience: f.bool("includeEmotionalSalience"),
    minSalienceScore: f.unit("minSalienceScore"),
    minAbsoluteIntensity: f.intensity("minAbsoluteIntensity"),
    minRelativeIntensity: f.intensity("minRelativeIntensity"),
  };
}

function resolveOutcomeLedger(value: unknown): StewardOutcomeLedgerConfig {
  const o = section(value, DEFAULT_STEWARD_CONFIG.outcomeLedger, "steward.outcomeLedger", ["lateEvidenceRescanMs"]);
  const f = sectionFields(o, "outcomeLedger");
  return {
    enabled: f.bool("enabled"),
    intervalMinutes: f.int("intervalMinutes", 1),
    lookbackMs: f.int("lookbackMs"),
    maxRowsPerPass: f.int("maxRowsPerPass"),
    publicationChunkSize: f.int("publicationChunkSize", 1),
    matchWindowMs: f.int("matchWindowMs", 1),
    retentionDays: f.int("retentionDays"),
    ...(o.lateEvidenceRescanMs === undefined ? {} : { lateEvidenceRescanMs: f.int("lateEvidenceRescanMs") }),
  };
}

/** Retired keys accepted for backward compatibility with existing node configs; ignored unless aliased below. */
const DEPRECATED_EXPECTATION_KEYS = [
  "sweepAfterMinutes", "maxSweepItems", "sweepBatchSize", "maxSweepEvidenceChars", "workspaceSweepChatTypes",
  "sweep", "captainsLogDecisionResolve", "captainsLogResolveChatTypes", "captainsLogResolveMinConfidence",
  "captainsLogResolveTimeoutMs", "maxVerifyAttempts",
];

function resolveExpectations(value: unknown): StewardExpectationsConfig {
  const raw = isRecord(value) ? value : {};
  const e = section(value, DEFAULT_STEWARD_CONFIG.expectations, "steward.expectations", DEPRECATED_EXPECTATION_KEYS);
  const f = sectionFields(e, "expectations");
  for (const key of ["sweepAfterMinutes", "maxSweepItems", "sweepBatchSize", "maxSweepEvidenceChars", "maxVerifyAttempts"] as const) {
    if (raw[key] !== undefined) f.int(key);
  }
  for (const key of ["sweep", "captainsLogDecisionResolve"] as const) {
    if (raw[key] !== undefined) f.bool(key);
  }
  if (raw.workspaceSweepChatTypes !== undefined) f.chatTypes("workspaceSweepChatTypes");
  const legacyChatTypes = raw.captainsLogResolveChatTypes !== undefined ? f.expectationChatTypes("captainsLogResolveChatTypes") : undefined;
  const legacyMinConf = raw.captainsLogResolveMinConfidence !== undefined ? f.unit("captainsLogResolveMinConfidence") : undefined;
  const legacyTimeout = raw.captainsLogResolveTimeoutMs !== undefined ? f.int("captainsLogResolveTimeoutMs") : undefined;
  return {
    enabled: f.bool("enabled"),
    intervalMinutes: f.int("intervalMinutes", 1),
    lookbackMinutes: f.int("lookbackMinutes"),
    dueLeadMinutes: f.int("dueLeadMinutes"),
    maxSessionsPerRun: f.int("maxSessionsPerRun"),
    maxCharsPerSession: f.int("maxCharsPerSession"),
    timeoutMs: f.int("timeoutMs"),
    excludeChatTypes: f.chatTypes("excludeChatTypes"),
    extract: f.bool("extract"),
    blockerAutoExpireMinutes: f.int("blockerAutoExpireMinutes"),
    undatedExpireMinutes: f.int("undatedExpireMinutes"),
    overdueGraceMinutes: f.int("overdueGraceMinutes"),
    decisionResolveChatTypes: raw.decisionResolveChatTypes === undefined && legacyChatTypes !== undefined
      ? legacyChatTypes : f.expectationChatTypes("decisionResolveChatTypes"),
    decisionResolveMinConfidence: raw.decisionResolveMinConfidence === undefined && legacyMinConf !== undefined
      ? legacyMinConf : f.unit("decisionResolveMinConfidence"),
    decisionResolveTimeoutMs: raw.decisionResolveTimeoutMs === undefined && legacyTimeout !== undefined
      ? legacyTimeout : f.int("decisionResolveTimeoutMs"),
    decisionBatchSize: f.int("decisionBatchSize"),
    mirrorSelfWork: f.bool("mirrorSelfWork"),
    signalBridge: f.bool("signalBridge"),
  };
}

function resolveCrystals(value: unknown): StewardCrystalsConfig {
  const f = sectionFields(section(value, DEFAULT_STEWARD_CONFIG.crystals, "steward.crystals"), "crystals");
  return {
    enabled: f.bool("enabled"),
    intervalMinutes: f.int("intervalMinutes", 1),
    reclusterMinIntervalMinutes: f.int("reclusterMinIntervalMinutes"),
    autoRecluster: f.bool("autoRecluster"),
    minClusterSize: f.int("minClusterSize", 1),
    minDistinctSources: f.int("minDistinctSources"),
    minClusterWorthiness: f.unit("minClusterWorthiness"),
    maxClustersPerRun: f.int("maxClustersPerRun"),
    maxMembersPerCluster: f.int("maxMembersPerCluster"),
    readPageSize: f.int("readPageSize"),
    stmStaleAfterMinutes: f.int("stmStaleAfterMinutes"),
    autoPromoteLtm: f.bool("autoPromoteLtm"),
    ltmPromoteMinHelped: f.int("ltmPromoteMinHelped"),
    ltmPromoteMinHits: f.int("ltmPromoteMinHits"),
    allowedCorpora: f.corpora("allowedCorpora"),
    timeoutMs: f.int("timeoutMs"),
    prioritizeEmotionalSalience: f.bool("prioritizeEmotionalSalience"),
  };
}

function resolveOvernight(value: unknown): StewardOvernightConfig {
  const on = section(value, DEFAULT_STEWARD_CONFIG.overnight, "steward.overnight", ["quietHoursStartHour", "quietHoursEndHour"]);
  if ((on.quietHoursStartHour === undefined) !== (on.quietHoursEndHour === undefined)) {
    throw new Error("steward.overnight.quietHoursStartHour and quietHoursEndHour must be set together");
  }
  const f = sectionFields(on, "overnight");
  return {
    enabled: f.bool("enabled"),
    intervalMinutes: f.int("intervalMinutes", 1),
    ...(on.quietHoursStartHour === undefined ? {} : {
      quietHoursStartHour: f.hour("quietHoursStartHour"),
      quietHoursEndHour: f.hour("quietHoursEndHour"),
    }),
    voltaireEnabled: f.bool("voltaireEnabled"),
    postmortemsEnabled: f.bool("postmortemsEnabled"),
    includeResponseExcerpts: f.bool("includeResponseExcerpts"),
    maxExcerptChars: f.int("maxExcerptChars"),
    preAnswerEnabled: f.bool("preAnswerEnabled"),
    lookbackDays: f.int("lookbackDays"),
    minRecurrence: f.int("minRecurrence", 1),
    lookaheadMinutes: f.int("lookaheadMinutes"),
    maxVoltairePerRun: f.int("maxVoltairePerRun"),
    maxPostmortemsPerRun: f.int("maxPostmortemsPerRun"),
    maxPreAnswersPerRun: f.int("maxPreAnswersPerRun"),
    minConfidence: f.oneOf("minConfidence", confidences),
    recallChatTypes: f.chatTypes("recallChatTypes"),
    saveDerivedObservations: f.bool("saveDerivedObservations"),
    writeDailyLogNotes: f.bool("writeDailyLogNotes"),
    dailyLogChatTypes: f.expectationChatTypes("dailyLogChatTypes"),
    dailyLogCorpora: f.corpora("dailyLogCorpora"),
    dailyLogMaxSources: f.int("dailyLogMaxSources"),
    minReinvestigateMinutes: f.int("minReinvestigateMinutes"),
    timeoutMs: f.int("timeoutMs"),
  };
}

function resolveSkills(value: unknown): StewardSkillsConfig {
  const f = sectionFields(section(value, DEFAULT_STEWARD_CONFIG.skills, "steward.skills"), "skills");
  return {
    enabled: f.bool("enabled"),
    intervalMinutes: f.int("intervalMinutes", 1),
    lookbackDays: f.int("lookbackDays"),
    enableDescriptionOptimizer: f.bool("enableDescriptionOptimizer"),
    enablePitfallPatches: f.bool("enablePitfallPatches"),
    enableNewSkills: f.bool("enableNewSkills"),
    minSamplesPerSkill: f.int("minSamplesPerSkill"),
    minRecallGainPp: f.pp("minRecallGainPp"),
    maxFalseActivationPp: f.pp("maxFalseActivationPp"),
    maxCriticalRegressions: f.int("maxCriticalRegressions"),
    minPositivesEvaluated: f.int("minPositivesEvaluated"),
    minNegativesEvaluated: f.int("minNegativesEvaluated"),
    maxReplayFailureRate: f.unit("maxReplayFailureRate"),
    maxDescriptionsPerRun: f.int("maxDescriptionsPerRun"),
    maxPitfallsPerRun: f.int("maxPitfallsPerRun"),
    maxNewSkillsPerRun: f.int("maxNewSkillsPerRun"),
    maxReplayExamples: f.int("maxReplayExamples"),
    replayConcurrency: f.int("replayConcurrency"),
    replayTimeoutMs: f.int("replayTimeoutMs"),
    replayMinUsefulness: f.unit("replayMinUsefulness"),
    minPitfallEvidence: f.int("minPitfallEvidence", 1),
    maxEvidencePerSkill: f.int("maxEvidencePerSkill"),
    maxEvidenceChars: f.int("maxEvidenceChars"),
    maxSkillBodyChars: f.int("maxSkillBodyChars"),
    maxDescriptionChars: f.int("maxDescriptionChars"),
    allowedCorpora: f.corpora("allowedCorpora"),
    allowedAudiences: f.names("allowedAudiences", 'audience keys ("*" = any)'),
    allowedChatTypes: f.enumList("allowedChatTypes", skillReplayChatTypes),
    newSkillMinHits: f.int("newSkillMinHits"),
    newSkillMinBrightness: f.unit("newSkillMinBrightness"),
    coverageMinOverlap: f.unit("coverageMinOverlap"),
    timeoutMs: f.int("timeoutMs"),
    autoApplyEnabled: f.bool("autoApplyEnabled"),
    autoApplyKinds: f.enumList("autoApplyKinds", SKILL_PROPOSAL_KINDS),
    autoApplyMaxPerRun: f.int("autoApplyMaxPerRun"),
  };
}

function resolveMaintenance(value: unknown): StewardMaintenanceConfig {
  const f = sectionFields(section(value, DEFAULT_STEWARD_CONFIG.maintenance, "steward.maintenance"), "maintenance");
  return {
    enabled: f.bool("enabled"),
    intervalMinutes: f.int("intervalMinutes", 1),
    maxTasksPerRun: f.int("maxTasksPerRun"),
    maxTaskAttempts: f.int("maxTaskAttempts"),
    maxContextChars: f.int("maxContextChars"),
    timeoutMs: f.int("timeoutMs"),
    autoAuditQuality: f.bool("autoAuditQuality"),
    auditMaxPagesPerRun: f.int("auditMaxPagesPerRun"),
  };
}

export function resolveStewardConfig(value: unknown): StewardConfig {
  const c = section(value, DEFAULT_STEWARD_CONFIG, "steward", ["apiKey", "apiKeyFile"]);
  const w = section(c.work, DEFAULT_STEWARD_CONFIG.work, "steward.work");
  const reasoning = oneOf(efforts, c.reasoning, "reasoning");
  const apiKey = c.apiKey === undefined ? undefined : text(c.apiKey, "apiKey");
  if (apiKey && /\s/u.test(apiKey)) throw new Error("steward.apiKey must not contain whitespace");
  return {
    enabled: boolean(c.enabled, "steward.enabled"), model: text(c.model, "model"), reasoning, endpoint: endpoint(c.endpoint),
    ...(apiKey ? { apiKey } : {}), ...(c.apiKeyFile === undefined ? {} : { apiKeyFile: absolutePath(c.apiKeyFile) }),
    maxActiveBackground: integer(c.maxActiveBackground, 0, "maxActiveBackground"),
    maxPassMinutes: integer(c.maxPassMinutes, 0, "maxPassMinutes"),
    shutdownGraceMs: integer(c.shutdownGraceMs, 0, "shutdownGraceMs", MAX_TIMEOUT_MS),
    work: { maxStrikes: integer(w.maxStrikes, 0, "work.maxStrikes") },
    provider: resolveProvider(c.provider),
    deepThought: resolveDeepThought(c.deepThought),
    peopleShadow: resolvePeopleShadow(c.peopleShadow),
    captainsLog: resolveCaptainsLog(c.captainsLog),
    outcomeLedger: resolveOutcomeLedger(c.outcomeLedger),
    expectations: resolveExpectations(c.expectations),
    crystals: resolveCrystals(c.crystals),
    overnight: resolveOvernight(c.overnight),
    skills: resolveSkills(c.skills),
    maintenance: resolveMaintenance(c.maintenance),
  };
}

/**
 * Bind the runner's resolveApiKey callback to its destination. Never inherit another origin's key. Explicit
 * `steward.apiKey`/`apiKeyFile` win (a missing file stays fail-closed). A same-origin endpoint shares the
 * `decisionModel` credential path. A different origin with a host lookup (OODA) resolves its own: the ambient
 * Codex key only when the Steward endpoint is the Codex origin, then the host's provider key for the Steward
 * endpoint. Without a host lookup (OpenClaw, older OODA) a different origin still resolves nothing.
 */
export async function resolveStewardCredential(config: StewardConfig, decision: DecisionModelPluginConfig,
  hostCredential?: HostDecisionCredential) {
  if (config.apiKey !== undefined || config.apiKeyFile !== undefined) return resolveDecisionCredential(config);
  if (!config.enabled) return undefined;
  if (sharesDecisionCredential(decision, { endpoint: config.endpoint })) {
    return resolveDecisionCredential({ ...decision, enabled: true }, hostCredential);
  }
  return hostCredential ? resolveDecisionCredential({ enabled: true, endpoint: config.endpoint }, hostCredential) : undefined;
}
