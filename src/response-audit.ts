import { DEFAULTS } from "./defaults.js";
import { setImmediate } from "node:timers/promises";
import type { UnblockMemoryConfig } from "./config.js";
import { responseEpisodeLimits, responseLimitOverrides, responseLookbackStart } from "./response-config.js";
import type { ResolvedSource } from "./sources.js";
import { abortable } from "./abortable.js";
import { decisionModelScope, resolveDecisionCredential, DEFAULT_DECISION_MODEL, type HostDecisionCredential } from "./decision-client.js";
import { RESPONSE_EXTRACTOR_VERSION, ResponseTranscriptSource, type ResponseEpisode, type ResponseSession } from "./response-episodes.js";
import {
  responseRubricVersion,
  RESPONSE_STAGE_VERSIONS,
  judgeMemoryOpportunity,
  runStageAttempt,
  type ResponseJudgeParams,
  type ResponseJudgment,
} from "./response-judge.js";
import { ResponseAuditStore, type ResponseResult } from "./response-store.js";
import { responseMemoryCandidates } from "./response-memory.js";
import { assessResponseStages } from "./response-stages.js";
import { ResponsePeople } from "./response-identity.js";
import { jsonHash } from "./json-hash.js";
import type { WorkerTracker } from "./worker-threads.js";
import { createDisposableLongSignal, setPeriodicTimer } from "./long-timer.js";
import { isSqliteBusy } from "./sqlite-busy.js";
import { HEARTBEAT_BUSY_TIMEOUT_MS } from "./work-store.js";

export function configuredResponseCohort(pluginConfig?: Pick<UnblockMemoryConfig, "responseAudit" | "decisionModel">) {
  const decision = pluginConfig?.decisionModel;
  if (!pluginConfig?.responseAudit?.enabled || !decision?.enabled || typeof decision.model !== "string" ||
      !decision.model.trim() || typeof decision.endpoint !== "string" || !decision.endpoint.trim()) return undefined;
  return responseCohort(pluginConfig.responseAudit, decision.model, decision.endpoint);
}

export function responseCohort(config: UnblockMemoryConfig["responseAudit"], model = DEFAULT_DECISION_MODEL, endpoint?: string) {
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
function refundCancelledAttempt(store: ResponseAuditStore, cohort: string, e: ResponseEpisode) {
  try { store.refundCancelled(cohort, e); } catch { /* Best effort: a busy store keeps the attempt, as before. */ }
}

export type ResponseAuditOptions = {
  agentId: string; databasePath: string; storePath: string; indexPath: string;
  transcriptSource?: import("./transcript-source.js").TranscriptSourceDescriptor;
  config: UnblockMemoryConfig; sources: readonly ResolvedSource[];
  signal?: AbortSignal; dryRun?: boolean;
  peoplePath?: string;
  /** The owning runtime's transcript worker tracker (default: one module-wide tracker for CLI and tests). */
  workers?: WorkerTracker;
  /** OODA host provider key, consulted only after explicit `decisionModel` config and the ambient Codex key. */
  hostCredential?: HostDecisionCredential;
};

/** All inference is outside memory's mutation queue and outside transcript DB transactions. */
export async function auditResponses(options: ResponseAuditOptions) {
  const { config, agentId } = options;
  if (!config.responseAudit.enabled || !config.decisionModel.enabled) return { status: "disabled" as const };
  const deadlineMs = config.responseAudit.deadlineMs ?? DEFAULTS.responseAudit.deadlineMs;
  const deadline = deadlineMs ? createDisposableLongSignal(deadlineMs) : undefined;
  const fence = new AbortController();
  const signal = AbortSignal.any([fence.signal, ...(deadline ? [deadline.signal] : []), ...(options.signal ? [options.signal] : [])]);
  const cohort = responseCohort(config.responseAudit, config.decisionModel.model, config.decisionModel.endpoint);
  let key: string | undefined;
  let store: ResponseAuditStore | undefined, lease: string | undefined;
  let heartbeat: ReturnType<typeof setPeriodicTimer> | undefined;
  let people: ResponsePeople | undefined;
  let transcriptReader: ResponseTranscriptSource | undefined;
  const now = Date.now();
  const coverage: ResponseAuditCoverage = { sessions: 0, sessionLimitReached: false, sessionsOverBudget: 0, completedResponses: 0,
    reconciledSessions: 0, reconciliationDeferred: 0,
    unavailableSessions: { stale: 0, cold: 0, unreadable: 0 },
    extractedSessions: 0, unchangedSessions: 0,
    stageAttempts: 0, stageCacheHits: 0,
    eligible: 0, noFeedback: 0, pendingFeedback: 0, oversized: 0, filteredEvents: 0, outsideLookback: 0,
    attempted: 0, evaluated: 0, cachedOrBackoff: 0, deferredByLimit: 0, failed: 0, stale: 0 };
  try {
    signal.throwIfAborted();
    if (!options.dryRun) {
      try { key = await abortable(resolveDecisionCredential(config.decisionModel, options.hostCredential), signal); }
      catch { return { status: "unavailable" as const, reason: "Credentials unavailable or audit cancelled" }; }
      if (!key) return { status: "unavailable" as const, reason: "Decision model API key not configured" };
      store = new ResponseAuditStore(options.storePath);
      lease = store.acquire(Date.now());
      if (!lease) return { status: "already_running" as const };
      const token = lease;
      heartbeat = setPeriodicTimer(() => {
        try { store!.renew(token, Date.now(), { busyTimeoutMs: HEARTBEAT_BUSY_TIMEOUT_MS }); }
        catch (error) {
          if (isSqliteBusy(error)) return;
          heartbeat?.clear();
          fence.abort(error);
        }
      }, Math.max(1, Math.floor(DEFAULTS.responseAudit.leaseMs / 3)), { unref: true });
    }
    // The first store open may have imported people into the shared database.
    people = new ResponsePeople(options.peoplePath);
    // Discovery and every transcript read run off the gateway thread; abort terminates the in-flight read.
    const reader = transcriptReader = new ResponseTranscriptSource(options.databasePath, agentId,
      { signal, workers: options.workers, confirmedHumans: people.confirmedHumanKeys(), reuse: true, transcriptSource: options.transcriptSource });
    const since = responseLookbackStart(config.responseAudit.lookbackDays, now);
    const maxEpisodes = config.responseAudit.maxEpisodes || Infinity;
    const maxSessions = config.responseAudit.maxSessionsPerPass || Infinity;
    store?.refreshReviews(cohort, since);
    const cursor = store?.cursor(cohort) ?? "";
    const tracked = (store?.activeSessions(cohort, since) ?? []).filter(id => id > cursor);
    const sessionCtx: SessionAuditContext = {
      store, reader, people, cohort, options, apiKey: key, signal, coverage, since, now, maxEpisodes, maxSessions,
    };
    let trackedIndex = 0;
    let stopReason: "budget_reached" | "session_limit_reached" | undefined;
    for (let after = cursor;;) {
      const { page, next } = await reader.candidates(config.responseAudit, since, after);
      const known = new Set<string>();
      while (trackedIndex < tracked.length && (next === undefined || tracked[trackedIndex]! <= next)) {
        known.add(tracked[trackedIndex++]!);
      }
      const candidates = new Map(page.map(session => [session.sessionId, session]));
      const sessions = [...new Set([...candidates.keys(), ...known])].sort();
      for (const session of sessions) {
        const status = await auditSession(sessionCtx, session, known.has(session), candidates.get(session));
        if (status !== "continue") { stopReason = status; break; }
      }
      if (stopReason || next === undefined) break;
      if (coverage.attempted >= maxEpisodes) {
        stopReason = "budget_reached";
        coverage.deferredByLimit++;
        break;
      }
      // Publish progress even if this metadata page had no approved sessions.
      store?.advance(cohort, next);
      after = next;
    }
    if (!stopReason) store?.advance(cohort, "");
    coverage.deferredByLimit = Math.max(coverage.deferredByLimit, store?.pendingWork(cohort, since, Date.now()) ?? 0);
    store?.scan(cohort, coverage, Date.now());
    return { status: options.dryRun ? "dry_run" as const : "ok" as const, cohort, coverage };
  } catch {
    if (lease) {
      try { store?.scan(cohort, { ...coverage, interrupted: true }, Date.now()); }
      catch { /* Another owner or a busy store: do not publish an unfenced receipt. */ }
    }
    return { status: "unavailable" as const, reason: "Response audit failed or was cancelled", cohort, coverage };
  } finally {
    deadline?.dispose();
    heartbeat?.clear();
    try { await transcriptReader?.close(); }
    finally {
      try { if (lease) store?.release(lease); }
      finally { try { store?.close(); } finally { people?.close(); } }
    }
  }
}

type ResponseAuditCoverage = {
  sessions: number; sessionLimitReached: boolean; sessionsOverBudget: number; completedResponses: number;
  reconciledSessions: number; reconciliationDeferred: number;
  unavailableSessions: { stale: number; cold: number; unreadable: number };
  extractedSessions: number; unchangedSessions: number;
  stageAttempts: number; stageCacheHits: number;
  eligible: number; noFeedback: number; pendingFeedback: number; oversized: number; filteredEvents: number; outsideLookback: number;
  attempted: number; evaluated: number; cachedOrBackoff: number; deferredByLimit: number; failed: number; stale: number;
};
type SessionAuditContext = {
  store: ResponseAuditStore | undefined; reader: ResponseTranscriptSource; people: ResponsePeople;
  cohort: string; options: ResponseAuditOptions; apiKey: string | undefined; signal: AbortSignal;
  coverage: ResponseAuditCoverage; since: number; now: number; maxEpisodes: number; maxSessions: number;
};

async function auditSession(
  ctx: SessionAuditContext,
  session: string,
  isTracked: boolean,
  candidate: ResponseSession | undefined,
): Promise<"continue" | "budget_reached" | "session_limit_reached"> {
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
  const admission = await reader.admit(isTracked ? session : candidate!, config.responseAudit,
    isTracked ? undefined : since, previousRevision);
  signal.throwIfAborted();
  const snapshot = admission.value;
  if (!isTracked && snapshot === null) return "continue";
  if (coverage.sessions >= maxSessions) {
    coverage.sessionLimitReached = true;
    return "session_limit_reached";
  }
  coverage.sessions++;
  if (snapshot === undefined) {
    if (admission.unavailable === "oversized") coverage.sessionsOverBudget++;
    else if (admission.unavailable) coverage.unavailableSessions[admission.unavailable]++;
    coverage.reconciliationDeferred++;
  } else if (snapshot === null) {
    store?.observe(cohort, session, []);
    store?.checkpointForget(cohort, session);
    coverage.reconciledSessions++;
  } else if ("unchanged" in snapshot) {
    coverage.unchangedSessions++;
    coverage.cachedOrBackoff += work?.total ?? 0;
    if (checkpoint) addCoverage(coverage, checkpoint.coverage);
  } else {
    coverage.extractedSessions++;
    if (isTracked) coverage.reconciledSessions++;
    addCoverage(coverage, snapshot.coverage);
    const episodes = snapshot.episodes.filter(e => e.timestamp >= since);
    coverage.outsideLookback += snapshot.episodes.length - episodes.length;
    store?.observe(cohort, session, snapshot.episodes);
    store?.checkpointSave(cohort, session, snapshot.revision, snapshot.coverage);
    // Oldest first within a session; new data cannot forever starve its existing backlog. Up to `episodeConcurrency`
    // episodes are judged at once (1 = serial); the episode budget is spent at dispatch, so the cap stays exact.
    const limit = config.responseAudit.episodeConcurrency ?? DEFAULTS.responseAudit.episodeConcurrency;
    const running = new Set<Promise<unknown>>();
    let stale = false, failure: { error: unknown } | undefined;
    for (const e of episodes) {
      while (running.size && running.size >= (limit || Infinity)) await Promise.race(running);
      // A snapshot race leaves this session's remaining episodes for its next scan.
      if (stale || failure) break;
      signal.throwIfAborted();
      if (options.dryRun) continue;
      if (!store!.needsJudgment(cohort, e, Date.now())) { coverage.cachedOrBackoff++; continue; }
      if (coverage.attempted >= maxEpisodes) { coverage.deferredByLimit++; continue; }
      coverage.attempted++;
      const attempt = attemptAdmittedEpisode({
        store: store!, reader, people, cohort, session, revision: snapshot.revision, options, apiKey: apiKey!, signal, coverage,
      }, e).then(outcome => { stale ||= outcome === "stale"; }, (error: unknown) => { failure ??= { error }; })
        .finally(() => running.delete(attempt));
      running.add(attempt);
    }
    // Every dispatched episode settles (saved, refunded or failed) before the session moves on or the audit unwinds.
    await Promise.all(running);
    if (failure) throw failure.error;
    // Let stop/cancellation handlers run between bounded synchronous session reads.
    await setImmediate();
  }
  store?.advance(cohort, session);
  return "continue";
}

type AuditCoverage = Record<"stageAttempts" | "stageCacheHits" | "evaluated" | "failed" | "stale", number>;
type EpisodeAttempt = {
  store: ResponseAuditStore; reader: ResponseTranscriptSource; people: ResponsePeople;
  cohort: string; session: string; revision: string;
  options: ResponseAuditOptions; apiKey: string; signal: AbortSignal; coverage: AuditCoverage;
};

/**
 * Judge one admitted episode and record its coverage. `stale` means the transcript moved under the judgment, so the
 * result was discarded and its attempt refunded; cancellation refunds in-flight work and rethrows.
 */
async function attemptAdmittedEpisode(run: EpisodeAttempt, e: ResponseEpisode): Promise<"evaluated" | "failed" | "stale"> {
  const { store, reader, cohort, session, options, signal, coverage } = run;
  const { config } = options;
  const existing = store.memoryRetryResult(cohort, e);
  store.attempted(cohort, e, Date.now());
  let readingDirectory = false;
  try {
    const params: ResponseJudgeParams = {
      apiKey: run.apiKey, endpoint: config.decisionModel.endpoint, model: config.decisionModel.model,
      timeoutMs: config.decisionModel.timeoutMs, signal,
    };
    let result: ResponseResult;
    if (existing) {
      result = {
        ...existing,
        memory: await assessMemoryOpportunity(store, cohort, e, existing.feedback, options, params, coverage),
      };
    } else {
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
  } catch (error) {
    if (readingDirectory || signal.aborted) {
      refundCancelledAttempt(store, cohort, e);
      if (readingDirectory) throw error;
      throw new Error("Audit cancelled");
    }
    coverage.failed++;
    return "failed";
  } finally {
    // The attempt is over (saved, stale, failed or refunded): drop its in-flight stage scope.
    store.releaseScope(cohort, e);
  }
}

function addCoverage<T extends Record<string, number>>(target: { [K in keyof T]: number }, delta: T) {
  for (const key of Object.keys(delta) as (keyof T)[]) target[key] += delta[key];
}

async function assessMemoryOpportunity(
  store: ResponseAuditStore,
  cohort: string,
  e: ResponseEpisode,
  feedback: ResponseJudgment["feedback"],
  options: Pick<ResponseAuditOptions, "config" | "sources" | "indexPath">,
  params: ResponseJudgeParams,
  usage: { stageAttempts: number; stageCacheHits: number },
): Promise<ResponseResult["memory"]> {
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
    if (judged) usage.stageCacheHits++;
    else {
      judged = await runStageAttempt({
        begin: () => { store.stageBegin([memoryKey], Date.now(), { cohort, e }); usage.stageAttempts++; },
        settle: () => store.stageSettled([memoryKey]),
        signal: params.signal,
      }, () => abortable(judgeMemoryOpportunity(e, candidates, params), params.signal));
      store.stageSave(memoryKey, judged, Date.now());
    }
    return { status: "checked", candidates: judged };
  } catch {
    if (params.signal.aborted) throw new Error("Audit cancelled");
    return { status: "unavailable", candidates: [] };
  }
}

function references(e: ResponseEpisode): ResponseResult["references"] {
  return { sessionId: e.session.sessionId, request: e.request.map(m => m.seq), answer: e.answer.map(m => m.seq),
    feedback: e.feedback.map(m => m.seq), followup: e.followup.messages.map(m => m.seq), inputHash: e.inputHash };
}
