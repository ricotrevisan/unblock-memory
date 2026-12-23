import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterStartupJitter } from "./startup-jitter.js";
import { createDisposableLongSignal, setLongInterval } from "./long-timer.js";
import { abortable } from "./abortable.js";
import { DEFAULTS } from "./defaults.js";
import { OODA_RPC_ENUMS, oodaCancellationId, validateOodaRpcArgs } from "./ooda-rpc-methods.js";
import { skillSources } from "./steward-runtime.js";
import { buildPeopleShadowReport } from "./steward-people-shadow.js";
import { summarizeOutcomeSignals } from "./outcome-signals.js";
import { configuredResponseCohort } from "./response-audit.js";
import { retiredWork } from "./steward-pass.js";
import { EXPECTATION_STATUSES, ExpectationsStore } from "./expectations-store.js";
import { CRYSTAL_TIERS, listCrystals, summarizeCrystals } from "./memory-crystals.js";
import { listShortfallPostmortems, listVoltaireShifts, summarizeOvernightThinking } from "./steward-overnight.js";
import { applyApprovedProposal, applyApprovedProposalAsync, listSkillProposals, revertAppliedProposalAsync, reviewSkillProposal, SKILL_PROPOSAL_KINDS, SKILL_PROPOSAL_STATUSES, summarizeSkillProposals } from "./skill-proposals-store.js";
import { WorkStore } from "./work-store.js";
import { buildNodeBriefSnapshot, buildNodeTelemetrySnapshot, formatPrometheusMetrics, pushNodeSnapshot, renderFleetMorningBrief } from "./fleet-organism.js";
import { readFleetCommonsEntries, summarizeFleetCommons } from "./fleet-commons.js";
import { auditResponses } from "./response-audit.js";
import { ResponseAuditStore } from "./response-store.js";
import { resolveSources } from "./sources.js";
import { linkInsideOutPeople, purgeInsideOutPerson, refreshInsideOutBaselinesAsync, repairInsideOutIdentities, reportInsideOut, reportInsideOutBaselineOverview, reportInsideOutDrift, runInsideOut } from "./inside-out.js";
import { emotionReportOptions, enumParam, isOfflineMethod, numberParam, oodaResponseCohort, readOodaReport, sinceParam, textParam, withReportDb } from "./ooda-reports.js";
import { hasMemoryTable, tableExists } from "./memory-database.js";
import { previewInsideOutPurge } from "./inside-out-store.js";
const required = (args, key) => {
    const value = textParam(args, key);
    if (value === undefined)
        throw new Error(`${key} is required`);
    return value;
};
const hours = (args, key, fallback) => {
    const value = args[key] ?? fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        throw new Error(`${key} must be a non-negative number`);
    return value;
};
export function createOodaOperator({ settings, runtime, agentName, steward, people, diagnostics, signal, track, warn, flushRecall, hostCredential }) {
    const { env, config } = settings;
    const { agentId, dbPath, indexPath, workspaceDir, transcriptSource } = env;
    const agent = { cfg: {}, agentId };
    const paths = { agentId, storePath: dbPath, databasePath: transcriptSource.dbPath, transcriptSource };
    const baselineOptions = { minInteractions: config.insideOut.baselineMinInteractions };
    const read = (fn) => withReportDb(dbPath, fn);
    const withWork = (fn) => {
        const store = new WorkStore(dbPath);
        try {
            return fn(store);
        }
        finally {
            store.close();
        }
    };
    const withResponses = (fn) => {
        const store = new ResponseAuditStore(dbPath);
        try {
            return fn(store, oodaResponseCohort(config));
        }
        finally {
            store.close();
        }
    };
    const runSteward = async (abortSignal, kind, dryRun = false) => {
        const retired = retiredWork(kind);
        if (!dryRun && retired)
            return retired;
        if (!dryRun)
            await abortable(Promise.resolve(flushRecall()), abortSignal);
        return steward.runNow(agentId, abortSignal, kind, dryRun);
    };
    const runExtraction = async (args, abortSignal, scheduled = false) => {
        const { runExtraction } = await import("./extraction-worker.js");
        const effective = scheduled ? config : { ...config, extraction: { ...config.extraction, enabled: true } };
        let result;
        try {
            result = await runExtraction({ agentId, storePath: dbPath, transcriptSource, config: effective, agentName: agentName(), signal: abortSignal, scheduled, hostCredential,
                since: args.since === undefined ? undefined : sinceParam(args, "since", 0),
                sessionId: textParam(args, "sessionId") ?? textParam(args, "session") });
        }
        finally {
            if (config.extraction.enabled && config.extraction.publish && !abortSignal.aborted) {
                try {
                    await runtime.syncExtracted(agent, abortSignal);
                }
                catch (error) {
                    if (result)
                        throw error;
                    warn(error);
                }
            }
        }
        return result;
    };
    const runAudit = (args, abortSignal, scheduled = false) => auditResponses({
        ...paths, config: scheduled ? config : { ...config, responseAudit: { ...config.responseAudit, enabled: true } },
        indexPath, peoplePath: config.people.enabled ? dbPath : undefined, workers: runtime.responseTranscriptWorkers,
        sources: resolveSources(workspaceDir, config.corpora.filter(corpus => corpus.kind === "files").filter(corpus => config.responseAudit.memoryCorpora.includes(corpus.name))),
        dryRun: args.dryRun === true, signal: abortSignal, hostCredential,
    });
    const runEmotions = (args, abortSignal, manual = true) => runInsideOut({
        ...paths, config: manual ? { ...config, insideOut: { ...config.insideOut, enabled: true } } : config,
        manual, retry: args.retry === true, sessionId: textParam(args, "sessionId") ?? textParam(args, "session"), signal: abortSignal,
        hostCredential,
    });
    const actions = {
        async "sync.run"(args, abortSignal) {
            const start = await abortable(runtime.startSessionSync(agent, args.force !== false), abortSignal);
            if (start.status === "unavailable" || args.wait === false)
                return start;
            const active = runtime.waitForSessionSync(agentId);
            if (active)
                await abortable(active, abortSignal);
            let sessionSync = await runtime.sessionSyncStatus(agentId);
            while (sessionSync.status === "running") {
                await delay(100, undefined, { signal: abortSignal });
                sessionSync = await runtime.sessionSyncStatus(agentId);
            }
            return { ...sessionSync, status: sessionSync.status === "completed" && sessionSync.failed > 0 ? "failed" : sessionSync.status, sessionSync };
        },
        "sync.status": () => runtime.sessionSyncStatus(agentId),
        "extract.run": runExtraction,
        "steward.run": (args, abortSignal) => runSteward(abortSignal, textParam(args, "kind"), args.dryRun === true),
        "steward.shadow-report": args => buildPeopleShadowReport(dbPath, textParam(args, "manifest")),
        "steward.captains-log": (args, abortSignal) => runSteward(abortSignal, "captains_log", args.dryRun === true),
        "steward.outcomes": (args, abortSignal) => {
            if (args.run === true)
                return runSteward(abortSignal, "outcome_ledger");
            const since = hours(args, "sinceHours", 0);
            return read(db => summarizeOutcomeSignals(db, { agentId, cohort: configuredResponseCohort(config), sinceMs: since ? Date.now() - since * 3_600_000 : undefined,
                recipeHash: textParam(args, "recipeHash") }));
        },
        "steward.blockers": args => read(db => ({ blockers: ExpectationsStore.list(db, { agentId, status: "open", kind: "blocker", limit: numberParam(args, "limit", 0) }) })),
        "steward.expectations": (args, abortSignal) => args.run === true ? runSteward(abortSignal, "expectations") : read(db => ({
            summary: ExpectationsStore.summarize(db, agentId),
            expectations: ExpectationsStore.list(db, { agentId, status: enumParam(args, "status", EXPECTATION_STATUSES), limit: numberParam(args, "limit", 0) }),
        })),
        "steward.crystals": (args, abortSignal) => args.run === true ? runSteward(abortSignal, "memory_crystals") : read(db => ({
            summary: summarizeCrystals(db, agentId), crystals: listCrystals(db, { agentId, tier: enumParam(args, "tier", CRYSTAL_TIERS), limit: numberParam(args, "limit", 0) }),
        })),
        "steward.overnight": (args, abortSignal) => {
            if (args.run === true)
                return runSteward(abortSignal, "overnight_thinking");
            const filter = { agentId, limit: numberParam(args, "limit", 0) };
            return { summary: summarizeOvernightThinking(dbPath, { ...filter, ...config.steward.overnight,
                    syntheticInput: config.syntheticInput, responseAudit: config.responseAudit, responseCohort: configuredResponseCohort(config) }), shifts: listVoltaireShifts(dbPath, filter), postmortems: listShortfallPostmortems(dbPath, filter) };
        },
        "steward.skills": (args, abortSignal) => args.run === true ? runSteward(abortSignal, "steward_skills") : read(db => ({
            summary: summarizeSkillProposals(db, agentId),
            proposals: listSkillProposals(db, { agentId, status: enumParam(args, "status", SKILL_PROPOSAL_STATUSES),
                kind: enumParam(args, "kind", SKILL_PROPOSAL_KINDS), limit: numberParam(args, "limit", 0) }),
        })),
        "steward.skill-review": args => {
            const decision = enumParam(args, "decision", OODA_RPC_ENUMS.skillReviewDecision) ??
                (args.approve === true && args.reject !== true ? "approved" : args.reject === true && args.approve !== true ? "rejected" : undefined);
            if (!decision)
                throw new Error("Specify exactly one of --approve or --reject");
            return withWork(store => reviewSkillProposal(store.db, { id: required(args, "id"), agentId, decision,
                reviewedBy: textParam(args, "by"), note: textParam(args, "note") }));
        },
        async "steward.skill-apply"(args, abortSignal) {
            const allowedSources = skillSources(config, workspaceDir) ?? [];
            const target = textParam(args, "targetDir");
            const input = {
                id: required(args, "id"), agentId, allowedSources, dryRun: args.dryRun === true,
                targetDirForNewSkills: target ? resolve(workspaceDir, target) : allowedSources[0]?.root,
                lockWaitMs: numberParam(args, "lockWaitMs", DEFAULTS.steward.skillApply.lockWaitMs),
                lockStaleMs: numberParam(args, "lockStaleMs", DEFAULTS.steward.skillApply.lockStaleMs),
            };
            if (input.dryRun)
                return read(db => applyApprovedProposal(db, input));
            const store = new WorkStore(dbPath);
            try {
                return await applyApprovedProposalAsync(store.db, input, abortSignal);
            }
            finally {
                store.close();
            }
        },
        async "steward.skill-revert"(args, abortSignal) {
            const allowedSources = skillSources(config, workspaceDir) ?? [];
            const store = new WorkStore(dbPath);
            try {
                return await revertAppliedProposalAsync(store.db, {
                    id: required(args, "id"),
                    agentId,
                    allowedSources,
                    reviewedBy: textParam(args, "by"),
                    note: textParam(args, "note"),
                    lockWaitMs: numberParam(args, "lockWaitMs", DEFAULTS.steward.skillApply.lockWaitMs),
                    lockStaleMs: numberParam(args, "lockStaleMs", DEFAULTS.steward.skillApply.lockStaleMs),
                }, abortSignal);
            }
            finally {
                store.close();
            }
        },
        "steward.maintenance": (args, abortSignal) => args.run === true
            ? runSteward(abortSignal, "steward_maintenance")
            : { enabled: config.steward.maintenance.enabled, lastResult: steward.lastMaintenanceResults().get(agentId) ?? null },
        async "steward.fleet-telemetry"(args, abortSignal) {
            const snapshot = buildNodeTelemetrySnapshot(dbPath, { ...fleetIds(args), sinceHours: hours(args, "sinceHours", 24) });
            await push(args, snapshot, abortSignal);
            return enumParam(args, "format", OODA_RPC_ENUMS.fleetTelemetryFormat) === "prometheus" ? formatPrometheusMetrics([snapshot]) : snapshot;
        },
        async "steward.fleet-brief"(args, abortSignal) {
            const ids = fleetIds(args);
            const snapshot = buildNodeBriefSnapshot(dbPath, { ...ids, limit: numberParam(args, "limit", 0), dueSoonHours: hours(args, "dueSoonHours", 24) });
            await push(args, snapshot, abortSignal);
            return enumParam(args, "format", OODA_RPC_ENUMS.fleetBriefFormat) === "markdown"
                ? renderFleetMorningBrief([snapshot], [buildNodeTelemetrySnapshot(dbPath, { ...ids, nowMs: snapshot.collectedAtMs })]) : snapshot;
        },
        "steward.fleet-commons": (args, abortSignal) => args.sync === true ? runtime.syncFleetCommons(agent, abortSignal)
            : { enabled: config.fleetCommons.enabled, summary: summarizeFleetCommons(dbPath), entries: readFleetCommonsEntries(dbPath) },
        "steward.requeue": args => {
            const kind = textParam(args, "kind") ?? "people_shadow", scope = required(args, "scope");
            return retiredWork(kind) ?? withWork(store => ({ status: !store.get(kind, scope) ? "not_found" : store.requeue(kind, scope) ? "requeued" : "busy",
                item: store.get(kind, scope) }));
        },
        "responses.audit": runAudit,
        "responses.tasks": args => read(db => {
            if (!tableExists(db, "response_review_tasks"))
                return { tasks: [], capped: false };
            const limit = numberParam(args, "limit", 25), offset = numberParam(args, "offset", 0);
            const tasks = new ResponseAuditStore(db).reviews.list(oodaResponseCohort(config), textParam(args, "id"), { limit: limit && Math.min(Number.MAX_SAFE_INTEGER, limit + 1), offset });
            return { tasks: limit ? tasks.slice(0, limit) : tasks, capped: limit > 0 && tasks.length > limit };
        }),
        "responses.review": args => {
            const id = required(args, "id"), evidenceHash = required(args, "evidenceHash"), note = required(args, "note");
            const status = enumParam(args, "status", OODA_RPC_ENUMS.responseReviewStatus);
            const reviewer = enumParam(args, "reviewer", OODA_RPC_ENUMS.responseReviewer);
            if (!status || !reviewer)
                throw new Error("status and reviewer are required");
            return withResponses((store, cohort) => {
                store.reviews.decide(cohort, id, status, reviewer, note, undefined, { expectedEvidenceHash: evidenceHash });
                return store.reviews.list(cohort, id);
            });
        },
        "responses.annotate": args => {
            const at = sinceParam(args, "date", NaN), kind = required(args, "kind"), note = required(args, "note");
            if (!Number.isFinite(at))
                throw new Error("date is required");
            return withResponses(store => ({ id: store.reviews.annotate(at, kind, note) }));
        },
        "responses.retry-failed": () => withResponses((store, cohort) => store.retryFailed(cohort)),
        async "emotions.link-people"(_args, abortSignal) {
            const repair = await repairInsideOutIdentities({ ...paths, signal: abortSignal, syntheticInput: config.syntheticInput });
            abortSignal.throwIfAborted();
            const linked = linkInsideOutPeople(dbPath);
            await refreshInsideOutBaselinesAsync(dbPath, { ...baselineOptions, link: false }, abortSignal);
            return { ...repair, ...linked };
        },
        "emotions.run": runEmotions,
        "emotions.baseline-refresh": (_args, abortSignal) => refreshInsideOutBaselinesAsync(dbPath, baselineOptions, abortSignal),
        "emotions.baselines": args => reportInsideOutBaselineOverview(dbPath, { personId: textParam(args, "person"),
            since: sinceParam(args, "since", 0) }),
        "emotions.drift": args => reportInsideOutDrift(dbPath, { personId: textParam(args, "person"), rubric: textParam(args, "rubric"),
            responseCohort: textParam(args, "cohort"), recentWeeks: numberParam(args, "recentWeeks", 3),
            anchorWeeks: numberParam(args, "anchorWeeks", 4) }).filter(row => !args.flaggedOnly || row.flagged),
        "emotions.purge": args => {
            const person = required(args, "person"), grades = args.grades === true;
            return args.dryRun === true ? read(db => previewInsideOutPurge(db, person, grades)) : purgeInsideOutPerson(dbPath, person, { grades });
        },
        "emotions.export": args => read(db => reportInsideOut(db, { ...emotionReportOptions(args, false), ...baselineOptions })),
        "people.inventory": (args, abortSignal) => config.people.enabled
            ? people.inventory(enumParam(args, "kind", OODA_RPC_ENUMS.peopleInventoryKind) ?? "nightly", textParam(args, "day"), abortSignal)
            : { status: "disabled" },
    };
    function fleetIds(args) {
        return { responseCohort: configuredResponseCohort(config), sourceAgentId: agentId, agentId: textParam(args, "agentAlias") ?? "default", nodeId: textParam(args, "node") ?? "local" };
    }
    async function push(args, snapshot, abortSignal) {
        const endpoint = textParam(args, "push");
        if (endpoint)
            await pushNodeSnapshot(snapshot, { endpoint, apiKeyFile: textParam(args, "tokenFile"),
                timeoutMs: numberParam(args, "pushTimeoutMs", 10_000), signal: abortSignal });
    }
    const requests = new Map();
    function cancel(input) {
        const id = oodaCancellationId(input, agentId), active = requests.get(id);
        active?.abort(new Error("Operator request cancelled"));
        return { cancelled: !!active };
    }
    function rpc(method, input, callerSignal) {
        return track((async () => {
            const args = validateOodaRpcArgs(method, input, agentId);
            const id = textParam(args, "requestId");
            if (id && requests.has(id))
                throw Object.assign(new Error("Duplicate active OODA request ID"), { status: 400 });
            const controller = new AbortController();
            if (id)
                requests.set(id, controller);
            const timeoutMs = numberParam(args, "timeoutMs", 0);
            const deadline = timeoutMs ? createDisposableLongSignal(timeoutMs) : undefined;
            const abortSignal = AbortSignal.any([signal, callerSignal, controller.signal, ...(deadline ? [deadline.signal] : [])]);
            try {
                abortSignal.throwIfAborted();
                const result = method === "diagnostics" ? await abortable(diagnostics(), abortSignal)
                    : isOfflineMethod(method) ? readOodaReport(method, env, config, args, false) : await actions[method](args, abortSignal);
                abortSignal.throwIfAborted();
                return result;
            }
            finally {
                deadline?.dispose();
                if (id)
                    requests.delete(id);
            }
        })());
    }
    const disposers = [];
    function schedule(lane, periodMs, task) {
        if (!periodMs)
            return;
        disposers.push(afterStartupJitter(lane, () => {
            if (signal.aborted)
                return;
            let running = false;
            const tick = () => {
                if (signal.aborted || running)
                    return;
                running = true;
                void track(Promise.resolve().then(task).catch(warn).finally(() => { running = false; }));
            };
            const timer = setLongInterval(tick, periodMs, { unref: true });
            disposers.push(() => timer.clear());
            tick();
        }));
    }
    function start() {
        if (config.extraction.enabled && config.extraction.intervalMinutes && (config.decisionModel.enabled || config.extraction.publish)) {
            schedule("extraction", DEFAULTS.extraction.pollIntervalMs, () => runExtraction({}, signal, true));
        }
        if (config.responseAudit.enabled && config.decisionModel.enabled && config.responseAudit.intervalMinutes) {
            schedule("responseAudit", DEFAULTS.responseAudit.pollIntervalMs, async () => {
                const due = withResponses(store => store.claimScheduled(Date.now(), config.responseAudit.intervalMinutes * 60_000));
                if (due)
                    await runAudit({}, signal, true);
            });
        }
        if (config.insideOut.enabled) {
            schedule("insideOut", DEFAULTS.insideOut.baselineRefreshMs, () => !hasMemoryTable(dbPath, "inside_out")
                ? Promise.resolve() : refreshInsideOutBaselinesAsync(dbPath, baselineOptions, signal));
            if (config.decisionModel.enabled)
                schedule("insideOut", config.insideOut.intervalMinutes * 60_000, () => runEmotions({}, signal, false));
        }
    }
    return { rpc, cancel, start, stop: () => disposers.splice(0).forEach(dispose => dispose()) };
}
