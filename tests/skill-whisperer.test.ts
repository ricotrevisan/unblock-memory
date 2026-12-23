import assert from "node:assert/strict";
import { mkdir, mkdtempDisposable, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "../src/config.js";
import { DEFAULTS } from "../src/defaults.js";
import { WhispererDiagnostics } from "../src/diagnostics.js";
import { summarizeOutcomeSignals } from "../src/outcome-signals.js";
import { QmdMemoryRuntime } from "../src/runtime.js";
import { openRecallLedger, RecallLedgerWriter } from "../src/recall-ledger.js";
import { openMemoryDatabase } from "../src/memory-database.js";
import { SkillSessionStore } from "../src/skill-session-store.js";
import { registerSkillWhisperer, skillRecipeHash } from "../src/skill-whisperer.js";
import { registerWhispererPrompt } from "../src/whisperer-prompt.js";
import { WorkStore } from "../src/work-store.js";
import { MAX_SKILL_QUERY_CHARS } from "../src/whisperer-context.js";

type Runtime = Parameters<typeof registerSkillWhisperer>[1];
type Context = { trigger: string; agentId: string; sessionId: string; sessionKey?: string; runId: string };
type Prompt = (event: { prompt: string; messages: unknown[] }, context: Context) => Promise<{ appendContext: string } | undefined>;
type Read = (event: { toolName: string; params: Record<string, unknown>; error?: string; result?: unknown },
  context: Omit<Context, "trigger"> & { trigger?: string }) => Promise<void>;
type End = (event: { sessionId: string; sessionKey?: string; reason?: string; nextSessionId?: string }, context: Context) => void;

const enabled = { enabled: true, historyMessages: 2, minScore: 0.6, cooldownTurns: 2 };
const active = resolveConfig({ decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 } }).decisionModel;
const local = resolveConfig({ decisionModel: { enabled: false } }).decisionModel;
const ctx = (runId: string, sessionId = "thread", agentId = "main"): Context =>
  ({ trigger: "user", agentId, sessionId, runId });
const prompt = (text = "Deploy this release") => ({ prompt: text, messages: [] as unknown[] });
const hit = (name: string, score = 0.9, description = `Use ${name} for its workflow.`) =>
  ({ name, description, path: `/skills/${name}/SKILL.md`, score });
const read = (path: string) => ({ toolName: "read", params: { file_path: path } });

function harness(runtime: Runtime, decision = active, cfg: OpenClawPluginApi["config"] = {}, config = enabled,
  triggers = resolveConfig({}).whispererTriggers, ledger?: Parameters<typeof registerSkillWhisperer>[5]) {
  const hooks = new Map<string, (...args: never[]) => unknown>();
  const warnings: string[] = [];
  const diagnostics = new WhispererDiagnostics();
  const api = {
    config: cfg,
    logger: { warn(message: string) { warnings.push(message); } },
    on(name: string, handler: (...args: never[]) => unknown) { hooks.set(name, handler); },
  } as unknown as OpenClawPluginApi;
  const skill = registerSkillWhisperer(api, runtime, config, decision, diagnostics, ledger);
  registerWhispererPrompt(api, { skill }, triggers);
  return { hooks, warnings, diagnostics, before: skill as Prompt,
    after: hooks.get("after_tool_call") as Read, end: hooks.get("session_end") as End,
    stop: hooks.get("gateway_stop") as () => void, prompt: hooks.get("before_prompt_build") as Prompt };
}

test("cron and heartbeat skills are run-local, while opted-in subagents persist skills", async t => {
  const { whispererTriggers } = resolveConfig({ whispererTriggers: { cron: ["skill"], heartbeat: ["skill"], subagent: ["skill"] } });
  const directory = await mkdtempDisposable(join(tmpdir(), "unblock-skill-triggers-"));
  const dbPath = join(directory.path, "unblock-memory.sqlite");
  const entries = [hit("deploy")];
  let matches = entries;
  const h = harness({ ...catalogRuntime(entries, async () => matches), memoryDatabasePath: () => dbPath },
    local, {}, enabled, whispererTriggers);
  const store = new SkillSessionStore(dbPath);
  t.after(async () => { h.stop(); store.close(); await directory.remove(); });

  for (const trigger of ["cron", "heartbeat"]) {
    matches = entries;
    const first = { ...ctx(`${trigger}-first`, trigger), trigger };
    const result = await h.prompt(prompt(), first);
    assert.match(result?.appendContext ?? "", /<skills>[\s\S]+<skill name="deploy"/);
    assert.deepEqual(await h.prompt(prompt("rebuild"), first), result);
    assert.deepEqual(store.list(trigger), []);
    // The tool hook can omit trigger metadata. It must not pin into the persistent session.
    await h.after(read(entries[0].path), { ...first, trigger: undefined });
    assert.deepEqual(store.list(trigger), []);
    matches = [];
    assert.equal(await h.prompt(prompt("unrelated"), { ...first, runId: `${trigger}-next` }), undefined);
    matches = entries;
    const last = { ...first, runId: `${trigger}-last` };
    assert.deepEqual(await h.prompt(prompt(), last), result);
    h.end({ sessionId: trigger, reason: "compaction", nextSessionId: `${trigger}-successor` }, last);
    assert.deepEqual(store.list(`${trigger}-successor`), []);
  }
  matches = entries;
  const child = { ...ctx("child", "child-session"), sessionKey: "agent:main:subagent:child" };
  assert.match((await h.prompt(prompt(), child))?.appendContext ?? "", /<skills>[\s\S]+<skill name="deploy"/);
  assert.deepEqual(store.list(child.sessionId).map(row => row.name), ["deploy"]);
});

function catalogRuntime(entries: ReturnType<typeof hit>[], searchSkills: Runtime["searchSkills"] = async () => {
  assert.fail("The direct catalog route must not search QMD");
}): Runtime {
  return { async listSkills() { return entries; }, searchSkills,
    resolveSkillPath(_params, path) { return entries.some(entry => entry.path === path) ? path : undefined; } };
}

type DecisionState = { currentRequest: string; history: { role: string; content: string }[];
  skills: { id: string; name: string; description: string }[] };
function decisionState(init?: RequestInit): DecisionState {
  return JSON.parse(String(init?.body)).state[0];
}
function scores(state: DecisionState, score: (name: string) => number = () => 0.9, usage?: { input_tokens: number; output_tokens: number }) {
  return Response.json({ usage, answers: Object.fromEntries(state.skills.map(({ id, name }) => [id, { type: "noul", noul: score(name) }])) });
}

test("direct routing sends bounded visible history and up to 79 skills once per run, then excludes pinned skills", async t => {
  const candidates = Array.from({ length: 79 }, (_, index) => hit(`skill-${index}`));
  const h = harness(catalogRuntime(candidates));
  const requests: DecisionState[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const state = decisionState(init);
    requests.push(state);
    assert.doesNotMatch(String(init?.body), /\/skills\/|private|discarded|"score"/);
    return scores(state, name => requests.length === 1 && ["skill-0", "skill-1"].includes(name) ? 0.9 : 0.1);
  });
  const event = { ...prompt(), messages: [
    { role: "user", get content(): string { return assert.fail("discarded history was accessed"); } },
    { role: "user", content: "previous request" },
    { role: "assistant", content: [{ type: "text", text: "previous answer" }, { type: "thinking", text: "private" }] },
    { role: "toolResult", content: "private" },
    { role: "system", content: "private" },
  ] };
  assert.equal(await h.before(event, { ...ctx("internal"), trigger: "cron" }), undefined);
  const first = h.before(event, ctx("one"));
  const rebuild = h.before(prompt("different assembled prompt"), ctx("one"));
  const result = await first;
  assert.equal(await rebuild, result);
  assert.match(result?.appendContext ?? "", /<skill name="skill-0"[^\n]+\n- <skill name="skill-1"/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(requests[0].skills.length, 79);
  assert.deepEqual(requests[0].history, [
    { role: "user", content: "previous request" }, { role: "assistant", content: "previous answer" },
  ]);
  assert.equal(requests[0].currentRequest, event.prompt);
  const next = await h.prompt({ ...event, prompt: "x".repeat(13_000) }, ctx("two"));
  assert.equal(next?.appendContext, `<unblock_memory>\n${result?.appendContext}\n</unblock_memory>`);
  assert.equal(requests[1].skills.length, 77);
  assert.ok(requests[1].skills.every(({ name }) => name !== "skill-0" && name !== "skill-1"));
  assert.equal(requests[1].currentRequest.length, 12_000);
  assert.deepEqual(requests[1].history, []);
  assert.deepEqual(h.diagnostics.snapshot("main").skill, { emitted: 1, rejected: 1, active_reused: 1 });
});

test("400 skills route directly in five parallel batches with a 3-second request timeout", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-ledger-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const writer = new RecallLedgerWriter();
  const candidates = Array.from({ length: 400 }, (_, index) => hit(`skill-${index}`));
  const search = t.mock.fn<Runtime["searchSkills"]>(async () => []);
  const h = harness(catalogRuntime(candidates, search), active, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath });
  const requests: DecisionState[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const timeout = t.mock.method(AbortSignal, "timeout");
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const state = decisionState(init);
    requests.push(state);
    await gate;
    return scores(state, name => name === "skill-399" ? 0.9 : 0.1,
      state.skills[0].name === "skill-0" ? undefined : { input_tokens: 13, output_tokens: 2 });
  });
  const result = h.prompt(prompt(), ctx("large-catalog"));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(search.mock.callCount(), 0, "the direct route must not search QMD");
    assert.deepEqual(requests.map(({ skills }) => skills.length), [80, 80, 80, 80, 80]);
    assert.deepEqual(requests.flatMap(({ skills }) => skills.map(({ name }) => name)).sort(),
      candidates.map(({ name }) => name).sort());
    // Each request gets the remaining run budget (just under 3 s by now).
    const sent = timeout.mock.calls.map(({ arguments: [ms] }) => ms);
    assert.equal(sent.length, 5);
    assert.ok(sent.every(ms => ms > 2_500 && ms <= 3000), String(sent));
  } finally {
    release();
    await result;
  }
  assert.match((await result)?.appendContext ?? "", /name="skill-399"/);
  await writer.close();
  const db = openRecallLedger(dbPath);
  try {
    const [route] = db.prepare("SELECT * FROM skill_routing_events").all();
    assert.equal(route.mode, "direct");
    assert.equal(route.recipe_hash, "default");
    assert.equal(route.surface, "user");
    assert.equal(route.outcome, "emitted");
    assert.ok(Number(route.elapsed_ms) >= 0);
    assert.match(String(route.catalog_revision), /^[0-9a-f]{16}$/);
    assert.equal(route.candidate_count, 400);
    assert.deepEqual(JSON.parse(String(route.scores_json)), candidates.map(({ path, name }, i) =>
      ({ path, name, score: i === 399 ? 0.9 : 0.1 })));
    assert.deepEqual(JSON.parse(String(route.emitted_json)), [candidates[399].path]);
    assert.deepEqual([route.input_tokens, route.output_tokens], [52, 8]);
  } finally { db.close(); h.stop(); }
});

test("cached catalog entries reuse their canonical path and revision instead of resolving every skill per turn", async t => {
  const candidates = Array.from({ length: 5 }, (_, index) => ({ ...hit(`skill-${index}`), catalogRevision: "cached-rev" }))
    .map(entry => ({ ...entry, canonicalPath: entry.path }));
  const runtime = catalogRuntime(candidates);
  let resolved = 0;
  const h = harness({ ...runtime, resolveSkillPath(params, path) { resolved++; return runtime.resolveSkillPath(params, path); } });
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) =>
    scores(decisionState(init), name => name === "skill-0" ? 0.9 : 0.1));
  const result = await h.before(prompt(), ctx("cached"));
  assert.match(result?.appendContext ?? "", /<skill name="skill-0"/);
  // Only the selected addition is re-verified on disk before pinning; the other catalog skills are never resolved.
  assert.equal(resolved, 1);
});

test("skill recipe hashes are stable across config key order and change with routing settings", () => {
  const { enabled: isEnabled, historyMessages, minScore, cooldownTurns } = enabled;
  const recipe = skillRecipeHash(enabled);
  assert.equal(skillRecipeHash({ minScore, historyMessages, enabled: isEnabled, cooldownTurns }), recipe);
  assert.notEqual(skillRecipeHash({ ...enabled, minScore: minScore + 0.1 }), recipe);
});

test("outcomes keep the recipe of each recall and skill exposure across experiment arms", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-recipes-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const writer = new RecallLedgerWriter();
  const skill = hit("deploy");
  const runtime = catalogRuntime([skill], async () => [skill]);
  const sourcePath = "qmd://memory/deploy.md";
  const createdAtMs = Date.now();
  t.mock.method(Date, "now", () => createdAtMs);
  try {
    for (const recipeHash of ["recipe-a", "recipe-b"]) {
      const context = ctx(recipeHash, recipeHash);
      const { agentId, sessionId, runId } = context;
      const ledger = { writer, dbPathForAgent: () => dbPath, recipeHash };
      const h = harness(runtime, local, {}, enabled, undefined, ledger);
      try {
        assert.match((await h.prompt(prompt(), context))?.appendContext ?? "", /name="deploy"/);
        writer.enqueue(dbPath, { kind: "query", record: {
          agentId, sessionId, runId, eventKey: recipeHash, createdAtMs, source: "whisperer", recipeHash,
          queryFallback: false, corpora: ["memory"], rankingMode: "retrieval", outcome: "emitted",
          hits: [{ rawLeafId: "leaf", passageId: "passage", corpus: "memory", sourcePath, startLine: 1, endLine: 1,
            observedAtBasis: "unknown", retrievalRank: 1, disposition: "emitted" }],
        } });
        if (recipeHash === "recipe-a") {
          await h.after(read(skill.path), context);
          writer.enqueue(dbPath, { kind: "read", record: {
            agentId, sessionId, runId, eventKey: "read-a", readAtMs: createdAtMs, sourcePath, status: "ok",
          } });
        }
      } finally { h.stop(); }
    }
  } finally { await writer.close(); }

  const workStore = new WorkStore(dbPath);
  try {
    const { byRecipe } = summarizeOutcomeSignals(workStore.db, { agentId: "main", nowMs: createdAtMs + 3_600_000 });
    assert.equal(workStore.db.prepare("SELECT count(*) n FROM skill_routing_events WHERE json_array_length(fresh_json)=1").get()?.n,2);
    assert.deepEqual(Object.keys(byRecipe).sort().map(recipe => {
      const { totalOutcomes, whisperUsedRate, skillOpenRate } = byRecipe[recipe];
      return [recipe, totalOutcomes, whisperUsedRate, skillOpenRate];
    }), [["recipe-a", 2, 1, 1], ["recipe-b", 2, 0, 0]]);
  } finally { workStore.close(); }
});

test("opening a legacy whispered skill preserves its provenance; an independent read is not attributed to routing", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-open-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const db = openMemoryDatabase(dbPath);
  const entries = [hit("routed"), hit("discovered")];
  const now = Date.now();
  try {
    db.exec(`CREATE TABLE skill_whisper_sessions (
      session_scope TEXT NOT NULL, canonical_path TEXT NOT NULL, skill_name TEXT NOT NULL, skill_description TEXT NOT NULL,
      source TEXT NOT NULL, score REAL, added_turn INTEGER NOT NULL, added_at_ms INTEGER NOT NULL,
      last_used_at_ms INTEGER NOT NULL, PRIMARY KEY(session_scope, canonical_path))`);
    db.prepare("INSERT INTO skill_whisper_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "thread", entries[0].path, "routed", "original", "whisperer", 0.9, 1, now, now);
    const writer = new RecallLedgerWriter();
    const runtime = { ...catalogRuntime(entries, async () => []), memoryDatabasePath: () => dbPath };
    const h = harness(runtime, local, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath, recipeHash: " \t " });
    try {
      const context = ctx("one");
      await h.prompt(prompt(), context);
      assert.equal(db.prepare("SELECT opened_at_ms FROM skill_whisper_sessions").get()?.opened_at_ms, null);
      await h.after({ toolName: "skills_read", params: { name: "routed" } }, context);
      await h.after(read(entries[1].path), context);
      await h.after(read(entries[1].path), context);
    } finally { h.stop(); await writer.close(); }
    const store = new SkillSessionStore(dbPath);
    try {
      const rows = store.list("thread");
      assert.deepEqual(rows.map(row => [row.name, row.source]), [["routed", "whisperer"], ["discovered", "read"]]);
      assert.ok(rows.every(row => row.openedAtMs !== undefined && row.openedAtMs >= now));
    } finally { store.close(); }
    const opens = db.prepare("SELECT skill_path, tool_name, was_whispered, was_pinned FROM skill_open_events ORDER BY id").all();
    assert.deepEqual(opens.map(row => [row.skill_path, row.tool_name, row.was_whispered, row.was_pinned]), [
      [entries[0].path, "skills_read", 1, 1], [entries[1].path, "read", 0, 0], [entries[1].path, "read", 0, 1],
    ]);
    const route = db.prepare("SELECT mode, input_tokens, output_tokens, recipe_hash FROM skill_routing_events").get();
    assert.deepEqual({ ...route }, { mode: "fallback", input_tokens: null, output_tokens: null, recipe_hash: "default" });
  } finally { db.close(); }
});

test("a routing deadline emits only skills from completed batches", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-deadline-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const writer = new RecallLedgerWriter();
  const entries = Array.from({ length: DEFAULTS.skillWhisperer.catalogBatchSize + 1 }, (_, i) => hit(String(i)));
  const h = harness(catalogRuntime(entries), active, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath });
  let release!: (response: Response) => void;
  const stalled = new Promise<Response>(resolve => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const state = decisionState(init);
    return state.skills.length === 1 ? stalled : scores(state, () => 0.8, { input_tokens: 120, output_tokens: 32 });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = h.prompt(prompt(), ctx("deadline"));
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(DEFAULTS.skillWhisperer.timeoutMs - 20);
    assert.match((await pending)?.appendContext ?? "", /name="0"/);
  } finally {
    release(new Response(null, { status: 503 }));
    t.mock.timers.reset();
    h.stop(); await writer.close();
  }
  const db = openRecallLedger(dbPath);
  try {
    const route = db.prepare("SELECT * FROM skill_routing_events").get()!;
    assert.equal(route.outcome, "partial");
    const emitted: string[] = JSON.parse(String(route.emitted_json));
    assert.ok(emitted.length && emitted.every(path => path !== entries.at(-1)!.path));
    assert.equal(JSON.parse(String(route.scores_json)).length, entries.length - 1);
    assert.deepEqual([route.input_tokens, route.output_tokens], [120, 32]);
    assert.equal(h.diagnostics.snapshot("main").skill.judge_candidate_failed, undefined);
    assert.ok(!h.warnings.some(message => message.includes("batch_failed")));
  } finally { db.close(); }
});

test("an empty live catalog never falls back to embedding search without credentials", async () => {
  const h = harness(catalogRuntime([]), local);
  try {
    assert.equal(await h.prompt(prompt(), ctx("empty-catalog")), undefined);
    assert.equal(h.diagnostics.snapshot("main").skill.failed, undefined);
  } finally { h.stop(); }
});

test("steady active skills refresh persisted retention at most hourly", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-retention-touch-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const entries = [hit("deploy")];
  const store = new SkillSessionStore(dbPath);
  const h = harness({ ...catalogRuntime(entries, async () => entries), memoryDatabasePath: () => dbPath }, local);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  try {
    assert.ok(await h.prompt(prompt(), ctx("added")));
    t.mock.timers.tick(59 * 60_000);
    assert.ok(await h.prompt(prompt(), ctx("steady")));
    assert.equal(store.list("thread")[0]!.lastUsedAtMs, start);
    t.mock.timers.tick(60_000);
    assert.ok(await h.prompt(prompt(), ctx("refresh")));
    assert.equal(store.list("thread")[0]!.lastUsedAtMs, start + 60 * 60_000);
  } finally { h.stop(); store.close(); }
});

test("reusing a skill saves changed metadata immediately and survives retention near a restart", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-retention-metadata-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const entries = [hit("deploy")];
  let matches = entries;
  const open = () => harness({ ...catalogRuntime(entries, async () => matches), memoryDatabasePath: () => dbPath }, local);
  const start = Date.now(), hour = 3_600_000, retention = DEFAULTS.skillWhisperer.sessionRetentionDays * 24 * hour;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const store = new SkillSessionStore(dbPath);
  let h = open();
  try {
    assert.ok(await h.prompt(prompt(), ctx("added")));
    t.mock.timers.tick(10 * 60_000);
    entries[0] = { ...entries[0]!, name: "deploy-safe", description: "Updated deployment instructions." };
    assert.match((await h.prompt(prompt(), ctx("changed")))?.appendContext ?? "", /Updated deployment instructions/);
    assert.deepEqual(store.list("thread").map(entry => [entry.name, entry.description, entry.lastUsedAtMs]),
      [["deploy-safe", "Updated deployment instructions.", Date.now()]]);
    t.mock.timers.tick(hour / 2);
    assert.ok(await h.prompt(prompt(), ctx("reused")));
    assert.equal(store.list("thread")[0]!.lastUsedAtMs, start + 10 * 60_000, "a pure touch can lag");
    h.stop();
    t.mock.timers.tick(retention - hour / 4);
    matches = [];
    h = open();
    assert.match((await h.prompt(prompt(), ctx("restart")))?.appendContext ?? "", /deploy-safe/,
      "a recently used skill does not expire solely because its last touch was throttled");
    t.mock.timers.tick(retention + hour + 1);
    assert.equal(await h.prompt(prompt(), ctx("expired")), undefined);
    assert.deepEqual(store.list("thread"), []);
  } finally { h.stop(); store.close(); }
});

test("oversized and no-key catalogs use the right QMD fallback and filter pinned, invalid and weak hits", async t => {
  const candidates = Array.from({ length: DEFAULTS.skillWhisperer.maxDirectCatalogSkills + 1 }, (_, index) => hit(`skill-${index}`));
  const searches: { query: string; minScore: number; names: string[] }[] = [];
  const runtime = catalogRuntime(candidates, async (_params, query, minScore) => {
    const matches = [hit("not-configured"), candidates[0], hit("skill-1", 0.2), candidates[2]];
    searches.push({ query, minScore, names: matches.map(({ name }) => name) });
    return matches;
  });
  const fetch = t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const state = decisionState(init);
    assert.deepEqual(state.skills.map(({ name }) => name), ["skill-0", "skill-1", "skill-2"]);
    return scores(state, name => name === "skill-1" ? 0.95 : 0.1);
  });
  const major = harness(runtime);
  assert.match((await major.before(prompt(), ctx("one")))?.appendContext ?? "", /name="skill-1"/);
  const noKey = harness(runtime, resolveConfig({
    decisionModel: { endpoint: "https://custom.example/v1/decisions" },
  }).decisionModel);
  const first = await noKey.before(prompt(), ctx("one"));
  assert.match(first?.appendContext ?? "", /name="skill-0".*\n- <skill name="skill-2"/);
  assert.doesNotMatch(first?.appendContext ?? "", /skill-1|not-configured/);
  assert.deepEqual(await noKey.before(prompt(), ctx("two")), first);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(searches.map(({ minScore }) => minScore), [-1, enabled.minScore, enabled.minScore]);
  assert.deepEqual(searches.map(({ query }) => query), Array(3).fill("user: Deploy this release"));
  assert.equal(noKey.diagnostics.snapshot("main").skill.missing_key, 2);
});

test("active skills survive provider errors/timeouts but never supersession or session teardown", async t => {
  const entries = [hit("pinned"), hit("new")];
  const h = harness(catalogRuntime(entries));
  const fetch = t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) =>
    scores(decisionState(init), name => name === "pinned" ? 0.9 : 0.1));
  const first = await h.before(prompt(), ctx("pin"));
  assert.match(first?.appendContext ?? "", /name="pinned"/);
  fetch.mock.mockImplementation(async () => new Response("private provider error", { status: 503 }));
  assert.deepEqual(await h.before(prompt(), ctx("fail")), first);
  assert.equal(await h.before(prompt(), ctx("fail-empty", "different-thread")), undefined);
  assert.ok(h.warnings.every(message => !message.includes("private provider error")));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let timeoutStarted!: (signal: AbortSignal | null | undefined) => void;
  const timeoutWaiting = new Promise<AbortSignal | null | undefined>(resolve => { timeoutStarted = resolve; });
  fetch.mock.mockImplementation(async (...[_url, init]: Parameters<typeof globalThis.fetch>) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    timeoutStarted(init?.signal);
  }));
  const timedOut = h.before(prompt(), ctx("timeout"));
  const timeoutSignal = await timeoutWaiting;
  t.mock.timers.tick(2900);
  assert.equal(timeoutSignal?.aborted, false);
  t.mock.timers.tick(90);
  assert.equal(timeoutSignal?.reason?.name, "TimeoutError");
  assert.deepEqual(await timedOut, first);
  t.mock.timers.reset();

  for (const cancellation of ["supersede", "end", "stop"] as const) {
    let release!: () => void;
    let started!: (signal: AbortSignal | null | undefined) => void;
    const waiting = new Promise<AbortSignal | null | undefined>(resolve => { started = resolve; });
    fetch.mock.mockImplementation(async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
      started(init?.signal);
      return new Promise<Response>(resolve => { release = () => resolve(scores(decisionState(init))); });
    });
    const run = ctx(cancellation);
    const pending = h.before(prompt(), run);
    const signal = await waiting;
    if (cancellation === "supersede") {
      fetch.mock.mockImplementation(async (...[_url, init]: Parameters<typeof globalThis.fetch>) => scores(decisionState(init), () => 0.1));
      assert.deepEqual(await h.before(prompt(), ctx("newer")), first);
      assert.equal(await h.before(prompt(), run), undefined);
    } else if (cancellation === "end") h.end({ sessionId: run.sessionId }, run);
    else h.stop();
    assert.equal(signal?.aborted, true);
    release();
    assert.equal(await pending, undefined);
  }
  const diagnostic = h.diagnostics.snapshot("main").skill;
  assert.equal(diagnostic.cancelled, 3);
  assert.equal(diagnostic.timed_out, 1);
  assert.equal(diagnostic.failed, 2);
  assert.equal(diagnostic.active_reused, 3);
});

test("skill teardown trusts the ended window, not the live successor in hook context", async t => {
  const candidates = [hit("deploy")];
  let running!: AbortSignal;
  let allow!: () => void;
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const release = new Promise<void>(resolve => { allow = resolve; });
  const h = harness(catalogRuntime(candidates, async (_params, _query, _score, _limit, signal) => {
    running = signal!;
    began();
    await release;
    return candidates;
  }), local);
  t.after(() => h.stop());
  const successor = { ...ctx("next", "new"), sessionKey: "agent:main:shared" };
  const contribution = h.before(prompt(), successor);
  await started;
  try {
    h.end({ sessionId: "old", sessionKey: successor.sessionKey, reason: "compaction" }, successor);
    assert.equal(running.aborted, false);
    h.end({ sessionId: "new", sessionKey: successor.sessionKey, reason: "reset" }, successor);
    assert.equal(running.aborted, true);
  } finally { allow(); }
  assert.equal(await contribution, undefined);
});

test("real runtime persists routed and directly read skills across compaction and restart, then prunes and deletes", async t => {
  const directory = await mkdtempDisposable(join(tmpdir(), "unblock-skill-sessions-"));
  const root = await realpath(directory.path);
  const target = join(root, "external", "alpha", "SKILL.md");
  const alias = join(root, "skills", "alpha", "SKILL.md");
  const beta = join(root, "skills", "beta", "SKILL.md");
  const shadow = join(root, "external", "shadow", "SKILL.md");
  const shadowAlias = join(root, "skills", "shadow", "SKILL.md");
  for (const file of [target, beta, shadow]) await mkdir(dirname(file), { recursive: true });
  await writeFile(target, "---\nname: alpha\ndescription: >-\n  First line\n  second line\n---\n");
  await writeFile(beta, "---\nname: beta\ndescription: original winner\n---\n");
  await writeFile(shadow, "---\nname: beta\ndescription: direct-read frontmatter\n---\n");
  await symlink(dirname(target), dirname(alias));
  await symlink(dirname(shadow), dirname(shadowAlias));

  const cfg = { agents: { defaults: { workspace: root } } };
  const stateRoot = join(root, "state");
  const registrations: { runtime: QmdMemoryRuntime; h: ReturnType<typeof harness> }[] = [];
  t.after(async () => {
    for (const { runtime, h } of registrations) { h.stop(); await runtime.close(); }
    await directory.remove();
  });
  const register = () => {
    const runtime = new QmdMemoryRuntime([
      { name: "skills", kind: "skills", paths: [join(root, "skills", "**", "SKILL.md")] },
      { name: "notes", kind: "files", paths: [join(root, "notes")] },
    ], { stateRoot });
    const h = harness(runtime, active, cfg);
    registrations.push({ runtime, h });
    return { runtime, h };
  };
  const { runtime, h } = register();
  const dbPath = runtime.memoryDatabasePath("main");
  const rows = (scope: string) => {
    const store = new SkillSessionStore(dbPath);
    try { return store.list(scope); }
    finally { store.close(); }
  };
  const expired = new SkillSessionStore(dbPath);
  try {
    expired.upsert("abandoned", [{ canonicalPath: target, name: "alpha", description: "old", source: "read",
      addedTurn: 0, addedAtMs: 1, lastUsedAtMs: 1 }]);
  } finally { expired.close(); }
  let shouldRoute = true;
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => scores(decisionState(init), name =>
    shouldRoute && name === "alpha" ? 0.9 : 0.1));
  const before = await h.before(prompt(), ctx("one"));
  assert.match(before?.appendContext ?? "", /First line second line/);
  assert.ok(before?.appendContext?.includes(target));
  assert.deepEqual(rows("abandoned"), []);
  assert.equal(existsSync(join(dirname(dbPath), "index.sqlite")), false);
  shouldRoute = false;
  await h.after({ ...read(beta), result: { isError: true } }, ctx("one"));
  await h.after(read(shadowAlias), ctx("one"));
  const withRead = await h.before(prompt(), ctx("two"));
  assert.ok(withRead?.appendContext.startsWith(before?.appendContext.replace("</skills>", "") ?? "missing"));
  assert.match(withRead?.appendContext ?? "", /direct-read frontmatter/);
  assert.deepEqual(rows("thread").map(({ canonicalPath, source, addedTurn }) => ({ canonicalPath, source, addedTurn })), [
    { canonicalPath: target, source: "whisperer", addedTurn: 1 },
    { canonicalPath: shadow, source: "read", addedTurn: 1 },
  ]);
  h.end({ sessionId: "thread", reason: "compaction" }, ctx("two"));
  assert.equal(await h.before(prompt(), ctx("two")), undefined);
  assert.deepEqual(await h.before(prompt(), ctx("same-id-compaction")), withRead);
  h.end({ sessionId: "thread", reason: "compaction", nextSessionId: "compacted" }, ctx("same-id-compaction"));
  assert.deepEqual(rows("thread"), []);
  assert.deepEqual(await h.before(prompt(), ctx("three", "compacted")), withRead);

  h.end({ sessionId: "compacted", reason: "restart" }, ctx("three", "compacted"));
  h.stop();
  await runtime.close();
  const restart = register();
  assert.deepEqual(await restart.h.before(prompt(), ctx("fresh", "compacted")), withRead);
  restart.h.stop();
  await restart.runtime.close();
  await unlink(target);
  await writeFile(shadow, "---\nname: beta-read\ndescription: refreshed metadata\n---\n");

  const final = register();
  const pruned = await final.h.before(prompt(), ctx("prune", "compacted"));
  assert.match(pruned?.appendContext ?? "", /name="beta-read"[^\n]+refreshed metadata/);
  assert.deepEqual(rows("compacted").map(({ canonicalPath }) => canonicalPath), [shadow]);
  final.h.end({ sessionId: "compacted", reason: "reset" }, ctx("prune", "compacted"));
  await final.h.after(read(shadowAlias), ctx("prune", "compacted"));
  assert.deepEqual(rows("compacted"), []);
  assert.equal(await final.h.before(prompt(), ctx("after-end", "compacted")), undefined);
});

test("XML escapes fields, truncates descriptions, and respects both per-turn and session caps without reordering", async t => {
  t.mock.method(Date, "now", () => 10_000_000);
  const entries = [hit('zz &"<>', 0.95, `A & B < C > D ${"word ".repeat(100)}`),
    ...Array.from({ length: 16 }, (_, i) => hit(`a${i.toString().padStart(2, "0")}`, 0.9, "&".repeat(300)))];
  const searches: number[] = [];
  const runtime = catalogRuntime(entries, async (_params, _query, minScore) => {
    searches.push(minScore);
    if (searches.length === 1) return entries.slice(0, 1);
    return entries.slice((searches.length - 2) * 5 + 1, (searches.length - 1) * 5 + 1);
  });
  const h = harness(runtime, local);
  const first = (await h.before(prompt(), ctx("1")))?.appendContext ?? "";
  assert.match(first, /name="zz &amp;&quot;&lt;&gt;" path="\/skills\/zz &amp;&quot;&lt;&gt;\/SKILL.md">A &amp; B &lt; C &gt; D .+…<\/skill>/);
  const description = />(A .+)…<\/skill>/.exec(first)?.[1] ?? "";
  assert.ok(description.replace(/&(?:amp|lt|gt);/g, "x").length < DEFAULTS.skillWhisperer.maxDescriptionChars);
  const second = (await h.before(prompt(), ctx("2")))?.appendContext ?? "";
  assert.ok(second.startsWith(first.replace("</skills>", "")));
  assert.ok(second.length <= DEFAULTS.skillWhisperer.maxInjectedChars);
  assert.ok(second.endsWith("</skill>\n</skills>"));
  await h.before(prompt(), ctx("3"));
  await h.before(prompt(), ctx("4"));
  assert.deepEqual(await h.before(prompt(), ctx("5")), { appendContext: second });
  assert.equal(searches.length, 4, "A full active list does not trigger discovery");
});

test("skills_read pins skills by exact name (case-insensitive) and ignores unknown or errored calls", async t => {
  const entries = [hit("fleet-ssh", 0.9, "SSH into fleet nodes."), hit("block-kit", 0.9, "Format Slack Block Kit.")];
  const h = harness(catalogRuntime(entries));
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) =>
    scores(decisionState(init), () => 0.1));
  await h.after({ toolName: "skills_read", params: { name: "FLEET-SSH" } }, ctx("one"));
  await h.after({ toolName: "skills_read", params: { name: "block-kit" }, result: { isError: true } }, ctx("one"));
  await h.after({ toolName: "skills_read", params: { name: "nonexistent" } }, ctx("one"));
  const result = await h.before(prompt(), ctx("two"));
  assert.match(result?.appendContext ?? "", /name="fleet-ssh" path="\/skills\/fleet-ssh\/SKILL\.md">SSH into fleet nodes\.<\/skill>/);
  assert.doesNotMatch(result?.appendContext ?? "", /block-kit|nonexistent/);
});

test("disabled Skill Whisperer registers no hooks", () => {
  assert.equal(harness(catalogRuntime([]), local, {}, { ...enabled, enabled: false }).hooks.size, 0);
});

test("opened_at_ms is monotonic: an earlier or missing open time never rewinds the recorded first-open watermark", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-opened-"));
  const store = new SkillSessionStore(join(directory.path, "memory.sqlite"));
  try {
    const entry = { canonicalPath: "/skills/a/SKILL.md", name: "a", description: "A", source: "read" as const,
      addedTurn: 1, addedAtMs: 100, lastUsedAtMs: 100 };
    store.upsert("s", [{ ...entry, openedAtMs: 500 }]);
    store.upsert("s", [{ ...entry, lastUsedAtMs: 600, openedAtMs: 300 }]);
    assert.equal(store.list("s")[0]?.openedAtMs, 500, "a late-arriving earlier open does not rewind");
    store.upsert("s", [{ ...entry, lastUsedAtMs: 700 }]);
    assert.equal(store.list("s")[0]?.openedAtMs, 500, "an upsert without an open keeps the existing value");
    store.upsert("s", [{ ...entry, lastUsedAtMs: 800, openedAtMs: 900 }]);
    assert.equal(store.list("s")[0]?.openedAtMs, 900);
  } finally { store.close(); }
});

test("wasWhispered is recorded only for whispered skills that were actually rendered, not overflow admissions", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-overflow-"));
  const dbPath = join(directory.path, "memory.sqlite");
  // Five admissions whose escaped descriptions (~1,200 chars each) cannot all fit maxInjectedChars.
  const entries = Array.from({ length: 5 }, (_, i) => hit(`s${i}`, 0.9, "&".repeat(300)));
  const writer = new RecallLedgerWriter();
  const runtime = { ...catalogRuntime(entries, async () => entries), memoryDatabasePath: () => dbPath };
  const h = harness(runtime, local, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath });
  let rendered: string[] = [];
  try {
    const context = ctx("one");
    const block = (await h.prompt(prompt(), context))?.appendContext ?? "";
    rendered = [...block.matchAll(/path="([^"]+)"/g)].map(match => match[1]!);
    assert.ok(rendered.length > 0 && rendered.length < entries.length, `some admissions overflow (${rendered.length} rendered)`);
    for (const entry of entries) await h.after(read(entry.path), context);
  } finally { h.stop(); await writer.close(); }
  const store = new SkillSessionStore(dbPath);
  try {
    assert.equal(store.list("thread").filter(row => row.source === "whisperer").length, entries.length, "all five were admitted");
  } finally { store.close(); }
  const db = openRecallLedger(dbPath);
  try {
    const opens = db.prepare("SELECT skill_path, was_whispered, was_pinned FROM skill_open_events ORDER BY id").all();
    assert.deepEqual(opens.map(row => [row.skill_path, row.was_whispered, row.was_pinned]),
      entries.map(entry => [entry.path, rendered.includes(entry.path) ? 1 : 0, 1]));
  } finally { db.close(); }
});

test("routing events record the redacted, bounded routed request and chat type for offline replay", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-request-text-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const writer = new RecallLedgerWriter();
  const entries = [hit("deploy")];
  const runtime = { ...catalogRuntime(entries, async () => []), memoryDatabasePath: () => dbPath };
  const h = harness(runtime, local, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath });
  const secret = "sk-live1234567890abcdef";
  const long = `${"x".repeat(MAX_SKILL_QUERY_CHARS)} deploy with api_key=${secret} now`;
  try {
    await h.prompt(prompt(long), { ...ctx("group-run"), chatType: "Group" } as Context);
    await h.prompt(prompt("   "), { ...ctx("blank-run"), sessionKey: "agent:main:slack:direct:u1" });
  } finally { h.stop(); await writer.close(); }
  const db = openRecallLedger(dbPath);
  try {
    const rows = db.prepare("SELECT run_id, request_text, chat_type FROM skill_routing_events ORDER BY run_id").all();
    const byRun = new Map(rows.map(row => [String(row.run_id), row]));
    const routed = String(byRun.get("group-run")?.request_text);
    assert.ok(routed.length <= MAX_SKILL_QUERY_CHARS, "bounded like the scorer's currentRequest");
    assert.match(routed, /deploy with api_key=\[redacted\] now$/u, "redacted before it is bounded");
    assert.doesNotMatch(routed, /sk-live/u);
    assert.equal(byRun.get("group-run")?.chat_type, "group");
    assert.equal(byRun.get("blank-run")?.request_text, null, "an empty request is not recorded");
    assert.equal(byRun.get("blank-run")?.chat_type, "direct", "inferred from the session key");
  } finally { db.close(); }
});

test("the live skill router only ever sees redacted, pre-bounded request and history text", async t => {
  const h = harness(catalogRuntime([hit("deploy")]));
  t.after(() => h.stop());
  const requests: DecisionState[] = [];
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const state = decisionState(init);
    requests.push(state);
    return scores(state, () => 0.1);
  });
  const secret = "sk-live1234567890abcdef";
  await h.before({ prompt: `${"a-".repeat(60_000)} deploy with api_key=${secret} and Bearer ghp_abcdef123456 now`, messages: [
    { role: "user", content: `earlier: password=${secret} please` },
    { role: "assistant", content: "Use the token: xoxb-1234-abcd for Slack." },
  ] }, ctx("redacted"));
  assert.equal(requests.length, 1);
  const body = JSON.stringify(requests[0]);
  assert.doesNotMatch(body, /sk-live|ghp_|xoxb-/u, "no secret reaches the live router");
  assert.match(requests[0]!.currentRequest, /deploy with api_key=\[redacted\] and \[redacted\] now$/u);
  assert.ok(requests[0]!.currentRequest.length <= MAX_SKILL_QUERY_CHARS);
  assert.deepEqual(requests[0]!.history.map(({ content }) => content), []);
  await h.before({ prompt: "Deploy", messages: [
    { role: "user", content: `earlier: password=${secret} please` },
    { role: "assistant", content: "Use the token: xoxb-1234-abcd for Slack." },
  ] }, ctx("history", "other-thread"));
  assert.deepEqual(requests[1]!.history.map(({ content }) => content),
    ["earlier: password=[redacted] please", "Use the token: [redacted] for Slack."]);
});

test("person erasure wipes a sender's routed request text with Skill Whisperer on and Memory Whisperer off", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-person-erasure-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const writer = new RecallLedgerWriter();
  const entries = [hit("deploy")];
  const runtime = { ...catalogRuntime(entries, async () => []), memoryDatabasePath: () => dbPath };
  const h = harness(runtime, local, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath });
  const sender = (senderId: string) => ({ messageProvider: "Slack", accountId: "Default", senderId });
  try {
    await h.prompt(prompt("Deploy the private release for me"),
      { ...ctx("person-run", "dm-thread"), sessionKey: "agent:main:slack:direct:u123", ...sender("U123") } as Context);
    await h.prompt(prompt("Deploy the other release"),
      { ...ctx("other-run", "dm-other"), sessionKey: "agent:main:slack:direct:u999", ...sender("U999") } as Context);
    await h.prompt(prompt("Deploy without a sender"), { ...ctx("anonymous-dm", "dm-anon"), sessionKey: "agent:main:slack:direct:u0" });
    await h.after(read(entries[0].path), ctx("person-run", "dm-thread"));
    await writer.flush();
  } finally { h.stop(); }
  const routed = () => {
    const db = openRecallLedger(dbPath);
    try {
      return new Map(db.prepare("SELECT run_id, request_text, provider, account_id, sender_id FROM skill_routing_events").all()
        .map(row => [String(row.run_id), row]));
    } finally { db.close(); }
  };
  const before = routed();
  assert.equal(before.get("person-run")?.request_text, "Deploy the private release for me");
  assert.deepEqual([before.get("person-run")?.provider, before.get("person-run")?.account_id, before.get("person-run")?.sender_id],
    ["slack", "default", "U123"], "the routed row carries the normalized sender identity");
  assert.equal(before.get("anonymous-dm")?.request_text, null, "a private turn without a sender records no request text");
  const db = openRecallLedger(dbPath);
  try { assert.equal(db.prepare("SELECT COUNT(*) n FROM recall_queries").get()?.n, 0, "Memory Whisperer recorded nothing"); }
  finally { db.close(); }

  assert.deepEqual(await writer.purgePerson(dbPath, { provider: "slack", accountId: "default", senderId: "U123" }),
    { queries: 0, skillEvents: 2, turns: 0, fallbackSearches: 0 }, "the routing row and the run's open event are erased");
  await writer.close();
  const after = routed();
  assert.equal(after.has("person-run"), false);
  assert.equal(after.get("other-run")?.request_text, "Deploy the other release", "other people keep their rows");
  const reopened = openRecallLedger(dbPath);
  try { assert.equal(reopened.prepare("SELECT COUNT(*) n FROM skill_open_events").get()?.n, 0); }
  finally { reopened.close(); }
});

test("a config paste's password never leaks past the redaction bound into currentRequest, history, or request_text", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-straddle-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const writer = new RecallLedgerWriter();
  const runtime = { ...catalogRuntime([hit("deploy")]), memoryDatabasePath: () => dbPath };
  const h = harness(runtime, active, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath });
  const requests: DecisionState[] = [];
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const state = decisionState(init);
    requests.push(state);
    return scores(state, () => 0.1);
  });
  const secret = "Sup3rS3cretPassw0rdValue";
  // A ~20K config paste: the password, then >8K of `token_N=<long value>` assignments that each shrink once redacted.
  // The text AFTER `password=` is exactly `bound + 8_192` characters, so a "redact a widened tail window, then slice"
  // strategy would start its window on the bare secret (cut from its key) and, after the token values shrink, keep it.
  const configPaste = (bound: number) => {
    const assignments = Array.from({ length: 80 }, (_, i) => `token_${i}=${"v".repeat(200)}`).join("\n");
    const afterKey = `${secret}\n${assignments}`;
    const padding = bound + 8_192 - afterKey.length - 1;
    assert.ok(padding > 0, "the fixture leaves room for the alignment padding");
    return `# deploy config\nhost=example.internal\npassword=${afterKey}\n${"#".repeat(padding)}`;
  };
  const paste = configPaste(MAX_SKILL_QUERY_CHARS);
  assert.ok(paste.length > 20_000);
  try {
    await h.prompt({ prompt: paste, messages: [] }, { ...ctx("paste-run", "paste"), chatType: "channel" } as Context);
    const reply = "Deploy";
    await h.prompt({ prompt: reply, messages: [{ role: "user", content: configPaste(MAX_SKILL_QUERY_CHARS - reply.length) }] },
      { ...ctx("history-run", "paste-history"), chatType: "channel" } as Context);
    await writer.flush();
  } finally { h.stop(); await writer.close(); }
  assert.equal(requests.length, 2);
  for (const request of requests) assert.doesNotMatch(JSON.stringify(request), new RegExp(secret, "u"), "the live router never sees it");
  assert.match(requests[0]!.currentRequest, /token_79=\[redacted\]/u);
  assert.ok(requests[1]!.history.length > 0, "the pasted history message is routed (redacted)");
  const db = openRecallLedger(dbPath);
  try {
    const rows = db.prepare("SELECT run_id, request_text FROM skill_routing_events").all();
    assert.equal(rows.length, 2);
    for (const row of rows) assert.doesNotMatch(String(row.request_text), new RegExp(secret, "u"), "request_text never stores it");
  } finally { db.close(); }
});

test("a senderless turn records request text only in a known shared (channel/group) scope", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "skill-senderless-scope-"));
  const dbPath = join(directory.path, "memory.sqlite");
  const writer = new RecallLedgerWriter();
  const runtime = { ...catalogRuntime([hit("deploy")], async () => []), memoryDatabasePath: () => dbPath };
  const h = harness(runtime, local, {}, enabled, undefined, { writer, dbPathForAgent: () => dbPath });
  try {
    // A custom `session.mainKey: "inbox"` main session: no typed segment, so its chat type is unknown.
    await h.prompt(prompt("Deploy from my inbox"), { ...ctx("inbox-run", "inbox"), sessionKey: "agent:main:inbox" });
    await h.prompt(prompt("Deploy privately"), { ...ctx("direct-run", "direct"), chatType: "direct" } as Context);
    await h.prompt(prompt("Deploy as agent group"), { ...ctx("agent-group-run", "ag"), sessionKey: "agent:group:main" });
    await h.prompt(prompt("Deploy as agent channel"), { ...ctx("agent-channel-run", "ac"), sessionKey: "agent:channel:slack:direct:u1" });
    await h.prompt(prompt("Deploy with sender but no provider"), { ...ctx("noprovider-run", "np"), senderId: "U1", chatType: "direct" } as Context);
    await h.prompt(prompt("Deploy for the channel"), { ...ctx("channel-run", "channel"), sessionKey: "agent:main:slack:channel:c1" });
    await h.prompt(prompt("Deploy for the group"), { ...ctx("group-run", "group"), chatType: "group" } as Context);
    // An oversized (>512K) prompt is redacted whole, then bounded: its tail is recorded, never its secret.
    const oversized = `${"x".repeat(512_001)}\nBearer OversizedSecretValue tail`;
    await h.prompt(prompt(oversized), { ...ctx("oversized-run", "ov"), sessionKey: "agent:main:slack:channel:c1" });
    await writer.flush();
  } finally { h.stop(); await writer.close(); }
  const db = openRecallLedger(dbPath);
  try {
    const byRun = new Map(db.prepare("SELECT run_id, request_text, chat_type FROM skill_routing_events").all()
      .map(row => [String(row.run_id), row]));
    assert.equal(byRun.size, 8, "every turn is still routed and recorded");
    assert.equal(byRun.get("inbox-run")?.request_text, null, "unknown scope without a sender: no request text");
    assert.equal(byRun.get("inbox-run")?.chat_type, null);
    assert.equal(byRun.get("direct-run")?.request_text, null);
    assert.equal(byRun.get("agent-group-run")?.request_text, null, "agent id 'group' is not a group chat");
    assert.equal(byRun.get("agent-group-run")?.chat_type, "direct");
    assert.equal(byRun.get("agent-channel-run")?.request_text, null, "agent id 'channel' is not a channel chat");
    assert.equal(byRun.get("agent-channel-run")?.chat_type, "direct");
    assert.equal(byRun.get("noprovider-run")?.request_text, null, "sender without provider cannot be erased directly");
    assert.equal(byRun.get("channel-run")?.request_text, "Deploy for the channel");
    assert.equal(byRun.get("group-run")?.request_text, "Deploy for the group");
    const oversizedText = String(byRun.get("oversized-run")?.request_text ?? "");
    assert.match(oversizedText, /\[redacted\] tail$/u, "oversized >512K prompt keeps its redacted tail");
    assert.doesNotMatch(oversizedText, /OversizedSecretValue/u);
  } finally { db.close(); }
});

test("per-request Decisions timeouts never exceed the SDK's 60 s ceiling, even under a longer run budget", async t => {
  const h = harness(catalogRuntime([hit("deploy")]), active, {}, { ...enabled, timeoutMs: 120_000 } as typeof enabled);
  const timeout = t.mock.method(AbortSignal, "timeout");
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => scores(decisionState(init)));
  try {
    assert.match((await h.prompt(prompt(), ctx("long-budget")))?.appendContext ?? "", /name="deploy"/);
    const sent = timeout.mock.calls.map(({ arguments: [ms] }) => ms);
    assert.ok(sent.length > 0 && sent.every(ms => ms > 0 && ms <= DEFAULTS.decisionModel.unboundedTimeoutMs), String(sent));
  } finally { h.stop(); }
});

test("timeoutMs 0 is bounded by the host abort signal, else by the host's prompt-hook timeout; a stalled catalog never hangs", async () => {
  const stalled: Runtime = { listSkills: () => new Promise(() => {}), searchSkills: async () => [], resolveSkillPath: () => undefined };
  const unbounded = { ...enabled, timeoutMs: 0 } as typeof enabled;
  const hostTimed = harness(stalled, active, { plugins: { entries: { "unblock-memory": { hooks: { timeouts: { before_prompt_build: 30 } } } } } } as
    OpenClawPluginApi["config"], unbounded);
  try {
    const started = performance.now();
    assert.equal(await hostTimed.prompt(prompt(), ctx("host-timeout")), undefined);
    assert.ok(performance.now() - started < 5_000, "the configured host hook timeout bounds the run");
  } finally { hostTimed.stop(); }

  const signalled = harness(stalled, active, {}, unbounded);
  const controller = new AbortController();
  try {
    const pending = signalled.prompt(prompt(), { ...ctx("host-abort"), abortSignal: controller.signal } as Context);
    setTimeout(() => controller.abort(), 20);
    assert.equal(await pending, undefined, "the host abort signal ends the run");
  } finally { signalled.stop(); }
});

test("skips pure synthetic control prompts and deduplicates the trailing current user request in history", async t => {
  const seenStates: Array<{ currentRequest: string; history: Array<{ role: string; content: string }> }> = [];
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
    const state = decisionState(init) as { currentRequest: string; history: Array<{ role: string; content: string }> };
    seenStates.push(state);
    return scores(decisionState(init));
  });
  const h = harness(catalogRuntime([hit("deploy")]), active, {}, enabled, { cron: [], subagent: ["skill"], heartbeat: [] });
  try {
    assert.equal(await h.prompt(prompt("HEARTBEAT_OK"), ctx("hb-1")), undefined);
    assert.equal(await h.prompt(prompt("NO_REPLY"), ctx("nr-1")), undefined);
    assert.equal(seenStates.length, 0, "synthetic control turns do not call /v1/decisions");

    await h.prompt({
      prompt: "Deploy the service",
      messages: [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier reply" },
        { role: "user", content: "Deploy the service" },
      ],
    }, ctx("dedup-1"));
    assert.equal(seenStates.length, 1);
    assert.equal(seenStates[0]!.currentRequest, "Deploy the service");
    assert.deepEqual(seenStates[0]!.history.map(m => m.content), ["Earlier reply"],
      "duplicate trailing user prompt from host messages is not sent twice");

    // Opted-in subagent runtime envelopes must NOT be silently dropped by the synthetic filter.
    await h.prompt(
      prompt("[Subagent Context] You are running as a subagent (depth 1/2).\nDeploy the service"),
      { ...ctx("sub-1", "sub-session"), sessionKey: "agent:main:subagent:sub-1" },
    );
    assert.equal(seenStates.length, 2, "opted-in subagent envelope still routes skills");
  } finally { h.stop(); }
});

test("real registerSkillWhisperer dropped by aggregate whispererMaxInjectedChars persists zero pins and delivers when unrestricted", async t => {
  const directory = await mkdtempDisposable(join(tmpdir(), "unblock-skill-cap-drop-"));
  const dbPath = join(directory.path, "unblock-memory.sqlite");
  const entries = [hit("deploy")];
  const makePrompt = (maxInjectedChars: number) => {
    const hooks = new Map<string, (...args: never[]) => unknown>();
    const api = {
      config: {},
      logger: { warn() {} },
      on(name: string, handler: (...args: never[]) => unknown) { hooks.set(name, handler); },
    } as unknown as OpenClawPluginApi;
    const skill = registerSkillWhisperer(api, { ...catalogRuntime(entries, async () => entries), memoryDatabasePath: () => dbPath },
      enabled, local, new WhispererDiagnostics(), { writer: ledger, dbPathForAgent: () => dbPath });
    registerWhispererPrompt(
      api,
      { safety: () => ({ appendContext: "<safety>Always verify deploys</safety>" }), skill },
      resolveConfig({}).whispererTriggers,
      undefined,
      undefined,
      undefined,
      maxInjectedChars,
    );
    return {
      runPrompt: hooks.get("before_prompt_build") as Prompt,
      stop: hooks.get("gateway_stop") as () => void,
    };
  };
  const ledger = new RecallLedgerWriter();
  const store = new SkillSessionStore(dbPath);
  const cappedHarness = makePrompt(80);
  const openHarness = makePrompt(0);
  t.after(async () => { cappedHarness.stop(); openHarness.stop(); await ledger.close(); store.close(); await directory.remove(); });

  // Positive control: aggregate cap drops the real skill section while keeping safety.
  const capped = await cappedHarness.runPrompt(prompt("Deploy this release"), ctx("cap-1", "cap-session"));
  assert.match(capped?.appendContext ?? "", /<safety>/u);
  assert.doesNotMatch(capped?.appendContext ?? "", /<skills>/u);
  assert.deepEqual(store.list("cap-session"), [], "dropped real skill contribution must not persist session pins");

  // Once budget permits, the same skill delivers and persists cleanly on the next turn.
  const admitted = await openHarness.runPrompt(prompt("Deploy this release"), ctx("cap-2", "cap-session"));
  assert.match(admitted?.appendContext ?? "", /<skills>[\s\S]+<skill name="deploy"/u);
  assert.deepEqual(store.list("cap-session").map(row => row.name), ["deploy"]);
  await openHarness.runPrompt(prompt("Deploy again"), ctx("cap-3", "cap-session"));
  await ledger.flush();
  using db = openMemoryDatabase(dbPath);
  const rows = db.prepare("SELECT emitted_json,fresh_json FROM skill_routing_events ORDER BY id").all();
  assert.deepEqual(rows.map(r => [JSON.parse(String(r.emitted_json)),JSON.parse(String(r.fresh_json))]),
    [[[],[]],[[entries[0]!.path],[entries[0]!.path]],[[entries[0]!.path],[]]]);

});
