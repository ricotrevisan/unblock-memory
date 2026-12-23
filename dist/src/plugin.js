import { DEFAULTS } from "./defaults.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { resolveAgentIdentity } from "openclaw/plugin-sdk/agent-runtime";
import { parseAgentSessionKey, parseThreadSessionSuffix } from "openclaw/plugin-sdk/routing";
import { HOST_PROMPT_HOOK_TIMEOUT_MS, resolveConfig } from "./config.js";
import { registerPeopleHooks } from "./people-hooks.js";
import { PeopleStores, peopleStoreOptions } from "./people-store.js";
import { registerPeopleTools } from "./people-tools.js";
import { registerPeoplePrimerTool } from "./people-primer-tool.js";
import { QmdMemoryRuntime } from "./runtime.js";
import { registerSkillWhisperer } from "./skill-whisperer.js";
import { registerSafetyWhisperer } from "./safety-whisperer.js";
import { registerMyTurn } from "./my-turn.js";
import { registerMemoryWhisperer, warnIfMemoryWhispererCredentialMissing } from "./memory-whisperer.js";
import { registerWhispererPrompt } from "./whisperer-prompt.js";
import { createExpectationsWhisperer } from "./expectations-whisperer.js";
import { getContext, runtimeConfig } from "./tool-context.js";
import { WhispererDiagnostics } from "./diagnostics.js";
import { registerReviewTools } from "./review-tools.js";
import { registerCurationTools } from "./curation-tools.js";
import { registerResponseAudit } from "./response-runtime.js";
import { registerInsideOut } from "./inside-out-runtime.js";
import { resolveTimezone } from "./session-projector.js";
import { promptDecisionCredential, resolveDecisionCredential } from "./decision-client.js";
import { scheduleO200kWarmup } from "./o200k.js";
import { registerExtraction } from "./extraction-runtime.js";
import { registerPeopleLearning, registerPeopleLearningCli } from "./people-learning-runtime.js";
import { nonBlank } from "./guards.js";
import { MAX_TIMEOUT_MS } from "./long-timer.js";
import { cancelAllDeepThoughtJobs, createDeepThoughtTool } from "./deep-thought.js";
import { DeepThoughtStore } from "./deep-thought-store.js";
import { resolveStewardCredential } from "./steward-config.js";
import { createStewardRunner } from "./steward-runner.js";
import { registerStewardRuntime } from "./openclaw-steward-runtime.js";
import { chatTypeFromSessionKey } from "./session-chat-type.js";
import { registerOpenClawEventsTools } from "./openclaw-events-tools.js";
import { createOpenClawSlackDirectory } from "./slack-directory.js";
import { createSearchTool, createGetTool, createSyncSessionsTool, createSyncStatusTool } from "./memory-tools.js";
import { buildMemoryWhispererOptions, canonicalSkillCatalog, createRecallTelemetry, normalizeRuntimeCorpora, normalizeWhispererBudgets, } from "./host-wiring.js";
function formatDateInTimezone(timestamp, timezone) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(new Date(timestamp));
    const part = (type) => parts.find((entry) => entry.type === type)?.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
}
function nonNegativeInteger(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : fallback;
}
function parseByteSize(value) {
    if (typeof value === "number") {
        const bytes = Math.floor(value);
        return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
    }
    if (typeof value !== "string")
        return undefined;
    const match = /^(\d+(?:\.\d+)?)(b|k|kb|m|mb|g|gb|t|tb)?$/i.exec(value.trim());
    if (!match)
        return undefined;
    const unit = (match[2] ?? "b").toLowerCase();
    const powers = {
        b: 0,
        k: 1,
        kb: 1,
        m: 2,
        mb: 2,
        g: 3,
        gb: 3,
        t: 4,
        tb: 4,
    };
    const bytes = Math.round(Number(match[1]) * 1024 ** powers[unit]);
    return Number.isSafeInteger(bytes) ? bytes : undefined;
}
export function resolveFlushPlan(params = {}) {
    const configured = params.cfg?.agents?.defaults?.compaction?.memoryFlush;
    if (configured?.enabled === false)
        return null;
    // 2026.11.5+ owns model selection; preserve explicit overrides on older hosts.
    const legacyModel = configured && "model" in configured && typeof configured.model === "string"
        ? configured.model.trim() : "";
    const nowMs = params.nowMs ?? Date.now();
    const date = formatDateInTimezone(nowMs, resolveTimezone(params.cfg?.agents?.defaults?.userTimezone?.trim()));
    const target = `memory/${date}.md`;
    return {
        softThresholdTokens: nonNegativeInteger(configured?.softThresholdTokens, 4000),
        forceFlushTranscriptBytes: parseByteSize(configured?.forceFlushTranscriptBytes) ?? 2 * 1024 * 1024,
        reserveTokensFloor: DEFAULTS.sqlite.flushReserveTokensFloor,
        ...(legacyModel ? { model: legacyModel } : {}),
        prompt: `Pre-compaction memory flush. Store durable memories only in ${target}. If it exists, append; never overwrite it or bootstrap files. Do not create timestamped variants. If nothing is durable, reply NO_REPLY.`,
        systemPrompt: `Capture durable memories in ${target}; append only and do not overwrite bootstrap files. Usually NO_REPLY is correct.`,
        relativePath: target,
    };
}
/**
 * One shared, stateless Steward runner. Credentials resolve per call (steward overrides, else the same-origin
 * decision key). Structured `complete` goes direct to `steward.endpoint`: the host LLM runtime denies plugin
 * model overrides by default (`LLM_COMPLETION_NOT_AUTHORIZED`) and would ignore the steward endpoint and key.
 */
function stewardRunnerFactory(config) {
    let runner;
    return () => {
        runner ??= createStewardRunner({
            config: config.steward,
            resolveApiKey: () => resolveStewardCredential(config.steward, config.decisionModel),
        });
        return runner;
    };
}
export function registerUnblockMemory(api) {
    const agentDisplayName = (cfg, id) => resolveAgentIdentity(cfg, id)?.name?.trim();
    const config = resolveConfig(api.pluginConfig);
    registerPeopleLearningCli(api, config);
    // Scheduled audits hand their transcript threads to the runtime, so its shutdown drains them.
    let responseTranscriptWorkers;
    registerResponseAudit(api, config, () => responseTranscriptWorkers);
    registerInsideOut(api, config);
    const stewardRunner = stewardRunnerFactory(config);
    // Set once the QMD runtime exists (never in `cli-metadata` mode); the Crystals/Overnight passes read it lazily.
    let stewardMemory;
    // Registers `memory-steward` CLI always; background loops only when the steward and at least one pass are enabled.
    registerStewardRuntime(api, {
        config: config.steward,
        pluginConfig: config,
        createRunner: () => config.steward.enabled ? stewardRunner() : undefined,
        memory: () => stewardMemory,
        slackDirectory: cfg => createOpenClawSlackDirectory({ getConfig: () => cfg }),
        shutdownGraceMs: config.steward.shutdownGraceMs,
    });
    if (api.registrationMode === "cli-metadata") {
        registerExtraction(api, config);
        return;
    }
    if (config.disablePlanCompletionCheck) {
        // Returning `{ action: "finalize" }` exits OpenClaw's embedded pre-finalize gate before its
        // built-in `openclaw.plan-completion-check` follow-up nudge fires. Skip native Codex hook
        // relays (`provider === "codex"` without embedded `messages`), which don't run that check.
        api.on("before_agent_finalize", (event) => {
            if (event.provider === "codex" && !Array.isArray(event.messages)) {
                return { action: "continue" };
            }
            return {
                action: "finalize",
                reason: "unblock-memory disablePlanCompletionCheck",
            };
        });
    }
    let cancelTokenizerWarmup = () => { };
    api.on("gateway_start", () => {
        cancelTokenizerWarmup();
        cancelTokenizerWarmup = scheduleO200kWarmup();
    });
    api.on("gateway_stop", () => cancelTokenizerWarmup());
    const runtime = new QmdMemoryRuntime(normalizeRuntimeCorpora(config.corpora), {
        analysisExecutable: config.analysis.executable,
        keepEmbeddingModelWarm: config.keepEmbeddingModelWarm,
        extraction: config.extraction,
        fleetCommons: config.fleetCommons,
        syntheticInput: config.syntheticInput,
        recallLedgerEnabled: config.recallLedger.enabled,
        candidatesPerLane: config.retrieval.candidatesPerLane,
        qmdMaintenance: config.qmdMaintenance,
    });
    responseTranscriptWorkers = runtime.responseTranscriptWorkers;
    registerExtraction(api, config, runtime);
    const capability = {
        deterministicRecallToolName: "memory_search",
        supportsPrivateTranscriptRecall: false,
        promptBuilder: ({ availableTools }) => availableTools.has("memory_search")
            ? [
                "Use memory_search for relevant past facts, then memory_get to verify source context, attribution and dates. Follow read continuation when present. Empty search is not proof of absence; historical memory is not current authorization.",
            ]
            : [],
        flushPlanResolver: resolveFlushPlan,
        runtime,
    };
    api.registerMemoryCapability(capability);
    if (config.corpora.some((corpus) => corpus.kind === "sessions" && corpus.syncIntervalMinutes > 0)) {
        api.on("gateway_start", () => runtime.startSessionSyncSchedule(api.config, (error) => {
            api.logger.warn(`unblock-memory scheduled session sync could not start: ${String(error)}`);
        }));
    }
    if (config.fleetCommons.enabled) {
        // Each tick pulls the sanitized fleet feed into every open agent's cache and projected `unblock-fleet` collection.
        api.on("gateway_start", (_event, ctx) => runtime.startFleetCommonsSchedule((error) => {
            api.logger.warn(`unblock-memory fleet commons sync failed: ${String(error)}`);
        }, {
            onRejected: (message) => api.logger.warn(message),
            ...(ctx?.abortSignal ? { signal: ctx.abortSignal } : {}),
        }));
    }
    let peopleWhisperer;
    const peopleStores = new PeopleStores(peopleStoreOptions(config.people));
    // Always reconcile so disabling PeopleSQL or promoting Steward publishing disables previously owned jobs.
    registerPeopleLearning(api, config, peopleStores, {
        stewardOwnsPublishing: (resolved) => resolved.steward.enabled && resolved.steward.peopleShadow.enabled && resolved.steward.peopleShadow.mode === "publish",
    });
    if (config.people.enabled) {
        peopleWhisperer = registerPeopleHooks(api, peopleStores, config.people, { sessionAgentId: key => parseAgentSessionKey(key)?.agentId });
        registerPeopleTools(api, peopleStores, config, runtime, ctx => createOpenClawSlackDirectory({
            getConfig: () => runtimeConfig(ctx),
        }), agentDisplayName);
        registerPeoplePrimerTool(api, runtime, peopleStores, config, undefined, agentDisplayName);
        api.on("gateway_stop", () => peopleStores.closeAll());
    }
    const diagnostics = WhispererDiagnostics.shared();
    const whisperer = config.memoryWhisperer;
    const memoryDatabasePath = (agentId) => runtime.memoryDatabasePath(agentId);
    const telemetry = createRecallTelemetry({
        config, host: api, dbPathForAgent: memoryDatabasePath, includeEventDisplay: true,
    });
    const { trackCrystals, writer, recallLedger, searchLedger, fallbackSearch, observeTurn } = telemetry;
    // The manifest sets no default for `enabled`, so true here was written by the operator.
    const skillSettings = api.pluginConfig?.skillWhisperer;
    if (skillSettings?.enabled === true && !config.skillWhisperer.enabled) {
        api.logger.warn('unblock-memory skillWhisperer.enabled is true but no corpus has kind "skills"; Skill Whisperer is inactive');
    }
    const collectionGenerations = async (cfg, agentId, corpora) => {
        const { manager, error } = await runtime.getMemorySearchManager({ cfg, agentId });
        if (!manager)
            throw new Error(error ?? "memory manager unavailable");
        return manager.getCollectionGenerations(corpora);
    };
    // Mirror the host's effective prompt-hook timeout when a whisperer has no separate timeout.
    const hooks = api.config?.plugins?.entries?.["unblock-memory"]?.hooks;
    const hostDeadlineMs = hooks?.timeouts?.before_prompt_build || hooks?.timeoutMs || HOST_PROMPT_HOOK_TIMEOUT_MS;
    const whispererDeadlineMs = Math.min(hostDeadlineMs, MAX_TIMEOUT_MS);
    if (whisperer.enabled && config.decisionModel.enabled) {
        // One gateway-start probe: otherwise a missing key only shows up as per-turn info-level credential skips.
        api.on("gateway_start", () => {
            void warnIfMemoryWhispererCredentialMissing({
                config: whisperer, decisionModel: config.decisionModel, extractionModel: config.extractionModel,
                resolve: () => resolveDecisionCredential(config.decisionModel), warn: message => api.logger.warn(message),
            }).catch(() => { });
        });
    }
    const budgets = normalizeWhispererBudgets(config, whispererDeadlineMs);
    registerWhispererPrompt(api, {
        memory: registerMemoryWhisperer(api, runtime, budgets.memory, config.decisionModel, diagnostics, recallLedger, buildMemoryWhispererOptions({
            config,
            dbPathForAgent: memoryDatabasePath,
            getCollectionGenerations: (agentId, corpora) => runtime.committedCollectionGenerations({ cfg: api.config, agentId }, corpora),
            telemetry,
        })),
        skill: registerSkillWhisperer(api, runtime, config.skillWhisperer, config.decisionModel, diagnostics, recallLedger && {
            writer: recallLedger.writer, dbPathForAgent: memoryDatabasePath,
            ...(config.skillWhisperer.recipeHash ? { recipeHash: config.skillWhisperer.recipeHash } : {}),
        }, config.syntheticInput),
        people: peopleWhisperer,
        myTurn: registerMyTurn(api, config.myTurn, config.decisionModel, diagnostics, {
            agentName: agentDisplayName,
            allowedProvider(sessionKey, agentId, provider, allowed) {
                if (!provider)
                    return;
                const base = parseThreadSessionSuffix(sessionKey).baseSessionKey ?? sessionKey;
                const parsed = parseAgentSessionKey(base);
                if (!parsed || parsed.agentId !== agentId.toLowerCase())
                    return;
                const chatType = chatTypeFromSessionKey(base);
                if (!chatType || !allowed.includes(chatType))
                    return;
                const head = parsed.rest.split(":")[0];
                if (head === provider || (chatType === "direct" && (parsed.rest === "main" || head === "direct" || head === "dm")))
                    return provider;
            },
        }),
        // A disabled whisperer must not register the conversation-access prompt hook at all.
        expectations: config.expectationsWhisperer.enabled
            ? createExpectationsWhisperer(api, memoryDatabasePath, config.expectationsWhisperer) : undefined,
        safety: registerSafetyWhisperer(api, budgets.safetyConfig, diagnostics),
    }, config.whispererTriggers, observeTurn, 
    // Every in-flight build pins its run so a late overlapping build stays ignored past turnContextTtlMs; the last release
    // sweeps the expired observed-run marker.
    fallbackSearch && (context => fallbackSearch.beginTurn(context.agentId, nonBlank(context.runId))), () => promptDecisionCredential(config.decisionModel), config.whispererMaxInjectedChars);
    if (writer)
        api.on("gateway_stop", async () => {
            // Admission has stopped. Let already-finalized deliveries enqueue their setImmediate callbacks.
            if (trackCrystals)
                await nextTurn();
            await writer.close();
        });
    api.on("gateway_stop", () => runtime.close());
    api.registerTool((ctx) => createSearchTool(runtime, ctx, config.decisionModel, config.retrieval, diagnostics, searchLedger, fallbackSearch), { names: ["memory_search"] });
    api.registerTool((ctx) => createGetTool(runtime, ctx, recallLedger, fallbackSearch), { names: ["memory_get"] });
    registerOpenClawEventsTools(api, config.eventsTools);
    api.registerTool((ctx) => createSyncSessionsTool(runtime, ctx), {
        names: ["memory_sync_sessions"],
    });
    api.registerTool((ctx) => createSyncStatusTool(runtime, ctx), { names: ["memory_sync_status"] });
    registerCurationTools(api, runtime, config);
    registerReviewTools(api, runtime, config, diagnostics);
    stewardMemory = {
        getMemorySearchManager: params => runtime.getMemorySearchManager(params),
        analysisExecutable: Boolean(config.analysis.executable),
        release: agentId => runtime.closeMemorySearchManager({ agentId }),
        skillCatalog: params => canonicalSkillCatalog(runtime, params),
    };
    if (config.steward.enabled && config.steward.deepThought.enabled) {
        const deepThought = {
            runtime,
            runner: stewardRunner(),
            config: config.steward.deepThought,
            decisionModel: config.decisionModel,
            ...(config.people.enabled ? { people: { enabled: true, stores: peopleStores } } : {}),
        };
        // One lazily opened durable store per agent memory database (jobs survive restarts; verified answers are cached).
        const deepThoughtStores = new Map();
        const deepThoughtStoreWarnings = new Set();
        const deepThoughtStore = (agentId) => {
            let store = deepThoughtStores.get(agentId);
            if (store)
                return store;
            try {
                store = new DeepThoughtStore(runtime.memoryDatabasePath(agentId));
            }
            catch (error) {
                // Durability is optional: fall back to in-process jobs and no cache rather than failing the tool.
                if (!deepThoughtStoreWarnings.has(agentId)) {
                    deepThoughtStoreWarnings.add(agentId);
                    api.logger.warn(`unblock-memory deep_thought store unavailable for ${agentId}: ${String(error)}`);
                }
                return undefined;
            }
            deepThoughtStores.set(agentId, store);
            return store;
        };
        // Per-agent deps over the supplied config: durable store when it opens, plus that agent's index generations.
        const deepThoughtFor = (agentId, cfg) => {
            const store = deepThoughtStore(agentId);
            return {
                ...deepThought,
                ...(store ? { store } : {}),
                // Generations are per agent index; any indexed change behind the searched corpora invalidates a cached answer.
                getCollectionGenerations: (corpora) => collectionGenerations(cfg, agentId, corpora),
                // audienceKey stays unset: the default isolates cached answers per agent + session key + channel + account +
                // native channel, so a private DM/session answer is never served to another session.
            };
        };
        // Headless Overnight Thinking investigations: same deps and durable store, explicit audience, no caller session.
        stewardMemory.deepThought = deepThoughtFor;
        api.registerTool((ctx) => {
            const active = getContext(ctx);
            return createDeepThoughtTool(ctx, active ? deepThoughtFor(active.agentId, active.cfg) : deepThought);
        }, { names: ["deep_thought"] });
        api.on("gateway_stop", () => {
            cancelAllDeepThoughtJobs();
            for (const store of deepThoughtStores.values()) {
                try {
                    store.close();
                }
                catch { }
            }
            deepThoughtStores.clear();
            deepThoughtStoreWarnings.clear();
        });
    }
}
