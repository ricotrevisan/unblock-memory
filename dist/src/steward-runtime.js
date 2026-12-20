var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { noul } from "@unblocklabs/decisions";
import { decideWithModel, resolveDecisionCredential } from "./decision-client.js";
import { runDeepThoughtInvestigation } from "./deep-thought.js";
import { DEFAULTS } from "./defaults.js";
import { EXPECTATION_STATUSES, ExpectationsStore } from "./expectations-store.js";
import { readFleetCommonsEntries, summarizeFleetCommons } from "./fleet-commons.js";
import { buildNodeBriefSnapshot, buildNodeTelemetrySnapshot, formatPrometheusMetrics, pushNodeSnapshot, renderFleetMorningBrief, } from "./fleet-organism.js";
import { CRYSTAL_TIERS, listCrystals, MemoryCrystalsStore, summarizeCrystals } from "./memory-crystals.js";
import { hasMemoryTable, openMemoryPreview, tableExists } from "./memory-database.js";
import { OUTCOME_LEDGER_KIND, runOutcomeLedgerPass, summarizeOutcomeMetrics } from "./outcome-ledger.js";
import { PeopleStore, peopleStoreOptions } from "./people-database.js";
import { syncStaleSlackDirectories } from "./people-directory.js";
import { reconcilePeopleTodos } from "./people-todos-consumer.js";
import { responseCohort } from "./response-audit.js";
import { resolveTimezone } from "./session-projector.js";
import { applyApprovedProposal, listSkillProposals, revertAppliedProposal, reviewSkillProposal, SKILL_PROPOSAL_KINDS, SKILL_PROPOSAL_STATUSES, SkillProposalError, summarizeSkillProposals, } from "./skill-proposals-store.js";
import { resolveSources } from "./sources.js";
import { CAPTAINS_LOG_KIND, runCaptainsLogPass } from "./steward-captains-log.js";
import { CRYSTAL_WORTHINESS_QUESTION, CRYSTALS_KIND, runCrystalsPass } from "./steward-crystals.js";
import { EXPECTATIONS_KIND, runExpectationsPass, } from "./steward-expectations.js";
import { buildPeopleShadowReport, runPeopleShadowPass, PEOPLE_SHADOW_KIND, } from "./steward-people-shadow.js";
import { listShortfallPostmortems, listVoltaireShifts, OVERNIGHT_KIND, overnightLocalParts, runOvernightThinkingPass, summarizeOvernightThinking, withinQuietHours, } from "./steward-overnight.js";
import { drainTranscriptWorkers } from "./steward-transcript.js";
import { MAINTENANCE_KIND, runStewardMaintenancePass, } from "./steward-maintenance.js";
import { autoApplySkillProposals, runStewardSkillsPass, SKILLS_WORK_KIND, } from "./steward-skills.js";
import { afterStartupJitter } from "./startup-jitter.js";
/* ═════════════════════════ Background semaphore ═════════════════════════ */
const BACKGROUND_SLOTS = Symbol.for("unblock-memory.steward.backgroundSlots");
function slots() {
    const global = globalThis;
    global[BACKGROUND_SLOTS] ??= { active: 0 };
    return global[BACKGROUND_SLOTS];
}
/** Process-wide (all agents, all plugin instances) background Steward slot; returns a one-shot release or undefined at capacity. */
export function tryAcquireBackgroundSlot(maxActive) {
    const state = slots();
    if (maxActive > 0 && state.active >= maxActive)
        return undefined;
    state.active += 1;
    let released = false;
    return () => {
        if (released)
            return;
        released = true;
        state.active = Math.max(0, state.active - 1);
        const waiting = [...state.waiters ?? []];
        state.waiters?.clear();
        for (const wake of waiting)
            queueMicrotask(wake);
    };
}
export function activeBackgroundStewards() {
    return slots().active;
}
/** One Expectations pass, shared by the background tick and `memory-steward expectations --run`. */
function expectationsPassOptions(stewardConfig, base, runner, databasePath) {
    // Signal Bus verification settings belong to `ooda-signals-bridge`, not this pass.
    const { enabled: _enabled, decisionResolveChatTypes: _resolveChatTypes, decisionResolveMinConfidence: _resolveMinConfidence, decisionResolveTimeoutMs: _resolveTimeoutMs, decisionBatchSize: _decisionBatchSize, signalBridge: _signalBridge, ...tuning } = stewardConfig.expectations;
    return {
        ...base,
        ...tuning,
        maxConsecutiveFailures: stewardConfig.provider.maxConsecutiveFailures,
        maxPassMinutes: stewardConfig.maxPassMinutes,
        // Without a runner the pass is deterministic-only and never reads transcripts.
        ...(runner ? { runner, databasePath: databasePath() } : {}),
    };
}
/** One Captain's Log pass, shared by the background tick and the `captains-log` CLI. */
function captainsLogPassOptions(stewardConfig, base, pluginConfig) {
    const { enabled: _enabled, ...tuning } = stewardConfig.captainsLog;
    return {
        ...base,
        ...tuning,
        maxConsecutiveFailures: stewardConfig.provider.maxConsecutiveFailures,
        maxPassMinutes: stewardConfig.maxPassMinutes,
        ...(pluginConfig ? { baselineMinInteractions: pluginConfig.insideOut.baselineMinInteractions } : {}),
    };
}
/** Analysis adapter over one agent's memory manager. `recluster` is offered only with a configured analysis worker. */
function crystalsAnalysis(manager, analysisExecutable) {
    return {
        listClusters: (limit, offset) => manager.listClusters(limit, offset),
        fetchCluster: ({ clusterId, memberLimit, sort, offset }) => manager.fetchCluster({
            clusterId, ...(memberLimit !== undefined ? { topK: memberLimit } : {}), ...(sort ? { sort } : {}),
            ...(offset !== undefined ? { offset } : {}),
        }),
        ...(manager.withClusterReader ? { withClusterReader: (fn) => manager.withClusterReader(fn) } : {}),
        ...(analysisExecutable ? { recluster: (signal) => manager.recluster(undefined, signal) } : {}),
    };
}
const crystalWorthiness = { worthy: noul({ question: CRYSTAL_WORTHINESS_QUESTION }) };
/** One Crystals pass, shared by the background tick and `memory-steward crystals --run`. */
function crystalsPassOptions(stewardConfig, base, runner, manager, analysisExecutable, pluginConfig, hostCredential) {
    const config = stewardConfig.crystals;
    const decision = pluginConfig?.decisionModel;
    let credential;
    const { enabled: _enabled, ltmPromoteMinHelped: _unsupported, ...tuning } = config;
    return {
        ...base,
        ...tuning,
        maxConsecutiveFailures: stewardConfig.provider.maxConsecutiveFailures,
        maxPassMinutes: stewardConfig.maxPassMinutes,
        ...(stewardConfig.model ? { modelId: stewardConfig.model } : {}),
        analysis: crystalsAnalysis(manager, analysisExecutable),
        corpusForCollection: collection => manager.corpusForCollection(collection),
        // Without a runner nothing can be synthesized, so never pay for a recluster; decay and promotion still run.
        autoRecluster: config.autoRecluster && runner !== undefined,
        baselineMinInteractions: pluginConfig?.insideOut.baselineMinInteractions,
        syntheticInput: pluginConfig?.syntheticInput,
        ...(decision?.enabled && config.minClusterWorthiness > 0 ? {
            async clusterGate(previews, signal) {
                const apiKey = await (credential ??= resolveDecisionCredential(decision, hostCredential).catch(() => undefined));
                if (!apiKey || signal.aborted)
                    return undefined;
                const result = await decideWithModel({ apiKey, endpoint: decision.endpoint, model: decision.model,
                    timeoutMs: decision.timeoutMs || undefined, signal }, { members: previews }, crystalWorthiness, { validateModel: false });
                return result.answers.worthy.noul;
            },
        } : {}),
        ...(runner ? { runner } : {}),
    };
}
/** `deep_thought` cites `qmd://<collection>/<path>`; Overnight anchors want the trusted corpus name too. */
function overnightCitation(citation, manager) {
    const collection = /^qmd:\/\/([^/]+)\//u.exec(citation.source)?.[1];
    const corpus = collection ? manager.corpusForCollection(collection) : undefined;
    return { ...citation, ...(corpus ? { corpus } : {}) };
}
/**
 * Fresh (cache-bypassing) headless `deep_thought` under the candidate's own audience and corpora. It never saves or
 * supersedes a `derived_observations` row itself (`skipSave`): the Overnight pass commits the verified answer inside
 * the same fenced transaction as any Voltaire shift, so a lost fence leaves the prior conclusion untouched.
 */
function overnightInvestigate(deps, cfg, agentId, manager) {
    return async ({ question, corpora, audienceKey, signal }) => {
        const outcome = await runDeepThoughtInvestigation(deps, { cfg, agentId, question, audienceKey, corpora, skipSave: true,
            ...(signal ? { signal } : {}) });
        return {
            status: outcome.status,
            ...(outcome.answer !== undefined ? { answer: outcome.answer } : {}),
            ...(outcome.confidence !== undefined ? { confidence: outcome.confidence } : {}),
            citations: outcome.citations.map(citation => overnightCitation(citation, manager)),
            openQuestions: outcome.openQuestions,
            ...(outcome.unverifiedCitationsDropped !== undefined ? { unverifiedCitationsDropped: outcome.unverifiedCitationsDropped } : {}),
            ...(outcome.collectionGenerations ? { collectionGenerations: outcome.collectionGenerations } : {}),
            ...(outcome.derivedObservationId ? { derivedObservationId: outcome.derivedObservationId } : {}),
            ...(outcome.usage ? { usage: outcome.usage } : {}),
        };
    };
}
/**
 * The longest the scheduler ever sleeps between ticks. Node timers are 32-bit signed milliseconds (~24.8 days): a longer
 * `setInterval` delay silently overflows to 1 ms and busy-loops the gateway, so a 30-day `intervalMinutes` must never reach
 * the timer as-is. A tick only wakes the passes; each pass's own due time (`workDue` / the work-store claim) decides
 * whether it actually runs, so waking more often than a pass's interval never runs it early.
 */
const MAX_WAKE_INTERVAL_MS = 60 * 60_000;
/** True when a scheduled run-mode item is claimable now: absent, due, or holding an expired lease. */
function workDue(store, kind, scope, nowMs = Date.now()) {
    const item = store.get(kind, scope);
    if (!item)
        return true;
    if (item.status === "running")
        return item.leaseUntil <= nowMs;
    return (item.status === "pending" || item.status === "staged") && item.dueAt <= nowMs;
}
/** A not-due Crystals tick, reported without ever starting the agent's memory manager. */
function crystalsNotDue(store, agentId) {
    const item = store.get(CRYSTALS_KIND, agentId);
    return { status: item?.status === "running" ? "already_running" : "not_due", created: 0, revised: 0, skippedUnchanged: 0,
        skippedAudience: 0, promoted: 0, retired: 0, synthesized: 0, reclustered: false, errors: [],
        ...(item ? { nextDueAt: item.dueAt } : {}) };
}
/** One Overnight Thinking pass, shared by the background tick and `memory-steward overnight --run`. */
function overnightPassOptions(stewardConfig, base, runner, memory, workspaceDir) {
    const config = stewardConfig.overnight;
    const { manager, deepThought, cfg } = memory ?? {};
    // Quiet hours are present only when both are configured (the resolver omits them otherwise).
    const { enabled: _enabled, writeDailyLogNotes, ...tuning } = config;
    return {
        ...base,
        runner,
        ...tuning,
        maxConsecutiveFailures: stewardConfig.provider.maxConsecutiveFailures,
        maxPassMinutes: stewardConfig.maxPassMinutes,
        // Shifts anchor through the default writer: Memory Crystals' shared `recordCoreMemory` on its `core_memories` table.
        ...(manager ? { getCollectionGenerations: (corpora) => manager.getCollectionGenerations(corpora) } : {}),
        ...(manager?.currentCollectionGenerations ? { getPublicationGenerations: manager.currentCollectionGenerations.bind(manager) } : {}),
        ...(manager && deepThought && cfg ? { investigate: overnightInvestigate(deepThought, cfg, base.agentId, manager) } : {}),
        ...(writeDailyLogNotes ? { dailyLogDir: join(workspaceDir(), "memory") } : {}),
    };
}
/** A not-due Maintenance tick, reported without opening the QMD manager. */
function maintenanceNotDue(store, agentId) {
    const item = store.get(MAINTENANCE_KIND, agentId);
    return {
        status: item?.status === "running" ? "already_running" : "not_due",
        auditedPages: 0, tasksExamined: 0, resolved: 0, irrelevant: 0, deferred: 0, annotationsWritten: 0, modelCalls: 0, errors: [],
        ...(item ? { nextDueAt: item.dueAt } : {}),
    };
}
/** A not-due Skills tick, reported without ever listing the agent's skill catalog. */
function skillsNotDue(store, agentId) {
    const item = store.get(SKILLS_WORK_KIND, agentId);
    return { status: item?.status === "running" ? "already_running" : "not_due", descriptionUpdates: 0, pitfallPatches: 0, newSkills: 0,
        modelCalls: 0, replayJudgments: 0, proposals: [], rejected: [], errors: [], ...(item ? { nextDueAt: item.dueAt } : {}) };
}
/**
 * The production `scoreSkillCatalog` replay credential: the plugin's own `decisionModel` (endpoint, model, key). Undefined
 * (decisionModel disabled, or no key) makes the pass record `replay_unavailable` and skip description updates only.
 */
async function skillReplayDecision(pluginConfig, hostCredential) {
    const decision = pluginConfig?.decisionModel;
    if (!decision?.enabled)
        return undefined;
    const apiKey = await resolveDecisionCredential(decision, hostCredential).catch(() => undefined);
    return apiKey ? { apiKey, endpoint: decision.endpoint, model: decision.model } : undefined;
}
/** One Skills pass, shared by the background tick and `memory-steward skills --run`. */
function skillsPassOptions(stewardConfig, base, runner, catalog, decision, allowedSkillSources) {
    const config = stewardConfig.skills;
    const { enabled: _enabled, autoApplyEnabled: _aae, autoApplyKinds: _aak, autoApplyMaxPerRun: _aam, ...tuning } = config;
    return { ...base, ...tuning, maxConsecutiveFailures: stewardConfig.provider.maxConsecutiveFailures,
        maxPassMinutes: stewardConfig.maxPassMinutes, runner, catalog, ...(decision ? { decision } : {}), ...(allowedSkillSources ? { allowedSkillSources } : {}) };
}
/**
 * The skills-corpus admission check shared by the background tick, `skills --run` and `skill-apply`: never draft or land
 * a proposal without a configured skills corpus. No plugin config (embedded/test hosts) leaves the pass unconfined.
 */
const skillsCorpusConfigured = (pluginConfig) => !pluginConfig || pluginConfig.corpora.some(corpus => corpus.kind === "skills");
/** Configured skills sources (root + glob) for one agent: the only places `skill-apply` may write a `SKILL.md`. */
export function skillSources(pluginConfig, workspaceDir) {
    if (!pluginConfig)
        return undefined;
    const skillCorpora = pluginConfig.corpora.filter(corpus => corpus.kind === "skills");
    return resolveSources(workspaceDir, skillCorpora).map(({ root, pattern }) => ({ root, pattern }));
}
class StewardShutdownError extends Error {
    name = "StewardShutdownError";
    constructor() { super("gateway stopping"); }
}
export function createStewardRuntime(api, options) {
    const { dbPathForAgent, transcriptDbForAgent, workspaceDirForAgent, listAgents, openWorkStore } = options;
    const owner = `steward:${process.pid}:${randomUUID()}`;
    const openStores = new Set();
    let lifetime = new AbortController();
    let timer;
    let cancelStart = () => { };
    const lastResults = new Map();
    const lastCaptainsLogResults = new Map();
    const lastOutcomeLedgerResults = new Map();
    const lastExpectationsResults = new Map();
    const lastCrystalsResults = new Map();
    const lastOvernightResults = new Map();
    const lastSkillsResults = new Map();
    const lastMaintenanceResults = new Map();
    const slackAutoSyncAttempts = new Map();
    const outcomeLedger = options.config.outcomeLedger;
    const expectations = options.config.expectations;
    const crystals = options.config.crystals;
    const overnight = options.config.overnight;
    const skills = options.config.skills;
    const maintenance = options.config.maintenance;
    // Never draft proposals that no `skill-apply` could ever land: without a skills corpus there is no allowed root.
    const skillsCorpusReady = skillsCorpusConfigured(options.pluginConfig);
    // Same cohort Response Audit writes, so outcomes never mix verdicts from another judge configuration.
    const outcomeCohort = options.pluginConfig
        ? responseCohort(options.pluginConfig.responseAudit, options.pluginConfig.decisionModel.model, options.pluginConfig.decisionModel.endpoint)
        : undefined;
    const passes = [
        { name: OUTCOME_LEDGER_KIND, enabled: outcomeLedger.enabled, interval: outcomeLedger.intervalMinutes, durable: true },
        { name: EXPECTATIONS_KIND, enabled: expectations.enabled, interval: expectations.intervalMinutes, durable: true },
        { name: PEOPLE_SHADOW_KIND, enabled: options.config.peopleShadow.enabled, interval: options.config.peopleShadow.intervalMinutes, durable: false },
        { name: CAPTAINS_LOG_KIND, enabled: options.config.captainsLog.enabled, interval: options.config.captainsLog.intervalMinutes, durable: true },
        { name: CRYSTALS_KIND, enabled: crystals.enabled, interval: crystals.intervalMinutes, durable: true },
        { name: OVERNIGHT_KIND, enabled: overnight.enabled, interval: overnight.intervalMinutes, durable: true },
        { name: SKILLS_WORK_KIND, enabled: skills.enabled && skillsCorpusReady, interval: skills.intervalMinutes, durable: true },
        { name: MAINTENANCE_KIND, enabled: maintenance.enabled, interval: maintenance.intervalMinutes, durable: true },
    ];
    const captureLog = async (agentId, runner, signal, manual, store) => {
        const result = await runCaptainsLogPass(captainsLogPassOptions(options.config, {
            ...store, agentId, owner, signal, ignoreDueAt: manual, syntheticInput: options.pluginConfig?.syntheticInput,
            databasePath: transcriptDbForAgent(api.config, agentId), transcriptSource: options.transcriptSource,
            workspaceDir: workspaceDirForAgent(api.config, agentId), runner,
            timezone: resolveTimezone(options.timezone ?? api.config?.agents?.defaults?.userTimezone?.trim()),
        }, options.pluginConfig));
        lastCaptainsLogResults.set(agentId, result);
        if (result.distillationError)
            api.logger.warn(`unblock-memory steward captains_log (${agentId}): ${result.distillationError}`);
        return result;
    };
    const runPass = async (name, agentId, store, dbPath, runner, signal, manual = false) => {
        const timezone = resolveTimezone(options.timezone ?? api.config?.agents?.defaults?.userTimezone?.trim());
        const syntheticInput = options.pluginConfig?.syntheticInput;
        const transcriptSource = options.transcriptSource;
        const common = { agentId, workStore: store, owner, signal, ignoreDueAt: manual };
        switch (name) {
            case OUTCOME_LEDGER_KIND:
                return save(lastOutcomeLedgerResults, await runOutcomeLedgerPass({
                    ...common, transcriptSource, intervalMinutes: outcomeLedger.intervalMinutes, lookbackMs: outcomeLedger.lookbackMs,
                    maxRowsPerPass: outcomeLedger.maxRowsPerPass, publicationChunkSize: outcomeLedger.publicationChunkSize,
                    matchWindowMs: outcomeLedger.matchWindowMs, retentionDays: outcomeLedger.retentionDays,
                    ...(outcomeLedger.lateEvidenceRescanMs === undefined ? {} : { lateEvidenceRescanMs: outcomeLedger.lateEvidenceRescanMs }),
                    ...(options.pluginConfig ? { baselineMinInteractions: options.pluginConfig.insideOut.baselineMinInteractions } : {}),
                    ...(outcomeCohort ? { responseCohort: outcomeCohort } : {}),
                }));
            case EXPECTATIONS_KIND:
                return save(lastExpectationsResults, await runExpectationsPass(expectationsPassOptions(options.config, { ...common, timezone, syntheticInput, transcriptSource, onResolved: options.onExpectationsResolved }, runner, () => transcriptDbForAgent(api.config, agentId))));
            case PEOPLE_SHADOW_KIND: {
                const peopleCfg = options.pluginConfig?.people;
                if (peopleCfg?.enabled && options.slackDirectory) {
                    const reader = options.slackDirectory(api.config, agentId);
                    if (reader) {
                        const dirCfg = peopleCfg.slackDirectory;
                        try {
                            await syncStaleSlackDirectories({
                                db: store.db,
                                dbPath,
                                openPeopleStore: () => new PeopleStore(dbPath, peopleStoreOptions(peopleCfg)),
                                reader,
                                intervalMinutes: dirCfg?.autoSyncIntervalMinutes ?? DEFAULTS.people.slackAutoSyncIntervalMinutes,
                                maxEntriesPerRun: dirCfg?.autoSyncMaxEntriesPerRun ?? DEFAULTS.people.slackAutoSyncMaxEntriesPerRun,
                                attemptedAt: slackAutoSyncAttempts,
                                signal,
                                warn: message => api.logger.warn(message),
                            });
                        }
                        catch (error) {
                            if (!signal.aborted)
                                api.logger.warn(`unblock-memory slack directory auto-sync (${agentId}): ${error instanceof Error ? error.message : String(error)}`);
                        }
                        signal.throwIfAborted();
                    }
                }
                if (peopleCfg?.enabled && peopleCfg.todos.autoResolve) {
                    try {
                        reconcilePeopleTodos({
                            db: store.db,
                            openPeopleStore: () => new PeopleStore(dbPath, peopleStoreOptions(peopleCfg)),
                            incompleteIdentityExpireMinutes: peopleCfg.todos.incompleteIdentityExpireMinutes,
                            softDeleteReviewExpireMinutes: peopleCfg.todos.softDeleteReviewExpireMinutes,
                            maxOpenTodos: peopleCfg.todos.maxOpen,
                            signal,
                        });
                    }
                    catch (error) {
                        if (!signal.aborted)
                            api.logger.warn(`unblock-memory people_todos auto-resolve (${agentId}): ${error instanceof Error ? error.message : String(error)}`);
                    }
                    signal.throwIfAborted();
                }
                if (!runner)
                    break;
                return save(lastResults, await runPeopleShadowPass({
                    ...common, dbPath, runner, mode: options.config.peopleShadow.mode,
                    inventoryContext: options.peopleInventory?.(api.config, agentId),
                    minConfidence: options.config.peopleShadow.minConfidence, maxHandles: options.config.peopleShadow.maxHandles,
                    maxExcerptChars: options.config.peopleShadow.maxExcerptChars, maxExportBytes: options.config.peopleShadow.maxExportBytes,
                    ...(options.config.peopleShadow.includeInteractionLearning === undefined ? {}
                        : { includeInteractionLearning: options.config.peopleShadow.includeInteractionLearning }),
                    maxNewClaimsPerPerson: options.config.peopleShadow.maxNewClaimsPerPerson,
                    maxInteractionHandles: options.config.peopleShadow.maxInteractionHandles,
                    includeResponseAudit: options.config.peopleShadow.includeResponseAudit, maxItems: options.config.peopleShadow.maxItemsPerRun,
                    timeoutMs: options.config.peopleShadow.timeoutMs, maxStrikes: options.config.work.maxStrikes,
                    maxConsecutiveFailures: options.config.provider.maxConsecutiveFailures,
                    maxPassMinutes: options.config.maxPassMinutes,
                }));
            }
            case CAPTAINS_LOG_KIND:
                if ((manual || options.config.captainsLog.enabled) && runner) {
                    return await captureLog(agentId, runner, signal, manual, { workStore: store });
                }
                break;
            case CRYSTALS_KIND: {
                const memory = options.memory?.();
                if (!memory)
                    break;
                if (!manual && !workDue(store, CRYSTALS_KIND, agentId))
                    return save(lastCrystalsResults, crystalsNotDue(store, agentId));
                const { manager, error } = await memory.getMemorySearchManager({ cfg: api.config, agentId });
                if (!manager)
                    throw new Error(error ?? "memory manager unavailable");
                return save(lastCrystalsResults, await runCrystalsPass(crystalsPassOptions(options.config, common, runner, manager, memory.analysisExecutable === true, options.pluginConfig, options.hostCredential)));
            }
            case OVERNIGHT_KIND: {
                if (!runner)
                    break;
                const memory = options.memory?.();
                let manager = null;
                const quiet = withinQuietHours(overnightLocalParts(Date.now(), timezone).hour, overnight.quietHoursStartHour, overnight.quietHoursEndHour);
                if (memory?.deepThought && (overnight.voltaireEnabled || overnight.preAnswerEnabled) && (manual || quiet &&
                    workDue(store, OVERNIGHT_KIND, agentId))) {
                    try {
                        manager = (await memory.getMemorySearchManager({ cfg: api.config, agentId })).manager;
                    }
                    catch {
                        manager = null;
                    } // Post-mortems still run without the index.
                }
                const deepThought = manager ? memory?.deepThought?.(agentId, api.config) : undefined;
                return save(lastOvernightResults, await runOvernightThinkingPass(overnightPassOptions(options.config, { ...common, timezone, syntheticInput, ignoreQuietHours: manual }, runner, manager ? { manager, cfg: api.config, ...(deepThought ? { deepThought } : {}) } : undefined, () => workspaceDirForAgent(api.config, agentId))));
            }
            case SKILLS_WORK_KIND: {
                const memory = options.memory?.();
                if (!runner || !memory?.skillCatalog || !skillsCorpusReady)
                    break;
                if (!manual && !workDue(store, SKILLS_WORK_KIND, agentId))
                    return save(lastSkillsResults, skillsNotDue(store, agentId));
                const catalog = await memory.skillCatalog({ cfg: api.config, agentId });
                const decision = await skillReplayDecision(options.pluginConfig, options.hostCredential);
                const sources = skillSources(options.pluginConfig, workspaceDirForAgent(api.config, agentId));
                const passResult = await runStewardSkillsPass(skillsPassOptions(options.config, common, runner, catalog, decision, sources));
                if (skills.autoApplyEnabled && passResult.status === "ok" && sources?.length && !signal.aborted) {
                    const applied = await autoApplySkillProposals({
                        db: store.db,
                        agentId,
                        allowedSources: sources,
                        kinds: skills.autoApplyKinds,
                        maxPerRun: skills.autoApplyMaxPerRun,
                        gates: {
                            minRecallGainPp: skills.minRecallGainPp,
                            maxFalseActivationPp: skills.maxFalseActivationPp,
                            maxCriticalRegressions: skills.maxCriticalRegressions,
                            minPositivesEvaluated: skills.minPositivesEvaluated,
                            minNegativesEvaluated: skills.minNegativesEvaluated,
                            minSamplesEvaluated: skills.minSamplesPerSkill,
                            maxReplayFailureRate: skills.maxReplayFailureRate,
                        },
                        minPitfallEvidence: skills.minPitfallEvidence,
                        signal,
                    });
                    passResult.autoApplied = applied.applied.length;
                    passResult.autoSuperseded = applied.superseded.length;
                    if (applied.errors.length)
                        passResult.errors.push(...applied.errors);
                }
                return save(lastSkillsResults, passResult);
            }
            case MAINTENANCE_KIND: {
                const memory = options.memory?.();
                if (!memory)
                    break;
                if (!manual && !workDue(store, MAINTENANCE_KIND, agentId))
                    return save(lastMaintenanceResults, maintenanceNotDue(store, agentId));
                const { manager, error } = await memory.getMemorySearchManager({ cfg: api.config, agentId });
                if (!manager)
                    throw new Error(error ?? "memory manager unavailable");
                if (!manager.listMaintenanceTasks || !manager.updateMaintenanceTask || !manager.readFile)
                    break;
                const maintenanceManager = {
                    listMaintenanceTasks: params => manager.listMaintenanceTasks(params),
                    ...(manager.recordMaintenanceTaskFailure
                        ? { recordMaintenanceTaskFailure: params => manager.recordMaintenanceTaskFailure(params) }
                        : {}),
                    updateMaintenanceTask: params => manager.updateMaintenanceTask(params),
                    readFile: params => manager.readFile(params),
                    ...(manager.auditQuality ? { auditQuality: params => manager.auditQuality(params) } : {}),
                };
                const qaCfg = options.pluginConfig?.qualityAudit;
                const decision = qaCfg?.enabled && maintenance.autoAuditQuality
                    ? await skillReplayDecision(options.pluginConfig, options.hostCredential)
                    : undefined;
                return save(lastMaintenanceResults, await runStewardMaintenancePass({
                    ...common,
                    manager: maintenanceManager,
                    runner,
                    ...(qaCfg?.enabled && decision?.apiKey ? {
                        qualityAudit: {
                            enabled: true,
                            corpora: qaCfg.corpora,
                            minNoise: qaCfg.minNoise,
                            apiKey: decision.apiKey,
                            ...(decision.endpoint ? { endpoint: decision.endpoint } : {}),
                            ...(decision.model ? { model: decision.model } : {}),
                            timeoutMs: options.pluginConfig?.decisionModel.timeoutMs ?? DEFAULTS.decisionModel.timeoutMs,
                        },
                    } : {}),
                    intervalMinutes: maintenance.intervalMinutes,
                    maxTasksPerRun: maintenance.maxTasksPerRun,
                    maxTaskAttempts: maintenance.maxTaskAttempts,
                    maxContextChars: maintenance.maxContextChars,
                    timeoutMs: maintenance.timeoutMs,
                    autoAuditQuality: maintenance.autoAuditQuality,
                    auditMaxPagesPerRun: maintenance.auditMaxPagesPerRun,
                    maxConsecutiveFailures: options.config.provider.maxConsecutiveFailures,
                    maxPassMinutes: options.config.maxPassMinutes,
                    ...(options.config.model ? { modelId: options.config.model } : {}),
                }));
            }
        }
        return { status: "unavailable" };
        function save(results, result) { results.set(agentId, result); return result; }
    };
    // Independent clocks; a busy lane never owns the scheduler. The semaphore controls only executing work.
    const dueTimes = new Map();
    const durableClocks = new Map();
    const workClocks = (db, agentId) => db.prepare(`SELECT kind, attempt, status,
    CASE WHEN status='running' THEN lease_until ELSE due_at END AS due FROM work_items WHERE scope=?`).all(agentId);
    const clockVersion = (row) => row ? `${row.attempt}:${row.status}:${row.due}` : "";
    const queued = new Map();
    const active = new Map();
    let dueTimer;
    const armDueTimer = () => {
        clearTimeout(dueTimer);
        if (!timer || lifetime.signal.aborted)
            return;
        let earliest = Infinity;
        for (const [key, due] of dueTimes) {
            if (!queued.has(key) && !active.has(key))
                earliest = Math.min(earliest, due);
        }
        if (!Number.isFinite(earliest))
            return;
        dueTimer = setTimeout(() => { void enqueue(false); }, Math.min(MAX_WAKE_INTERVAL_MS, Math.max(1, earliest - Date.now())));
        dueTimer.unref();
    };
    const pump = () => {
        slots().waiters?.delete(pump);
        const pending = [...queued.values()].sort((a, b) => a.due - b.due);
        for (const task of pending) {
            if (lifetime.signal.aborted)
                break;
            const release = tryAcquireBackgroundSlot(options.config.maxActiveBackground);
            if (!release) {
                (slots().waiters ??= new Set()).add(pump);
                break;
            }
            queued.delete(task.key);
            active.set(task.key, task);
            void task.run().finally(() => {
                active.delete(task.key);
                release();
                task.done();
                pump();
                armDueTimer();
            });
        }
    };
    const enqueue = (manual, discovery = false) => {
        const { signal } = lifetime;
        if (signal.aborted)
            return Promise.resolve();
        let agents, runner;
        try {
            runner = options.createRunner();
        }
        catch (error) {
            api.logger.warn(`unblock-memory steward: ${String(error)}`);
        }
        try {
            agents = listAgents(api.config);
        }
        catch (error) {
            api.logger.warn(`unblock-memory steward: ${String(error)}`);
            return Promise.resolve();
        }
        const requested = [], live = new Set();
        const now = Date.now();
        const clocks = new Map();
        const discover = (agentId) => {
            if (!clocks.has(agentId)) {
                clocks.set(agentId, []);
                try {
                    const path = dbPathForAgent(agentId);
                    if (existsSync(path)) {
                        const env_1 = { stack: [], error: void 0, hasError: false };
                        try {
                            const db = __addDisposableResource(env_1, new DatabaseSync(path, { readOnly: true }), false);
                            if (tableExists(db, "work_items"))
                                clocks.set(agentId, workClocks(db, agentId));
                        }
                        catch (e_1) {
                            env_1.error = e_1;
                            env_1.hasError = true;
                        }
                        finally {
                            __disposeResources(env_1);
                        }
                    }
                }
                catch { /* Discovery is advisory; the next pass still claims against the durable clock. */ }
            }
            return clocks.get(agentId);
        };
        for (const pass of passes) {
            if (!pass.enabled)
                continue;
            for (const agentId of agents) {
                const key = JSON.stringify([pass.name, agentId]);
                live.add(key);
                const existing = active.get(key) ?? queued.get(key);
                if (existing) {
                    requested.push(existing.promise);
                    continue;
                }
                let due = dueTimes.get(key) ?? now;
                if (discovery && pass.durable && due > now) {
                    const row = discover(agentId).find(row => row.kind === pass.name);
                    const version = clockVersion(row);
                    if (row && durableClocks.get(key) !== version) {
                        durableClocks.set(key, version);
                        dueTimes.set(key, due = Number(row.due));
                    }
                }
                if (due > now && (!manual || pass.name === PEOPLE_SHADOW_KIND))
                    continue;
                let done;
                const promise = new Promise(resolve => { done = resolve; });
                queued.set(key, { key, due, done, promise, async run() {
                        const startedAt = Date.now();
                        const interval = pass.interval * 60_000;
                        let next = startedAt + Math.min(interval, MAX_WAKE_INTERVAL_MS);
                        let store;
                        try {
                            const dbPath = dbPathForAgent(agentId);
                            const peopleCfg = options.pluginConfig?.people;
                            const peopleNeedsMaintenance = Boolean(peopleCfg?.enabled && (peopleCfg.todos.autoResolve ||
                                (options.slackDirectory && (peopleCfg.slackDirectory?.autoSyncIntervalMinutes ?? DEFAULTS.people.slackAutoSyncIntervalMinutes) > 0)));
                            if (!runner && ((pass.name === PEOPLE_SHADOW_KIND && !peopleNeedsMaintenance) ||
                                pass.name === OVERNIGHT_KIND || pass.name === SKILLS_WORK_KIND))
                                return;
                            if (pass.name === CRYSTALS_KIND && !options.memory?.())
                                return;
                            if (pass.name === CAPTAINS_LOG_KIND && (!runner || !options.config.captainsLog.enabled) &&
                                !hasMemoryTable(dbPath, "captains_log_entries"))
                                return;
                            store = openWorkStore(dbPath);
                            openStores.add(store);
                            await runPass(pass.name, agentId, store, dbPath, runner, signal);
                            if (!pass.durable)
                                next = startedAt + interval;
                            else {
                                const row = store.get(pass.name, agentId);
                                const due = row?.status === "running" ? row.leaseUntil : row?.dueAt;
                                durableClocks.set(key, clockVersion(row && { ...row, due }));
                                if (due !== undefined && due > startedAt)
                                    next = due;
                            }
                        }
                        catch (error) {
                            if (!signal.aborted)
                                api.logger.warn(`unblock-memory steward ${pass.name} (${agentId}): ${String(error)}`);
                        }
                        finally {
                            if (store) {
                                openStores.delete(store);
                                try {
                                    store.close();
                                }
                                catch { }
                            }
                            if (!pass.durable)
                                next = Math.max(next, Date.now() + Math.min(interval, 60_000));
                            if (!signal.aborted)
                                dueTimes.set(key, next);
                        }
                    } });
                requested.push(promise);
            }
        }
        for (const key of dueTimes.keys())
            if (!live.has(key)) {
                dueTimes.delete(key);
                durableClocks.delete(key);
            }
        pump();
        armDueTimer();
        return Promise.all(requested).then(() => undefined);
    };
    const tick = () => enqueue(true);
    const stop = async () => {
        cancelStart();
        if (timer) {
            clearInterval(timer);
            timer = undefined;
        }
        clearTimeout(dueTimer);
        dueTimer = undefined;
        // Abort in-flight work and release leases in one synchronous step, so a graceful stop adds 0 strikes even if
        // the process exits mid-await. interruptOwner waits at most 200ms on a held lock (the lease then expires).
        lifetime.abort(new StewardShutdownError());
        slots().waiters?.delete(pump);
        for (const task of queued.values())
            task.done();
        queued.clear();
        dueTimes.clear();
        durableClocks.clear();
        for (const store of openStores) {
            try {
                store.interruptOwner(owner);
            }
            catch { }
        }
        if (active.size) {
            const pending = Promise.all([...active.values()].map(task => task.promise));
            let graceTimer;
            if (options.drainOnStop)
                await pending;
            else
                await Promise.race([
                    pending.catch(() => undefined),
                    new Promise(resolve => { graceTimer = setTimeout(resolve, options.shutdownGraceMs ?? DEFAULTS.steward.shutdownGraceMs); graceTimer.unref?.(); }),
                ]);
            if (graceTimer)
                clearTimeout(graceTimer);
        }
        // An aborted excerpt read settles at once but its worker thread is still terminating: stop only once it exited.
        await drainTranscriptWorkers();
    };
    const scheduled = [options.config.peopleShadow, options.config.captainsLog, outcomeLedger, expectations, crystals, overnight, skills, maintenance];
    const enabled = api.registrationMode !== "cli-metadata" && options.config.enabled && scheduled.some(pass => pass.enabled);
    if (enabled) {
        api.on("gateway_start", () => {
            cancelStart();
            if (timer)
                clearInterval(timer);
            if (lifetime.signal.aborted)
                lifetime = new AbortController();
            const intervals = scheduled.filter(pass => pass.enabled).map(pass => pass.intervalMinutes);
            const intervalMs = Math.min(MAX_WAKE_INTERVAL_MS, Math.max(1, Math.min(...intervals)) * 60_000);
            // Staggered against the other schedulers so a gateway boot doesn't stampede SQLite.
            cancelStart = afterStartupJitter("steward", () => {
                timer = setInterval(() => { void enqueue(false, true); }, intervalMs);
                timer.unref();
                void enqueue(false);
            }, options.startupJitterMaxMs);
        });
        api.on("gateway_stop", stop);
    }
    return {
        owner,
        tick,
        stop,
        async runNow(agentId, signal, kind, dryRun = false) {
            if (dryRun) {
                const env_2 = { stack: [], error: void 0, hasError: false };
                try {
                    if (kind !== CAPTAINS_LOG_KIND)
                        throw new Error("Dry run requires kind=captains_log");
                    signal.throwIfAborted();
                    const runner = options.createRunner();
                    if (!runner)
                        return { status: "unavailable" };
                    const previewDb = __addDisposableResource(env_2, openMemoryPreview(dbPathForAgent(agentId)), false);
                    return await captureLog(agentId, runner, signal, true, { dryRun: true, previewDb });
                }
                catch (e_2) {
                    env_2.error = e_2;
                    env_2.hasError = true;
                }
                finally {
                    __disposeResources(env_2);
                }
            }
            const selected = kind === undefined ? passes : passes.filter(pass => pass.name === kind);
            if (!selected.length)
                throw new Error("Unknown Steward work kind");
            const results = {};
            const runner = options.createRunner();
            for (const pass of selected) {
                signal.throwIfAborted();
                const dbPath = dbPathForAgent(agentId), store = openWorkStore(dbPath);
                try {
                    results[pass.name] = await runPass(pass.name, agentId, store, dbPath, runner, signal, true);
                }
                finally {
                    store.close();
                }
            }
            return kind ? results[kind] : results;
        },
        lastResults: () => new Map(lastResults),
        lastCaptainsLogResults: () => new Map(lastCaptainsLogResults),
        lastOutcomeLedgerResults: () => new Map(lastOutcomeLedgerResults),
        lastExpectationsResults: () => new Map(lastExpectationsResults),
        lastCrystalsResults: () => new Map(lastCrystalsResults),
        lastOvernightResults: () => new Map(lastOvernightResults),
        lastSkillsResults: () => new Map(lastSkillsResults),
        lastMaintenanceResults: () => new Map(lastMaintenanceResults),
        enabled,
    };
}
/* ═════════════════════════ CLI ═════════════════════════ */
function summarize(items) {
    const byKind = {};
    for (const item of items) {
        byKind[item.kind] ??= {};
        byKind[item.kind][item.status] = (byKind[item.kind][item.status] ?? 0) + 1;
    }
    return byKind;
}
export function registerStewardCli(api, options, dbPathForAgent, openWorkStore, transcriptDbForAgent, workspaceDirForAgent) {
    const knownAgent = (cfg, agentId) => {
        if (!options.listAgents(cfg).includes(agentId))
            throw new Error("Unknown steward agent");
        return dbPathForAgent(agentId);
    };
    const withStore = (dbPath, fn) => {
        const store = openWorkStore(dbPath);
        try {
            return fn(store);
        }
        finally {
            store.close();
        }
    };
    const withStoreAsync = async (dbPath, fn) => {
        const store = openWorkStore(dbPath);
        try {
            return await fn(store);
        }
        finally {
            store.close();
        }
    };
    /** A non-negative integer CLI flag (`--limit`, millisecond timeouts). */
    const nonNegativeIntOption = (value, flag) => {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 0)
            throw new Error(`${flag} must be a non-negative integer`);
        return parsed;
    };
    /** Parse one `--x <one of>` filter; undefined when omitted. */
    const oneOf = (value, allowed, flag) => {
        if (value === undefined)
            return undefined;
        const matched = allowed.find(entry => entry === value.trim());
        if (!matched)
            throw new Error(`${flag} must be one of: ${allowed.join(", ")}`);
        return matched;
    };
    /**
     * Reporting never creates or migrates the database. An absent file reads as an empty in-memory
     * database; readers already treat missing tables as empty.
     */
    const withReadOnlyDb = (dbPath, fn) => {
        const db = existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(":memory:");
        try {
            db.exec(`PRAGMA busy_timeout=${DEFAULTS.sqlite.mainBusyTimeoutMs}`);
            return fn(db);
        }
        finally {
            db.close();
        }
    };
    api.registerCli(({ program, config: cfg }) => {
        const root = program.command("memory-steward").description("Steward background work: status, People report, Captain's Log, expectations, crystals, overnight, skills, fleet, re-drive");
        root.command("status").description("Work item counts by kind/status plus the quarantined backlog")
            .option("--agent <id>", "Agent id", "main").option("--kind <kind>", "Filter one work kind")
            .action((opts) => {
            const dbPath = knownAgent(cfg, opts.agent);
            withStore(dbPath, store => {
                const items = store.list(opts.kind);
                console.log(JSON.stringify({
                    agentId: opts.agent,
                    enabled: options.config.enabled,
                    peopleShadow: options.config.peopleShadow.enabled,
                    peopleMode: options.config.peopleShadow.mode,
                    captainsLog: options.config.captainsLog.enabled,
                    outcomeLedger: options.config.outcomeLedger.enabled,
                    expectations: options.config.expectations.enabled,
                    crystals: options.config.crystals.enabled,
                    overnight: options.config.overnight.enabled,
                    skills: options.config.skills.enabled,
                    maintenance: options.config.maintenance.enabled,
                    fleetCommons: options.pluginConfig?.fleetCommons.enabled ?? false,
                    counts: summarize(items),
                    quarantined: items.filter(item => item.status === "quarantined")
                        .map(({ kind, scope, strikes, lastError }) => ({ kind, scope, strikes, lastError })),
                }, null, 2));
            });
        });
        root.command("shadow-report").description("Side-by-side People Steward proposals/publications vs cron receipts (read-only)")
            .option("--agent <id>", "Agent id", "main").option("--manifest <id>", "One people-learning run id, e.g. nightly:2026-11-25")
            .action((opts) => {
            console.log(JSON.stringify(buildPeopleShadowReport(knownAgent(cfg, opts.agent), opts.manifest), null, 2));
        });
        root.command("captains-log").description("Run or preview Steward Captain's Log distillation for one agent")
            .option("--agent <id>", "Agent id", "main").option("--dry-run", "Preview entries without writing or moving watermarks", false)
            .action(async (opts) => {
            const dbPath = knownAgent(cfg, opts.agent);
            const runner = options.createRunner();
            if (!runner) {
                console.log(JSON.stringify({ status: "disabled" }));
                process.exitCode = 1;
                return;
            }
            const owner = `steward-cli:${process.pid}:${randomUUID()}`;
            const base = {
                agentId: opts.agent,
                syntheticInput: options.pluginConfig?.syntheticInput,
                databasePath: transcriptDbForAgent(cfg, opts.agent),
                workspaceDir: workspaceDirForAgent(cfg, opts.agent),
                runner,
                owner,
                timezone: resolveTimezone(cfg.agents?.defaults?.userTimezone?.trim()),
            };
            if (opts.dryRun) {
                const env_3 = { stack: [], error: void 0, hasError: false };
                try {
                    const previewDb = __addDisposableResource(env_3, openMemoryPreview(dbPath), false);
                    const result = await runCaptainsLogPass(captainsLogPassOptions(options.config, { ...base, dryRun: true, previewDb }, options.pluginConfig));
                    console.log(JSON.stringify(result, null, 2));
                    return;
                }
                catch (e_3) {
                    env_3.error = e_3;
                    env_3.hasError = true;
                }
                finally {
                    __disposeResources(env_3);
                }
            }
            await withStoreAsync(dbPath, async (store) => {
                const result = await runCaptainsLogPass(captainsLogPassOptions(options.config, { ...base, workStore: store }, options.pluginConfig));
                console.log(JSON.stringify(result, null, 2));
            });
        });
        root.command("outcomes").description("Outcome Ledger KPIs: whisper use, skill opens, shortfalls, by recipe (read-only)")
            .option("--agent <id>", "Agent id", "main").option("--since-hours <n>", "Only exposures from the last n hours")
            .option("--recipe <hash>", "Only one retrieval recipe hash")
            .action((opts) => {
            const sinceHours = opts.sinceHours === undefined ? undefined : Number(opts.sinceHours);
            if (sinceHours !== undefined && !(Number.isFinite(sinceHours) && sinceHours > 0)) {
                throw new Error("--since-hours must be a positive number");
            }
            const recipeHash = opts.recipe?.trim();
            if (opts.recipe !== undefined && !recipeHash)
                throw new Error("--recipe must be a non-empty hash");
            const dbPath = knownAgent(cfg, opts.agent);
            withReadOnlyDb(dbPath, db => {
                console.log(JSON.stringify({
                    agentId: opts.agent,
                    ...(sinceHours === undefined ? {} : { sinceHours }),
                    ...(recipeHash ? { recipeHash } : {}),
                    ...summarizeOutcomeMetrics(db, {
                        agentId: opts.agent,
                        ...(sinceHours === undefined ? {} : { sinceMs: Date.now() - Math.round(sinceHours * 3_600_000) }),
                        ...(recipeHash ? { recipeHash } : {}),
                    }),
                }, null, 2));
            });
        });
        root.command("blockers").description("Open blocker expectations, due-first then oldest (read-only)")
            .option("--agent <id>", "Agent id", "main").option("--limit <n>", "Maximum entries (0 = unlimited)", "0")
            .action((opts) => {
            const limit = nonNegativeIntOption(opts.limit, "--limit");
            const dbPath = knownAgent(cfg, opts.agent);
            withReadOnlyDb(dbPath, db => {
                const blockers = ExpectationsStore.list(db, { agentId: opts.agent, status: "open", kind: "blocker", limit });
                console.log(JSON.stringify({ agentId: opts.agent, count: blockers.length, blockers }, null, 2));
            });
        });
        root.command("expectations").description("Open/resolved expectations (read-only); --run triggers one Expectations pass now")
            .option("--agent <id>", "Agent id", "main")
            .option("--status <status>", `Filter one status (${EXPECTATION_STATUSES.join(", ")})`)
            .option("--limit <n>", "Maximum expectations (0 = unlimited)", "0")
            .option("--run", "Run one Expectations pass for this agent and print its result", false)
            .action(async (opts) => {
            const limit = nonNegativeIntOption(opts.limit, "--limit");
            const status = oneOf(opts.status, EXPECTATION_STATUSES, "--status");
            const dbPath = knownAgent(cfg, opts.agent);
            if (opts.run) {
                let runner;
                try {
                    runner = options.createRunner();
                }
                catch (error) {
                    console.warn(`unblock-memory steward runner unavailable; running deterministic ingestion only: ${String(error)}`);
                }
                await withStoreAsync(dbPath, async (store) => {
                    const result = await runExpectationsPass(expectationsPassOptions(options.config, {
                        agentId: opts.agent, workStore: store, owner: `steward-cli:${process.pid}:${randomUUID()}`,
                        syntheticInput: options.pluginConfig?.syntheticInput,
                        timezone: resolveTimezone(cfg.agents?.defaults?.userTimezone?.trim()),
                    }, runner, () => transcriptDbForAgent(cfg, opts.agent)));
                    console.log(JSON.stringify(result, null, 2));
                    if (result.status === "failed")
                        process.exitCode = 1;
                });
                return;
            }
            const read = (db) => ({
                summary: ExpectationsStore.summarize(db, opts.agent),
                expectations: ExpectationsStore.list(db, { agentId: opts.agent, ...(status ? { status } : {}), limit }),
            });
            // Never creates or migrates an absent database: that reads as an empty in-memory one.
            const report = ExpectationsStore.readOnly(dbPath, undefined, read) ?? withReadOnlyDb(dbPath, read);
            console.log(JSON.stringify({ agentId: opts.agent, ...(status ? { status } : {}), ...report }, null, 2));
        });
        /** CLI `--run` only: borrow one agent's manager, always releasing it afterwards. */
        const withCliManager = async (agentId, needed, fn) => {
            const memory = options.memory?.();
            let manager = null;
            try {
                if (memory && needed(memory)) {
                    try {
                        manager = (await memory.getMemorySearchManager({ cfg, agentId })).manager;
                    }
                    catch {
                        manager = null;
                    }
                }
                return await fn(manager, memory);
            }
            finally {
                if (manager) {
                    try {
                        await memory?.release?.(agentId);
                    }
                    catch { }
                }
            }
        };
        root.command("crystals").description("Memory Crystals by tier with core-memory counts (read-only); --run triggers one Crystals pass now")
            .option("--agent <id>", "Agent id", "main")
            .option("--tier <tier>", `Filter one tier (${CRYSTAL_TIERS.join(", ")})`)
            .option("--limit <n>", "Maximum crystals (0 = unlimited)", "0")
            .option("--run", "Run one Crystals pass for this agent now and print its result", false)
            .action(async (opts) => {
            const limit = nonNegativeIntOption(opts.limit, "--limit");
            const tier = oneOf(opts.tier, CRYSTAL_TIERS, "--tier");
            const dbPath = knownAgent(cfg, opts.agent);
            if (opts.run) {
                await withCliManager(opts.agent, () => true, async (manager, memory) => {
                    if (!manager) {
                        console.log(JSON.stringify({ status: "unavailable", reason: "memory index unavailable for this agent" }));
                        process.exitCode = 1;
                        return;
                    }
                    let runner;
                    try {
                        runner = options.createRunner();
                    }
                    catch (error) {
                        console.warn(`unblock-memory steward runner unavailable; running decay/promotion only: ${String(error)}`);
                    }
                    await withStoreAsync(dbPath, async (store) => {
                        const result = await runCrystalsPass(crystalsPassOptions(options.config, {
                            agentId: opts.agent, workStore: store, owner: `steward-cli:${process.pid}:${randomUUID()}`, ignoreDueAt: true,
                        }, runner, manager, memory?.analysisExecutable === true, options.pluginConfig, options.hostCredential));
                        console.log(JSON.stringify(result, null, 2));
                        if (result.status === "failed")
                            process.exitCode = 1;
                    });
                });
                return;
            }
            // Never creates or migrates an absent database (or one without the crystal tables).
            const report = MemoryCrystalsStore.readOnly(dbPath, undefined, db => ({
                summary: summarizeCrystals(db, opts.agent),
                crystals: listCrystals(db, { agentId: opts.agent, ...(tier ? { tier } : {}), limit }),
            })) ?? { summary: summarizeCrystals(dbPath, opts.agent), crystals: [] };
            console.log(JSON.stringify({ agentId: opts.agent, ...(tier ? { tier } : {}), ...report }, null, 2));
        });
        root.command("overnight").description("Voltaire shifts and shortfall post-mortems (read-only); --run triggers one Overnight pass now")
            .option("--agent <id>", "Agent id", "main")
            .option("--limit <n>", "Maximum shifts and post-mortems each (0 = unlimited)", "0")
            .option("--run", "Run one Overnight Thinking pass now (ignores the schedule and quiet hours)", false)
            .action(async (opts) => {
            const limit = nonNegativeIntOption(opts.limit, "--limit");
            const dbPath = knownAgent(cfg, opts.agent);
            if (opts.run) {
                const runner = options.createRunner();
                if (!runner) {
                    console.log(JSON.stringify({ status: "disabled" }));
                    process.exitCode = 1;
                    return;
                }
                const overnight = options.config.overnight;
                // Investigations need the index; a post-mortem-only run never starts a manager.
                const needsIndex = (memory) => Boolean(memory.deepThought) && (overnight.voltaireEnabled || overnight.preAnswerEnabled);
                await withCliManager(opts.agent, needsIndex, async (manager, memory) => {
                    const deepThought = manager ? memory?.deepThought?.(opts.agent, cfg) : undefined;
                    await withStoreAsync(dbPath, async (store) => {
                        const result = await runOvernightThinkingPass(overnightPassOptions(options.config, {
                            agentId: opts.agent, workStore: store, owner: `steward-cli:${process.pid}:${randomUUID()}`,
                            syntheticInput: options.pluginConfig?.syntheticInput,
                            timezone: resolveTimezone(cfg.agents?.defaults?.userTimezone?.trim()), ignoreDueAt: true, ignoreQuietHours: true,
                        }, runner, manager ? { manager, cfg, ...(deepThought ? { deepThought } : {}) } : undefined, () => workspaceDirForAgent(cfg, opts.agent)));
                        console.log(JSON.stringify(result, null, 2));
                        if (result.status === "failed")
                            process.exitCode = 1;
                    });
                });
                return;
            }
            // Each reader opens an existing file read-only and never creates or migrates anything.
            console.log(JSON.stringify({
                agentId: opts.agent,
                summary: summarizeOvernightThinking(dbPath, { agentId: opts.agent }),
                shifts: listVoltaireShifts(dbPath, { agentId: opts.agent, limit }),
                postmortems: listShortfallPostmortems(dbPath, { agentId: opts.agent, limit }),
            }, null, 2));
        });
        /** Skill-proposal store errors are operator outcomes (not found, wrong state, conflict), printed as JSON with exit 1. */
        const proposalFailure = (error) => {
            if (!(error instanceof SkillProposalError))
                throw error;
            console.log(JSON.stringify({ status: "error", code: error.code, message: error.message }, null, 2));
            process.exitCode = 1;
        };
        root.command("skills").description("Self-writing skill proposals (read-only); --run triggers one review-only Skills pass now")
            .option("--agent <id>", "Agent id", "main")
            .option("--status <status>", `Filter one status (${SKILL_PROPOSAL_STATUSES.join(", ")})`)
            .option("--kind <kind>", `Filter one kind (${SKILL_PROPOSAL_KINDS.join(", ")})`)
            .option("--limit <n>", "Maximum proposals (0 = unlimited)", "0")
            .option("--run", "Run one Skills pass now (ignores the schedule; writes only pending proposals)", false)
            .action(async (opts) => {
            const limit = nonNegativeIntOption(opts.limit, "--limit");
            const status = oneOf(opts.status, SKILL_PROPOSAL_STATUSES, "--status");
            const kind = oneOf(opts.kind, SKILL_PROPOSAL_KINDS, "--kind");
            const dbPath = knownAgent(cfg, opts.agent);
            if (opts.run) {
                const runner = options.createRunner();
                if (!runner) {
                    console.log(JSON.stringify({ status: "disabled" }));
                    process.exitCode = 1;
                    return;
                }
                if (!skillsCorpusConfigured(options.pluginConfig)) {
                    console.log(JSON.stringify({ status: "unavailable", reason: "no skills corpus configured: no proposal could ever be applied" }));
                    process.exitCode = 1;
                    return;
                }
                const sources = skillSources(options.pluginConfig, workspaceDirForAgent(cfg, opts.agent));
                const memory = options.memory?.();
                if (!memory?.skillCatalog) {
                    console.log(JSON.stringify({ status: "unavailable", reason: "skill catalog unavailable for this agent" }));
                    process.exitCode = 1;
                    return;
                }
                let catalog;
                try {
                    catalog = await memory.skillCatalog({ cfg, agentId: opts.agent });
                }
                finally {
                    try {
                        await memory.release?.(opts.agent);
                    }
                    catch { }
                }
                await withStoreAsync(dbPath, async (store) => {
                    const result = await runStewardSkillsPass(skillsPassOptions(options.config, {
                        agentId: opts.agent, workStore: store, owner: `steward-cli:${process.pid}:${randomUUID()}`, ignoreDueAt: true,
                    }, runner, catalog, await skillReplayDecision(options.pluginConfig, options.hostCredential), sources));
                    if (options.config.skills.autoApplyEnabled && result.status === "ok" && sources?.length) {
                        const applied = await autoApplySkillProposals({
                            db: store.db,
                            agentId: opts.agent,
                            allowedSources: sources,
                            kinds: options.config.skills.autoApplyKinds,
                            maxPerRun: options.config.skills.autoApplyMaxPerRun,
                            gates: {
                                minRecallGainPp: options.config.skills.minRecallGainPp,
                                maxFalseActivationPp: options.config.skills.maxFalseActivationPp,
                                maxCriticalRegressions: options.config.skills.maxCriticalRegressions,
                                minPositivesEvaluated: options.config.skills.minPositivesEvaluated,
                                minNegativesEvaluated: options.config.skills.minNegativesEvaluated,
                                minSamplesEvaluated: options.config.skills.minSamplesPerSkill,
                                maxReplayFailureRate: options.config.skills.maxReplayFailureRate,
                            },
                            minPitfallEvidence: options.config.skills.minPitfallEvidence,
                            signal: new AbortController().signal,
                        });
                        result.autoApplied = applied.applied.length;
                        result.autoSuperseded = applied.superseded.length;
                        if (applied.errors.length)
                            result.errors.push(...applied.errors);
                    }
                    console.log(JSON.stringify(result, null, 2));
                    if (result.status === "failed")
                        process.exitCode = 1;
                });
                return;
            }
            // Never creates or migrates an absent database (or one without the skill_proposals table).
            withReadOnlyDb(dbPath, db => {
                console.log(JSON.stringify({
                    agentId: opts.agent, ...(status ? { status } : {}), ...(kind ? { kind } : {}),
                    summary: summarizeSkillProposals(db, opts.agent),
                    proposals: listSkillProposals(db, { agentId: opts.agent, ...(status ? { status } : {}), ...(kind ? { kind } : {}), limit }),
                }, null, 2));
            });
        });
        root.command("skill-review <id>").description("Approve or reject one pending skill proposal (never touches a live SKILL.md)")
            .option("--agent <id>", "Agent id", "main")
            .option("--approve", "Approve the proposal", false)
            .option("--reject", "Reject the proposal (it is never re-raised)", false)
            .option("--by <name>", "Reviewer recorded on the proposal")
            .option("--note <text>", "Review note recorded on the proposal")
            .action((id, opts) => {
            if (Boolean(opts.approve) === Boolean(opts.reject))
                throw new Error("skill-review needs exactly one of --approve or --reject");
            const dbPath = knownAgent(cfg, opts.agent);
            if (!existsSync(dbPath))
                return proposalFailure(new SkillProposalError("not_found", `Skill proposal ${id} not found`));
            withStore(dbPath, store => {
                try {
                    const proposal = reviewSkillProposal(store.db, { id, agentId: opts.agent, decision: opts.approve ? "approved" : "rejected",
                        ...(opts.by === undefined ? {} : { reviewedBy: opts.by }), ...(opts.note === undefined ? {} : { note: opts.note }) });
                    console.log(JSON.stringify({ status: proposal.status, proposal }, null, 2));
                }
                catch (error) {
                    proposalFailure(error);
                }
            });
        });
        root.command("skill-apply <id>").description("Write one approved proposal's SKILL.md inside a configured skills corpus root")
            .option("--agent <id>", "Agent id", "main")
            .option("--dry-run", "Preview the diff without writing or changing state", false)
            .option("--target-dir <dir>", "Directory for new_skill proposals (default: the first configured skills corpus root)")
            .option("--lock-wait-ms <n>", "Wait for another apply of the same SKILL.md (0 = indefinitely)", String(DEFAULTS.steward.skillApply.lockWaitMs))
            .option("--lock-stale-ms <n>", "Break an uncheckable (other-host) apply lock older than this (0 = never)", String(DEFAULTS.steward.skillApply.lockStaleMs))
            .action((id, opts) => {
            const lockWaitMs = nonNegativeIntOption(opts.lockWaitMs, "--lock-wait-ms");
            const lockStaleMs = nonNegativeIntOption(opts.lockStaleMs, "--lock-stale-ms");
            const dbPath = knownAgent(cfg, opts.agent);
            const allowedSources = skillSources(options.pluginConfig, workspaceDirForAgent(cfg, opts.agent)) ?? [];
            const targetDirForNewSkills = opts.targetDir === undefined ? allowedSources[0]?.root : resolve(opts.targetDir);
            if (!existsSync(dbPath))
                return proposalFailure(new SkillProposalError("not_found", `Skill proposal ${id} not found`));
            const apply = (db) => {
                try {
                    const result = applyApprovedProposal(db, { id, agentId: opts.agent, allowedSources, dryRun: Boolean(opts.dryRun),
                        lockWaitMs, lockStaleMs, ...(targetDirForNewSkills ? { targetDirForNewSkills } : {}) });
                    console.log(JSON.stringify(result, null, 2));
                }
                catch (error) {
                    proposalFailure(error);
                }
            };
            // A preview never writes: it reads through a read-only connection and never opens (or migrates) the work store.
            if (opts.dryRun)
                withReadOnlyDb(dbPath, apply);
            else
                withStore(dbPath, store => apply(store.db));
        });
        root.command("skill-revert <id>").description("Revert one applied proposal back to its saved pre-apply base_content snapshot")
            .option("--agent <id>", "Agent id", "main")
            .option("--by <name>", "Reviewer recorded on the revert")
            .option("--note <text>", "Reason recorded on the revert")
            .option("--lock-wait-ms <n>", "Wait for another apply/revert of the same SKILL.md (0 = indefinitely)", String(DEFAULTS.steward.skillApply.lockWaitMs))
            .option("--lock-stale-ms <n>", "Break an uncheckable (other-host) lock older than this (0 = never)", String(DEFAULTS.steward.skillApply.lockStaleMs))
            .action((id, opts) => {
            const lockWaitMs = nonNegativeIntOption(opts.lockWaitMs, "--lock-wait-ms");
            const lockStaleMs = nonNegativeIntOption(opts.lockStaleMs, "--lock-stale-ms");
            const dbPath = knownAgent(cfg, opts.agent);
            const allowedSources = skillSources(options.pluginConfig, workspaceDirForAgent(cfg, opts.agent)) ?? [];
            if (!existsSync(dbPath))
                return proposalFailure(new SkillProposalError("not_found", `Skill proposal ${id} not found`));
            withStore(dbPath, store => {
                try {
                    const result = revertAppliedProposal(store.db, { id, agentId: opts.agent, allowedSources, lockWaitMs, lockStaleMs,
                        ...(opts.by === undefined ? {} : { reviewedBy: opts.by }), ...(opts.note === undefined ? {} : { note: opts.note }) });
                    console.log(JSON.stringify(result, null, 2));
                }
                catch (error) {
                    proposalFailure(error);
                }
            });
        });
        root.command("maintenance").description("Run one Steward maintenance pass to drain maintenance_tasks and optional quality_audit")
            .option("--agent <id>", "Agent id", "main")
            .action(async (opts) => {
            const dbPath = knownAgent(cfg, opts.agent);
            const memory = options.memory?.();
            if (!memory) {
                console.log(JSON.stringify({ status: "unavailable" }));
                process.exitCode = 1;
                return;
            }
            const { manager, error } = await memory.getMemorySearchManager({ cfg, agentId: opts.agent });
            if (!manager || !manager.listMaintenanceTasks || !manager.updateMaintenanceTask || !manager.readFile) {
                console.log(JSON.stringify({ status: "unavailable", reason: error ?? "memory manager unavailable" }));
                process.exitCode = 1;
                return;
            }
            try {
                const qaCfg = options.pluginConfig?.qualityAudit;
                const decision = qaCfg?.enabled && options.config.maintenance.autoAuditQuality
                    ? await skillReplayDecision(options.pluginConfig, options.hostCredential)
                    : undefined;
                const maintenanceManager = {
                    listMaintenanceTasks: params => manager.listMaintenanceTasks(params),
                    ...(manager.recordMaintenanceTaskFailure
                        ? { recordMaintenanceTaskFailure: params => manager.recordMaintenanceTaskFailure(params) }
                        : {}),
                    updateMaintenanceTask: params => manager.updateMaintenanceTask(params),
                    readFile: params => manager.readFile(params),
                    ...(manager.auditQuality ? { auditQuality: params => manager.auditQuality(params) } : {}),
                };
                await withStoreAsync(dbPath, async (store) => {
                    const result = await runStewardMaintenancePass({
                        agentId: opts.agent,
                        workStore: store,
                        owner: `steward-cli:${process.pid}:${randomUUID()}`,
                        ignoreDueAt: true,
                        manager: maintenanceManager,
                        runner: options.createRunner(),
                        ...(qaCfg?.enabled && decision?.apiKey ? {
                            qualityAudit: {
                                enabled: true,
                                corpora: qaCfg.corpora,
                                minNoise: qaCfg.minNoise,
                                apiKey: decision.apiKey,
                                ...(decision.endpoint ? { endpoint: decision.endpoint } : {}),
                                ...(decision.model ? { model: decision.model } : {}),
                                timeoutMs: options.pluginConfig?.decisionModel.timeoutMs ?? DEFAULTS.decisionModel.timeoutMs,
                            },
                        } : {}),
                        intervalMinutes: options.config.maintenance.intervalMinutes,
                        maxTasksPerRun: options.config.maintenance.maxTasksPerRun,
                        maxTaskAttempts: options.config.maintenance.maxTaskAttempts,
                        maxContextChars: options.config.maintenance.maxContextChars,
                        timeoutMs: options.config.maintenance.timeoutMs,
                        autoAuditQuality: options.config.maintenance.autoAuditQuality,
                        auditMaxPagesPerRun: options.config.maintenance.auditMaxPagesPerRun,
                        maxConsecutiveFailures: options.config.provider.maxConsecutiveFailures,
                        maxPassMinutes: options.config.maxPassMinutes,
                        ...(options.config.model ? { modelId: options.config.model } : {}),
                    });
                    console.log(JSON.stringify(result, null, 2));
                    if (result.status === "failed")
                        process.exitCode = 1;
                });
            }
            finally {
                try {
                    await memory.release?.(opts.agent);
                }
                catch { }
            }
        });
        /** `--x <n>` hours, `0` allowed. */
        const hoursOption = (value, flag) => {
            const hours = Number(value);
            if (!Number.isFinite(hours) || hours < 0)
                throw new Error(`${flag} must be a non-negative number`);
            return hours;
        };
        /**
         * The local `--agent` id selects the store; only the operator-assigned `--agent-alias` leaves the node, so a
         * client-named agent id never becomes a Prometheus label or hub row key.
         */
        const fleetIds = (opts) => ({ nodeId: opts.node, agentId: opts.agentAlias, sourceAgentId: opts.agent });
        /** Optional `--push <endpoint>`: POST the snapshot to the hub (https:// unless loopback, enforced by pushNodeSnapshot). */
        const pushFleetSnapshot = async (snapshot, opts) => {
            if (opts.push === undefined) {
                if (opts.tokenFile !== undefined)
                    throw new Error("--token-file requires --push");
                return;
            }
            const timeoutMs = nonNegativeIntOption(opts.pushTimeoutMs, "--push-timeout-ms");
            await pushNodeSnapshot(snapshot, { endpoint: opts.push, timeoutMs, ...(opts.tokenFile === undefined ? {} : { apiKeyFile: resolve(opts.tokenFile) }) });
        };
        const fleetOptions = (command, nodeHelp, pushPath) => command
            .option("--agent <id>", "Local agent id whose store is read (never exported)", "main")
            .option("--agent-alias <alias>", "Operator-assigned agent alias reported in place of the agent id", "default")
            .option("--node <id>", nodeHelp, "local")
            .option("--push <url>", `POST the JSON snapshot to this hub endpoint (e.g. https://hub.example${pushPath})`)
            .option("--token-file <path>", "Bearer token file for --push")
            .option("--push-timeout-ms <n>", "Timeout for --push in ms (0 = none)", "10000");
        fleetOptions(root.command("fleet-telemetry").description("Anonymous Fleet Organism telemetry snapshot for one agent (read-only)"), "Operator-assigned node alias reported to the fleet hub", "/api/v1/telemetry")
            .option("--since-hours <n>", "Outcome lookback in hours (0 = all history)", "24")
            .option("--format <format>", "json or prometheus", "json")
            .action(async (opts) => {
            const format = oneOf(opts.format, ["json", "prometheus"], "--format");
            const sinceHours = hoursOption(opts.sinceHours, "--since-hours");
            const snapshot = buildNodeTelemetrySnapshot(knownAgent(cfg, opts.agent), { ...fleetIds(opts), sinceHours });
            await pushFleetSnapshot(snapshot, opts);
            console.log(format === "prometheus" ? formatPrometheusMetrics([snapshot]).trimEnd() : JSON.stringify(snapshot, null, 2));
        });
        fleetOptions(root.command("fleet-brief").description("Operator-only Fleet Morning Brief for one agent (read-only; never telemetry)"), "Operator-assigned node alias", "/api/v1/brief")
            .option("--due-soon-hours <n>", "Expectations due within n hours (0 = overdue only)", "24")
            .option("--limit <n>", "Maximum items per section (0 = unlimited)", "0")
            .option("--format <format>", "json or markdown", "json")
            .action(async (opts) => {
            const format = oneOf(opts.format, ["json", "markdown"], "--format");
            const dueSoonHours = hoursOption(opts.dueSoonHours, "--due-soon-hours");
            const limit = nonNegativeIntOption(opts.limit, "--limit");
            const dbPath = knownAgent(cfg, opts.agent);
            const ids = fleetIds(opts);
            const brief = buildNodeBriefSnapshot(dbPath, { ...ids, dueSoonHours, limit });
            await pushFleetSnapshot(brief, opts);
            console.log(format === "markdown"
                ? renderFleetMorningBrief([brief], [buildNodeTelemetrySnapshot(dbPath, { ...ids, nowMs: brief.collectedAtMs })]).trimEnd()
                : JSON.stringify(brief, null, 2));
        });
        root.command("fleet-commons").description("Cached Fleet Commons entries (read-only); --sync pulls the feed into search now")
            .option("--agent <id>", "Agent id", "main")
            .option("--sync", "Sync the configured feed into this agent's cache and unblock-fleet collection", false)
            .action(async (opts) => {
            const dbPath = knownAgent(cfg, opts.agent);
            const enabled = options.pluginConfig?.fleetCommons.enabled ?? false;
            if (opts.sync) {
                if (!enabled) {
                    console.log(JSON.stringify({ status: "disabled" }));
                    process.exitCode = 1;
                    return;
                }
                await withCliManager(opts.agent, () => true, async (manager) => {
                    if (!manager?.syncFleetCommons) {
                        console.log(JSON.stringify({ status: "unavailable", reason: "memory index unavailable for this agent" }));
                        process.exitCode = 1;
                        return;
                    }
                    console.log(JSON.stringify(await manager.syncFleetCommons(), null, 2));
                });
                return;
            }
            // Each reader opens an existing file read-only and never creates or migrates anything.
            console.log(JSON.stringify({
                agentId: opts.agent, enabled, summary: summarizeFleetCommons(dbPath), entries: readFleetCommonsEntries(dbPath),
            }, null, 2));
        });
        root.command("requeue").description("Explicitly re-drive one quarantined or completed work item")
            .requiredOption("--scope <scope>", "Exact work scope")
            .option("--kind <kind>", `Work kind (e.g. people_shadow, people_interactions, captains_log, outcome_ledger, expectations, memory_crystals, overnight_thinking, ${SKILLS_WORK_KIND})`, PEOPLE_SHADOW_KIND)
            .option("--agent <id>", "Agent id", "main")
            .action((opts) => {
            const dbPath = knownAgent(cfg, opts.agent);
            withStore(dbPath, store => {
                if (!store.get(opts.kind, opts.scope)) {
                    console.log(JSON.stringify({ status: "not_found" }));
                    process.exitCode = 1;
                    return;
                }
                if (!store.requeue(opts.kind, opts.scope)) {
                    console.log(JSON.stringify({ status: "busy", item: store.get(opts.kind, opts.scope) }, null, 2));
                    process.exitCode = 1;
                    return;
                }
                console.log(JSON.stringify({ status: "requeued", item: store.get(opts.kind, opts.scope) }, null, 2));
            });
        });
    }, { descriptors: [{ name: "memory-steward", description: "Steward background work status, People report, Captain's Log, outcomes, blockers, expectations, crystals, overnight thinking, skill proposals and fleet telemetry", hasSubcommands: true }] });
}
