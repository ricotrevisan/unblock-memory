import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { createStore } from "@unblocklabs/qmd";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { registerUnblockMemory } from "../src/plugin.js";
import type { QmdMemoryRuntime } from "../src/runtime.js";
import { QmdMemoryManager } from "../src/manager.js";
import { resolveSource, resolveSessionSource } from "../src/sources.js";
import { PROJECTOR_VERSION } from "../src/session-sync.js";
import { computeBrightnessMap } from "../src/memory-brightness.js";
import type { RetrievalTimings } from "../src/retrieval-timing.js";
import { DEFAULT_MAX_CONCURRENT_JUDGMENTS, memoryPassageId, searchMemory, type MemoryCandidateManager, type RecallCandidateTrace } from "../src/memory-search.js";
import { decisionStageDeadline } from "../src/decision-client.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { grade, memoryHit, signalDatabase } from "./helpers/outcome-signals.js";
import type { SessionManifest } from "../src/session-sync-state.js";
import { sqliteSessionState } from "./helpers/session-index.js";
import { tempDir } from "./helpers/temp-dir.js";

test("fallback ranks a real vector-only top match above a full lexical candidate lane", async t => {
  const root = await tempDir(t, "memory-fallback-order-");
  const source = resolveSource(root, "*.md", "memory");
  const qmd = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {
    [source.collection]: { path: source.root, pattern: source.pattern },
  } } });
  qmd.internal.ensureVecTable(2);
  const model = qmd.internal.llm!.embedModelName;
  for (let i = 0; i < 7; i++) {
    const semantic = i === 6;
    const text = semantic ? "Bek approved the international expansion budget." : `Clutterkeyword unrelated planning detail ${i}.`;
    const hash = `fallback-order-${i}`;
    qmd.internal.insertContent(hash, text, "2026-10-10");
    qmd.internal.insertDocument(source.collection, `${semantic ? "semantic" : `lexical-${i}`}.md`, "Evidence", hash, "2026-10-10", "2026-10-10");
    qmd.internal.insertEmbedding(hash, 0, 0, new Float32Array(semantic ? [1, 0] : [0, 1]), model, "2026-10-10", 1, undefined, text.length);
  }
  t.mock.method(qmd.internal.llm!, "embed", async () => ({ embedding: [1, 0], model }));
  const manager = new QmdMemoryManager({ dbPath: qmd.dbPath, workspaceDir: root, sources: [source], storeFactory: async () => qmd });
  t.after(() => manager.close());
  const queries = { lex: "Clutterkeyword", vec: "Who approved the international expansion budget?" };
  const candidates = await manager.searchCandidates(queries, {});
  assert.equal(candidates.length, 7);
  assert.ok(candidates.slice(0, 2).some(hit => hit.path.endsWith("semantic.md")), "passage-level RRF keeps vector rank one in the top two");
  assert.ok(candidates.every((hit, index) => !index || candidates[index - 1]!.score >= hit.score), "discovery returns fused RRF order");
  assert.ok(candidates[0]!.score > candidates.at(-1)!.score, "top-rank/dual-lane hits outrank tail hits");
  const result = await searchMemory(manager, queries, { apiKey: undefined, timeoutMs: 10,
    conversation: { history: [], currentRequest: queries.vec }, allowRetrievalFallback: true, maxResults: 5 });
  assert.equal(result.results.length, 5);
  assert.ok(result.results.slice(0, 2).some(hit => hit.path.endsWith("semantic.md")), "vector rank one competes before truncation");
  assert.ok(result.results.every((hit, index) => !index || result.results[index - 1]!.score >= hit.score));
});

test("searchMemory respects maxJudgeCandidates after dedup/cooldown while leaving uncapped searches intact", async t => {
  const hits = Array.from({ length: 16 }, (_, i) => ({
    path: `qmd://memory/doc-${i}.md`, startLine: 1, endLine: 2,
    score: (16 - i) / 100, snippet: `candidate passage ${i}`, source: "memory" as const, corpus: "memory",
  }));
  // Include a duplicate of top hit doc-1 and shuffle input order to verify dedup/cooldown happen before top-K.
  const manager = { searchCandidates: async () => [...hits.slice(8), hits[1]!, ...hits.slice(0, 8)] };
  const judged: string[] = [];
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) => {
    const request = JSON.parse(String(init?.body));
    judged.push(request.state[0].candidates[0].excerpt);
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul", noul: 0.9 } } });
  });
  const excludedPassages = new Map([[memoryPassageId(hits[0]!.snippet), 1]]);
  const capped = await searchMemory(manager, { lex: "k", vec: "v" }, {
    apiKey: "test", timeoutMs: 100, conversation: { history: [], currentRequest: "v" },
    maxJudgeCandidates: 6, maxResults: 4, excludedPassages,
  });
  assert.equal(capped.eligible, 15);
  assert.equal(capped.requestsSucceeded, 6);
  assert.deepEqual(judged, hits.slice(1, 7).map(hit => hit.snippet), "cooled-down and duplicate top hits never consume judge slots");
  judged.length = 0;
  const uncapped = await searchMemory(manager, { lex: "k", vec: "v" }, {
    apiKey: "test", timeoutMs: 100, conversation: { history: [], currentRequest: "v" },
    maxResults: 20,
  });
  assert.equal(uncapped.requestsSucceeded, 16);
  assert.equal(judged.length, 16);
  judged.length = 0;
  const nanCap = await searchMemory(manager, { lex: "k", vec: "v" }, {
    apiKey: "test", timeoutMs: 100, conversation: { history: [], currentRequest: "v" },
    maxJudgeCandidates: Number.NaN, maxResults: 20,
  });
  assert.equal(nanCap.requestsSucceeded, 16, "non-finite maxJudgeCandidates is ignored rather than coerced to zero");
});

test("an unlimited judge pool judges every candidate with bounded (configurable) requests in flight", async t => {
  const hits = Array.from({ length: 40 }, (_, i) => ({
    path: `qmd://memory/doc-${i}.md`, startLine: 1, endLine: 2,
    score: (40 - i) / 100, snippet: `bounded passage ${i}`, source: "memory" as const, corpus: "memory",
  }));
  const manager = { searchCandidates: async () => hits };
  let inFlight = 0, peak = 0;
  t.mock.method(globalThis, "fetch", async () => {
    peak = Math.max(peak, ++inFlight);
    await setImmediate();
    inFlight--;
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul", noul: 0.9 } } });
  });
  const search = (maxConcurrentJudgments?: number) => searchMemory(manager, { lex: "k", vec: "v" }, {
    apiKey: "test", timeoutMs: 100, conversation: { history: [], currentRequest: "v" }, maxResults: 40,
    ...(maxConcurrentJudgments === undefined ? {} : { maxConcurrentJudgments }) });
  for (const [limit, expected] of [[undefined, DEFAULT_MAX_CONCURRENT_JUDGMENTS], [3, 3], [0, 40]] as const) {
    peak = 0;
    const result = await search(limit);
    assert.equal(result.requestsSucceeded, 40, "every candidate is still judged");
    assert.equal(peak, expected, `peak in-flight for maxConcurrentJudgments=${limit}`);
  }
  await assert.rejects(search(-1), RangeError);
});

test("explicit two-query search retrieves, scopes, deduplicates and judges real indexed evidence without generation or recall gating", async t => {
  const root = await tempDir(t, "memory-search-e2e-");
  const files = resolveSource(root, "*.md", "memory");
  const sessions = resolveSessionSource(join(root, "sessions"), ["channel", "direct"]);
  const qmd = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: Object.fromEntries(
    [[files.collection, { path: files.root, pattern: files.pattern }], [sessions.collection, { projected: true }]],
  ) } });
  const docs = [
    { collection: files.collection, path: "keyword.md", text: "Exactneedle rollout was approved by Bek.", vector: [0, 1] },
    { collection: files.collection, path: "semantic.md", text: "The decision was to deploy only after review.", vector: [1, 0] },
    { collection: files.collection, path: "unrelated.md", text: "Exactneedle was mentioned in unrelated lunch planning.", vector: [0, 1] },
    { collection: sessions.collection, path: "channel.md", text: "Exactneedle channel discussion records the rollout approval.", vector: [1, 0] },
    { collection: sessions.collection, path: "direct.md", text: "Exactneedle secret direct-message content must not be sent.", vector: [1, 0] },
  ];
  qmd.internal.ensureVecTable(2);
  const model = qmd.internal.llm!.embedModelName;
  const projected: SessionManifest["sessions"] = {};
  for (const doc of docs) {
    // Sessions are projected: only file memory exists on disk.
    if (doc.collection === files.collection) await writeFile(join(files.root, doc.path), doc.text);
    const hash = createHash("sha256").update(doc.text).digest("hex");
    if (doc.collection === sessions.collection) {
      const chatType = doc.path === "channel.md" ? "channel" : "direct";
      projected[chatType] = { sessionId: chatType, provider: "slack", chatType, startedAt: 0, documentPath: doc.path,
        projectionHash: hash, sourceGeneration: "", maxSeq: 1, activeEventCount: 1, sizeBytes: Buffer.byteLength(doc.text),
        projectorVersion: PROJECTOR_VERSION };
    }
    qmd.internal.insertContent(hash, doc.text, "2026-10-10");
    qmd.internal.insertDocument(doc.collection, doc.path, "Evidence", hash, "2026-10-10", "2026-10-10");
    qmd.internal.insertEmbedding(hash, 0, 0, new Float32Array(doc.vector), model, "2026-10-10", 1, undefined, doc.text.length);
  }
  const embeddings: string[] = [];
  t.mock.method(qmd.internal.llm!, "embed", async (query: string) => {
    embeddings.push(query);
    return { embedding: [1, 0], model };
  });
  const statePath = join(root, MEMORY_DATABASE);
  const sqlite = sqliteSessionState(statePath, "bill");
  sqlite.state.writeManifest({ version: 1, sessions: projected });
  sqlite.close();
  const manager = new QmdMemoryManager({ dbPath: qmd.dbPath, workspaceDir: root, sources: [files, sessions],
    storeFactory: async () => qmd, sessions: { agentId: "bill", agentName: "Bill", chatTypes: ["channel", "direct"],
      collection: sessions.collection, databasePath: join(root, "unused.sqlite"), statePath,
      timezone: "UTC", maxExpandedTokens: 500 } });
  t.after(() => manager.close());
  type Tool = { execute(id: string, input: unknown, signal?: AbortSignal): Promise<unknown> };
  let factory: ((context: OpenClawPluginToolContext) => Tool | null) | undefined;
  let diagnosticsFactory: typeof factory;
  let getFactory: typeof factory;
  const api = {
    pluginConfig: { decisionModel: { enabled: true, apiKey: "test-key" } },
    registerCli() {}, registerService() {}, on() {}, registerGatewayMethod() {},
    registerMemoryCapability({ runtime }: { runtime: QmdMemoryRuntime }) {
      Object.defineProperty(runtime, "getMemorySearchManager", { value: async () => ({ manager }) });
    },
    registerTool(candidate: typeof factory, options: { names: string[] }) {
      if (options.names.includes("memory_search")) factory = candidate;
      if (options.names.includes("memory_diagnostics")) diagnosticsFactory = candidate;
      if (options.names.includes("memory_get")) getFactory = candidate;
    },
  } as unknown as OpenClawPluginApi;
  registerUnblockMemory(api);
  const context = { agentId: "search-e2e", config: {} } as OpenClawPluginToolContext;
  const tool = factory!(context)!;
  const diagnostics = diagnosticsFactory!(context)!;
  const judged: string[] = [];
  let provider: "partial" | "failed" | "healthy" = "partial";
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    assert.equal(url, "https://codex.unblocklabs.ai/v1/decisions", "no query generation service");
    const request = JSON.parse(String(init?.body));
    const [state] = request.state;
    assert.deepEqual(Object.keys(request.questions), ["memory_0"], "no recall gate");
    assert.deepEqual(state.conversation, { history: [], currentRequest: "Who approved the rollout and under what conditions?" });
    assert.equal(state.candidates.length, 1);
    const path: string = state.candidates[0].sourcePath;
    assert.ok(!path.endsWith("direct.md"), "session filter applies before external judging");
    judged.push(path);
    if (provider === "failed" || (provider === "partial" && path.endsWith("channel.md"))) return new Response(null, { status: 529 });
    const noul = path.endsWith("semantic.md") ? 0.956 : path.endsWith("keyword.md") ? 0.854 : 0.1;
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul", noul } } });
  });
  const input = { bm25Query: "Exactneedle", vectorQuery: "Who approved the rollout and under what conditions?",
    corpora: ["memory", "sessions"], sessionFilter: { chatType: "channel" }, maxResults: 2 };
  const result = await tool.execute("search", input) as { details: { results: { path: string; score: number; snippet: string }[]; warning: string } };
  assert.deepEqual(result.details.results.map(hit => [hit.path.split("/").at(-1), hit.score]), [["semantic.md", 0.96], ["keyword.md", 0.85]]);
  assert.equal(result.details.results[0]!.snippet, docs[1]!.text);
  assert.equal(new Set(judged).size, judged.length, "each deduplicated passage is judged once");
  assert.equal(judged.length, 4, "both lanes contribute while the DM is excluded");
  assert.equal(embeddings.length, 1);
  assert.ok(embeddings[0]!.endsWith(input.vectorQuery));
  assert.match(result.details.warning, /partial/);
  provider = "failed";
  const failed = await tool.execute("failed", { ...input, minUsefulness: 1 }) as { details: {
    results: { path: string; score: number; startLine: number; endLine: number }[];
    warning: string; rankingMode: string; minUsefulnessApplied: boolean;
  } };
  assert.equal(failed.details.results.length, 2);
  assert.ok(failed.details.results.every(hit => !hit.path.endsWith("direct.md")));
  assert.equal(failed.details.rankingMode, "retrieval");
  assert.equal(failed.details.minUsefulnessApplied, false);
  assert.match(failed.details.warning, /unjudged/);
  for (const hit of failed.details.results) {
    const read = await getFactory!(context)!.execute("read-fallback", {
      path: hit.path, from: hit.startLine, lines: hit.endLine - hit.startLine + 1,
    }) as { details: { status: string; text: string } };
    assert.equal(read.details.status, "ok");
    const expected = docs.find(doc => hit.path.endsWith(`/${doc.path}`))!;
    assert.ok(read.details.text.includes(expected.text), "fallback references resolve to the exact indexed evidence");
  }
  const snapshot = await diagnostics.execute("diagnostics", {}) as { details: {
    whisperers: { telemetry: { operations: Record<string, {
      calls: number; outcomes: Record<string, number>;
      measurements: Record<string, { samples: number; total: number }>;
      slowestRecent: ({ outcome: string } & Partial<Record<string, number | string>>)[];
    }> } };
  } };
  const operations = snapshot.details.whisperers.telemetry.operations;
  assert.equal(operations.memorySearch?.calls, 2);
  assert.equal(operations.memorySearch!.outcomes.partial, 1);
  assert.equal(operations.memorySearch!.outcomes.degraded, 1);
  assert.equal(operations.memorySearch!.measurements.fallbackAllJudgmentsFailed!.total, 1);
  assert.equal(operations.memorySearch!.measurements.elapsedMs!.samples, 2);
  assert.equal(operations.memorySearch!.measurements.results!.total, 4);
  assert.equal(operations.memorySearch!.measurements.retrievalMs!.samples, 2);
  assert.equal(operations.memorySearch!.measurements.judgeMs!.samples, 2);
  for (const stage of ["setupMs", "queueWaitMs", "metadataMs", "storeSetupMs", "bm25Ms", "vectorMs",
    "embeddingMs", "vectorScanMs", "hydrationMs", "vectorMappingMs", "passageMs", "candidatePrepMs", "activeCheckMs", "otherMs"]) {
    assert.equal(operations.memorySearch!.measurements[stage]!.samples, 2, `${stage} reached real tool diagnostics`);
  }
  assert.ok(operations.memorySearch!.measurements.vectorScanAttempts!.total >= 2);
  const slow = operations.memorySearch!.slowestRecent[0]!;
  const measured = ["setupMs", "retrievalMs", "candidatePrepMs", "judgeMs", "brightnessMs", "activeCheckMs"]
    .reduce((sum, field) => sum + Number(slow[field] ?? 0), 0);
  assert.equal(slow.otherMs, Math.max(0, Number(slow.elapsedMs) - measured));
  assert.ok(Number(slow.retrievalMs) >= Number(slow.queueWaitMs) + Number(slow.bm25Ms) + Number(slow.vectorMs));
  assert.equal(operations.memoryWhisperer, undefined, "manual search must not count as automatic recall");
  assert.ok(!JSON.stringify(operations).includes("Exactneedle"), "telemetry contains no query or evidence text");
  const calls = judged.length;
  await assert.rejects(tool.execute("legacy", { query: "Exactneedle" }));
  await assert.rejects(tool.execute("too-large", { ...input, vectorQuery: "x".repeat(12_001) }), /vectorQuery exceeds QMD's 12000-character limit/u);
  await assert.rejects(tool.execute("cancelled", input, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(judged.length, calls, "invalid input never reaches decision model");
  const finalSnapshot = await diagnostics.execute("diagnostics", {}) as typeof snapshot;
  const finalOperations = finalSnapshot.details.whisperers.telemetry.operations;
  assert.equal(finalOperations.memorySearch!.calls, 5, "one observation per tool invocation, even on early failures");
  assert.deepEqual(finalOperations.memorySearch!.outcomes, { partial: 1, degraded: 1, failed: 1, skipped: 1, cancelled: 1 });
  assert.equal(finalOperations.memorySearch!.measurements.elapsedMs!.samples, 5);

  // A native embedding can outlive cancellation. Keep partial timing, send no
  // passages, and preserve queue waiting for a second search behind that work.
  let embeddingStartedResolve: () => void = () => {};
  let releaseEmbeddingResolve: () => void = () => {};
  const embeddingStarted = new Promise<void>(resolve => { embeddingStartedResolve = resolve; });
  const releaseEmbedding = new Promise<void>(resolve => { releaseEmbeddingResolve = resolve; });
  t.mock.method(qmd.internal.llm!, "embed", async () => {
    embeddingStartedResolve();
    await releaseEmbedding;
    return { embedding: [1, 0], model };
  });
  const controller = new AbortController();
  const cancelled = assert.rejects(tool.execute("mid-retrieval", input, controller.signal), { name: "AbortError" });
  await embeddingStarted;
  const queueController = new AbortController();
  const queued = assert.rejects(tool.execute("queued", input, queueController.signal), { name: "AbortError" });
  await setImmediate();
  controller.abort();
  queueController.abort();
  releaseEmbeddingResolve();
  await Promise.all([cancelled, queued]);
  assert.equal(judged.length, calls, "cancelled discovery must not disclose passages");
  const cancelledSnapshot = await diagnostics.execute("diagnostics", {}) as typeof snapshot;
  const cancelledSearch = cancelledSnapshot.details.whisperers.telemetry.operations.memorySearch!;
  assert.equal(cancelledSearch.outcomes.cancelled, 3);
  assert.equal(cancelledSearch.measurements.retrievalMs!.samples, 4);
  assert.equal(cancelledSearch.measurements.vectorMs!.samples, 3, "queued cancellation never entered vector retrieval");
  assert.equal(cancelledSearch.measurements.judgeMs!.samples, 2, "unexecuted ranking is absent, not zero");

  provider = "healthy";
  const recovered = await tool.execute("recovered", { ...input, minUsefulness: 0.9 }) as { details: {
    rankingMode: string; minUsefulnessApplied: boolean; warning?: string; fallbackReason?: string;
    results: { path: string; score: number }[];
  } };
  assert.equal(recovered.details.rankingMode, "decision");
  assert.equal(recovered.details.minUsefulnessApplied, true);
  assert.equal(recovered.details.warning, undefined);
  assert.equal(recovered.details.fallbackReason, undefined);
  assert.deepEqual(recovered.details.results.map(hit => [hit.path.split("/").at(-1), hit.score]), [["semantic.md", 0.96]],
    "the next healthy call restores usefulness ranking and its threshold without reinitializing the tool");
});

function topicHit(snippet: string, score: number, corpus = "memory") {
  return { path: `qmd://${corpus}/${snippet}.md`, startLine: 1, endLine: 2, score, snippet, source: "memory" as const, corpus };
}
function judgeAll(t: test.TestContext, judged: string[] = []) {
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) => {
    judged.push(JSON.parse(String(init?.body)).state[0].candidates[0].excerpt);
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul", noul: 0.9 } } });
  });
  return judged;
}
const judgeOptions = { apiKey: "k", timeoutMs: 100, conversation: { history: [], currentRequest: "Check Sarah's invoice and Pearl's disk" } };

test("rolling admission stops new claims below the floor, not the other in-flight judgment", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const dispatched = judgeAll(t);
  const manager = { searchCandidates: async () => Array.from({ length: 4 }, (_, i) => topicHit(`fact ${i}`, 1)) };
  for (const [turnMs, floor, expected, remaining] of [[1000, 500, 2, 350], [1000, 0, 4, 950], [0, 500, 4, undefined]] as const) {
    now = 0;
    dispatched.length = 0;
    const budget = decisionStageDeadline(new AbortController().signal, turnMs, 100);
    try {
      const result = await searchMemory(manager, { lex: "a", vec: "a" }, {
        ...judgeOptions, turnBudget: budget, minJudgeBudgetMs: floor, maxConcurrentJudgments: 2,
        onJudgment() { now = 600; },
      });
      assert.equal(dispatched.length, expected);
      assert.equal(result.results.length, expected);
      assert.deepEqual([result.requestsSucceeded, result.requestsFailed, result.skippedBeforeDispatch, result.abortedInFlight],
        [expected, 0, 4 - expected, 0]);
      assert.equal(result.judgmentsDeadline, 4 - expected);
      assert.equal(result.remainingJudgeBudgetMs, remaining);
    } finally { budget.clear(); }
  }
});

test("a spent judgment budget admits neither later topics, judgments, nor brightness", async t => {
  const stage = new AbortController();
  const started: string[] = [];
  const judged = judgeAll(t);
  const lookup = t.mock.fn(() => new Map());
  const manager = { searchCandidates: async ({ lex }: { lex: string }) => {
    started.push(lex);
    await setImmediate();
    stage.abort();
    return [topicHit("first passage", 1), topicHit("capped passage", 0.8)];
  } };
  const traces: RecallCandidateTrace[] = [];
  const result = await searchMemory(manager, [{ lex: "a", vec: "a" }, { lex: "b", vec: "b" }], {
    ...judgeOptions, judgmentSignal: stage.signal, maxJudgeCandidates: 1, allowRetrievalFallback: true,
    brightness: { recipe: "outcome_v1", lookup }, onTrace: hits => traces.push(...hits),
  });
  assert.deepEqual(started, ["a"]);
  assert.deepEqual(judged, []);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(result.results, []);
  assert.equal(result.judgmentsDeadline, 1);
  assert.equal(result.requestsFailed, 0);
  assert.deepEqual(traces.map(hit => hit.disposition), ["unjudged_deadline", "unjudged_cap"]);
});

test("manager retains interrupted topic and lane, and stops between topics on a soft deadline", async t => {
  const root = await tempDir(t, "memory-search-topic-progress-");
  const source = resolveSource(root, "*.md", "memory");
  const qmd = await createStore({ dbPath: ":memory:", config: { collections: {
    [source.collection]: { path: source.root, pattern: source.pattern },
  } } });
  const manager = new QmdMemoryManager({ dbPath: qmd.dbPath, workspaceDir: root, sources: [source], storeFactory: async () => qmd });
  t.after(() => manager.close());
  const topics = ["one", "two", "three"].map(word => ({ lex: word, vec: word }));
  for (const mode of ["soft", "hard", "healthy"] as const) {
    const hard = new AbortController(), soft = new AbortController();
    const timings: RetrievalTimings = {};
    const lanes: string[] = [];
    const discover = t.mock.method(qmd, "discoverCandidates", async ({ query, lane }: { query: string; lane: string }) => {
      lanes.push(query + ":" + lane);
      if (mode === "soft" && query === "one" && lane === "vec") soft.abort();
      if (mode === "hard" && query === "two" && lane === "vec") hard.abort();
      return [];
    });
    const pending = searchMemory(manager, topics, { ...judgeOptions, signal: hard.signal, judgmentSignal: soft.signal, timings });
    if (mode === "hard") await assert.rejects(pending, { name: "AbortError" });
    else await pending;
    assert.equal(timings.topicsPlanned, 3);
    assert.equal(timings.topicsCompleted, mode === "healthy" ? 3 : 1);
    assert.equal(timings.activeTopicIndex, mode === "hard" ? 1 : undefined);
    assert.equal(timings.activeLane, mode === "hard" ? "vec" : undefined);
    assert.deepEqual(lanes, topics.slice(0, mode === "hard" ? 2 : mode === "soft" ? 1 : 3)
      .flatMap(({ lex }) => [lex + ":lex", lex + ":vec"]));
    discover.mock.restore();
  }
});

test("searchMemory keeps single-query behavior identical for a pair or a one-element list", async t => {
  const pair = { lex: "Sarah invoice", vec: "Sarah's invoice status" };
  const hits = [topicHit("alpha", 0.3), topicHit("beta", 0.2)];
  const calls: unknown[] = [];
  const manager = { searchCandidates: async (queries: unknown) => { calls.push(queries); return hits; } };
  judgeAll(t);
  const single = await searchMemory(manager, pair, { ...judgeOptions, maxJudgeCandidates: 6 });
  const listed = await searchMemory(manager, [pair], { ...judgeOptions, maxJudgeCandidates: 6 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0], pair);
  assert.equal(calls[1], pair);
  const strip = (result: typeof single) => ({ ...result, retrievalMs: 0, judgeMs: 0, candidatePrepMs: 0, retrievalOtherMs: 0 });
  assert.deepEqual(strip(listed), strip(single));
  await assert.rejects(searchMemory(manager, [], judgeOptions), RangeError);
});

test("multi-topic search fans out in parallel, fuses by passage RRF, and reserves a judge slot per topic", async t => {
  const sarah = { lex: "Sarah's invoice", vec: "Sarah's invoice: check it" };
  const pearl = { lex: "Pearl's disk", vec: "Pearl's disk: check it" };
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const shared = "Shared ops note covering Sarah and Pearl";
  const results: Record<string, ReturnType<typeof topicHit>[]> = {
    [sarah.lex]: [topicHit(shared, 0.5), ...Array.from({ length: 6 }, (_, i) => topicHit(`Sarah invoice detail ${i}`, 0.9 - i / 100))],
    [pearl.lex]: [topicHit("Pearl disk at 97 percent", 0.05), topicHit(shared, 0.7), topicHit("Pearl disk cleanup plan", 0.04)],
  };
  const manager = { searchCandidates: async (queries: { lex: string }, options: { corpora?: readonly string[] }) => {
    started.push(queries.lex);
    assert.deepEqual(options.corpora, ["memory"]);
    await gate;
    return results[queries.lex]!;
  } };
  const judged = judgeAll(t);
  const pending = searchMemory(manager, [sarah, pearl], { ...judgeOptions, corpora: ["memory"], maxJudgeCandidates: 2, maxResults: 4 });
  await setImmediate();
  assert.deepEqual(started, [sarah.lex, pearl.lex], "both topic searches start before either resolves");
  release();
  const search = await pending;
  // Shared passage: 1/61 (Sarah rank 1) + 1/62 (Pearl rank 2) beats every single-topic hit.
  assert.equal(judged[0], shared);
  assert.equal(judged.length, 2);
  assert.ok(judged.includes("Pearl disk at 97 percent"), "Pearl's own top hit is reserved even though Sarah's hits fuse higher");
  assert.equal(search.candidates, 1 + 6 + 2, "candidates are deduplicated by passage identity");
  const sharedResult = search.results.find(hit => hit.snippet === shared)!;
  assert.equal(sharedResult.path, `qmd://memory/${shared}.md`);
});

test("multi-topic reservation still caps at maxJudgeCandidates and tolerates one failed topic", async t => {
  const topics = [{ lex: "a", vec: "a" }, { lex: "b", vec: "b" }, { lex: "c", vec: "c" }];
  const manager = { searchCandidates: async (queries: { lex: string }) => {
    if (queries.lex === "b") throw new Error("qmd lane failed");
    return Array.from({ length: 4 }, (_, i) => topicHit(`${queries.lex} hit ${i}`, 0.5));
  } };
  const judged = judgeAll(t);
  const search = await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 3 });
  assert.equal(judged.length, 3);
  assert.ok(judged.includes("a hit 0") && judged.includes("c hit 0"));
  assert.equal(search.eligible, 8);
  assert.equal(search.topicsFailed, 1, "a partial topic failure is reported, not hidden");
  const failing = { searchCandidates: async () => { throw new Error("all down"); } };
  await assert.rejects(searchMemory(failing, topics, judgeOptions), /all down/u);
});

test("minJudgePerCorpus reserves judge slots for every corpus before filling by fused score", async t => {
  // Session transcripts outscore the curated files, as they do in production recall.
  const sessions = Array.from({ length: 8 }, (_, i) => topicHit(`session chunk ${i}`, 0.9 - i / 100, "sessions"));
  const memory = [topicHit("client dossier", 0.2, "memory"), topicHit("daily note", 0.19, "memory")];
  const knowledge = [topicHit("brand profile", 0.1, "knowledge")];
  // Shuffled input: selection must depend on fused score and corpus, not discovery order.
  const manager = { searchCandidates: async () => [...knowledge, ...sessions.slice(4), ...memory, ...sessions.slice(0, 4)] };
  const judged = judgeAll(t);
  const names = (hits: { snippet: string }[]) => hits.map(hit => hit.snippet);
  const run = async (minJudgePerCorpus: number | undefined, maxJudgeCandidates = 6) => {
    judged.length = 0;
    const traces: RecallCandidateTrace[] = [];
    await searchMemory(manager, { lex: "k", vec: "v" }, { ...judgeOptions, maxJudgeCandidates, maxResults: 20,
      ...(minJudgePerCorpus === undefined ? {} : { minJudgePerCorpus }), onTrace: candidates => traces.push(...candidates) });
    return { judged: [...judged], unjudged: traces.filter(trace => trace.disposition === "unjudged_cap").map(trace => trace.hit.snippet) };
  };

  const off = await run(undefined);
  assert.deepEqual(off.judged, names(sessions.slice(0, 6)), "without the option the top fused candidates fill the cap");
  assert.deepEqual((await run(0)).judged, off.judged, "0 is off");
  assert.deepEqual((await run(Number.NaN)).judged, off.judged, "a non-finite value is ignored");

  const one = await run(1);
  assert.deepEqual(one.judged, names([...sessions.slice(0, 4), memory[0]!, knowledge[0]!]),
    "each corpus gets its best candidate, the rest fill by fused score, and the pool stays in fused order");
  assert.deepEqual(one.unjudged.toSorted(), names([...sessions.slice(4), memory[1]!]).toSorted(),
    "candidates left out keep the unjudged_cap disposition");

  assert.deepEqual((await run(2)).judged, names([...sessions.slice(0, 3), ...memory, knowledge[0]!]),
    "a corpus with fewer candidates than its share gives the spare slots back to the fill");
  assert.deepEqual((await run(1, 2)).judged, names([sessions[0]!, memory[0]!]),
    "a cap smaller than the number of corpora serves corpora in order of their best fused score");
  assert.deepEqual((await run(9)).judged, names([...sessions.slice(0, 3), ...memory, knowledge[0]!]),
    "shares are taken in rounds, so an oversized share cannot let the first corpus take the whole cap");
});

test("minJudgePerCorpus reserves after per-topic slots and never exceeds the cap", async t => {
  const topics = [{ lex: "a", vec: "a" }, { lex: "b", vec: "b" }];
  const results: Record<string, ReturnType<typeof topicHit>[]> = {
    a: [...Array.from({ length: 4 }, (_, i) => topicHit(`a session ${i}`, 0.9 - i / 100, "sessions")), topicHit("a dossier", 0.1, "memory")],
    b: Array.from({ length: 3 }, (_, i) => topicHit(`b session ${i}`, 0.8 - i / 100, "sessions")),
  };
  const manager = { searchCandidates: async (queries: { lex: string }) => results[queries.lex]! };
  const judged = judgeAll(t);
  await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 3 });
  assert.ok(!judged.includes("a dossier"), "without the option three session chunks take the cap");
  judged.length = 0;
  await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 3, minJudgePerCorpus: 1 });
  assert.deepEqual(judged.toSorted(), ["a dossier", "a session 0", "b session 0"],
    "both topics keep their best hit and the remaining slot goes to the unrepresented corpus");
  judged.length = 0;
  await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 2, minJudgePerCorpus: 1 });
  assert.deepEqual(judged.toSorted(), ["a session 0", "b session 0"], "topic reservations win when the cap leaves no room");
});

test("minJudgePerCorpus counts topic-selected candidates toward their corpus quota and bounds huge shares", async t => {
  const topics = [{ lex: "a", vec: "a" }, { lex: "b", vec: "b" }];
  const shared = topicHit("shared session", 0.5, "sessions");
  const results: Record<string, ReturnType<typeof topicHit>[]> = {
    a: [topicHit("session a", 0.9, "sessions"), shared, topicHit("client dossier", 0.1, "memory")],
    b: [topicHit("session b", 0.8, "sessions"), shared],
  };
  const manager = { searchCandidates: async (queries: { lex: string }) => results[queries.lex]! };
  const judged = judgeAll(t);
  // Shared session outscores both topic-picked sessions in fused ranking, yet sessions already has 2 topic slots.
  await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 3, minJudgePerCorpus: 1 });
  assert.deepEqual(judged.toSorted(), ["client dossier", "session a", "session b"],
    "topic-picked sessions satisfy sessions's share so the remaining slot goes to memory");

  // Huge valid minJudgePerCorpus must stay O(candidates) even when fewer candidates exist than maxJudgeCandidates.
  const emptyManager = { searchCandidates: async () => [] as ReturnType<typeof topicHit>[] };
  const singleManager = { searchCandidates: async () => [topicHit("only hit", 0.5, "memory")] };
  const t0 = performance.now();
  await searchMemory(emptyManager, { lex: "a", vec: "a" }, { ...judgeOptions, maxJudgeCandidates: 6, minJudgePerCorpus: Number.MAX_SAFE_INTEGER });
  judged.length = 0;
  await searchMemory(singleManager, { lex: "a", vec: "a" }, { ...judgeOptions, maxJudgeCandidates: 6, minJudgePerCorpus: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(judged, ["only hit"]);
  assert.ok(performance.now() - t0 < 500, "huge minJudgePerCorpus must not spin when candidates are exhausted");
});

function judgeBy(t: test.TestContext, score: (excerpt: string) => number, bodies: string[] = []) {
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) => {
    bodies.push(String(init?.body));
    const excerpt = JSON.parse(String(init?.body)).state[0].candidates[0].excerpt;
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul", noul: score(excerpt) } } });
  });
  return bodies;
}

test("outcome brightness reorders qualifying hits before truncation without changing usefulness or rescuing weak hits", async t => {
  const hurt = topicHit("stale advice", 0.3), helped = topicHit("verified advice", 0.2), irrelevant = topicHit("unrelated answer", 0.4);
  const manager = { searchCandidates: async () => [hurt, helped, irrelevant] };
  const queries = { lex: "advice", vec: "What should I do?" };
  const db = signalDatabase();
  t.after(() => db.close());
  const nowMs = Date.UTC(2026, 10, 27);
  memoryHit(db,"hurt",hurt.path,nowMs,false);
  grade(db,"hurt",nowMs);
  memoryHit(db,"helped",helped.path,nowMs,true);
  memoryHit(db,"irrelevant",irrelevant.path,nowMs,true);
  judgeBy(t, excerpt => excerpt === irrelevant.snippet ? 0.1 : 0.8);
  const options = { ...judgeOptions, maxResults: 1, minUsefulness: 0.7 };
  const batches: (readonly string[])[] = [];
  const brightness = { recipe: "outcome_v1" as const, weight: 8, maxBoost: 1, lookup(subjects: readonly string[]) {
    batches.push(subjects);
    return computeBrightnessMap(db, { agentId: "main", recipe: "outcome_v1", responseCohort: "current", subjects, nowMs });
  } };
  for (const inactive of [undefined, { ...brightness, recipe: "off" as const }, { ...brightness, weight: 0 }]) {
    const baseline = await searchMemory(manager, queries, { ...options, brightness: inactive });
    assert.deepEqual(baseline.results.map(hit => [hit.path, hit.score]), [[hurt.path, 0.8]]);
  }
  assert.equal(batches.length, 0);
  let traces: RecallCandidateTrace[] = [];
  const active = await searchMemory(manager, queries, { ...options, brightness, onTrace: value => { traces = value; } });
  assert.deepEqual(active.results.map(hit => [hit.path, hit.score]), [[helped.path, 0.8]]);
  assert.deepEqual(batches, [[hurt.path, helped.path]]);
  const asyncRanked = await searchMemory(manager, queries, { ...options,
    brightness: { ...brightness, lookup: async subjects => brightness.lookup(subjects) } });
  assert.deepEqual(asyncRanked.results, active.results);
  assert.deepEqual(traces.map(trace => [trace.hit.path, trace.usefulnessScore, trace.disposition, trace.preBrightnessRank,
    trace.finalRank, trace.brightnessScore, trace.brightnessBoost]), [
    [hurt.path, 0.8, "rank_limit", 1, undefined, Math.tanh(-1.35 / 3), -1],
    [helped.path, 0.8, "passed", 2, 1, Math.tanh(0.8 / 3), 1],
    [irrelevant.path, 0.1, "below_threshold", undefined, undefined, undefined, undefined],
  ]);
  const unavailable = await searchMemory(manager, queries, { ...options,
    brightness: { ...brightness, lookup() { throw new Error("ledger unavailable"); } } });
  assert.deepEqual(unavailable.results.map(hit => hit.path), [hurt.path]);
});

test("retrieval fallback honors the boost cap in both directions and keeps raw retrieval scores", async () => {
  const hurt = topicHit("stale", 0.53), neutral = topicHit("unseen", 0.51), helped = topicHit("verified", 0.46);
  const manager = { searchCandidates: async () => [hurt, neutral, helped] };
  let traces: RecallCandidateTrace[] = [];
  const result = await searchMemory(manager, { lex: "advice", vec: "What should I do?" }, {
    ...judgeOptions, apiKey: undefined, allowRetrievalFallback: true, maxResults: 2,
    onTrace: value => { traces = value; },
    brightness: { recipe: "emotion_v1", weight: 0.8, maxBoost: 0.03, lookup: () => new Map([
      [hurt.path, { normalized: -1, samples: 1, emotionSalience: 0.75, emotionBonus: -0.25 }],
      [helped.path, { normalized: 1, samples: 1, emotionSalience: 0.5, emotionBonus: 0.15 }],
    ]) },
  });
  assert.equal(result.rankingMode, "retrieval");
  assert.deepEqual(result.results, [neutral, hurt]);
  assert.deepEqual(traces.map(trace => [trace.preBrightnessRank, trace.finalRank, trace.brightnessScore,
    trace.brightnessBoost, trace.emotionSalience, trace.emotionBonus]), [
    [1, 2, -1, -0.03, 0.75, -0.25], [2, 1, undefined, 0, undefined, undefined], [3, undefined, 1, 0.03, 0.5, 0.15],
  ]);
});

test("async brightness cannot outlive cancellation or return a hit withdrawn during lookup", async t => {
  judgeAll(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const hit = topicHit("sensitive passage", 1);
  for (const action of ["soft", "hard", "withdraw"] as const) {
    let active = true;
    const manager: MemoryCandidateManager = { searchCandidates: async () => [hit],
      activeMemoryHits: hits => { now += 5; return active ? [...hits] : []; } };
    const hard = new AbortController(), soft = new AbortController();
    const pending = searchMemory(manager, { lex: "q", vec: "q" }, { ...judgeOptions,
      signal: hard.signal, judgmentSignal: soft.signal, brightness: { recipe: "outcome_v1",
        async lookup() {
          await setImmediate();
          now += 17;
          if (action === "withdraw") { active = false; return new Map(); }
          (action === "hard" ? hard : soft).abort();
          return new Promise<never>(() => {}); // A worker that hasn't settled yet cannot hold the turn.
        } } });
    if (action === "hard") {
      await assert.rejects(pending, { name: "AbortError" });
    } else {
      const search = await pending;
      assert.deepEqual(search.results.map(hit => hit.path), action === "soft" ? [hit.path] : []);
      assert.deepEqual([search.judgeMs, search.brightnessMs, search.activeCheckMs], [0, 17, 5]);
    }
  }
});

test("multi-topic finalists reserve each topic's best qualifying hit before filling by usefulness", async t => {
  const topics = [{ lex: "a", vec: "a" }, { lex: "b", vec: "b" }];
  const manager = { searchCandidates: async (queries: { lex: string }) => queries.lex === "a"
    ? Array.from({ length: 5 }, (_, i) => topicHit(`Topic A hit ${i}`, 0.9))
    : [topicHit("Topic B hit", 0.1)] };
  judgeBy(t, excerpt => excerpt.startsWith("Topic B") ? 0.75 : 0.95 - Number(excerpt.at(-1)) / 100);
  const search = await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 6, maxResults: 4, minUsefulness: 0.7 });
  assert.equal(search.results.length, 4);
  assert.ok(search.results.some(hit => hit.snippet === "Topic B hit"), "topic B's qualifying hit survives four stronger topic A hits");
  assert.deepEqual(search.results.map(hit => hit.score), [...search.results.map(hit => hit.score)].sort((a, b) => b - a),
    "finalists stay in usefulness order");
  // Reservation never admits a hit below the usefulness threshold.
  judgeBy(t, excerpt => excerpt.startsWith("Topic B") ? 0.5 : 0.95);
  const strict = await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 6, maxResults: 4, minUsefulness: 0.7 });
  assert.ok(!strict.results.some(hit => hit.snippet === "Topic B hit"));
  assert.equal(strict.results.length, 4);
});

test("usefulness judging sees an extracted observation's own date", async t => {
  const observedAt = "2025-03-14T09:30:00.000Z";
  const extracted = { ...topicHit("Bek lives in Brooklyn.", 0.9, "extracted"),
    extracted: { id: "x1", revision: 1, observedAt, sessionId: "s1", evidence: [] } };
  const bodies = judgeBy(t, () => 0.9);
  await searchMemory({ searchCandidates: async () => [extracted] as never }, { lex: "Bek", vec: "where does Bek live" },
    { ...judgeOptions, maxJudgeCandidates: 6 });
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0]!.includes(observedAt), "the observation date is passed as a candidate date");
});

test("usefulness judging forwards file-corpus modifiedAt while preserving session and extracted dates", async t => {
  const fileModifiedAt = "2026-11-20T18:30:00.000Z";
  const sessionModifiedAt = "2026-12-01T00:00:00.000Z";
  const extractedObservedAt = "2025-03-14T09:30:00.000Z";
  const extractedModifiedAt = "2026-12-02T00:00:00.000Z";
  const fileHit = { ...topicHit("Updated Q4 launch date is Dec 10.", 0.9, "memory"), modifiedAt: fileModifiedAt };
  const sessionHit = { ...topicHit("Session transcript snippet", 0.85, "sessions"), modifiedAt: sessionModifiedAt };
  const extractedHit = {
    ...topicHit("Observed preference.", 0.8, "extracted"),
    modifiedAt: extractedModifiedAt,
    extracted: { id: "x2", revision: 1, observedAt: extractedObservedAt, sessionId: "s2", evidence: [] },
  };
  const bodies = judgeBy(t, () => 0.9);
  await searchMemory({ searchCandidates: async () => [fileHit, sessionHit, extractedHit] as never },
    { lex: "launch", vec: "when is the launch" }, { ...judgeOptions, maxJudgeCandidates: 6 });
  assert.equal(bodies.length, 3);
  const fileBody = bodies.find(body => body.includes("Updated Q4 launch date"))!;
  const sessionBody = bodies.find(body => body.includes("Session transcript snippet"))!;
  const extractedBody = bodies.find(body => body.includes("Observed preference."))!;
  assert.ok(fileBody.includes(fileModifiedAt), "file-corpus hit forwards QMD modifiedAt to the judge");
  assert.ok(!sessionBody.includes(sessionModifiedAt), "session hit must not use QMD projection modifiedAt as event date");
  assert.ok(extractedBody.includes(extractedObservedAt), "extracted hit keeps observedAt");
  assert.ok(!extractedBody.includes(extractedModifiedAt), "extracted hit does not overwrite observedAt with file modifiedAt");
});

test("parallel topic searches record into separate timing buckets and merge without overwriting", async t => {
  const topics = [{ lex: "slow", vec: "slow" }, { lex: "fast", vec: "fast" }];
  const sinks: object[] = [];
  const manager = { searchCandidates: async (queries: { lex: string }, options: { timings?: Record<string, number> }) => {
    sinks.push(options.timings!);
    // Mimic startTiming: read the previous value, await, then write previous + elapsed.
    const previous = options.timings!.bm25Ms ?? 0;
    await new Promise(resolve => setTimeout(resolve, queries.lex === "slow" ? 30 : 1));
    options.timings!.bm25Ms = previous + (queries.lex === "slow" ? 30 : 1);
    options.timings!.vectorScanAttempts = (options.timings!.vectorScanAttempts ?? 0) + 1;
    return [topicHit(`${queries.lex} hit`, 0.5)];
  } };
  judgeAll(t);
  const timings: Record<string, number> = { bm25Ms: 5 };
  await searchMemory(manager, topics, { ...judgeOptions, timings, maxJudgeCandidates: 6 });
  assert.notEqual(sinks[0], sinks[1], "each topic gets its own sink");
  assert.notEqual(sinks[0], timings);
  assert.equal(timings.bm25Ms, 5 + 30, "overlapping durations add their maximum to the outer sink");
  assert.equal(timings.vectorScanAttempts, 2, "counters add up");
});

test("managers with searchCandidateTopics run every topic in one call", async t => {
  const calls: unknown[][] = [];
  const manager = {
    searchCandidates: async () => assert.fail("one-job managers must not be queued once per topic"),
    searchCandidateTopics: async (topics: readonly { lex: string }[]) => {
      calls.push([...topics]);
      return topics.map(topic => topic.lex === "b"
        ? { status: "rejected" as const, reason: new Error("lane failed") }
        : { status: "fulfilled" as const, value: [topicHit(`${topic.lex} hit`, 0.5)] });
    },
  };
  judgeAll(t);
  const topics = [{ lex: "a", vec: "a" }, { lex: "b", vec: "b" }, { lex: "c", vec: "c" }];
  const search = await searchMemory(manager, topics, { ...judgeOptions, maxJudgeCandidates: 6 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], topics);
  assert.equal(search.topicsFailed, 1);
  assert.deepEqual(search.results.map(hit => hit.snippet).sort(), ["a hit", "c hit"]);
});
