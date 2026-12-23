import { resolveDecisionCredential, sharesDecisionCredential } from "./decision-client.js";
import { isAbsolute } from "node:path";
import { DEFAULT_EMOTIONAL_SALIENCE_OPTIONS } from "./emotional-salience.js";
import { isHttpsOrLoopbackUrl, isRecord } from "./guards.js";
import { MAX_TIMEOUT_MS } from "./long-timer.js";
import { CRYSTALS_DEFAULTS } from "./steward-crystals.js";
import { MAINTENANCE_DEFAULTS } from "./steward-maintenance.js";
import { SKILLS_DEFAULTS } from "./steward-skills.js";
import { SKILL_PROPOSAL_KINDS } from "./skill-proposals-store.js";
import { DEFAULTS } from "./defaults.js";
const efforts = ["off", "minimal", "low", "medium", "high", "xhigh"];
const searchRankings = ["retrieval", "decision"];
const peopleModes = ["publish", "shadow"];
const confidences = ["high", "medium", "low"];
const chatTypes = ["channel", "group", "direct"];
const expectationChatTypes = ["workspace", "channel", "group", "direct"];
/** `recall_queries.chat_type` values a skills replay may quote; `"unknown"` covers rows recorded without one. */
const skillReplayChatTypes = ["workspace", "channel", "group", "direct", "unknown"];
const DEFAULT_STEWARD_CONFIG = {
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
function section(value = {}, defaults, label, optional = []) {
    if (!isRecord(value))
        throw new Error(`${label} must be an object`);
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(defaults, key) && !optional.includes(key))
            throw new Error(`Unknown ${label} property: ${key}`);
    }
    return { ...defaults, ...value };
}
function integer(value, min, key, max = Number.MAX_SAFE_INTEGER) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`steward.${key} must be an integer >= ${min}` +
            (max < Number.MAX_SAFE_INTEGER ? ` and <= ${max}` : ""));
    }
    return value;
}
function numberBetweenZeroAnd(max, value, key) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
        throw new Error(`steward.${key} must be a number between 0 and ${max}`);
    }
    return value;
}
const unitInterval = (value, key) => numberBetweenZeroAnd(1, value, key);
/** Percentage-point gate (`-100..100`). */
function percentagePoints(value, key) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < -100 || value > 100) {
        throw new Error(`steward.${key} must be a number between -100 and 100`);
    }
    return value;
}
/** Inside Out intensity scale, 0 (none) to 3 (overwhelming). */
const intensity = (value, key) => numberBetweenZeroAnd(3, value, key);
function boolean(value, label) {
    if (typeof value !== "boolean")
        throw new Error(`${label} must be a boolean`);
    return value;
}
function oneOf(allowed, value, key) {
    const matched = allowed.find(entry => entry === value);
    if (matched === undefined)
        throw new Error(`Invalid steward.${key}`);
    return matched;
}
/** De-duplicated, in first-seen order; every entry must be one of `allowed`. */
function enumList(allowed, value, key) {
    if (!Array.isArray(value))
        throw new Error(`steward.${key} must be an array`);
    const out = [];
    for (const entry of value) {
        const matched = allowed.find(t => t === entry);
        if (matched === undefined)
            throw new Error(`Invalid steward.${key} entry`);
        if (!out.includes(matched))
            out.push(matched);
    }
    return out;
}
const chatTypeList = (value, key) => enumList(chatTypes, value, key);
const expectationChatTypeList = (value, key) => enumList(expectationChatTypes, value, key);
function nameList(value, key, noun) {
    if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && entry.trim())) {
        throw new Error(`steward.${key} must be an array of non-empty ${noun}`);
    }
    return [...new Set(value.map(entry => entry.trim()))];
}
const corpusList = (value, key) => nameList(value, key, "corpus names");
function hour(value, key) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 23) {
        throw new Error(`steward.${key} must be an integer between 0 and 23`);
    }
    return value;
}
function text(value, key) {
    if (typeof value !== "string" || !value.trim())
        throw new Error(`steward.${key} must be a non-empty string`);
    return value.trim();
}
function absolutePath(value) {
    const path = text(value, "apiKeyFile");
    if (!isAbsolute(path))
        throw new Error("steward.apiKeyFile must be an absolute path");
    return path;
}
function endpoint(value) {
    const url = typeof value === "string" && /^https?:\/\//iu.test(value) && !/[\s?#\\]/u.test(value) &&
        !value.split("/")[2]?.includes("@") && URL.canParse(value) ? new URL(value) : undefined;
    // Plain HTTP would expose the bearer credential: allow it for loopback only, matching decisionModel.endpoint.
    if (!url || url.username || url.password || !isHttpsOrLoopbackUrl(url)) {
        throw new Error("steward.endpoint must be an HTTPS (or loopback HTTP) URL without credentials, query or fragment");
    }
    return url.href.replace(/\/+$/u, "");
}
function sectionFields(obj, prefix) {
    const path = (key) => `${prefix}.${key}`;
    return {
        bool: (key) => boolean(obj[key], `steward.${path(key)}`),
        int: (key, min = 0, max = Number.MAX_SAFE_INTEGER) => integer(obj[key], min, path(key), max),
        unit: (key) => unitInterval(obj[key], path(key)),
        intensity: (key) => intensity(obj[key], path(key)),
        pp: (key) => percentagePoints(obj[key], path(key)),
        hour: (key) => hour(obj[key], path(key)),
        oneOf: (key, allowed) => oneOf(allowed, obj[key], path(key)),
        enumList: (key, allowed) => enumList(allowed, obj[key], path(key)),
        chatTypes: (key) => chatTypeList(obj[key], path(key)),
        expectationChatTypes: (key) => expectationChatTypeList(obj[key], path(key)),
        corpora: (key) => corpusList(obj[key], path(key)),
        names: (key, noun) => nameList(obj[key], path(key), noun),
    };
}
function resolveProvider(value) {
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
function resolveDeepThought(value) {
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
function resolvePeopleShadow(value) {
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
function resolveCaptainsLog(value) {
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
function resolveOutcomeLedger(value) {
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
function resolveExpectations(value) {
    const raw = isRecord(value) ? value : {};
    const e = section(value, DEFAULT_STEWARD_CONFIG.expectations, "steward.expectations", DEPRECATED_EXPECTATION_KEYS);
    const f = sectionFields(e, "expectations");
    for (const key of ["sweepAfterMinutes", "maxSweepItems", "sweepBatchSize", "maxSweepEvidenceChars", "maxVerifyAttempts"]) {
        if (raw[key] !== undefined)
            f.int(key);
    }
    for (const key of ["sweep", "captainsLogDecisionResolve"]) {
        if (raw[key] !== undefined)
            f.bool(key);
    }
    if (raw.workspaceSweepChatTypes !== undefined)
        f.chatTypes("workspaceSweepChatTypes");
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
function resolveCrystals(value) {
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
function resolveOvernight(value) {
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
function resolveSkills(value) {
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
function resolveMaintenance(value) {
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
export function resolveStewardConfig(value) {
    const c = section(value, DEFAULT_STEWARD_CONFIG, "steward", ["apiKey", "apiKeyFile"]);
    const w = section(c.work, DEFAULT_STEWARD_CONFIG.work, "steward.work");
    const reasoning = oneOf(efforts, c.reasoning, "reasoning");
    const apiKey = c.apiKey === undefined ? undefined : text(c.apiKey, "apiKey");
    if (apiKey && /\s/u.test(apiKey))
        throw new Error("steward.apiKey must not contain whitespace");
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
export async function resolveStewardCredential(config, decision, hostCredential) {
    if (config.apiKey !== undefined || config.apiKeyFile !== undefined)
        return resolveDecisionCredential(config);
    if (!config.enabled)
        return undefined;
    if (sharesDecisionCredential(decision, { endpoint: config.endpoint })) {
        return resolveDecisionCredential({ ...decision, enabled: true }, hostCredential);
    }
    return hostCredential ? resolveDecisionCredential({ enabled: true, endpoint: config.endpoint }, hostCredential) : undefined;
}
