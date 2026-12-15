import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { PeopleStore, PeopleStores } from "../src/people-store.js";
import { resolveConfig } from "../src/config.js";
import { peoplePrimerSchema } from "../src/people-primer-config.js";
import { primePersonDossier } from "../src/people-primer.js";
import { registerPeoplePrimerTool } from "../src/people-primer-tool.js";
import { peopleCitationLimits } from "../src/people-dossier-review.js";
import type { QmdMemoryRuntime } from "../src/runtime.js";
import type { CorpusMemorySearchResult } from "../src/contracts.js";
import { DEFAULTS } from "../src/defaults.js";

const config = resolveConfig({ people: { enabled: true },
  peoplePrimer: Object.freeze({ enabled: true, corpora: Object.freeze(["memory"]) }) });
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "people-primer-"));
  const path = join(root, "people.sqlite");
  const store = new PeopleStore(path, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const person = store.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "U123", displayName: "Mira" }).person;
  return { root, path, store, personId: person.id, agentName: "Bill", config: config.peoplePrimer,
    apiKey: "fake-secret", signal: new AbortController().signal };
}
function hit(overrides: Partial<CorpusMemorySearchResult> = {}): CorpusMemorySearchResult {
  return { path: "qmd://memory/mira.md", startLine: 2, endLine: 4, snippet: "Mira leads support and asks for concise updates.",
    score: 0.7, source: "memory", corpus: "memory", ...overrides };
}
type PrimerRequest = {
  state: [{ excerpts: { excerpt: string; source: { corpus: string } }[] }];
  questions: Record<string, { instructions: { scope: string } }>;
};
function primerResponse(request: PrimerRequest, values: Record<string, number> = {}) {
  return Response.json({ answers: Object.fromEntries(Object.keys(request.questions).map(k =>
    [k, { type: "noul", noul: values[k] ?? values[k.replace(/_\d+$/, "")] ?? 0.95 }])) });
}
function mockJudge(t: test.TestContext, values: Record<string, number> = {}) {
  const requests: PrimerRequest[] = [];
  t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return primerResponse(body, values);
  });
  return requests;
}

test("primer defaults, strict config and manifest schema agree", async () => {
  assert.equal(resolveConfig({}).peoplePrimer.enabled, false);
  assert.equal(config.peoplePrimer.hitsPerQuestion, 30);
  for (const bad of [null, true, [], { unexpected: true }, { hitsPerQuestion: 0 }, { hitsPerQuestion: "30" },
    { minScore: NaN }, { minUsefulness: -0.1 }, { timeoutMs: 60001 }, { corpora: ["unknown"] }]) {
    assert.throws(() => resolveConfig({ peoplePrimer: bad }), /peoplePrimer/);
  }
  assert.throws(() => resolveConfig({ peoplePrimer: { enabled: true, corpora: ["memory"] } }), /people.enabled/);
  assert.throws(() => resolveConfig({ people: { enabled: true }, peoplePrimer: { enabled: true } }), /corpora/);
  const unlimited = resolveConfig({ peoplePrimer: { minUsefulness: 0, maxEvidencePerQuestion: 0, maxUncertainPerQuestion: 0 } }).peoplePrimer;
  assert.equal(unlimited.minUsefulness, 0);
  assert.equal(unlimited.maxEvidencePerQuestion, 0);
  assert.equal(unlimited.maxUncertainPerQuestion, 0);
  const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  const declared = manifest.configSchema.properties.peoplePrimer.properties;
  const resolved = JSON.parse(JSON.stringify(peoplePrimerSchema.properties));
  assert.deepEqual(resolved, declared);
  assert.ok(Value.Check(peoplePrimerSchema, config.peoplePrimer));
});

test("all eligible shortlist hits are graded, cross-question spans deduplicate, outputs stay bounded", async t => {
  const f = await fixture(t);
  const requests = mockJudge(t);
  let searches = 0;
  const result = await primePersonDossier({ ...f, search: async (_query, options) => {
    searches++; assert.equal(options.maxResults, 30); assert.deepEqual(options.corpora, ["memory"]);
    return Array.from({ length: 30 }, (_, i) => hit({ path: `qmd://memory/${i}.md`, snippet: `Mira leads team ${i}.` }));
  } });
  assert.equal(result.status, "ok");
  assert.equal(searches, 5);
  assert.equal(requests.length, 8, "all 30 uncached excerpts are graded in count-bounded packs");
  assert.deepEqual(requests.map(request => request.state[0].excerpts.length), [4, 4, 4, 4, 4, 4, 4, 2]);
  assert.equal(result.stats?.uniqueCandidates, 30);
  assert.equal(result.questions?.[0].qualifying, 30);
  assert.equal(result.questions?.[0].evidence.length, 3);
  assert.equal(result.questions?.[0].coverage, "evidence_found");
  assert.equal(result.evidence?.length, 3, "shared excerpts are not repeated across questions");
  assert.equal(result.questions?.[0].evidence[0].evidenceId, result.evidence?.[0].id);
  assert.equal(Object.keys(requests[0].questions).length, 36);
  assert.equal(JSON.stringify(requests[0]).includes("qmd://"), false);
  assert.equal(f.store.getDossier(f.personId), undefined);
});

test("primer splits by serialized bytes, retries failed packs and keeps evidence scoped per excerpt", async t => {
  const f = await fixture(t);
  const hits = Array.from({ length: 5 }, (_, i) => hit({ path: `qmd://memory/${i}.md`,
    snippet: `Candidate ${i}: ${"🚀".repeat(1800)}` }));
  const packs: string[][] = [];
  let fail = true;
  t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body: PrimerRequest = JSON.parse(String(init?.body));
    const [{ excerpts }] = body.state;
    packs.push(excerpts.map(item => item.excerpt));
    assert.ok(Buffer.byteLength(JSON.stringify(body.state)) <= DEFAULTS.people.primerBatchMaxStateBytes);
    for (const [key, question] of Object.entries(body.questions)) {
      const index = Number(key.split("_").at(-1));
      assert.ok(excerpts[index]);
      assert.equal(excerpts[index].source.corpus, "memory");
      assert.ok(question.instructions.scope.includes(`excerpts[${index}]`));
    }
    if (fail && excerpts[0].excerpt === hits[2].snippet) return new Response("unavailable", { status: 529 });
    return primerResponse(body, { aboutPerson_1: 0.05 });
  });
  const run = () => primePersonDossier({ ...f, search: async () => hits });
  const partial = await run();
  assert.equal(partial.status, "partial");
  assert.equal(partial.stats?.failed, 2);
  assert.equal(partial.stats?.requests, 3);
  assert.deepEqual(packs.map(pack => pack.length), [2, 2, 1]);
  assert.deepEqual(partial.evidence?.map(item => item.path), [hits[0].path, hits[4].path]);
  fail = false;
  const complete = await run();
  assert.equal(complete.status, "ok");
  assert.equal(complete.stats?.cached, 3);
  assert.equal(complete.stats?.requests, 1);
  assert.deepEqual(packs[3], hits.slice(2, 4).map(item => item.snippet));
  assert.deepEqual(complete.evidence?.map(item => item.path), [hits[0].path, hits[2].path, hits[4].path]);
});

test("cache follows evidence changes, never treats existing dossiers as evidence", async t => {
  const f = await fixture(t), requests = mockJudge(t);
  const run = (snippet = hit().snippet) => primePersonDossier({ ...f, search: async () => [hit({ snippet })] });
  await run();
  const cached = await run();
  assert.equal(cached.stats?.cached, 1);
  assert.equal(requests.length, 1);
  const reopened = new PeopleStore(f.path, { maxOpenTodos: 10, maxBlurbChars: 1200 });
  try {
    const result = await primePersonDossier({ ...f, store: reopened, search: async () => [hit()] });
    assert.equal(result.stats?.cached, 1);
  } finally { reopened.close(); }
  await run("Mira now leads product.");
  assert.equal(requests.length, 2);
  f.store.replaceDossier(f.personId, "New role", { schemaVersion: 1, blurb: "Mira leads product", sections: [] });
  await run();
  assert.equal(requests.length, 2);
  assert.equal(requests.some(r => Object.hasOwn(r.state[0], "currentDossier")), false);
});

test("each background gate independently rejects activity profiles; missing answers stay unknown", async t => {
  const f = await fixture(t);
  for (const gate of ["explicitBackground", "enduring", "recognition"]) {
    mockJudge(t, { [gate]: 0.05 });
    const result = await primePersonDossier({ ...f, search: async () => [hit({ snippet: `Mira requests ${gate} work.` })] });
    assert.ok(result.questions?.every(q => q.coverage === "unknown" && !q.evidence.length && !q.review.length));
    t.mock.restoreAll();
  }
  mockJudge(t);
  const empty = await primePersonDossier({ ...f, search: async () => [] });
  assert.ok(empty.questions?.every(q => q.coverage === "unknown"));
});

test("background evidence found by one search can answer all research questions", async t => {
  const f = await fixture(t);
  const requests = mockJudge(t);
  let searches = 0;
  const result = await primePersonDossier({ ...f, search: async () => ++searches === 2 ? [hit()] : [] });
  assert.equal(requests.length, 1);
  assert.ok(result.questions?.every(q => q.evidence.length === 1));
  assert.equal(result.questions?.[0].retrieved, 0, "retrieval count stays distinct from cross-question grading");
});

test("cache stores only numerical answers, not provider echoes", async t => {
  const f = await fixture(t);
  t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    return Response.json({ echo: "PRIVATE_PROVIDER_ECHO", answers: Object.fromEntries(Object.keys(body.questions).map(k =>
      [k, { type: "noul", noul: 0.9, explanation: "PRIVATE_PROVIDER_ECHO" }])) });
  });
  let stored: unknown;
  const cache = f.store.cachePrimerJudgment.bind(f.store);
  t.mock.method(f.store, "cachePrimerJudgment", (person: string, key: string, value: unknown) => {
    stored = value; cache(person, key, value);
  });
  await primePersonDossier({ ...f, search: async () => [hit()] });
  assert.ok(stored);
  assert.equal(JSON.stringify(stored).includes("PRIVATE_PROVIDER_ECHO"), false);
});

test("threshold, approval, oversized and duplicate hits are filtered before egress", async t => {
  const f = await fixture(t), requests = mockJudge(t);
  const result = await primePersonDossier({ ...f, search: async () => [hit(), hit(), hit({ score: 0.1 }),
    hit({ corpus: "private", snippet: "PRIVATE_NEVER_SEND" }), hit({ snippet: "x".repeat(6001) }),
    hit({ snippet: `OVERSIZED_WIRE_STATE${"\u0001".repeat(3000)}` })] });
  assert.equal(requests.length, 1);
  assert.equal(result.questions?.[0].eligible, 2);
  assert.equal(result.questions?.[0].oversized, 1);
  assert.equal(result.status, "partial");
  assert.equal(result.stats?.failed, 1);
  assert.equal(JSON.stringify(requests).includes("PRIVATE_NEVER_SEND"), false);
  assert.equal(JSON.stringify(requests).includes("OVERSIZED_WIRE_STATE"), false);
});

test("wrong-person evidence is excluded and uncertainty is visible", async t => {
  const f = await fixture(t);
  const requests = mockJudge(t, { aboutPerson: 0.6 });
  const result = await primePersonDossier({ ...f, search: async () => [hit()] });
  assert.equal(result.questions?.[0].evidence.length, 0);
  assert.equal(result.questions?.[0].review.length, 1);
  t.mock.restoreAll();
  mockJudge(t, { aboutPerson: 0.01 });
  const other = await primePersonDossier({ ...f, search: async () => [hit({ snippet: "Unrelated Mira" })] });
  assert.equal(other.questions?.[0].review.length, 0);
  assert.equal(requests.length, 1);
});

test("provider failures and malformed answers are explicit, sanitized and never cached", async t => {
  const f = await fixture(t);
  for (const response of [{ answers: {} }, { answers: { aboutPerson: { type: "noul", noul: 5 } } }]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(response));
    const result = await primePersonDossier({ ...f, search: async () => [hit()] });
    assert.equal(result.status, "partial"); assert.equal(result.stats?.failed, 1); assert.equal(result.stats?.cached, 0);
    assert.equal(result.questions?.[0].evidence.length, 0);
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, "fetch", async () => { throw new Error("fake-secret PRIVATE"); });
  const result = await primePersonDossier({ ...f, search: async () => [hit()] });
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
  assert.equal(f.store.getDossier(f.personId), undefined);
});

test("aborted retrieval cannot later send evidence; unknown and bot people do not search", async t => {
  const f = await fixture(t);
  t.mock.method(globalThis, "fetch", () => { assert.fail("no egress"); });
  const control = new AbortController();
  let resolve!: (value: CorpusMemorySearchResult[]) => void;
  const pending = new Promise<CorpusMemorySearchResult[]>(r => { resolve = r; });
  const run = primePersonDossier({ ...f, signal: control.signal, search: () => pending });
  control.abort();
  await assert.rejects(run);
  resolve([hit()]);
  await new Promise(r => setImmediate(r));
  assert.equal((await primePersonDossier({ ...f, personId: "unknown", search: async () => { assert.fail(); } })).status, "not_found");
  const bot = f.store.upsertIdentity({ provider: "slack", accountScope: "default", externalId: "BOT", isBot: true }).person;
  assert.equal((await primePersonDossier({ ...f, personId: bot.id, search: async () => { assert.fail(); } })).status, "unavailable");
});

test("tool gates disabled and missing credentials before accessing stores or retrieval", async () => {
  // The tool's catch turns thrown errors into `unavailable`, so a throwing mock alone cannot prove the gate:
  // count accesses outside the catch and pin the credential gate's own reason (distinct from the catch-all).
  let retrievalCalls = 0, storeCalls = 0;
  for (const enabled of [false, true]) {
    let tool: { execute(id: string, args: unknown): Promise<unknown> } | undefined;
    const cfg = resolveConfig({ people: { enabled: true }, peoplePrimer: { enabled, corpora: ["memory"] },
      decisionModel: { apiKeyFile: "/nonexistent/primer-key.env" } });
    registerPeoplePrimerTool({ registerTool(factory: (ctx: OpenClawPluginToolContext) => typeof tool) {
      tool = factory({ agentId: "bill", config: {} } as OpenClawPluginToolContext);
    } } as unknown as OpenClawPluginApi,
    { getMemorySearchManager() { retrievalCalls++; throw new Error("no retrieval"); } } as unknown as QmdMemoryRuntime,
    { get() { storeCalls++; throw new Error("no store"); } } as unknown as PeopleStores, cfg);
    const result = await tool!.execute("id", { personId: "p" }) as { content: { text: string }[] };
    assert.deepEqual(JSON.parse(result.content[0].text),
      enabled ? { status: "unavailable", reason: "Decision model API key not configured" } : { status: "disabled" });
    assert.equal(retrievalCalls, 0, `retrieval accessed with enabled=${enabled}`);
    assert.equal(storeCalls, 0, `store accessed with enabled=${enabled}`);
  }
});

test("draft mode reviews indexed evidence with primer approval, skips search and sanitizes failures", async t => {
  const f = await fixture(t);
  const cfg = resolveConfig({ people: { enabled: true, whisperer: { maxChars: 1600 } }, peoplePrimer: { enabled: true, corpora: ["memory"] },
    decisionModel: { apiKey: "fake-secret" } });
  let calls = 0, fail = false;
  let tool: { execute(id: string, args: unknown): Promise<{ content: { text: string }[] }> } | undefined;
  registerPeoplePrimerTool({ registerTool(factory: (ctx: OpenClawPluginToolContext) => typeof tool) {
    tool = factory({ agentId: "bill", config: {} } as OpenClawPluginToolContext);
  } } as unknown as OpenClawPluginApi,
  { async getMemorySearchManager() { return { manager: {
    search() { assert.fail("draft mode must not search"); },
    async reviewClaim(args: { corpora: string[]; personBackground: { name: string; agentName: string }; claim: string }) {
      calls++;
      assert.deepEqual(args.corpora, ["memory"]);
      assert.deepEqual(args.personBackground, { name: "Mira", agentName: "Bill" });
      if (fail) throw new Error("fake-secret PRIVATE");
      return { status: "ok", needsReview: false };
    },
  } }; } } as unknown as QmdMemoryRuntime,
  { get() { return f.store; } } as unknown as PeopleStores, cfg, { maxCitationLines: 4, maxCitations: 1 });
  const args = { personId: f.personId, agentName: "Bill", draft: { blurb: "Mira is CEO.", citations: [{ path: hit().path, from: 2, lines: 4 }] } };
  assert.equal(cfg.evidenceReview.enabled, false);
  assert.equal(JSON.parse((await tool!.execute("id", args)).content[0].text).status, "ok");
  await assert.rejects(tool!.execute("id", { ...args, draft: { ...args.draft, citations: [{ ...args.draft.citations[0]!, lines: 5 }] } }));
  await assert.rejects(tool!.execute("id", { ...args, draft: { ...args.draft, citations: [...args.draft.citations, ...args.draft.citations] } }));
  const longBlurb = "Mira " + "long-description-".repeat(85);
  assert.equal(JSON.parse((await tool!.execute("id", { ...args, draft: { ...args.draft, blurb: longBlurb } })).content[0].text).status, "ok");
  await assert.rejects(tool!.execute("id", { ...args, draft: { ...args.draft, blurb: longBlurb + "a".repeat(200) } }));
  const tooLong = await tool!.execute("id", { ...args, draft: { ...args.draft, blurb: "word ".repeat(71) } });
  assert.equal(JSON.parse(tooLong.content[0].text).status, "invalid");
  assert.equal(calls, 2);
  fail = true;
  const unavailable = JSON.parse((await tool!.execute("id", args)).content[0].text);
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.needsReview, true);
  assert.equal(JSON.stringify(unavailable).includes("PRIVATE"), false);
  assert.equal(f.store.getDossier(f.personId), undefined);
});

test("review.maxCitations 0 = unlimited reaches the primer tool schema and the shared citation limits", () => {
  assert.deepEqual(peopleCitationLimits(), { maxCitationLines: DEFAULTS.review.maxCitationLines, maxCitations: DEFAULTS.review.maxCitations });
  const cfg = resolveConfig({ people: { enabled: true }, peoplePrimer: { enabled: true, corpora: ["memory"] }, decisionModel: { apiKey: "fake" } });
  const schemaFor = (limits: Parameters<typeof peopleCitationLimits>[0]) => {
    let parameters: { properties: { draft: { properties: { citations: { maxItems?: number } } } } } | undefined;
    registerPeoplePrimerTool({ registerTool(factory: (ctx: OpenClawPluginToolContext) => { parameters: typeof parameters } | null) {
      parameters = factory({ agentId: "bill", config: {} } as OpenClawPluginToolContext)?.parameters;
    } } as unknown as OpenClawPluginApi, {} as QmdMemoryRuntime, {} as PeopleStores, cfg, limits);
    return parameters!.properties.draft.properties.citations;
  };
  assert.equal(schemaFor({ maxCitations: 2 }).maxItems, 2);
  assert.equal(schemaFor({ maxCitations: 0 }).maxItems, undefined, "0 drops the cap instead of rejecting every citation");
});

test("review.maxCitationPathChars zero permits a 2,121-character QMD path through the primer tool", async t => {
  const directory = await mkdtemp(join(tmpdir(), "people-primer-path-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const overrides = join(directory, "defaults.json");
  await writeFile(overrides, JSON.stringify({ review: { maxCitationPathChars: 0 } }));
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { resolveConfig } from "./src/config.ts";
    import { registerPeoplePrimerTool } from "./src/people-primer-tool.ts";
    let tool;
    registerPeoplePrimerTool({ registerTool(factory) { tool = factory({ agentId: "main", config: {} }); } }, {}, {}, resolveConfig({}));
    const path = "qmd://memory/" + "x".repeat(2105) + ".md";
    assert.equal(path.length, 2121);
    const result = await tool.execute("test", { personId: "p1", draft: { blurb: "Team lead.",
      citations: [{ path, from: 1, lines: 1 }] } });
    assert.equal(JSON.parse(result.content[0].text).status, "disabled");
  `], { env: { ...process.env, UNBLOCK_MEMORY_DEFAULTS_FILE: overrides }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});
