import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "../src/config.js";
import type { CorpusMemorySearchResult } from "../src/contracts.js";
import { WhispererDiagnostics } from "../src/diagnostics.js";
import { createSearchTool } from "../src/memory-tools.js";
import type { QmdMemoryRuntime } from "../src/runtime.js";

const hits: CorpusMemorySearchResult[] = Array.from({ length: 6 }, (_, i) => ({
  path: `qmd://memory/doc-${i}.md`, startLine: 1, endLine: 2, score: (10 - i) / 100, snippet: `passage ${i}`,
  source: "memory", corpus: "memory",
}));
const manager = { searchCandidates: async () => hits };
const context = { agentId: "main", config: {} } as OpenClawPluginToolContext;
const params = { bm25Query: "rollout", vectorQuery: "Who approved the rollout?", maxResults: hits.length };
type Tool = { execute(id: string, params: unknown, signal?: AbortSignal): Promise<{ details: Record<string, unknown> }> };

type FakeRuntime = { getMemorySearchManager: () => Promise<{ manager: typeof manager | null; error?: string }> };

function searchTool(runtime: FakeRuntime, credential: () => Promise<string | undefined>,
  retrieval = resolveConfig({}).retrieval) {
  return createSearchTool({ searchableCorpora: () => ["memory"], ...runtime } as unknown as QmdMemoryRuntime, context,
    resolveConfig({}).decisionModel, retrieval, new WhispererDiagnostics(), undefined, undefined, "openclaw", credential) as Tool;
}

test("memory_search resolves its credential and memory manager concurrently, with the same error and abort handling", async () => {
  const order: string[] = [];
  const credential = async () => { order.push("credential:start"); await setImmediate(); order.push("credential:done"); return undefined; };
  const getMemorySearchManager = async () => {
    order.push("manager:start"); await setImmediate(); order.push("manager:done"); return { manager };
  };
  const result = await searchTool({ getMemorySearchManager }, credential).execute("search", params);
  assert.deepEqual(order.slice(0, 2), ["credential:start", "manager:start"], "setup steps overlap");
  assert.equal(result.details.rankingMode, "retrieval", "no key: unjudged local evidence");

  // Credential errors stay hidden; manager errors and caller aborts still surface.
  const failingCredential = async () => { throw new Error("credential secret"); };
  const fallback = await searchTool({ getMemorySearchManager }, failingCredential).execute("search", params);
  assert.equal(fallback.details.fallbackReason, "key_unavailable");
  await assert.rejects(searchTool({ getMemorySearchManager: async () => { throw new Error("manager boom"); } }, credential)
    .execute("search", params), /manager boom/u);
  const controller = new AbortController();
  const aborting = async () => { controller.abort(); return "key"; };
  await assert.rejects(searchTool({ getMemorySearchManager: async () => { throw new Error("manager boom"); } }, aborting)
    .execute("search", params, controller.signal), { name: "AbortError" }, "an abort during setup wins over a setup error");
  const unavailable = await searchTool({ getMemorySearchManager: async () => ({ manager: null, error: "offline" }) }, credential)
    .execute("search", params);
  assert.deepEqual(unavailable.details, { results: [], error: "offline" });
});

test("memory_search forwards retrieval.maxConcurrentJudgments to the judge pool", async t => {
  let inFlight = 0, peak = 0;
  t.mock.method(globalThis, "fetch", async () => {
    peak = Math.max(peak, ++inFlight);
    await setImmediate();
    inFlight--;
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul", noul: 0.9 } } });
  });
  const defaults = resolveConfig({}).retrieval;
  for (const [limit, expected] of [[2, 2], [0, hits.length], [defaults.maxConcurrentJudgments, hits.length]] as const) {
    peak = 0;
    const result = await searchTool({ getMemorySearchManager: async () => ({ manager }) }, async () => "key",
      { ...defaults, maxConcurrentJudgments: limit }).execute("search", params);
    assert.equal(result.details.rankingMode, "decision");
    assert.equal((result.details.results as unknown[]).length, hits.length);
    assert.equal(peak, expected, `peak judgments in flight for maxConcurrentJudgments=${limit}`);
  }
});

test("memory_search omits internal modifiedAt from external tool results", async () => {
  const datedHits: CorpusMemorySearchResult[] = [{
    path: "qmd://memory/dated.md", startLine: 1, endLine: 2, score: 0.9, snippet: "dated passage",
    source: "memory", corpus: "memory", modifiedAt: "2026-11-20T18:30:00.000Z",
  }];
  const result = await searchTool({ getMemorySearchManager: async () => ({ manager: { searchCandidates: async () => datedHits } }) },
    async () => undefined).execute("search", params);
  const rows = result.details.results as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.equal("modifiedAt" in rows[0]!, false, "internal QMD modifiedAt stays out of the public tool contract");
});
