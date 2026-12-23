import { DEFAULTS } from "./defaults.js";
import { setImmediate } from "node:timers/promises";
import { responseEpisodeLimits, responseLimitOverrides, responseLookbackStart } from "./response-config.js";
import { abortable } from "./abortable.js";
import { decisionModelScope, resolveDecisionCredential, DEFAULT_DECISION_MODEL } from "./decision-client.js";
import { RESPONSE_EXTRACTOR_VERSION, ResponseTranscriptSource } from "./response-episodes.js";
import { responseRubricVersion, RESPONSE_STAGE_VERSIONS, judgeMemoryOpportunity, runStageAttempt, } from "./response-judge.js";
import { ResponseAuditStore } from "./response-store.js";
import { responseMemoryCandidates } from "./response-memory.js";
import { assessResponseStages } from "./response-stages.js";
import { ResponsePeople } from "./response-identity.js";
import { jsonHash } from "./json-hash.js";
import { createDisposableLongSignal, setPeriodicTimer } from "./long-timer.js";
import { isSqliteBusy } from "./sqlite-busy.js";
import { HEARTBEAT_BUSY_TIMEOUT_MS } from "./work-store.js";
export function configuredResponseCohort(pluginConfig) {
    const decision = pluginConfig?.decisionModel;
    if (!pluginConfig?.responseAudit?.enabled || !decision?.enabled || typeof decision.model !== "string" ||
        !decision.model.trim() || typeof decision.endpoint !== "string" || !decision.endpoint.trim())
        return undefined;
    return responseCohort(pluginConfig.responseAudit, decision.model, decision.endpoint);
}
export function responseCohort(config, model = DEFAULT_DECISION_MODEL, endpoint) {
    return responseRubricVersion(model, endpoint) + ":" + jsonHash({
        extractor: RESPONSE_EXTRACTOR_VERSION, historyMessages: config.historyMessages,
        stages: RESPONSE_STAGE_VERSIONS,
        sentimentEnabled: config.sentimentEnabled,
        senderIds: [...config.senderIds].sort(), chatTypes: [...config.chatTypes].sort(), memoryCorpora: [...config.memoryCorpora].sort(),
        ...responseLimitOverrides({
            ...responseEpisodeLimits(config),
            memoryCandidateMaxDocChars: config.memoryCandidateMaxDocChars ?? DEFAULTS.responseAudit.memoryCandidateMaxDocChars,
            memoryCandidateLimit: config.memoryCandidateLimit ?? DEFAULTS.responseAudit.memoryCandidateLimit,
        }),
    }).slice(0, 16);
}
/**
 * Cancellation (gateway stop, deadline) is not a provider failure: like a stale snapshot, it must not burn
 * the episode's or its in-flight stages' bounded retry budget, or a few restarts would exhaust them permanently.
 */
function refundCancelledAttempt(store, cohort, e) {
    try {
        store.refundCancelled(cohort, e);
    }
    catch { /* Best effort: a busy store keeps the attempt, as before. */ }
}
/** All inference is outside memory's mutation queue and outside transcript DB transactions. */
export async function auditResponses(options) {
    const { config, agentId } = options;
    if (!config.responseAudit.enabled || !config.decisionModel.enabled)
        return { status: "disabled" };
    const deadlineMs = config.responseAudit.deadlineMs ?? DEFAULTS.responseAudit.deadlineMs;
    const deadline = deadlineMs ? createDisposableLongSignal(deadlineMs) : undefined;
    const fence = new AbortController();
    const signal = AbortSignal.any([fence.signal, ...(deadline ? [deadline.signal] : []), ...(options.signal ? [options.signal] : [])]);
    const cohort = responseCohort(config.responseAudit, config.decisionModel.model, config.decisionModel.endpoint);
    let key;
    let store, lease;
    let heartbeat;
    let people;
    let transcriptReader;
    const now = Date.now();
    const coverage = { sessions: 0, sessionLimitReached: false, sessionsOverBudget: 0, completedResponses: 0,
        reconciledSessions: 0, reconciliationDeferred: 0,
        unavailableSessions: { stale: 0, cold: 0, unreadable: 0 },
        extractedSessions: 0, unchangedSessions: 0,
        stageAttempts: 0, stageCacheHits: 0,
        eligible: 0, noFeedback: 0, pendingFeedback: 0, oversized: 0, filteredEvents: 0, outsideLookback: 0,
        attempted: 0, evaluated: 0, cachedOrBackoff: 0, deferredByLimit: 0, failed: 0, stale: 0 };
    try {
        signal.throwIfAborted();
        if (!options.dryRun) {
            try {
                key = await abortable(resolveDecisionCredential(config.decisionModel, options.hostCredential), signal);
            }
            catch {
                return { status: "unavailable", reason: "Credentials unavailable or audit cancelled" };
            }
            if (!key)
                return { status: "unavailable", reason: "Decision model API key not configured" };
            store = new ResponseAuditStore(options.storePath);
            lease = store.acquire(Date.now());
            if (!lease)
                return { status: "already_running" };
            const token = lease;
            heartbeat = setPeriodicTimer(() => {
                try {
                    store.renew(token, Date.now(), { busyTimeoutMs: HEARTBEAT_BUSY_TIMEOUT_MS });
                }
                catch (error) {
                    if (isSqliteBusy(error))
                        return;
                    heartbeat?.clear();
                    fence.abort(error);
                }
            }, Math.max(1, Math.floor(DEFAULTS.responseAudit.leaseMs / 3)), { unref: true });
        }
        // The first store open may have imported people into the shared database.
        people = new ResponsePeople(options.peoplePath);
        // Discovery and every transcript read run off the gateway thread; abort terminates the in-flight read.
        const reader = transcriptReader = new ResponseTranscriptSource(options.databasePath, agentId, { signal, workers: options.workers, confirmedHumans: people.confirmedHumanKeys(), reuse: true, transcriptSource: options.transcriptSource });
        const since = responseLookbackStart(config.responseAudit.lookbackDays, now);
        const maxEpisodes = config.responseAudit.maxEpisodes || Infinity;
        const maxSessions = config.responseAudit.maxSessionsPerPass || Infinity;
        store?.refreshReviews(cohort, since);
        const cursor = store?.cursor(cohort) ?? "";
        const tracked = (store?.activeSessions(cohort, since) ?? []).filter(id => id > cursor);
        const sessionCtx = {
            store, reader, people, cohort, options, apiKey: key, signal, coverage, since, now, maxEpisodes, maxSessions,
        };
        let trackedIndex = 0;
        let stopReason;
        for (let after = cursor;;) {
            const { page, next } = await reader.candidates(config.responseAudit, since, after);
            const known = new Set();
            while (trackedIndex < tracked.length && (next === undefined || tracked[trackedIndex] <= next)) {
                known.add(tracked[trackedIndex++]);
            }
            const candidates = new Map(page.map(session => [session.sessionId, session]));
            const sessions = [...new Set([...candidates.keys(), ...known])].sort();
            for (const session of sessions) {
                const status = await auditSession(sessionCtx, session, known.has(session), candidates.get(session));
                if (status !== "continue") {
                    stopReason = status;
                    break;
                }
            }
            if (stopReason || next === undefined)
                break;
            if (coverage.attempted >= maxEpisodes) {
                stopReason = "budget_reached";
                coverage.deferredByLimit++;
                break;
            }
            // Publish progress even if this metadata page had no approved sessions.
            store?.advance(cohort, next);
            after = next;
        }
        if (!stopReason)
            store?.advance(cohort, "");
        coverage.deferredByLimit = Math.max(coverage.deferredByLimit, store?.pendingWork(cohort, since, Date.now()) ?? 0);
        store?.scan(cohort, coverage, Date.now());
        return { status: options.dryRun ? "dry_run" : "ok", cohort, coverage };
    }
    catch {
        if (lease) {
            try {
                store?.scan(cohort, { ...coverage, interrupted: true }, Date.now());
            }
            catch { /* Another owner or a busy store: do not publish an unfenced receipt. */ }
        }
        return { status: "unavailable", reason: "Response audit failed or was cancelled", cohort, coverage };
    }
    finally {
        deadline?.dispose();
        heartbeat?.clear();
        try {
            await transcriptReader?.close();
        }
        finally {
            try {
                if (lease)
                    store?.release(lease);
            }
            finally {
                try {
                    store?.close();
                }
                finally {
                    people?.close();
                }
            }
        }
    }
}
async function auditSession(ctx, session, isTracked, candidate) {
    const { store, reader, people, cohort, options, apiKey, signal, coverage, since, now, maxEpisodes, maxSessions } = ctx;
    const { config } = options;
    if (coverage.attempted >= maxEpisodes) {
        coverage.deferredByLimit++;
        return "budget_reached";
    }
    await setImmediate();
    signal.throwIfAborted();
    const checkpoint = store?.checkpoint(cohort, session);
    const work = store?.sessionWork(cohort, session, since, now);
    const previousRevision = work?.due ? undefined : checkpoint?.revision;
    const admission = await reader.admit(isTracked ? session : candidate, config.responseAudit, isTracked ? undefined : since, previousRevision);
    signal.throwIfAborted();
    const snapshot = admission.value;
    if (!isTracked && snapshot === null)
        return "continue";
    if (coverage.sessions >= maxSessions) {
        coverage.sessionLimitReached = true;
        return "session_limit_reached";
    }
    coverage.sessions++;
    if (snapshot === undefined) {
        if (admission.unavailable === "oversized")
            coverage.sessionsOverBudget++;
        else if (admission.unavailable)
            coverage.unavailableSessions[admission.unavailable]++;
        coverage.reconciliationDeferred++;
    }
    else if (snapshot === null) {
        store?.observe(cohort, session, []);
        store?.checkpointForget(cohort, session);
        coverage.reconciledSessions++;
    }
    else if ("unchanged" in snapshot) {
        coverage.unchangedSessions++;
        coverage.cachedOrBackoff += work?.total ?? 0;
        if (checkpoint)
            addCoverage(coverage, checkpoint.coverage);
    }
    else {
        coverage.extractedSessions++;
        if (isTracked)
            coverage.reconciledSessions++;
        addCoverage(coverage, snapshot.coverage);
        const episodes = snapshot.episodes.filter(e => e.timestamp >= since);
        coverage.outsideLookback += snapshot.episodes.length - episodes.length;
        store?.observe(cohort, session, snapshot.episodes);
        store?.checkpointSave(cohort, session, snapshot.revision, snapshot.coverage);
        // Oldest first within a session; new data cannot forever starve its existing backlog. Up to `episodeConcurrency`
        // episodes are judged at once (1 = serial); the episode budget is spent at dispatch, so the cap stays exact.
        const limit = config.responseAudit.episodeConcurrency ?? DEFAULTS.responseAudit.episodeConcurrency;
        const running = new Set();
        let stale = false, failure;
        for (const e of episodes) {
            while (running.size && running.size >= (limit || Infinity))
                await Promise.race(running);
            // A snapshot race leaves this session's remaining episodes for its next scan.
            if (stale || failure)
                break;
            signal.throwIfAborted();
            if (options.dryRun)
                continue;
            if (!store.needsJudgment(cohort, e, Date.now())) {
                coverage.cachedOrBackoff++;
                continue;
            }
            if (coverage.attempted >= maxEpisodes) {
                coverage.deferredByLimit++;
                continue;
            }
            coverage.attempted++;
            const attempt = attemptAdmittedEpisode({
                store: store, reader, people, cohort, session, revision: snapshot.revision, options, apiKey: apiKey, signal, coverage,
            }, e).then(outcome => { stale ||= outcome === "stale"; }, (error) => { failure ??= { error }; })
                .finally(() => running.delete(attempt));
            running.add(attempt);
        }
        // Every dispatched episode settles (saved, refunded or failed) before the session moves on or the audit unwinds.
        await Promise.all(running);
        if (failure)
            throw failure.error;
        // Let stop/cancellation handlers run between bounded synchronous session reads.
        await setImmediate();
    }
    store?.advance(cohort, session);
    return "continue";
}
/**
 * Judge one admitted episode and record its coverage. `stale` means the transcript moved under the judgment, so the
 * result was discarded and its attempt refunded; cancellation refunds in-flight work and rethrows.
 */
async function attemptAdmittedEpisode(run, e) {
    const { store, reader, cohort, session, options, signal, coverage } = run;
    const { config } = options;
    const existing = store.memoryRetryResult(cohort, e);
    store.attempted(cohort, e, Date.now());
    let readingDirectory = false;
    try {
        const params = {
            apiKey: run.apiKey, endpoint: config.decisionModel.endpoint, model: config.decisionModel.model,
            timeoutMs: config.decisionModel.timeoutMs, signal,
        };
        let result;
        if (existing) {
            result = {
                ...existing,
                memory: await assessMemoryOpportunity(store, cohort, e, existing.feedback, options, params, coverage),
            };
        }
        else {
            const judgment = await abortable(assessResponseStages(store, cohort, e, params, config.responseAudit.sentimentEnabled, coverage), signal);
            const memory = await assessMemoryOpportunity(store, cohort, e, judgment.feedback, options, params, coverage);
            result = {
                ...judgment,
                human: run.people.resolve(e),
                references: references(e),
                agentModel: e.model,
                contextLimited: e.contextLimited,
                memorySearchCalls: e.memorySearchCalls,
                memory,
            };
        }
        signal.throwIfAborted();
        const fresh = await reader.read(session, config.responseAudit, run.revision);
        const candidate = fresh && ("unchanged" in fresh ? e : fresh.episodes.find(item => item.id === e.id && item.inputHash === e.inputHash));
        if (!candidate) {
            // Counted on detection: a failing cleanup below still also counts as failed, without stopping the session.
            coverage.stale++;
            store.stale(cohort, e);
            if (fresh !== undefined && (!fresh || !("unchanged" in fresh))) {
                store.observe(cohort, session, fresh?.episodes ?? []);
                store.checkpointForget(cohort, session);
            }
            return "stale";
        }
        if (candidate.requiresDirectoryConfirmation) {
            readingDirectory = true;
            const confirmed = run.people.isConfirmedHuman(e.session.provider ?? "slack", e.session.accountId, e.senderId);
            readingDirectory = false;
            if (!confirmed) {
                coverage.stale++;
                store.stale(cohort, e);
                store.checkpointForget(cohort, session);
                return "stale";
            }
        }
        store.save(cohort, e, result, Date.now());
        const outcome = existing && result.memory.status === "unavailable" ? "failed" : "evaluated";
        coverage[outcome]++;
        return outcome;
    }
    catch (error) {
        if (readingDirectory || signal.aborted) {
            refundCancelledAttempt(store, cohort, e);
            if (readingDirectory)
                throw error;
            throw new Error("Audit cancelled");
        }
        coverage.failed++;
        return "failed";
    }
    finally {
        // The attempt is over (saved, stale, failed or refunded): drop its in-flight stage scope.
        store.releaseScope(cohort, e);
    }
}
function addCoverage(target, delta) {
    for (const key of Object.keys(delta))
        target[key] += delta[key];
}
async function assessMemoryOpportunity(store, cohort, e, feedback, options, params, usage) {
    if (feedback.memoryGap.noul < DEFAULTS.responseAudit.scoreHigh || !options.config.responseAudit.memoryCorpora.length) {
        return { status: "not_requested", candidates: [] };
    }
    try {
        const approved = options.sources.filter(s => options.config.responseAudit.memoryCorpora.includes(s.corpus));
        const candidates = responseMemoryCandidates(options.indexPath, approved, e, options.config.responseAudit);
        const memoryKey = jsonHash([
            decisionModelScope(options.config.decisionModel.model, options.config.decisionModel.endpoint),
            RESPONSE_STAGE_VERSIONS.memory,
            e.id, e.session, e.senderId, e.request, e.answer, e.feedback, candidates,
            [...options.config.responseAudit.memoryCorpora].sort(),
        ]);
        let judged = store.stage(cohort, e, "memory", memoryKey, candidates);
        if (judged)
            usage.stageCacheHits++;
        else {
            judged = await runStageAttempt({
                begin: () => { store.stageBegin([memoryKey], Date.now(), { cohort, e }); usage.stageAttempts++; },
                settle: () => store.stageSettled([memoryKey]),
                signal: params.signal,
            }, () => abortable(judgeMemoryOpportunity(e, candidates, params), params.signal));
            store.stageSave(memoryKey, judged, Date.now());
        }
        return { status: "checked", candidates: judged };
    }
    catch {
        if (params.signal.aborted)
            throw new Error("Audit cancelled");
        return { status: "unavailable", candidates: [] };
    }
}
function references(e) {
    return { sessionId: e.session.sessionId, request: e.request.map(m => m.seq), answer: e.answer.map(m => m.seq),
        feedback: e.feedback.map(m => m.seq), followup: e.followup.messages.map(m => m.seq), inputHash: e.inputHash };
}
