import { createHash } from "node:crypto";
import type { CorpusMemorySearchResult, CorpusSearchOptions } from "./contracts.js";
import type { QueryConversation, QueryPair } from "./query-contract.js";
import { selectJudgeConversation } from "./judge-context.js";
import { DEFAULT_BRIGHTNESS_CONFIG, memorySubjectId, type BrightnessRecipe, type BrightnessScore } from "./memory-brightness.js";
import { MEMORY_PASSAGE_CHARS } from "./memory-passage.js";
import { judgeMemoryPassage, memoryUsefulnessRequest } from "./decision-ranking.js";
import { DecisionRequestError, type TurnBudget } from "./decision-client.js";
import { abortable } from "./abortable.js";
import { startTiming, retrievalParts, timingFields, unaccounted, type RetrievalTimings } from "./retrieval-timing.js";
import { parseDailyFilenameDateMs, type RecallBrightnessTrace, type RecallHitDisposition, type RecallHitLocator, type RecallHitRecord } from "./recall-ledger.js";

export type CandidateSearchOptions = CorpusSearchOptions & {
  /** Stop admitting work, but let the current topic finish under the hard signal. */
  judgmentSignal?: AbortSignal;
  /** Absolute performance.now() deadline, including time spent blocking the timer callback. */
  turnDeadlineAt?: number;
};

const budgetExpired = ({ signal, judgmentSignal, turnDeadlineAt }: CandidateSearchOptions) =>
  signal?.aborted || judgmentSignal?.aborted || (turnDeadlineAt !== undefined && performance.now() >= turnDeadlineAt);

export type MemoryCandidateManager = {
  searchCandidates(queries: QueryPair, options: CandidateSearchOptions): Promise<CorpusMemorySearchResult[]>;
  /**
   * Optional: run every topic inside one serialized job (one queue slot, one metadata/store setup) instead of
   * queueing each topic separately behind background indexing. Settles per topic, in topic order.
   */
  searchCandidateTopics?(topics: readonly QueryPair[], options: CandidateSearchOptions):
    Promise<PromiseSettledResult<CorpusMemorySearchResult[]>[]>;
  /**
   * Optional: `hits` minus any Fleet Commons hit no longer servable from the live cache under the running `allowExpired`
   * policy (retired, superseded or expired since retrieval). Non-Fleet hits always pass through unchanged.
   */
  activeFleetHits?<T extends Pick<CorpusMemorySearchResult, "path">>(hits: readonly T[]): T[];
  activeMemoryHits?(hits: readonly CorpusMemorySearchResult[]): CorpusMemorySearchResult[];
  currentCollectionGenerations?(corpora: readonly string[]): Record<string, number> | undefined;
};

/** Internal delivery check; copied with a hit but never serialized into tool or prompt output. */
export const SESSION_HIT_HASH = Symbol("session-hit-hash");
export type SessionHashHit = CorpusMemorySearchResult & { [SESSION_HIT_HASH]?: string };

export function memoryPassageId(text: string): string {
  return hashPassage(normalizePassage(text));
}

const normalizePassage = (text: string) => text.replace(/\s+/gu, " ").trim();

/**
 * The one candidate dedup: a repeated normalized excerpt, or lines overlapping an accepted passage from the same
 * source. Accepts (and remembers) the passage when it is new.
 */
function passageDeduper(): (hit: Pick<CorpusMemorySearchResult, "path" | "startLine" | "endLine">, normalized: string) => boolean {
  const seenText = new Set<string>();
  const rangesByPath = new Map<string, Pick<CorpusMemorySearchResult, "startLine" | "endLine">[]>();
  return ({ path, startLine, endLine }, normalized) => {
    if (seenText.has(normalized)) return true;
    const ranges = rangesByPath.get(path);
    if (ranges?.some(range => range.startLine <= endLine && startLine <= range.endLine)) return true;
    seenText.add(normalized);
    if (ranges) ranges.push({ startLine, endLine });
    else rangesByPath.set(path, [{ startLine, endLine }]);
    return false;
  };
}
const hashPassage = (text: string) => createHash("sha256").update(text).digest("hex");

export type MemorySearchObservation = RetrievalTimings & {
  retrievalMs: number; judgeMs: number; candidates: number; eligible: number;
  requestsSucceeded: number; requestsFailed: number;
  /** Judgments interrupted or never dispatched because the soft stage deadline elapsed. */
  judgmentsDeadline: number;
  skippedBeforeDispatch: number; abortedInFlight: number; providerTimeout: number;
  remainingJudgeBudgetMs?: number;
  /** Multi-topic searches only: topic searches that failed while at least one other topic succeeded. */
  topicsFailed?: number;
  /** Decision-model tokens summed across every judged candidate that reported usage. */
  inputTokens?: number;
  outputTokens?: number;
};

export type MemoryRanking = {
  rankingMode: "decision" | "retrieval";
  fallbackReason?: "key_unavailable" | "all_judgments_failed" | "input_too_large";
};

export type RecallCandidateTrace = RecallBrightnessTrace & {
  hit: CorpusMemorySearchResult;
  passageId: string;
  locator: RecallHitLocator;
  retrievalRank: number;
  retrievalScore: number;
  usefulnessScore?: number;
  disposition: RecallHitDisposition | "passed";
  finalRank?: number;
};

export function recallTracesToHits(
  traces: readonly RecallCandidateTrace[],
  resolvePassed: (trace: RecallCandidateTrace) => { disposition: RecallHitDisposition; finalRank?: number },
): RecallHitRecord[] {
  return traces.map((trace) => {
    const { disposition, finalRank } = trace.disposition === "passed"
      ? resolvePassed(trace)
      : { disposition: trace.disposition, finalRank: trace.finalRank };
    return {
      rawLeafId: trace.locator.rawLeafId,
      passageId: trace.passageId,
      docHash: trace.locator.docHash,
      qmdSeq: trace.locator.qmdSeq,
      chunkPos: trace.locator.chunkPos,
      chunkLen: trace.locator.chunkLen,
      corpus: trace.hit.corpus,
      sourcePath: trace.hit.path,
      startLine: trace.hit.startLine,
      endLine: trace.hit.endLine,
      targetSessionId: trace.hit.session?.sessionId,
      extractedId: trace.hit.extracted?.id,
      extractedRevision: trace.hit.extracted?.revision,
      observedAtMs: trace.locator.observedAtMs,
      observedAtBasis: trace.locator.observedAtBasis,
      retrievalRank: trace.retrievalRank,
      retrievalScore: trace.retrievalScore,
      usefulnessScore: trace.usefulnessScore,
      preBrightnessRank: trace.preBrightnessRank,
      brightnessScore: trace.brightnessScore,
      brightnessBoost: trace.brightnessBoost,
      emotionSalience: trace.emotionSalience,
      emotionBonus: trace.emotionBonus,
      disposition,
      finalRank,
    };
  });
}

type SearchBrightnessEvidence = Pick<BrightnessScore, "normalized" | "samples" | "emotionSalience" | "emotionBonus">;
type BrightnessEvidenceMap = Map<string, SearchBrightnessEvidence> | undefined;
type SearchBrightness = {
  recipe: BrightnessRecipe;
  weight?: number;
  maxBoost?: number;
  lookup?: (subjects: readonly string[]) => BrightnessEvidenceMap | Promise<BrightnessEvidenceMap>;
};

async function rankHits<T>(entries: T[], hitOf: (entry: T) => CorpusMemorySearchResult, brightness?: SearchBrightness,
  traceOf?: (entry: T) => RecallCandidateTrace | undefined, signal?: AbortSignal, timings?: RetrievalTimings): Promise<T[]> {
  const baseline = (a: T, b: T) => hitOf(b).score - hitOf(a).score;
  const baselineOrder = traceOf ? entries.toSorted(baseline) : undefined;
  baselineOrder?.forEach((entry, index) => {
    const trace = traceOf?.(entry);
    if (trace) trace.preBrightnessRank = index + 1;
  });
  if (brightness?.lookup && brightness.recipe !== "off" && entries.length && !signal?.aborted) {
    const { lookup, weight = DEFAULT_BRIGHTNESS_CONFIG.weight, maxBoost = DEFAULT_BRIGHTNESS_CONFIG.maxBoost } = brightness;
    if (weight > 0 && Number.isFinite(weight) && maxBoost >= 0) {
      const subjects = entries.map(entry => {
        const { corpus, path } = hitOf(entry);
        return memorySubjectId(corpus, path);
      });
      let evidence: Map<string, SearchBrightnessEvidence> | undefined;
      const endBrightness = startTiming("brightnessMs", timings, signal);
      try {
        evidence = await abortable(Promise.resolve(lookup([...new Set(subjects)])), signal);
      } catch {
        // Brightness is optional; a failed lookup keeps the baseline ranking.
      } finally { endBrightness(); }
      if (evidence?.size) {
        const scores = new Map(entries.map((entry, index) => {
          const score = evidence.get(subjects[index]!);
          const normalized = score?.normalized;
          const boost = normalized !== undefined && Number.isFinite(normalized)
            ? Math.max(-maxBoost, Math.min(maxBoost, weight * normalized)) : 0;
          const trace = traceOf?.(entry);
          if (trace) {
            trace.brightnessScore = normalized;
            trace.brightnessBoost = boost;
            trace.emotionSalience = score?.emotionSalience;
            trace.emotionBonus = score?.emotionBonus;
          }
          return [entry, hitOf(entry).score + boost];
        }));
        return entries.sort((a, b) => scores.get(b)! - scores.get(a)! || baseline(a, b));
      }
    }
  }
  return baselineOrder ?? entries.sort(baseline);
}

function isQueryList(queries: QueryPair | readonly QueryPair[]): queries is readonly QueryPair[] {
  return Array.isArray(queries);
}

function resolveLocator(hit: CorpusMemorySearchResult, passageId: string): RecallHitLocator {
  if (hit.locator) return hit.locator;
  const extractedMs = hit.extracted?.observedAt ? Date.parse(hit.extracted.observedAt) : Number.NaN;
  if (Number.isFinite(extractedMs)) {
    return { rawLeafId: passageId, observedAtMs: extractedMs, observedAtBasis: "extracted" };
  }
  const fileDateMs = hit.corpus !== "sessions" ? parseDailyFilenameDateMs(hit.path) : undefined;
  if (fileDateMs !== undefined) {
    return { rawLeafId: passageId, observedAtMs: fileDateMs, observedAtBasis: "filename_date" };
  }
  return { rawLeafId: passageId, observedAtBasis: "unknown" };
}

/** Reciprocal-rank constant for cross-topic fusion, matching QMD's own lane fusion. */
const TOPIC_RRF_K = 60;

type SearchEntry = {
  hit: CorpusMemorySearchResult;
  /** 1-based rank within each topic's own result list (undefined when absent). */
  topicRanks?: (number | undefined)[];
};

/**
 * Deterministic passage-level RRF across topics: score = sum over topics of 1 / (60 + rank). Each passage keeps
 * the metadata of its highest-scoring occurrence; ties keep first-seen order (topic order, then rank).
 */
function fuseTopicHits(lists: readonly CorpusMemorySearchResult[][]): SearchEntry[] {
  const fused = new Map<string, { hit: CorpusMemorySearchResult; topicRanks: (number | undefined)[]; rrf: number; order: number }>();
  let order = 0;
  for (const [topic, hits] of lists.entries()) {
    let rank = 0;
    for (const hit of hits) {
      const passageId = memoryPassageId(hit.snippet);
      let entry = fused.get(passageId);
      if (entry?.topicRanks[topic] !== undefined) continue;
      rank++;
      const contribution = 1 / (TOPIC_RRF_K + rank);
      if (!entry) {
        entry = { hit, topicRanks: [], rrf: contribution, order: order++ };
        fused.set(passageId, entry);
      } else {
        entry.rrf += contribution;
        if (hit.score > entry.hit.score) entry.hit = hit;
      }
      entry.topicRanks[topic] = rank;
    }
  }
  return [...fused.values()]
    .sort((a, b) => b.rrf - a.rrf || a.order - b.order)
    .map(({ hit, rrf, topicRanks }) => ({ hit: { ...hit, score: rrf }, topicRanks }));
}

const timingCounters = ["metadataReloads", "vectorScanAttempts"] as const;

/**
 * Parallel topic searches must not share one mutable timing sink: `startTiming` writes `previous + elapsed`, so
 * overlapping stages overwrite each other. Each topic records into its own bucket; overlapping durations add
 * their maximum (wall-clock lower bound) to the outer sink and counters add their sum.
 */
function mergeTopicTimings(target: RetrievalTimings | undefined, buckets: readonly RetrievalTimings[]): void {
  if (!target) return;
  let longestWait = -1;
  let holder: string | undefined;
  for (const bucket of buckets) {
    if (!bucket.queueHolder) continue;
    const wait = bucket.queueWaitMs ?? 0;
    if (wait > longestWait) {
      longestWait = wait;
      holder = bucket.queueHolder;
    }
  }
  if (holder && !target.queueHolder) target.queueHolder = holder;
  for (const key of [...timingFields, "retrievalMs", "judgeMs", "generationMs"] as const) {
    const values = buckets.flatMap(bucket => bucket[key] ?? []);
    if (values.length) target[key] = (target[key] ?? 0) + Math.max(...values);
  }
  for (const key of timingCounters) {
    for (const bucket of buckets) {
      if (bucket[key] !== undefined) target[key] = (target[key] ?? 0) + bucket[key];
    }
  }
}

async function searchTopics(
  manager: MemoryCandidateManager,
  topics: readonly QueryPair[],
  options: CandidateSearchOptions,
): Promise<PromiseSettledResult<CorpusMemorySearchResult[]>[]> {
  // One serialized job records its stages sequentially, so it can share the outer timing sink.
  if (manager.searchCandidateTopics) return manager.searchCandidateTopics(topics, options);
  if (options.judgmentSignal || options.turnDeadlineAt !== undefined) {
    const settled: PromiseSettledResult<CorpusMemorySearchResult[]>[] = [];
    for (const [index, topic] of topics.entries()) {
      options.signal?.throwIfAborted();
      if (index && budgetExpired(options)) break;
      try { settled.push({ status: "fulfilled", value: await manager.searchCandidates(topic, options) }); }
      catch (reason) { settled.push({ status: "rejected", reason }); }
    }
    return settled;
  }
  const buckets = topics.map((): RetrievalTimings => ({}));
  try {
    return await Promise.allSettled(topics.map((topic, index) =>
      manager.searchCandidates(topic, { ...options, ...(options.timings ? { timings: buckets[index] } : {}) })));
  } finally {
    mergeTopicTimings(options.timings, buckets);
  }
}

function reserveByTopic<T>(
  ordered: readonly T[],
  topicCount: number,
  limit: number,
  pickBestForTopic: (ordered: readonly T[], topic: number) => T | undefined,
  /** Lower-priority reservations, made after every topic has its slot and before the fill. Must respect `limit`. */
  reserveMore?: (picked: Set<T>) => void,
): T[] {
  const picked = new Set<T>();
  for (let topic = 0; topic < topicCount && picked.size < limit; topic++) {
    const best = pickBestForTopic(ordered, topic);
    if (best) picked.add(best);
  }
  reserveMore?.(picked);
  for (const entry of ordered) {
    if (picked.size >= limit) break;
    picked.add(entry);
  }
  return ordered.filter(entry => picked.has(entry));
}

/**
 * Take each corpus's best candidates in rounds (every corpus's first, then every corpus's second, ...) until each
 * has `perCorpus` slots or `limit` is reached. Corpora go in order of their best fused score, so a tight limit
 * favours the strongest corpus first. Candidates already picked count toward their corpus's share.
 */
function reserveCorpusCandidates(ranked: readonly SearchEntry[], picked: Set<SearchEntry>, limit: number, perCorpus: number): void {
  const unpickedByCorpus = new Map<string, SearchEntry[]>();
  const countByCorpus = new Map<string, number>();
  for (const candidate of ranked) {
    const corpus = candidate.hit.corpus;
    let unpicked = unpickedByCorpus.get(corpus);
    if (!unpicked) { unpicked = []; unpickedByCorpus.set(corpus, unpicked); }
    if (picked.has(candidate)) countByCorpus.set(corpus, (countByCorpus.get(corpus) ?? 0) + 1);
    else unpicked.push(candidate);
  }
  let maxCorpusTotal = 0;
  for (const [corpus, entries] of unpickedByCorpus) {
    const total = (countByCorpus.get(corpus) ?? 0) + entries.length;
    if (total > maxCorpusTotal) maxCorpusTotal = total;
  }
  const maxRounds = Math.min(perCorpus, maxCorpusTotal);
  const cursors = new Map<string, number>();
  for (let round = 0; round < maxRounds && picked.size < limit; round++) {
    for (const [corpus, entries] of unpickedByCorpus) {
      if (picked.size >= limit) return;
      const count = countByCorpus.get(corpus) ?? 0;
      if (count > round) continue;
      const index = cursors.get(corpus) ?? 0;
      const candidate = entries[index];
      if (!candidate) continue;
      picked.add(candidate);
      countByCorpus.set(corpus, count + 1);
      cursors.set(corpus, index + 1);
    }
  }
}

/**
 * Reserve the best eligible candidate of each topic first, then (opt-in) `minPerCorpus` slots for every corpus
 * that has candidates, then fill by fused score up to `limit`.
 */
function reserveJudgeCandidates(
  candidates: readonly SearchEntry[],
  topicCount: number,
  limit: number,
  minPerCorpus = 0,
): SearchEntry[] {
  const ranked = [...candidates].sort((a, b) => b.hit.score - a.hit.score);
  // Keep the judge pool in fused-score order regardless of reservation order.
  return reserveByTopic(ranked, topicCount, limit, (ordered, topic) => {
    let best: SearchEntry | undefined;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const candidate of ordered) {
      const rank = candidate.topicRanks?.[topic];
      if (rank !== undefined && rank < bestRank) { best = candidate; bestRank = rank; }
    }
    // A passage that is already the best hit of an earlier topic covers this topic too.
    return best;
  }, minPerCorpus > 0 ? picked => reserveCorpusCandidates(ranked, picked, limit, minPerCorpus) : undefined);
}

/**
 * Reserve the highest-ranked qualifying passage of each topic first, then fill in ranked order, so one topic's
 * many strong hits cannot push another topic's qualifying hit out of the results.
 */
function reserveTopicFinalists<T extends Pick<SearchEntry, "topicRanks">>(
  ranked: readonly T[],
  topicCount: number,
  limit: number,
): T[] {
  return reserveByTopic(ranked, topicCount, limit, (ordered, topic) =>
    ordered.find(entry => entry.topicRanks?.[topic] !== undefined));
}

function prepareSearchCandidates(
  hits: readonly SearchEntry[],
  options: {
    corpora?: readonly string[];
    excludedPassages?: ReadonlyMap<string, number>;
    trackTrace: boolean;
  },
) {
  const candidates: SearchEntry[] = [];
  const isDuplicate = passageDeduper();
  const traces: RecallCandidateTrace[] = [];
  const traceByCandidate = new Map<CorpusMemorySearchResult, RecallCandidateTrace>();
  let retrievalRank = 0;
  for (const { hit, topicRanks } of hits) {
    // Defense in depth before disclosing passages to the external judge.
    if (options.corpora && !options.corpora.includes("all") && !options.corpora.includes(hit.corpus)) continue;
    const excerpt = hit.snippet.trim();
    if (!excerpt || excerpt.length > MEMORY_PASSAGE_CHARS) continue;
    const normalized = normalizePassage(excerpt);
    const passageId = hashPassage(normalized);
    if (options.excludedPassages?.has(passageId)) {
      if (options.trackTrace) {
        retrievalRank++;
        traces.push({
          hit: { ...hit, snippet: excerpt },
          passageId,
          locator: resolveLocator(hit, passageId),
          retrievalRank,
          retrievalScore: hit.score,
          disposition: "cooldown",
        });
      }
      continue;
    }
    if (isDuplicate(hit, normalized)) continue;
    const candidate: CorpusMemorySearchResult = { ...hit, snippet: excerpt };
    candidates.push({ hit: candidate, topicRanks });
    if (options.trackTrace) {
      retrievalRank++;
      const trace: RecallCandidateTrace = {
        hit: candidate,
        passageId,
        locator: resolveLocator(candidate, passageId),
        retrievalRank,
        retrievalScore: hit.score,
        disposition: "unjudged_cap",
      };
      traces.push(trace);
      traceByCandidate.set(candidate, trace);
    }
  }
  return { candidates, traces, traceByCandidate };
}

function finalizeTraces<T>(
  onTrace: ((candidates: RecallCandidateTrace[]) => void) | undefined,
  traces: RecallCandidateTrace[],
  entries: readonly T[] = [],
  disposition?: RecallCandidateTrace["disposition"],
  traceOf?: (entry: T) => RecallCandidateTrace | undefined,
): void {
  if (!onTrace) return;
  if (disposition && traceOf) {
    for (const [index, entry] of entries.entries()) {
      const trace = traceOf(entry);
      if (trace) {
        trace.disposition = disposition;
        trace.finalRank = index + 1;
      }
    }
  }
  onTrace(traces);
}

/**
 * Both entry points use the same complete passages and independent usefulness judgments.
 * A single query pair (or one-element list) searches exactly as before; 2+ topic pairs search together (one
 * manager job when supported) and fuse with passage-level RRF, reserving a judge slot and a finalist slot per topic.
 */

/** Default judgments in flight per search: an unlimited candidate pool must not open thousands of requests at once. */
export const DEFAULT_MAX_CONCURRENT_JUDGMENTS = 8;

/** Order-preserving `map` with at most `concurrency` calls in flight (`0` = unlimited). */
async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, admits: () => boolean,
  fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 0) throw new RangeError("maxConcurrentJudgments must be a non-negative integer");
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && admits()) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: concurrency === 0 ? items.length : Math.min(concurrency, items.length) }, worker));
  return results;
}
export async function searchMemory(manager: MemoryCandidateManager, queries: QueryPair | readonly QueryPair[], options: CandidateSearchOptions & {
  apiKey?: string; endpoint?: string; model?: string; timeoutMs: number;
  turnBudget?: TurnBudget; minJudgeBudgetMs?: number;
  conversation: QueryConversation | ReturnType<typeof selectJudgeConversation>; asOf?: string;
  /** Only explicit, agent-requested search opts in. Automatic injection stays strict. */
  allowRetrievalFallback?: boolean;
  /** Cap top retrieval-ranked candidates sent to the decision endpoint (after dedup and cooldown filtering). */
  maxJudgeCandidates?: number;
  /**
   * With a judge cap, reserve this many judge slots for every corpus that has candidates before filling by fused
   * score, so one large corpus cannot take the whole cap. Unset or `0` keeps pure fused-score selection.
   */
  minJudgePerCorpus?: number;
  /** Judgments in flight at once (default 8; `0` = unlimited). Every judged candidate is still judged. */
  maxConcurrentJudgments?: number;
  minUsefulness?: number; excludedPassages?: ReadonlyMap<string, number>;
  /** Adjust finalist order only, after usefulness gating. Returned scores remain unadjusted. */
  brightness?: SearchBrightness;
  onCandidates?: (observation: MemorySearchObservation) => void;
  onJudgment?: (event: { candidateIndex: number; elapsedMs: number; error?: unknown }) => void;
  onTrace?: (candidates: RecallCandidateTrace[]) => void;
}): Promise<MemorySearchObservation & MemoryRanking & { results: CorpusMemorySearchResult[] }> {
  const { signal } = options;
  signal?.throwIfAborted();
  const asOf = options.asOf ?? new Date().toISOString();
  const timings = options.timings ?? {};
  const endRetrieval = startTiming("retrievalMs", timings, signal);
  const topics: readonly QueryPair[] = isQueryList(queries) ? queries : [queries];
  if (!topics.length) throw new RangeError("searchMemory requires at least one query pair");
  const searchOptions: CandidateSearchOptions = {
    corpora: options.corpora, sessionFilter: options.sessionFilter, requestContext: options.requestContext,
    judgmentSignal: options.turnBudget?.softAt !== undefined ? options.turnBudget.signal : options.judgmentSignal,
    turnDeadlineAt: options.turnBudget?.hardAt ?? options.turnDeadlineAt,
    sources: options.sources, signal, maxSnippetChars: MEMORY_PASSAGE_CHARS, timings,
  };
  let hits: SearchEntry[];
  let topicCount = 0;
  let topicsFailed: number | undefined;
  try {
    if (topics.length === 1) {
      hits = (await manager.searchCandidates(topics[0]!, searchOptions)).map(hit => ({ hit }));
    } else {
      const settled = await searchTopics(manager, topics, searchOptions);
      signal?.throwIfAborted();
      // One failed topic must not hide the others; fail only when every topic search failed.
      if (settled.every(result => result.status === "rejected") && !budgetExpired(searchOptions)) throw (settled[0] as PromiseRejectedResult).reason;
      topicsFailed = settled.filter(result => result.status === "rejected").length;
      topicCount = settled.length;
      hits = fuseTopicHits(settled.map(result => result.status === "fulfilled" ? result.value : []));
    }
  } finally {
    endRetrieval();
    if (timings.retrievalMs !== undefined) timings.retrievalOtherMs = unaccounted(timings.retrievalMs, timings, retrievalParts);
  }
  signal?.throwIfAborted();
  const observation: MemorySearchObservation = { retrievalMs: timings.retrievalMs ?? 0, judgeMs: 0,
    candidates: hits.length, eligible: 0, requestsSucceeded: 0, requestsFailed: 0,
    skippedBeforeDispatch: 0, abortedInFlight: 0, providerTimeout: 0, judgmentsDeadline: 0,
    ...(topicsFailed !== undefined ? { topicsFailed } : {}) };
  const trackTrace = Boolean(options.onTrace);
  let candidates: SearchEntry[];
  let traces: RecallCandidateTrace[];
  let traceByCandidate: Map<CorpusMemorySearchResult, RecallCandidateTrace>;
  const endCandidatePrep = startTiming("candidatePrepMs", timings, signal);
  try {
    ({ candidates, traces, traceByCandidate } = prepareSearchCandidates(hits, {
      corpora: options.corpora,
      excludedPassages: options.excludedPassages,
      trackTrace,
    }));
  } finally { endCandidatePrep(); }
  observation.eligible = candidates.length;
  options.onCandidates?.(observation);
  /**
   * Final delivery boundary: judging is async, so a Fleet Commons hit retired, superseded or expired since retrieval is
   * dropped right before results are returned (to `memory_search`, `deep_thought` and the whisperer alike).
   */
  const stillActive = <T>(entries: T[], hitOf: (entry: T) => CorpusMemorySearchResult): T[] => {
    const check = manager.activeMemoryHits ?? manager.activeFleetHits;
    if (!check || !entries.length) return entries;
    // Ranked results are copies of the retrieved hits.
    const endActiveCheck = startTiming("activeCheckMs", timings, signal);
    try {
      const active = new Set(check.call(manager, entries.map(hitOf)));
      return entries.filter(entry => active.has(hitOf(entry)));
    } finally { endActiveCheck(); }
  };
  const stageSignal = searchOptions.judgmentSignal;
  const judgmentSignal = signal && stageSignal ? AbortSignal.any([signal, stageSignal]) : stageSignal ?? signal;
  const rankActive = async <T>(entries: T[], hitOf: (entry: T) => CorpusMemorySearchResult,
    traceOf?: (entry: T) => RecallCandidateTrace | undefined) => {
    const ranked = await rankHits(entries, hitOf, budgetExpired(searchOptions) ? undefined : options.brightness, traceOf, judgmentSignal, timings);
    signal?.throwIfAborted();
    // The lookup can now yield to a withdrawal. Validate after it, before truncating or returning hits.
    return stillActive(ranked, hitOf);
  };
  const fallback = async (reason: NonNullable<MemoryRanking["fallbackReason"]>) => {
    // Retrieval scores are not decision model usefulness probabilities.
    const ranked = (await rankActive([...candidates], entry => entry.hit,
      trackTrace ? entry => traceByCandidate.get(entry.hit) : undefined)).map(entry => entry.hit);
    const limit = (options.maxResults ?? 5) || Infinity;
    const results = ranked.slice(0, limit);
    finalizeTraces(options.onTrace, traces, results, "returned", candidate => traceByCandidate.get(candidate));
    return { ...timings, ...observation, rankingMode: "retrieval" as const, fallbackReason: reason, results };
  };
  signal?.throwIfAborted();
  const maxJudge = options.maxJudgeCandidates && Number.isFinite(options.maxJudgeCandidates)
    ? Math.max(0, Math.floor(options.maxJudgeCandidates))
    : undefined;
  const minJudgePerCorpus = options.minJudgePerCorpus && Number.isFinite(options.minJudgePerCorpus)
    ? Math.max(0, Math.floor(options.minJudgePerCorpus))
    : 0;
  const judgePool = maxJudge === undefined
    ? candidates
    : topicCount || minJudgePerCorpus
      ? reserveJudgeCandidates(candidates, topicCount, maxJudge, minJudgePerCorpus)
      : [...candidates].sort((a, b) => b.hit.score - a.hit.score).slice(0, maxJudge);
  const minUsefulness = options.minUsefulness ?? 0.7;
  type Disposition = "queued" | "inFlight" | "succeeded" | "failed" | "providerTimeout";
  const dispositions: Disposition[] = judgePool.map(() => "queued");
  let refusedForBudget = false;
  const tally = (stageExpired: boolean) => {
    let skippedBeforeDispatch = 0, abortedInFlight = 0, requestsSucceeded = 0, requestsFailed = 0, providerTimeout = 0, judgmentsDeadline = 0;
    for (const [i, disposition] of dispositions.entries()) {
      switch (disposition) {
        case "succeeded": requestsSucceeded++; continue;
        case "providerTimeout": providerTimeout++; requestsFailed++; continue;
        case "failed": requestsFailed++; continue;
        case "queued": skippedBeforeDispatch++; break;
        case "inFlight": abortedInFlight++; break;
      }
      if (stageExpired || (disposition === "queued" && refusedForBudget)) {
        judgmentsDeadline++;
        const trace = traceByCandidate.get(judgePool[i]!.hit);
        if (trace) trace.disposition = "unjudged_deadline";
      }
    }
    Object.assign(observation, { skippedBeforeDispatch, abortedInFlight, requestsSucceeded, requestsFailed,
      providerTimeout, judgmentsDeadline });
  };
  const budget = options.turnBudget;
  const stageExpired = () => budgetExpired(searchOptions) || budget?.remainingSoftMs() === 0;
  const admitsClaim = () => {
    if (signal?.aborted || refusedForBudget) return false;
    const admits = !stageExpired() && (!budget || budget.admits(options.minJudgeBudgetMs ?? 0));
    if (budget?.softAt !== undefined && (observation.remainingJudgeBudgetMs === undefined || !admits)) {
      observation.remainingJudgeBudgetMs = budget.remainingSoftMs();
    }
    refusedForBudget = !admits;
    return admits;
  };
  const conversation = "status" in options.conversation ? options.conversation : selectJudgeConversation(options.conversation);
  const expired = stageExpired();
  if (expired || conversation.status === "input_too_large" || !options.apiKey) {
    if (expired && judgePool.length) admitsClaim();
    tally(Boolean(expired) && !signal?.aborted);
    if (!expired && options.allowRetrievalFallback) {
      return fallback(conversation.status === "input_too_large" ? "input_too_large" : "key_unavailable");
    }
    finalizeTraces(options.onTrace, traces);
    return { ...timings, ...observation, rankingMode: "decision", results: [] };
  }
  const apiKey = options.apiKey;
  const endJudge = startTiming("judgeMs", timings, signal);
  const isParentTimeout = () => signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError";
  // Host cancellation can finish the outer hook before the workers unwind. Snapshot settled and pending slots now.
  const onCancel = () => tally(Boolean((judgmentSignal?.aborted && judgmentSignal.reason !== signal?.reason) || isParentTimeout()));
  signal?.addEventListener("abort", onCancel, { once: true });
  let judged: { result: CorpusMemorySearchResult; trace?: RecallCandidateTrace; topicRanks?: SearchEntry["topicRanks"] }[];
  try {
    judged = (await mapConcurrent(judgePool, options.maxConcurrentJudgments ?? DEFAULT_MAX_CONCURRENT_JUDGMENTS,
      admitsClaim, async ({ hit, topicRanks }, candidateIndex) => {
      dispositions[candidateIndex] = "inFlight";
      const requestStarted = performance.now();
      const trace = trackTrace ? traceByCandidate.get(hit) : undefined;
      try {
        const request = memoryUsefulnessRequest(conversation, {
          excerpt: hit.snippet, corpus: hit.corpus, sourcePath: hit.path,
          // Observation, session-message, and file-corpus modification dates let the judge order contradictory evidence.
          dates: [...new Set([
            ...(hit.extracted?.observedAt ? [hit.extracted.observedAt] : []),
            ...(hit.sessionMessages?.flatMap(message => message.timestamp ? [message.timestamp] : [])
              ?? (hit.messageTimestamp ? [hit.messageTimestamp] : [])),
            ...(hit.corpus !== "sessions" && !hit.extracted?.observedAt && hit.modifiedAt ? [hit.modifiedAt] : []),
          ])],
        }, asOf, options.model);
        const { probability, usage } = await abortable(
          judgeMemoryPassage(request, { ...options, apiKey, signal: judgmentSignal }), judgmentSignal);
        if (usage) {
          observation.inputTokens = (observation.inputTokens ?? 0) + usage.input_tokens;
          observation.outputTokens = (observation.outputTokens ?? 0) + usage.output_tokens;
        }
        signal?.throwIfAborted();
        dispositions[candidateIndex] = "succeeded";
        options.onJudgment?.({ candidateIndex, elapsedMs: performance.now() - requestStarted });
        if (trace) {
          trace.usefulnessScore = probability;
          trace.disposition = probability >= minUsefulness ? "rank_limit" : "below_threshold";
        }
        // Discovery reciprocal ranks are not vector similarity or usefulness.
        const { vectorScore: _vectorScore, textScore: _textScore, ...result } = hit;
        const scored: CorpusMemorySearchResult = { ...result, score: probability };
        return [{ result: scored, trace, topicRanks }];
      } catch (error) {
        if (signal?.aborted || (judgmentSignal?.aborted && error === judgmentSignal.reason)) return [];
        const timedOut = error instanceof DecisionRequestError &&
          (error.code === "timeout" || error.status === 408 || error.status === 504 || error.status === 524);
        dispositions[candidateIndex] = timedOut ? "providerTimeout" : "failed";
        if (trace) trace.disposition = "judge_failed";
        options.onJudgment?.({ candidateIndex, elapsedMs: performance.now() - requestStarted, error });
        return [];
      }
    })).flat();
  } finally {
    signal?.removeEventListener("abort", onCancel);
    endJudge();
  }
  signal?.throwIfAborted();
  tally(Boolean(stageSignal?.aborted));
  observation.judgeMs = timings.judgeMs ?? 0;
  if (options.allowRetrievalFallback && observation.requestsFailed && !observation.requestsSucceeded && !observation.judgmentsDeadline)
    return fallback("all_judgments_failed");
  const ranked = await rankActive(judged.filter(({ result }) => result.score >= minUsefulness),
    entry => entry.result, trackTrace ? entry => entry.trace : undefined);
  const maxResults = (options.maxResults ?? 5) || Infinity;
  const passed = topicCount
    ? reserveTopicFinalists(ranked, topicCount, maxResults)
    : ranked.slice(0, maxResults);
  finalizeTraces(options.onTrace, traces, passed, "passed", entry => entry.trace);
  return { ...timings, ...observation, rankingMode: "decision", results: passed.map(entry => entry.result) };
}
