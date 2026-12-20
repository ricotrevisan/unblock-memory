import { randomUUID } from "node:crypto";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { UnblockMemoryConfig } from "./config.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import { DEFAULTS } from "./defaults.js";
import { jsonResult } from "./tool-result.js";
import { getContext } from "./tool-context.js";
import type { WhispererDiagnostics } from "./diagnostics.js";
import { recallTracesToHits, searchMemory, type RecallCandidateTrace } from "./memory-search.js";
import { prepareQueryConversation, QueryInputBudgetError } from "./query-contract.js";
import { selectJudgeConversation } from "./judge-context.js";
import type { RetrievalObservation } from "./retrieval-telemetry.js";
import { unaccounted } from "./retrieval-timing.js";
import { resolveDecisionCredential, type DecisionCredentialSource } from "./decision-client.js";
import { QmdLaneQueryError, validateLaneQuery } from "./memory-candidates.js";
import { abortedByTimeout } from "./abortable.js";
import { nonBlank } from "./guards.js";
import type { RecallLedgerWriter, RecallHitRecord, RecallQueryOutcome } from "./recall-ledger.js";
import type { MemoryReadResult } from "./contracts.js";
import { chatTypeFromSessionKey } from "./session-chat-type.js";
import type { FallbackSearchTracker } from "./fallback-search.js";

export function managerUnavailable(error?: string) {
  return jsonResult({ status: "unavailable", error: error ?? "memory unavailable" });
}

export const ISO_TIMESTAMP_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$";

const sessionFilterOptions = {
  additionalProperties: false,
  description: "Restricts session documents only; selected file corpora remain eligible. Not an audience access control.",
};

const searchParameters = Type.Object(
  {
    bm25Query: Type.String({ pattern: "\\S", description: "Distinctive names, identifiers and keywords for BM25 retrieval." }),
    vectorQuery: Type.String({ pattern: "\\S", description: "Natural-language question describing the information needed; also the intent used to judge usefulness." }),
    corpora: Type.Optional(Type.Array(Type.String({ pattern: "\\S" }), {
      minItems: 1, description: 'Configured corpus names; default is all non-skill corpora. Use ["all"] alone for explicit all-corpora recall.',
    })),
    sessionFilter: Type.Optional(
      Type.Object(
        {
          startedFrom: Type.Optional(
            Type.String({
              description: "Inclusive lower bound on session start time, not message or claim dates (ISO 8601).",
              pattern: ISO_TIMESTAMP_PATTERN,
            }),
          ),
          startedTo: Type.Optional(
            Type.String({
              description: "Inclusive upper bound on session start time, not message or claim dates (ISO 8601).",
              pattern: ISO_TIMESTAMP_PATTERN,
            }),
          ),
          provider: Type.Optional(Type.String({ pattern: "\\S" })),
          chatType: Type.Optional(
            Type.Union([Type.Literal("channel"), Type.Literal("group"), Type.Literal("direct")]),
          ),
          accountId: Type.Optional(Type.String({ pattern: "\\S" })),
          conversationId: Type.Optional(Type.String({ pattern: "\\S" })),
        },
        sessionFilterOptions,
      ),
    ),
    maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Maximum hits; defaults to the configured retrieval limit." })),
    minUsefulness: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Minimum decision model usefulness probability; default 0.7. Not confidence in factual truth. Not applied to unjudged retrieval fallback." })),
  },
  { additionalProperties: false },
);

const oodaSearchParameters = Type.Object({
  ...searchParameters.properties,
  bm25Query: Type.Optional(searchParameters.properties.bm25Query),
  vectorQuery: Type.Optional(searchParameters.properties.vectorQuery),
  query: Type.Optional(Type.String({ pattern: "\\S", description: "Fallback for both retrieval lanes when no complete bm25Query/vectorQuery pair is supplied." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Alias used only when maxResults is unset." })),
  sessionFilter: Type.Optional(Type.Object({
    ...searchParameters.properties.sessionFilter.properties,
    chatType: Type.Optional(Type.Enum(["channel", "group", "direct", "internal"], { type: "string" })),
  }, sessionFilterOptions)),
}, { additionalProperties: false });

const getParameters = Type.Object(
  {
    path: Type.String({ pattern: "\\S" }),
    from: Type.Optional(Type.Integer({ minimum: 1, description: "First source line, 1-based; default 1. Use nextFrom from a truncated read to continue." })),
    cursor: Type.Optional(Type.Object({
      line: Type.Integer({ minimum: 1 }),
      offset: Type.Integer({ minimum: 0 }),
      revision: Type.String({ pattern: "\\S" }),
    }, { additionalProperties: false, description: "Use nextCursor from a truncated read, without from." })),
    lines: Type.Optional(Type.Integer({ minimum: 1, maximum: DEFAULTS.memoryWhisperer.memoryGetMaxLines, description: `Requested lines; default ${DEFAULTS.memoryWhisperer.memoryGetDefaultLines}, also bounded by ${DEFAULTS.memoryWhisperer.memoryGetMaxChars} content characters.` })),
  },
  { additionalProperties: false },
);
const oodaGetParameters = Type.Object({
  ...getParameters.properties,
  path: Type.Optional(Type.String({ pattern: "\\S", description: "The exact source path returned by memory_search. Takes precedence over docid." })),
  docid: Type.Optional(Type.String({ pattern: "\\S", description: "QMD document ID (at least six hex digits), used only when path is absent." })),
}, { additionalProperties: false });

const syncSessionsParameters = Type.Object(
  {
    force: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const syncStatusParameters = Type.Object({}, { additionalProperties: false });

export type RecallLedgerSink = {
  writer: RecallLedgerWriter;
  dbPathForAgent: (agentId: string) => string;
  /** Retrieval recipe label stamped on every exposure this sink records. */
  recipeHash?: string;
};

type ActiveToolContext = NonNullable<ReturnType<typeof getContext>>;
export type MemoryManager = NonNullable<Awaited<ReturnType<QmdMemoryRuntime["getMemorySearchManager"]>>["manager"]>;

function toolOrigin(active: ActiveToolContext) {
  const provider = nonBlank(active.requestContext.messageChannel)?.toLowerCase();
  const accountId = nonBlank(active.requestContext.agentAccountId)?.toLowerCase();
  const senderId = nonBlank(active.requesterSenderId);
  const rawChannel = nonBlank(active.requestContext.nativeChannelId);
  const lower = rawChannel?.toLowerCase();
  const threadIdx = lower ? lower.lastIndexOf(":thread:") : -1;
  const topicIdx = lower ? lower.lastIndexOf(":topic:") : -1;
  const splitAt = Math.max(threadIdx, topicIdx);
  const baseChannel = rawChannel && splitAt > 0 ? rawChannel.slice(0, splitAt).toLowerCase() : lower;
  const deliveryThread = active.requestContext.deliveryContext?.threadId;
  const deliveryThreadStr = typeof deliveryThread === "number" ? String(deliveryThread) : nonBlank(deliveryThread);
  const threadId = rawChannel && splitAt > 0
    ? nonBlank(rawChannel.slice(splitAt + (splitAt === threadIdx ? ":thread:".length : ":topic:".length)))
    : deliveryThreadStr;
  const chatType = chatTypeFromSessionKey(active.requestContext.sessionKey);
  return {
    provider,
    accountId,
    senderId,
    channelId: baseChannel && baseChannel !== provider ? baseChannel : undefined,
    threadId,
    chatType,
  };
}

function toolEventScope(active: ActiveToolContext): string {
  return nonBlank(active.runId) ?? nonBlank(active.requestContext.sessionId) ?? nonBlank(active.requestContext.sessionKey) ?? active.agentId;
}

/** Queue one fallback-search row for a manual memory tool call; best-effort, never changes the tool's result. */
function recordFallbackCall(
  fallback: FallbackSearchTracker | undefined,
  active: ActiveToolContext,
  call: Pick<Parameters<FallbackSearchTracker["recordToolCall"]>[0], "tool" | "eventKey" | "createdAtMs" | "query" | "resultCount" | "resultPaths">,
): void {
  if (!fallback) return;
  try {
    // Sender attribution is local-only (person erasure); it never reaches snapshots, the Hub or Prometheus. The host may
    // omit part of it (e.g. `messageChannel` on `memory_get`); the tracker completes missing keys from this run's own turn
    // when they do not conflict, so erasure of the turn's sender also matches this row.
    const { provider, accountId, senderId } = toolOrigin(active);
    fallback.recordToolCall({
      ...call, agentId: active.agentId, runId: nonBlank(active.runId),
      sessionKey: nonBlank(active.requestContext.sessionKey), sessionId: nonBlank(active.requestContext.sessionId),
      provider, accountId, senderId,
    });
  } catch { /* Telemetry must never change a memory tool's output. */ }
}

/** Request facts filled in as `memory_search` parsing progresses; read when its single ledger row is written. */
type ToolQueryRequest = {
  queries?: { lex: string; vec: string };
  corpora: string[];
  sessionFilterJson?: string;
  minUsefulness?: number;
};

/** Records at most one recall-ledger query row per `memory_search` execution; later calls are no-ops. */
function toolQueryRecorder(
  recallLedger: RecallLedgerSink | undefined,
  active: ActiveToolContext,
  decisionModel: UnblockMemoryConfig["decisionModel"],
  identity: { eventKey: string; createdAtMs: number },
  request: ToolQueryRequest,
) {
  let recorded = false;
  return (
    outcome: RecallQueryOutcome,
    rankingMode: "decision" | "retrieval",
    hits: readonly RecallHitRecord[] = [],
    fallbackReason?: "key_unavailable" | "all_judgments_failed",
    usage: { inputTokens?: number; outputTokens?: number } = {},
  ) => {
    if (!recallLedger || recorded) return;
    recorded = true;
    recallLedger.writer.enqueue(recallLedger.dbPathForAgent(active.agentId), {
      kind: "query",
      record: {
        eventKey: identity.eventKey,
        createdAtMs: identity.createdAtMs,
        agentId: active.agentId,
        source: "tool",
        sessionId: active.requestContext.sessionId,
        sessionKey: active.requestContext.sessionKey,
        runId: active.runId,
        ...toolOrigin(active),
        lexQuery: request.queries?.lex,
        vecQuery: request.queries?.vec,
        queryFallback: false,
        corpora: request.corpora,
        sessionFilterJson: request.sessionFilterJson,
        rankingMode,
        fallbackReason,
        decisionModel: decisionModel.model,
        minUsefulness: request.minUsefulness ?? 0.7,
        outcome,
        ...usage,
        ...(recallLedger.recipeHash ? { recipeHash: recallLedger.recipeHash } : {}),
        hits,
      },
    });
  };
}

/**
 * Compact only the public tool response; internal ranking and consumers keep
 * full-precision scores and the host's source/citation compatibility fields.
 */
function formatSearchResponse(search: Awaited<ReturnType<typeof searchMemory>>) {
  const retrieval = search.rankingMode === "retrieval";
  const payload = {
    rankingMode: search.rankingMode,
    scoreMeaning: retrieval ? "retrieval_rank" : "usefulness_probability",
    minUsefulnessApplied: !retrieval,
    ...(search.fallbackReason ? { fallbackReason: search.fallbackReason,
      warning: "decision model usefulness ranking unavailable; returning unjudged retrieval-ranked leads. Scores are retrieval ranks, not usefulness probabilities; minUsefulness was not applied. Verify evidence with memory_get." }
      : search.requestsFailed ? { warning: `${search.requestsFailed} candidate usefulness judgments failed; results are partial` } : {}),
    results: search.results.map(({ source: _source, citation: _citation, vectorScore: _vectorScore,
      textScore: _textScore, locator: _locator, modifiedAt: _modifiedAt, session, sessionMessages, ...result }) => ({
      ...result,
      snippet: result.corpus === "sessions" ? sessionMessages ?? [{ body: result.snippet, partial: true }] : result.snippet,
      // Retrieval fallback keeps raw retrieval scores; decision ranking rounds usefulness probabilities.
      score: retrieval ? result.score : Number(result.score.toFixed(2)),
      ...(session ? { session: { ...session, startedAt: new Date(session.startedAt).toISOString() } } : {}),
    })),
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
  };
}

export function createSearchTool(
  runtime: QmdMemoryRuntime,
  ctx: OpenClawPluginToolContext,
  decisionModel: UnblockMemoryConfig["decisionModel"],
  retrieval: UnblockMemoryConfig["retrieval"],
  diagnostics: WhispererDiagnostics,
  recallLedger?: RecallLedgerSink,
  fallback?: FallbackSearchTracker,
  host: "openclaw" | "ooda" = "openclaw",
  credential?: DecisionCredentialSource,
): AnyAgentTool | null {
  const active = getContext(ctx);
  if (!active) return null;
  const parameters = host === "ooda" ? oodaSearchParameters : searchParameters;
  return {
    name: "memory_search",
    label: "Memory Search",
    description:
      "Search this agent's memory corpora with BM25 and vector queries. The configured decision endpoint (Codex LB by default) receives the semantic query and candidate passages to rank usefulness. If judging is unavailable, returns unjudged retrieval leads without applying minUsefulness. Supply keywords in bm25Query and the information needed in vectorQuery." +
      (host === "ooda" ? " Only the query pair or a single query is needed; corpora and sessionFilter are optional. A complete pair takes precedence." : "") +
      " Skills are excluded. Inspect source context with memory_get. Empty results or errors do not prove absence of a fact.",
    parameters,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
      const started = performance.now();
      const createdAtMs = Date.now();
      const measurement: RetrievalObservation = { outcome: "failed", elapsedMs: 0 };
      const eventKey = `tool:${toolEventScope(active)}:${nonBlank(toolCallId) ?? randomUUID()}`;
      const request: ToolQueryRequest = { corpora: runtime.searchableCorpora() };
      const enqueueToolQuery = toolQueryRecorder(recallLedger, active, decisionModel, { eventKey, createdAtMs }, request);
      let fallbackQuery: string | undefined;
      let resultPaths: string[] = [];
      try {
        signal?.throwIfAborted();
        const input = host === "ooda" ? Value.Parse(oodaSearchParameters, params)
          : { ...Value.Parse(searchParameters, params), query: undefined, limit: undefined };
        const {
          bm25Query,
          vectorQuery,
          query,
          limit,
          corpora,
          sessionFilter,
          maxResults: requestedResults,
          minUsefulness,
        } = input;
        const lex = nonBlank(bm25Query), vec = nonBlank(vectorQuery), shorthand = nonBlank(query);
        const queries = lex && vec ? { lex, vec } : shorthand ? { lex: shorthand, vec: shorthand } : undefined;
        if (!queries) throw new Error("Provide query or both bm25Query and vectorQuery");
        const maxResults = Math.min(requestedResults ?? limit ?? retrieval.defaultResults, retrieval.maxResults || Infinity);
        const normalizedCorpora = corpora?.map((corpus) => corpus.trim());
        request.corpora = normalizedCorpora?.length && !normalizedCorpora.includes("all")
          ? normalizedCorpora
          : runtime.searchableCorpora();
        request.sessionFilterJson = sessionFilter ? JSON.stringify(sessionFilter) : undefined;
        request.minUsefulness = minUsefulness;
        // Reject oversized explicit inputs before credential resolution, query capture, or any service call.
        validateLaneQuery(queries.lex, "lex");
        validateLaneQuery(queries.vec, "vec");
        prepareQueryConversation([], queries.lex);
        const { conversation } = prepareQueryConversation([], queries.vec);
        // Only an admitted query is kept (redacted, bounded) in the local fallback preview; a rejected one never is.
        fallbackQuery = `${queries.vec} [bm25: ${queries.lex}]`;
        request.queries = queries;
        // Credential resolution and manager setup are independent: run them together, then apply the same abort check.
        const [credentialResult, managerResult] = await Promise.allSettled([
          Promise.resolve().then(() => credential ? credential() : resolveDecisionCredential(decisionModel)),
          Promise.resolve().then(() => runtime.getMemorySearchManager(active)),
        ]);
        // Explicit search can still return local evidence; never expose credential errors.
        const apiKey = credentialResult.status === "fulfilled" ? credentialResult.value : undefined;
        signal?.throwIfAborted();
        if (managerResult.status === "rejected") throw managerResult.reason;
        const { manager, error } = managerResult.value;
        measurement.setupMs = performance.now() - started;
        if (!manager) {
          enqueueToolQuery("unavailable", "decision");
          return jsonResult({ results: [], error: error ?? "memory unavailable" });
        }
        let traces: RecallCandidateTrace[] = [];
        const search = await searchMemory(manager, queries, {
          corpora: normalizedCorpora,
          sessionFilter,
          maxResults,
          minUsefulness,
          maxConcurrentJudgments: retrieval.maxConcurrentJudgments,
          apiKey, endpoint: decisionModel.endpoint, model: decisionModel.model, timeoutMs: decisionModel.timeoutMs,
          conversation: selectJudgeConversation(conversation), allowRetrievalFallback: true,
          signal, timings: measurement,
          requestContext: active.requestContext,
          onCandidates: ({ retrievalMs, candidates, eligible }) => {
            Object.assign(measurement, { retrievalMs, candidates, eligible });
          },
          ...(recallLedger ? { onTrace: (recorded: RecallCandidateTrace[]) => { traces = recorded; } } : {}),
        });
        measurement.requestsSucceeded = search.requestsSucceeded;
        measurement.requestsFailed = search.requestsFailed;
        measurement.fallbackKeyUnavailable = Number(search.fallbackReason === "key_unavailable");
        measurement.fallbackAllJudgmentsFailed = Number(search.fallbackReason === "all_judgments_failed");
        measurement.results = search.results.length;
        resultPaths = search.results.map(hit => hit.path);
        measurement.contextChars = search.results.reduce((sum, hit) => sum + hit.snippet.length, 0);
        measurement.outcome = search.rankingMode === "retrieval" ? "degraded" : search.requestsFailed ? "partial" : search.results.length ? "ok" : "empty";
        if (recallLedger && !signal?.aborted) {
          const ledgerOutcome: RecallQueryOutcome = measurement.outcome === "ok"
            ? "tool_ok"
            : measurement.outcome === "empty" && search.eligible > 0 && search.rankingMode === "decision"
            ? "rejected"
            : measurement.outcome;
          enqueueToolQuery(ledgerOutcome, search.rankingMode,
            recallTracesToHits(traces, (trace) => ({ disposition: "returned", finalRank: trace.finalRank })),
            search.fallbackReason === "input_too_large" ? undefined : search.fallbackReason,
            { ...(search.inputTokens !== undefined ? { inputTokens: search.inputTokens } : {}),
              ...(search.outputTokens !== undefined ? { outputTokens: search.outputTokens } : {}) });
        }
        return formatSearchResponse(search);
      } catch (error) {
        if (error instanceof QueryInputBudgetError || error instanceof QmdLaneQueryError) {
          measurement.outcome = "skipped";
          enqueueToolQuery("skipped", "decision");
        } else if (signal?.aborted) {
          enqueueToolQuery(abortedByTimeout(signal) ? "timed_out" : "cancelled", "decision");
        } else {
          enqueueToolQuery("failed", "decision");
        }
        throw error;
      } finally {
        measurement.elapsedMs = performance.now() - started;
        measurement.setupMs ??= measurement.elapsedMs;
        measurement.otherMs = unaccounted(measurement.elapsedMs, measurement,
          ["setupMs", "retrievalMs", "candidatePrepMs", "judgeMs", "brightnessMs", "activeCheckMs"]);
        if (signal?.aborted) measurement.outcome = abortedByTimeout(signal) ? "timed_out" : "cancelled";
        diagnostics.measureSearch(active.agentId, measurement);
        recordFallbackCall(fallback, active, { tool: "memory_search", eventKey, createdAtMs, query: fallbackQuery,
          resultCount: resultPaths.length, resultPaths });
      }
    },
  };
}

export function createGetTool(
  runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext, recallLedger?: RecallLedgerSink, fallback?: FallbackSearchTracker,
  host: "openclaw" | "ooda" = "openclaw",
) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_get",
    label: "Memory Get",
    description: `Read an exact indexed qmd:// source path. Defaults to ${DEFAULTS.memoryWhisperer.memoryGetDefaultLines} lines and at most ${DEFAULTS.memoryWhisperer.memoryGetMaxChars} content characters. Continue with nextFrom as from or nextCursor as cursor. On stale_cursor, restart the read.`,
    parameters: host === "ooda" ? oodaGetParameters : getParameters,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const readAtMs = Date.now();
      const input = host === "ooda" ? Value.Parse(oodaGetParameters, params) : { ...Value.Parse(getParameters, params), docid: undefined };
      const { lines, cursor } = input;
      if (host === "openclaw" && input.from !== undefined && cursor !== undefined) throw new Error("Provide from and cursor separately, not together");
      const from = cursor ? undefined : input.from;
      const sourcePath = nonBlank(input.path);
      const path = sourcePath ?? nonBlank(input.docid);
      if (!path) throw new Error("Provide the path returned by memory_search or a QMD docid");
      const startLine = cursor?.line ?? from;
      const eventKey = `get:${toolEventScope(active)}:${nonBlank(toolCallId) ?? randomUUID()}`;
      const recordRead = (result?: MemoryReadResult) => {
        const found = result?.status === "ok" ? [result.path || path] : [];
        recordFallbackCall(fallback, active, { tool: "memory_get", eventKey, createdAtMs: readAtMs, query: path,
          resultCount: found.length, resultPaths: found });
        recallLedger?.writer.enqueue(recallLedger.dbPathForAgent(active.agentId), {
          kind: "read",
          record: {
            eventKey,
            readAtMs,
            agentId: active.agentId,
            sessionId: active.requestContext.sessionId,
            runId: active.runId,
            sourcePath: result?.path || path,
            startLine: result?.status === "ok" ? (result.from ?? startLine) : startLine,
            lineCount: result?.status === "ok" ? (result.lines ?? lines) : lines,
            status: !result || result.status === "stale_cursor" ? "unavailable" : result.status,
          },
        });
      };
      const { manager, error } = await runtime.getMemorySearchManager(active);
      if (!manager) {
        recordRead();
        return managerUnavailable(error);
      }
      try {
        const result = await manager.readFile({
          relPath: path,
          ...(sourcePath ? {} : { docid: true }),
          from,
          lines,
          ...(cursor ? { cursor } : {}),
          requestContext: active.requestContext,
          signal,
        });
        signal?.throwIfAborted();
        recordRead(result);
        return jsonResult(result);
      } catch (readError) {
        recordRead();
        throw readError;
      }
    },
  };
}

export function createSyncSessionsTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_sync_sessions",
    label: "Sync Memory Sessions",
    description:
      "Start projecting and indexing this agent's configured session transcripts. Use memory_sync_status to check completion.",
    parameters: syncSessionsParameters,
    async execute(_toolCallId: string, params: unknown) {
      const { force } = Value.Parse(syncSessionsParameters, params);
      return jsonResult(await runtime.startSessionSync(active, force));
    },
  };
}

export function createSyncStatusTool(runtime: QmdMemoryRuntime, ctx: OpenClawPluginToolContext) {
  const active = getContext(ctx);
  if (!active) return null;
  return {
    name: "memory_sync_status",
    label: "Memory Session Sync Status",
    description: "Check the current or latest session transcript sync.",
    parameters: syncStatusParameters,
    async execute(_toolCallId: string, params: unknown) {
      Value.Parse(syncStatusParameters, params);
      return jsonResult(await runtime.sessionSyncStatus(active.agentId));
    },
  };
}
