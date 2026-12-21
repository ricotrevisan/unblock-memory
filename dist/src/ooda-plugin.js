import { existsSync } from "node:fs";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import manifest from "../ooda.plugin.json" with { type: "json" };
import { oodaConversationAudience, resolveOodaConfig } from "./ooda-config.js";
import { OodaTranscriptSource, oodaMessage, visibleOodaEvent } from "./ooda-transcript-reader.js";
import { QmdMemoryRuntime } from "./qmd-runtime.js";
import { createGetTool, createSearchTool, createSyncSessionsTool, createSyncStatusTool } from "./memory-tools.js";
import { registerEventsTools } from "./events-tools.js";
import { registerPeopleTools } from "./people-tools.js";
import { registerPeoplePrimerTool } from "./people-primer-tool.js";
import { createOodaPeopleWhisperer, oodaCorePersonId } from "./people-hooks.js";
import { peopleStoreOptions } from "./people-database.js";
import { PeopleStorePool } from "./people-store-pool.js";
import { oodaSlackDirectory } from "./ooda-slack-directory.js";
import { WhispererDiagnostics } from "./diagnostics.js";
import { createWhispererPrompt } from "./whisperer-prompt.js";
import { registerMemoryWhisperer, warnIfMemoryWhispererCredentialMissing } from "./memory-whisperer.js";
import { registerSkillWhisperer } from "./skill-whisperer.js";
import { registerMyTurn } from "./my-turn.js";
import { registerSafetyWhisperer } from "./safety-whisperer.js";
import { createExpectationsWhisperer } from "./expectations-whisperer.js";
import { createExpectationSignals } from "./ooda-signals-bridge.js";
import { promptDecisionCredential, resolveDecisionCredential, resolveExtractionCredential, } from "./decision-client.js";
import { HOT_PATH_BUSY_TIMEOUT_MS } from "./memory-database.js";
import { nonBlank, record } from "./guards.js";
import { createDisposableLongSignal, MAX_TIMEOUT_MS, setLongInterval } from "./long-timer.js";
import { scheduleO200kWarmup } from "./o200k.js";
import { DEFAULTS } from "./defaults.js";
import { isSqliteBusy, WorkStore } from "./work-store.js";
import { jsonResult } from "./tool-result.js";
import { registerCurationTools } from "./curation-tools.js";
import { registerReviewTools } from "./review-tools.js";
import { createDeepThoughtTool, drainDeepThoughtJobs } from "./deep-thought.js";
import { DeepThoughtStore, deepThoughtAudienceKey } from "./deep-thought-store.js";
import { createStewardRunner } from "./steward-runner.js";
import { resolveStewardCredential } from "./steward-config.js";
import { createStewardRuntime } from "./steward-runtime.js";
import { createOodaPeopleInventory } from "./ooda-people-inventory.js";
import { createOodaOperator } from "./ooda-operator.js";
import { oodaCancelMethod, oodaRpcMethods } from "./ooda-rpc-methods.js";
import { normalizeOodaToolInput, oodaToolSchema } from "./ooda-tool-schema.js";
import { buildMemoryWhispererOptions, canonicalSkillCatalog, createRecallTelemetry, normalizeRuntimeCorpora, normalizeWhispererBudgets, } from "./host-wiring.js";
const COMMIT_COALESCE_MS = 50;
/** Node's timer ceiling (2^31 - 1 ms): a longer delay fires after 1 ms (`TimeoutOverflowWarning`), spinning the queue. */
const MAX_TIMER_MS = 2_147_483_647;
function wakeSurface(lane) {
    return lane === "cron" || lane === "heartbeat" || lane === "subagent" ? lane : "user";
}
function peopleSighting(principal) {
    const accountScope = nonBlank(principal?.accountId), externalId = nonBlank(principal?.userId);
    if (principal?.isBot !== false || !accountScope || !externalId)
        return;
    return {
        key: JSON.stringify([principal.medium, accountScope, externalId]),
        identity: { provider: principal.medium, accountScope, externalId, displayName: principal.userName, isBot: false },
        corePersonId: oodaCorePersonId(principal),
    };
}
/** Coalesces transcript commits into debounced People identity writes and backed-off session sync passes. */
export function createCommitCoalescer(deps) {
    const { agentId, stores, runtime, runtimeInit, sessionSyncEnabled, retry, maxWakeDeferralMs, signal, logger, warn } = deps;
    const pendingPeople = new Map();
    let scheduled;
    let scheduledAt = 0;
    let requestedEpoch = 0;
    let sync = { status: "idle" };
    /** Retrieval wakes in flight: an owed commit sync waits so indexing never competes with the turn's recall. */
    let activeWakes = 0;
    /** When active wakes first held back the current owed sync; bounded by `maxWakeDeferralMs` so busy agents still index. */
    let deferredSince;
    /** Wakes no longer hold the owed sync: none are in flight, or they have deferred it for `maxWakeDeferralMs`. */
    function wakeHoldExpired(now) {
        return !activeWakes || (maxWakeDeferralMs > 0 && deferredSince !== undefined && now - deferredSince >= maxWakeDeferralMs);
    }
    function writePeopleSighting({ identity, corePersonId }, busyTimeoutMs) {
        const store = stores.get(agentId, { busyTimeoutMs });
        store.withBusyTimeout(busyTimeoutMs, () => store.observeIdentity(identity, { corePersonId }));
    }
    function flushPeople(busyTimeoutMs) {
        for (const [key, sighting] of pendingPeople) {
            try {
                writePeopleSighting(sighting, busyTimeoutMs);
            }
            catch (error) {
                if (isSqliteBusy(error))
                    return; // The same write lock would block every remaining observation.
                logger.warn("Unblock Memory People observation failed", { error: String(error) });
            }
            pendingPeople.delete(key);
        }
    }
    function queue(requestSync) {
        if (signal.aborted)
            return;
        if (requestSync && sessionSyncEnabled) {
            requestedEpoch++;
            if (sync.status === "idle")
                sync = { status: "owed", retryAt: 0, retryDelayMs: retry.initialMs };
        }
        // While a wake is in flight an owed sync stays owed (up to `maxWakeDeferralMs`); releasing the last wake re-queues it.
        const now = performance.now();
        deferredSince = sync.status === "owed" && activeWakes ? deferredSince ?? now : undefined;
        const syncDue = sync.status === "owed" && (!activeWakes || maxWakeDeferralMs > 0);
        if (!pendingPeople.size && !syncDue)
            return;
        const syncAt = sync.status === "owed" ? Math.max(sync.retryAt, deferredSince === undefined ? 0 : deferredSince + maxWakeDeferralMs) : now;
        const afterMs = !pendingPeople.size
            ? Math.min(MAX_TIMER_MS, Math.max(COMMIT_COALESCE_MS, syncAt - now)) : COMMIT_COALESCE_MS;
        // An earlier timer already covers this request; a later one (deferral deadline, backoff) yields to a sooner need.
        if (scheduled) {
            if (scheduledAt <= now + afterMs)
                return;
            clearTimeout(scheduled);
        }
        scheduledAt = now + afterMs;
        scheduled = setTimeout(() => {
            scheduled = undefined;
            if (signal.aborted)
                return;
            flushPeople(HOT_PATH_BUSY_TIMEOUT_MS);
            const fired = performance.now();
            if (sync.status === "owed" && wakeHoldExpired(fired) && fired >= sync.retryAt) {
                deferredSince = undefined;
                const epoch = requestedEpoch;
                const { retryDelayMs } = sync;
                let succeeded = false;
                const done = Promise.resolve().then(async () => {
                    if (signal.aborted)
                        return;
                    const admission = await runtime.beginSessionSync(runtimeInit);
                    if (admission.status === "started")
                        succeeded = await admission.completion === "completed";
                    // Runs already in flight may have missed the latest commit, including successful local runs.
                    else if (admission.status === "already_running")
                        await runtime.waitForSessionSync(agentId);
                }).catch(warn).finally(() => {
                    sync = succeeded && requestedEpoch === epoch ? { status: "idle" }
                        : { status: "owed", retryAt: succeeded ? 0 : performance.now() + retryDelayMs,
                            retryDelayMs: succeeded ? retry.initialMs : Math.min(retry.maxMs, retryDelayMs * 2) };
                    queue(false);
                });
                sync = { status: "running", done };
            }
            queue(false);
        }, afterMs);
        scheduled.unref();
    }
    return {
        queue,
        cancelTimer() { clearTimeout(scheduled); },
        runningSync() { return sync.status === "running" ? [sync.done] : []; },
        /** Defers commit-triggered sync until the returned release runs (idempotent: call it on settle and at the deadline). */
        beginWake() {
            activeWakes++;
            let released = false;
            return () => {
                if (released)
                    return;
                released = true;
                if (--activeWakes === 0 && sync.status === "owed")
                    queue(false);
            };
        },
        observePeopleWake(principal) {
            const sighting = peopleSighting(principal);
            if (!sighting || sighting.corePersonId === undefined)
                return;
            try {
                writePeopleSighting(sighting, HOT_PATH_BUSY_TIMEOUT_MS);
                pendingPeople.delete(sighting.key); // The live wake supersedes any queued link for this sighting.
            }
            catch (error) {
                if (!isSqliteBusy(error)) {
                    warn(error);
                    return;
                }
                pendingPeople.set(sighting.key, sighting);
                queue(false);
            }
        },
        enqueuePeopleSighting(principal) {
            const sighting = peopleSighting(principal);
            if (!sighting)
                return;
            const { key, corePersonId } = sighting;
            pendingPeople.set(key, { ...sighting, corePersonId: corePersonId === undefined ? pendingPeople.get(key)?.corePersonId : corePersonId });
        },
        async drainPeople() {
            const deadline = performance.now() + DEFAULTS.sqlite.mainBusyTimeoutMs;
            while (pendingPeople.size) {
                const remaining = Math.floor(deadline - performance.now());
                flushPeople(Math.max(0, Math.min(remaining, HOT_PATH_BUSY_TIMEOUT_MS)));
                if (!pendingPeople.size)
                    break;
                if (remaining <= 0)
                    throw new Error(`SQLite remained busy while draining ${pendingPeople.size} People observations`);
                await delay(Math.min(remaining, COMMIT_COALESCE_MS));
            }
        },
    };
}
/** The shared handlers subscribe to these lifecycle events; OODA owns when they are emitted. */
function wakeHooks(host) {
    const handlers = {};
    function get(name) { return handlers[name] ??= []; }
    const hooks = {
        on(name, listener) { get(name).push(listener); },
        config: {},
        logger: host.logger,
    };
    return {
        hooks,
        async emit(name, ...args) {
            for (const fn of get(name)) {
                try {
                    await Reflect.apply(fn, undefined, args);
                }
                catch (error) {
                    host.logger.warn(`Unblock Memory ${name} observer failed`, { error: String(error) });
                }
            }
        },
    };
}
/**
 * Newer OODA hosts expose an optional `resolveProviderCredential` (a configured provider key matched by name or normalized
 * URL origin, `undefined` when ambiguous or unconfigured). Older SDKs lack it, so detect it at runtime instead of
 * depending on a newer SDK type. A throwing or non-string lookup counts as unavailable and its error is never logged.
 */
function hostProviderCredential(host) {
    const lookup = host.resolveProviderCredential;
    if (typeof lookup !== "function")
        return undefined;
    return baseUrl => {
        try {
            const key = lookup.call(host, { baseUrl });
            return typeof key === "string" ? key : undefined;
        }
        catch {
            return undefined;
        }
    };
}
function instance(host, settings, diagnostics) {
    const { config, env } = settings;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const requests = new Set();
    const disposers = [];
    const warn = (error) => {
        if (!signal.aborted)
            host.logger.warn("Unblock Memory OODA operation failed", { error: String(error) });
    };
    const i = { cfg: {}, agentId: env.agentId };
    const agentName = () => host.agentName?.trim() || env.agentId;
    const dbPathForAgent = () => env.dbPath;
    // Explicit apiKey/apiKeyFile, then ambient CODEX_LB_API_KEY (Codex origin only), then the host's provider key.
    const hostCredential = hostProviderCredential(host);
    const decisionCredential = () => resolveDecisionCredential(config.decisionModel, hostCredential);
    let reader;
    const sessionScope = context => settings.scopeFor(context?.oodaConversationId)?.session;
    const runtime = new QmdMemoryRuntime({
        stateRoot: () => env.stateDir,
        agentIds: () => [env.agentId],
        agentName,
        workspace: () => env.workspaceDir,
        transcript: () => env.transcriptSource,
    }, normalizeRuntimeCorpora(config.corpora), {
        agentEnv: env, embeddings: settings.embeddings, legacyImport: settings.legacyImport,
        keepEmbeddingModelWarm: config.keepEmbeddingModelWarm, analysisExecutable: config.analysis.executable,
        extraction: config.extraction, fleetCommons: config.fleetCommons, syntheticInput: config.syntheticInput,
        recallLedgerEnabled: config.recallLedger.enabled, candidatesPerLane: config.retrieval.candidatesPerLane, onError: warn,
        qmdMaintenance: config.qmdMaintenance,
        sessionScope,
        legacyRecall: context => !settings.scopeFor(context?.oodaConversationId),
        sessionCurrent: indexed => {
            const meta = reader?.reader.getSessionMeta(indexed.sessionId);
            if (reader)
                return !!meta && !meta.archived && meta.rewriteGeneration === indexed.sourceGeneration && meta.maxSeq >= indexed.maxSeq;
            const branch = host.transcripts.readActiveBranch(indexed.sessionId, { fromSeq: indexed.maxSeq, limit: 1 });
            return !!branch && branch.session.status !== "archived" && branch.rewriteGeneration === indexed.sourceGeneration &&
                branch.session.conversationId === indexed.conversationId && branch.maxSeq >= indexed.maxSeq;
        },
    });
    const stores = new PeopleStorePool(dbPathForAgent, peopleStoreOptions(config.people));
    const runner = createStewardRunner({ config: config.steward,
        // The Steward scheduler's on/off switch is independent of an explicit investigation or operator run.
        resolveApiKey: () => resolveStewardCredential({ ...config.steward, enabled: true }, config.decisionModel, hostCredential) });
    let deepThoughtStore;
    const sharedAudience = `ooda:${env.agentId}`;
    const synthesisScope = (identity) => settings.scopeFor(identity.conversationId)
        ? deepThoughtAudienceKey(identity) : sharedAudience;
    const deepThought = () => {
        if (!deepThoughtStore) {
            try {
                deepThoughtStore = new DeepThoughtStore(env.dbPath);
            }
            catch (error) {
                warn(error);
            }
        }
        return { runtime, runner, lifetime: signal, config: config.steward.deepThought, decisionModel: config.decisionModel,
            resolveCredential: decisionCredential, people: { enabled: config.people.enabled, stores }, store: deepThoughtStore,
            getCollectionGenerations: async (corpora) => await runtime.committedCollectionGenerations(i, corpora) ?? {},
            audienceKey: ({ agentId, requestContext, requesterSenderId }) => synthesisScope({
                agentId, conversationId: requestContext.oodaConversationId, sessionKey: requestContext.sessionKey,
                provider: requestContext.messageChannel, accountId: requestContext.agentAccountId, senderId: requesterSenderId,
            }),
        };
    };
    const telemetry = createRecallTelemetry({
        config, host, dbPathForAgent, agentId: env.agentId, signal,
    });
    const { trackCrystals, writer, recallLedger: ledger, searchLedger, fallbackSearch: fallback, observeTurn } = telemetry;
    const { hooks, emit } = wakeHooks(host);
    async function diagnose() {
        const { manager, error } = await runtime.getMemorySearchManager(i);
        return {
            qmd: manager ? { ...manager.status(), ...await manager.diagnostics(), embeddingsEnabled: settings.embeddings } : { error },
            sessionSync: await runtime.sessionSyncStatus(env.agentId),
            whisperers: { ...diagnostics.snapshot(env.agentId), enabled: Object.keys(whisperers).filter(key => Boolean(whisperers[key])) },
            people: { enabled: config.people.enabled, primerEnabled: config.peoplePrimer.enabled, slackDirectory: !!oodaSlackDirectory(host) },
            recallLedger: ledger?.writer.stats(),
            ooda: { sdkMinor: host.sdkMinorVersion, stateDir: env.stateDir, indexPath: env.indexPath,
                transcriptReader: reader ? "open" : "pending_or_unavailable", lanes: settings.lanes },
        };
    }
    const tools = new Map([
        ["memory_search", ctx => createSearchTool(runtime, ctx, config.decisionModel, config.retrieval, diagnostics, searchLedger, fallback, "ooda", decisionCredential)],
        ["memory_get", ctx => createGetTool(runtime, ctx, ledger, fallback, "ooda")],
        ["memory_sync_sessions", ctx => createSyncSessionsTool(runtime, ctx)],
        ["memory_sync_status", ctx => createSyncStatusTool(runtime, ctx)],
        ["memory_diagnostics", () => ({
                name: "memory_diagnostics", label: "Memory Diagnostics", description: "Inspect QMD, session sync, Whisperer activity and PeopleSQL on OODA.",
                parameters: { type: "object", properties: {}, additionalProperties: false },
                async execute() { return jsonResult(await diagnose()); },
            })],
    ]);
    const registrar = {
        registerTool(factory, options) {
            if (typeof factory !== "function" || options?.names?.length !== 1)
                throw new Error("Expected one memory tool factory");
            tools.set(options.names[0], factory);
        },
    };
    registerPeopleTools(registrar, stores, config, runtime, ctx => oodaSlackDirectory(host, ctx.messageChannel === "slack" ? ctx.agentAccountId : undefined), agentName, "ooda", decisionCredential);
    registerPeoplePrimerTool(registrar, runtime, stores, config, undefined, agentName, decisionCredential);
    registerEventsTools(registrar, config.eventsTools, ctx => ({
        agentId: env.agentId, transcriptSource: env.transcriptSource, allowedChatTypes: config.eventsTools.chatTypes,
        callerSessionId: ctx.sessionId, conversationVisible: settings.scopeFor(ctx.oodaConversationId)?.conversation,
    }), true);
    registerCurationTools(registrar, runtime, config, decisionCredential);
    registerReviewTools({ ...registrar, config: i.cfg }, runtime, config, diagnostics, false, decisionCredential);
    tools.set("deep_thought", ctx => createDeepThoughtTool(ctx, deepThought));
    // wakeDeadlineMs defaults to HOST_PROMPT_HOOK_TIMEOUT_MS when omitted; explicit 0 means unlimited (capped at Node's 32-bit timer ceiling).
    const whispererDeadlineMs = settings.wakeDeadlineMs === 0
        ? MAX_TIMEOUT_MS
        : Math.min(settings.wakeDeadlineMs, MAX_TIMEOUT_MS);
    const budgets = normalizeWhispererBudgets(config, whispererDeadlineMs);
    const whisperers = {
        memory: registerMemoryWhisperer(hooks, runtime, budgets.memory, config.decisionModel, diagnostics, ledger, buildMemoryWhispererOptions({
            config,
            dbPathForAgent,
            getCollectionGenerations: (agentId, corpora) => runtime.committedCollectionGenerations({ cfg: i.cfg, agentId }, corpora),
            telemetry,
            hostCredential,
            derivedAudienceKey: synthesisScope,
            crystalAudience: {
                allAudiences: id => !settings.scopeFor(id),
                audienceKey: identity => {
                    const session = identity.sessionKey ? host.transcripts.getSessionByKey(identity.sessionKey) : undefined;
                    const conversation = session && host.transcripts.getConversation(session.conversationId);
                    return conversation ? oodaConversationAudience(conversation) : undefined;
                },
            },
        })),
        skill: registerSkillWhisperer(hooks, runtime, config.skillWhisperer, config.decisionModel, diagnostics, ledger && { ...ledger, recipeHash: config.skillWhisperer.recipeHash }, config.syntheticInput),
        people: config.people.enabled && config.people.whisperer.enabled ? createOodaPeopleWhisperer(stores, config.people) : undefined,
        myTurn: registerMyTurn(hooks, config.myTurn, config.decisionModel, diagnostics, { agentName }),
        expectations: config.expectationsWhisperer.enabled ? createExpectationsWhisperer(hooks, dbPathForAgent, { ...config.expectationsWhisperer, allAudiences: id => !settings.scopeFor(id) }) : undefined,
        safety: registerSafetyWhisperer(hooks, budgets.safetyConfig, diagnostics, "ooda"),
    };
    const credentialForBuild = () => promptDecisionCredential(config.decisionModel, hostCredential);
    const buildWhisperers = createWhispererPrompt(host.logger, whisperers, config.whispererTriggers, observeTurn, undefined, credentialForBuild, config.whispererMaxInjectedChars);
    const buildSafety = whisperers.safety && createWhispererPrompt(host.logger, { safety: whisperers.safety }, config.whispererTriggers, undefined, undefined, credentialForBuild);
    const peopleInventory = createOodaPeopleInventory(settings);
    const expectations = config.steward.expectations;
    const signalsBridge = expectations.enabled && expectations.signalBridge ? createExpectationSignals({
        signals: host.signals, agentId: env.agentId, dbPath: env.dbPath, logger: host.logger,
        verify: config.steward.enabled && config.decisionModel.enabled ? { decisionModel: config.decisionModel, minConfidence: expectations.decisionResolveMinConfidence,
            timeoutMs: expectations.decisionResolveTimeoutMs, batchSize: expectations.decisionBatchSize,
            allowedChatTypes: expectations.decisionResolveChatTypes, hostCredential } : undefined,
    }) : undefined;
    const steward = createStewardRuntime({ ...hooks, registrationMode: "full" }, { config: config.steward, pluginConfig: config, hostCredential,
        timezone: env.timezone,
        resolveRecallAudience: identity => settings.unscopedRecall(identity.chatType) ? sharedAudience : deepThoughtAudienceKey(identity),
        drainOnStop: true, onExpectationsResolved: signalsBridge?.emitResolved,
        transcriptSource: env.transcriptSource, transcriptDbForAgent: () => env.transcriptSource.dbPath,
        workspaceDirForAgent: () => env.workspaceDir, listAgents: () => [env.agentId], dbPathForAgent,
        openWorkStore: dbPath => new WorkStore(dbPath), createRunner: () => runner, peopleInventory: () => peopleInventory,
        slackDirectory: () => oodaSlackDirectory(host),
        memory: () => ({
            getMemorySearchManager: params => runtime.getMemorySearchManager(params),
            analysisExecutable: !!config.analysis.executable,
            deepThought: () => config.steward.deepThought.enabled ? deepThought() : undefined,
            skillCatalog: params => canonicalSkillCatalog(runtime, params),
        }),
    });
    const operator = createOodaOperator({ settings, runtime, agentName, steward, people: peopleInventory,
        diagnostics: diagnose, signal, track, warn, flushRecall: () => ledger?.writer.flush(), hostCredential });
    function track(work) {
        requests.add(work);
        void work.then(() => requests.delete(work), () => requests.delete(work));
        return work;
    }
    const coalescer = createCommitCoalescer({
        agentId: env.agentId, stores, runtime, runtimeInit: i,
        sessionSyncEnabled: config.corpora.some(corpus => corpus.kind === "sessions"),
        retry: settings.syncRetry, maxWakeDeferralMs: DEFAULTS.sessionSync.maxWakeDeferralMs, signal, logger: host.logger, warn,
    });
    function start() {
        disposers.push(host.transcripts.onCommitted(({ kind, principal }) => {
            if (signal.aborted)
                return;
            if (config.people.enabled && kind === "user")
                coalescer.enqueuePeopleSighting(principal);
            coalescer.queue(kind === "user" || kind === "assistant" || kind === "compaction" || kind === "tool_result");
        }));
        const unsubscribe = host.onEphemeralSessionEnded?.(event => {
            if (!signal.aborted)
                return emit("session_end", { ...event, messageCount: 0 }, { ...event, agentId: env.agentId });
        });
        if (unsubscribe)
            disposers.push(unsubscribe);
        signalsBridge?.start();
        // Once per started instance (a reload re-checks): otherwise a missing key only shows up as per-turn info skips.
        void track(warnIfMemoryWhispererCredentialMissing({
            config: config.memoryWhisperer, decisionModel: config.decisionModel, extractionModel: config.extractionModel,
            resolve: decisionCredential,
            resolveExtraction: () => resolveExtractionCredential(config.decisionModel, config.extractionModel, hostCredential),
            hostProviders: hostCredential !== undefined,
            warn: message => { if (!signal.aborted)
                host.logger.warn(message); },
        })).catch(warn);
        disposers.push(scheduleO200kWarmup());
        // Open an existing index and load its models before the first wake, not inside it. A cold store stays cold: its first
        // sync or search creates it, exactly as before.
        void track((async () => {
            await nextTurn(undefined, { signal });
            if (signal.aborted || !existsSync(env.indexPath))
                return;
            const { error } = await runtime.getMemorySearchManager(i);
            if (error)
                throw new Error(error);
        })()).catch(warn);
        if (settings.intervalMs) {
            const interval = setLongInterval(() => coalescer.queue(true), settings.intervalMs, { unref: true });
            disposers.push(() => interval.clear());
        }
        void track((async () => {
            await nextTurn(undefined, { signal });
            runtime.startFleetCommonsSchedule(warn, { signal });
            operator.start();
            await emit("gateway_start", { port: 0 }, { abortSignal: signal });
            if (signal.aborted)
                return;
            try {
                reader = await OodaTranscriptSource.open(env.transcriptSource);
            }
            catch (error) {
                warn(error);
            }
            if (!signal.aborted)
                coalescer.queue(true);
        })().catch(warn));
    }
    async function stop() {
        const errors = [];
        const cleanup = async (step) => {
            try {
                await step();
            }
            catch (error) {
                errors.push(error);
            }
        };
        lifetime.abort();
        coalescer.cancelTimer();
        await Promise.all([cleanup(operator.stop), ...disposers.splice(0).map(cleanup)]);
        const [runtimeClose] = await Promise.allSettled([
            Promise.resolve().then(() => runtime.close()), cleanup(() => emit("gateway_stop", {}, {})), ...requests,
            ...coalescer.runningSync(),
        ]);
        await cleanup(() => drainDeepThoughtJobs(runtime));
        // Manual excerpts also start workers when the scheduler is disabled.
        if (!steward.enabled)
            await cleanup(() => steward.stop());
        await cleanup(() => coalescer.drainPeople());
        await cleanup(() => stores.closeAll());
        await cleanup(() => reader?.[Symbol.dispose]());
        await cleanup(() => deepThoughtStore?.close());
        await cleanup(() => signalsBridge?.stop());
        await cleanup(async () => {
            if (trackCrystals)
                await nextTurn(); // Finalized deliveries enqueue on setImmediate.
            await writer?.close();
        });
        return { errors, ...(runtimeClose.status === "rejected" ? { runtimeClose } : {}) };
    }
    function observeTool({ toolName, params, result, ctx }) {
        if (!whisperers.skill || signal.aborted || ctx.agentId !== env.agentId || result.isError ||
            (toolName !== "read" && (toolName !== "skills_read" || typeof result.details?.skillPath !== "string")))
            return;
        const abortSignal = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
        const context = { agentId: ctx.agentId, sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId,
            toolName, trigger: wakeSurface(ctx.lane), abortSignal, ooda: true };
        // The result transform does O(1) work. Path resolution/frontmatter, persistence and telemetry are deferred.
        void track(nextTurn(undefined, { signal: abortSignal }).then(() => emit("after_tool_call", { toolName, params, result, toolCallId: ctx.toolCallId }, context)).catch(warn));
    }
    function contribute(ctx, kind) {
        // Older hosts may call retrieval contributors even on internal wakes.
        const internalWake = Boolean(ctx.internalWake);
        if (internalWake !== (kind === "safety"))
            return Promise.resolve(null);
        const build = internalWake ? buildSafety : buildWhisperers;
        if (!build || ctx.agentId !== env.agentId || signal.aborted || !settings.lanes.includes(ctx.lane))
            return Promise.resolve(null);
        const started = performance.now();
        // OODA core races the result against its own deadline. Reserve part of that budget to finalize and return.
        const deadline = ctx.deadlineMs > 0 ? createDisposableLongSignal(Math.floor(ctx.deadlineMs * 0.95)) : undefined;
        const work = new AbortController();
        const abortSignal = AbortSignal.any([signal, work.signal, ...(ctx.signal ? [ctx.signal] : [])]);
        const surface = wakeSurface(ctx.lane);
        const principal = ctx.principal;
        if (!internalWake && ctx.lane === "user" && config.people.enabled && !abortSignal.aborted)
            coalescer.observePeopleWake(principal);
        const visible = ctx.recentEvents.filter(event => event.eventId !== ctx.ingressEventId &&
            visibleOodaEvent(event) && (event.kind === "user" || event.kind === "assistant"));
        const cleanUserText = internalWake ? undefined : ctx.cleanUserText;
        const prompt = cleanUserText ?? ctx.prompt;
        const messages = visible.map(oodaMessage);
        if (principal.isBot === false && principal.userId && cleanUserText !== undefined) {
            messages.push({ role: "user", content: cleanUserText, __openclaw: {
                    senderId: principal.userId, senderIdentity: { id: principal.userId, senderKind: "human" },
                } });
        }
        const context = {
            agentId: ctx.agentId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, runId: ctx.runId, trigger: surface,
            messageProvider: principal.medium, accountId: principal.accountId, senderId: principal.userId,
            chatId: principal.channelId, chatType: principal.chatType, threadId: principal.threadId, workspaceDir: env.workspaceDir,
            ooda: ctx, abortSignal,
            ...(!internalWake && surface === "user" && principal.isBot === false ? { inputProvenance: { kind: "external_user" } } : {}),
        };
        // A retrieval wake holds back commit-triggered sync until it settles or its deadline passes, whichever comes first.
        const releaseWake = kind === "retrieval" ? coalescer.beginWake() : undefined;
        if (releaseWake)
            deadline?.signal.addEventListener("abort", releaseWake, { once: true });
        return track(build(surface, { prompt, messages, currentUserMessage: cleanUserText, currentUserMessageId: ctx.ingressEventId }, context, deadline?.signal)
            .then(result => {
            if (kind === "retrieval") {
                try {
                    host.logger.info("Unblock Memory wake contributions", {
                        event: "wake_contributions", runId: ctx.runId, sessionId: ctx.sessionId,
                        delivered: result?.delivered ?? [], totalChars: result?.appendContext.length ?? 0,
                        elapsedMs: Math.round(performance.now() - started),
                    });
                }
                catch { /* Telemetry must not affect wake delivery. */ }
            }
            return result ? { contextBlocks: [result.appendContext] } : null;
        })
            .finally(() => {
            deadline?.dispose();
            releaseWake?.();
            if (deadline?.signal.aborted)
                work.abort(deadline.signal.reason);
        }));
    }
    function execute(name, params, ctx) {
        return track((async () => {
            const abortSignal = ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal;
            abortSignal.throwIfAborted();
            if (ctx.agentId !== env.agentId)
                throw new Error("Memory agent mismatch");
            if (name.startsWith("memory_people_") && !config.people.enabled)
                return jsonResult({ status: "disabled" });
            const tool = tools.get(name)?.({
                config: i.cfg, agentId: env.agentId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, runId: ctx.runId,
                requesterSenderId: ctx.principal.userId, messageChannel: ctx.principal.medium, agentAccountId: ctx.principal.accountId,
                nativeChannelId: ctx.principal.channelId, oodaConversationId: ctx.conversationId,
            });
            if (!tool || Array.isArray(tool))
                throw new Error("Memory tool unavailable");
            const args = normalizeOodaToolInput(name, tool.parameters, params);
            const result = await tool.execute(ctx.toolCallId ?? "", args, abortSignal);
            abortSignal.throwIfAborted();
            return { content: result.content.flatMap(item => item.type === "text" ? [{ type: "text", text: item.text }] : []),
                details: record(result.details) };
        })().catch(error => ({ ...jsonResult({ error: error instanceof Error ? error.message : String(error) }), isError: true })));
    }
    return { tools, start, stop, contribute, execute, observeTool, rpc: operator.rpc, cancel: operator.cancel };
}
function register(api) {
    const { host } = api;
    let settings = resolveOodaConfig(host);
    const diagnostics = new WhispererDiagnostics();
    let prepared = instance(host, settings, diagnostics);
    let current, transition = Promise.resolve();
    let retirementFailure;
    let desiredRunning = false;
    const serial = (action) => {
        const next = transition.then(action);
        transition = next.catch(() => { });
        return next;
    };
    const start = () => {
        if (retirementFailure)
            throw retirementFailure.reason;
        if (!current) {
            const next = prepared ?? instance(host, settings, diagnostics);
            prepared = undefined;
            next.start();
            current = next;
        }
    };
    const stop = async () => {
        const old = current;
        current = undefined;
        const retirement = await old?.stop();
        if (retirement?.runtimeClose)
            retirementFailure = retirement.runtimeClose;
        return retirement;
    };
    for (const [name, factory] of prepared.tools) {
        const tool = factory({ config: {}, agentId: host.agentId });
        if (!tool || Array.isArray(tool))
            throw new Error(`Unblock Memory tool descriptor unavailable: ${name}`);
        const parameters = structuredClone(tool.parameters);
        if (parameters.type !== "object" || !record(parameters.properties) ||
            ["anyOf", "oneOf", "allOf", "not"].some(key => Object.hasOwn(parameters, key))) {
            throw new Error(`Unblock Memory tool parameters must be an object: ${name}`);
        }
        api.registerTool({ name, label: tool.label, description: tool.description, parameters: oodaToolSchema(parameters, name),
            execute: (params, ctx) => current?.execute(name, params, ctx) ?? Promise.resolve(jsonResult({ status: "unavailable", error: "Memory service is not running" })),
        });
    }
    for (const method of oodaRpcMethods) {
        host.registerRpc(method, (params, { signal }) => {
            if (!current)
                throw Error("Memory service is not running");
            return current.rpc(method, params, signal);
        });
    }
    host.registerRpc(oodaCancelMethod, params => Promise.resolve(current?.cancel(params) ?? { cancelled: false }));
    const retrievalContributor = {
        id: "unblock-memory-whisperers",
        kind: "retrieval",
        get deadlineMs() { return settings.wakeDeadlineMs; },
        contribute: ctx => current?.contribute(ctx, "retrieval") ?? Promise.resolve(null),
    };
    api.registerWakeContributor(retrievalContributor);
    // Human wakes keep the existing combined prompt; only internal wakes use this unmarked contributor.
    let safetyRegistered = false;
    function registerInternalSafety() {
        if (safetyRegistered || !settings.config.safetyWhisperer.enabled)
            return;
        api.registerWakeContributor({
            id: "unblock-memory-safety",
            get deadlineMs() { return settings.wakeDeadlineMs; },
            contribute: ctx => current?.contribute(ctx, "safety") ?? Promise.resolve(null),
        });
        safetyRegistered = true;
    }
    registerInternalSafety();
    const registerTransform = api.registerToolResultTransform?.bind(api);
    let unsubscribeTransform;
    api.registerService({
        id: "unblock-memory-sync",
        start: () => serial(() => {
            desiredRunning = true;
            if (retirementFailure)
                throw retirementFailure.reason;
            if (!unsubscribeTransform && registerTransform) {
                let active = true;
                const dispose = registerTransform(event => { if (active)
                    current?.observeTool(event); return event.result; });
                unsubscribeTransform = () => { active = false; dispose(); };
            }
            start();
        }),
        stop: () => serial(async () => {
            desiredRunning = false;
            const dispose = unsubscribeTransform;
            unsubscribeTransform = undefined;
            try {
                dispose?.();
            }
            catch (error) {
                host.logger.warn("Unblock Memory OODA transform cleanup failed", { error: String(error) });
            }
            const retirement = await stop();
            if (retirement?.runtimeClose)
                throw retirement.runtimeClose.reason;
            if (retirement?.errors.length)
                throw new AggregateError(retirement.errors, "Unblock Memory OODA cleanup failed");
        }),
        onConfigReload: next => {
            const replacement = resolveOodaConfig(host, next);
            return serial(async () => {
                const retirement = await stop();
                for (const error of retirement?.errors ?? [])
                    host.logger.warn("Unblock Memory OODA reload cleanup failed", { error: String(error) });
                // Ordinary cleanup errors do not roll back a valid settings reload. Uncertain index ownership does.
                if (retirementFailure)
                    throw retirementFailure.reason;
                prepared = undefined;
                settings = replacement;
                registerInternalSafety();
                if (desiredRunning)
                    start();
            });
        },
    });
}
export default { manifest, register };
