import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createStore } from "@unblocklabs/qmd";
import type {
  OpenClawConfig,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { deepThoughtAudienceKey, DeepThoughtStore } from "../src/deep-thought-store.js";
import { DEFAULTS } from "../src/defaults.js";
import { EXTRACTED_COLLECTION, extractedPath } from "../src/extraction-index.js";
import { ExtractionStore } from "../src/extraction-store.js";
import { MemoryCrystalsStore } from "../src/memory-crystals.js";
import { OutcomeLedgerStore, runOutcomeLedgerPass } from "../src/outcome-ledger.js";
import { purgeRecallPerson } from "../src/recall-ledger.js";
import { registerUnblockMemory, resolveFlushPlan } from "../src/plugin.js";
import { QmdMemoryManager } from "../src/manager.js";
import type { QmdMemoryRuntime } from "../src/runtime.js";
import { resolveSource } from "../src/sources.js";
import { runExpectationsPass } from "../src/steward-expectations.js";
import { WorkStore } from "../src/work-store.js";
import { createEventsDatabase, insertEventSession } from "./helpers/session-database.js";
import { tempDir } from "./helpers/temp-dir.js";

test("plugin registration defers tokenizer construction and failed warmup never starts QMD or crashes the gateway", async t => {
  const state = await tempDir(t, "unblock-memory-cold-plugin-");
  const entry = new URL("../index.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    globalThis.tokenizersBuilt = 0;
    const tokenizer = "data:text/javascript," + encodeURIComponent(
      "export class Tiktoken { constructor() { globalThis.tokenizersBuilt++; throw new Error('warmup failed'); } }");
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "@unblocklabs/qmd") throw new Error("QMD loaded before a memory operation");
      if (specifier === "js-tiktoken/lite") return { url: tokenizer, shortCircuit: true };
      return next(specifier, context);
    }});
    const entry = await import(${JSON.stringify(entry)});
    if (!entry.default) throw new Error("Plugin entry did not load");
    const hooks = new Map();
    const noop = () => {};
    entry.default.register({
      config: {}, registrationMode: "full",
      pluginConfig: { corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }], steward: { enabled: false } },
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
      registerCli: noop, registerService: noop, registerGatewayMethod: noop, registerMemoryCapability: noop, registerTool: noop,
    });
    if (globalThis.tokenizersBuilt !== 0) throw new Error("Tokenizer constructed during registration");
    for (const hook of hooks.get("gateway_start") ?? []) await hook({}, {});
    await new Promise(resolve => setImmediate(resolve));
    if (globalThis.tokenizersBuilt !== 1) throw new Error("Deferred tokenizer warmup did not run");
    for (const hook of hooks.get("gateway_stop") ?? []) await hook({}, {});
  `], { env: { ...process.env, OPENCLAW_STATE_DIR: state }, encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});

type Tool = {
  name: string;
  parameters: { properties?: Record<string, unknown> };
  execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
};

function parseJsonResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return JSON.parse(content?.[0]?.text ?? "") as Record<string, unknown>;
}

test("quality audit is inert when disabled or an explicit key file is absent", async t => {
  const root = await tempDir(t, "quality-key-gate-");
  for (const enabled of [false, true]) {
    let auditFactory: ((ctx: OpenClawPluginToolContext) => Tool | null) | undefined;
    const api = {
      pluginConfig: {
        qualityAudit: { enabled, corpora: ["memory"] },
        decisionModel: { apiKeyFile: join(root, "missing.env") },
      },
      registerCli() {},
      registerService() {},
      on() {},
      registerGatewayMethod() {},
      registerMemoryCapability(capability: { runtime: QmdMemoryRuntime }) {
        Object.defineProperty(capability.runtime, "getMemorySearchManager", {
          value: () => { assert.fail("credential gate must precede manager access"); },
        });
      },
      registerTool(factory: (ctx: OpenClawPluginToolContext) => Tool | null, options: { names: string[] }) {
        if (options.names.includes("memory_audit_quality")) auditFactory = factory;
      },
    } as unknown as OpenClawPluginApi;
    registerUnblockMemory(api);
    const tool = auditFactory!({ agentId: "bill", config: {} } as OpenClawPluginToolContext)!;
    const result = parseJsonResult(await tool.execute("gate", {}));
    assert.equal(result.status, enabled ? "unavailable" : "disabled");
    if (enabled) assert.equal(result.reason, "Decision model API key not configured");
  }
});

test("flush plan honors disable, thresholds, model, and agent timezone", () => {
  const disabled = {
    agents: { defaults: { compaction: { memoryFlush: { enabled: false } } } },
  } satisfies OpenClawConfig;
  assert.equal(resolveFlushPlan({ cfg: disabled }), null);

  const configured = {
    agents: {
      defaults: {
        userTimezone: " America/Los_Angeles ",
        compaction: {
          memoryFlush: {
            softThresholdTokens: 1234,
            forceFlushTranscriptBytes: "3mb",
          },
        },
      },
    },
  } satisfies OpenClawConfig;
  const plan = resolveFlushPlan({
    cfg: configured,
    nowMs: Date.parse("2026-08-24T02:00:00Z"),
  });
  assert.equal(plan?.relativePath, "memory/2026-08-23.md");
  assert.equal(plan?.softThresholdTokens, 1234);
  assert.equal(plan?.forceFlushTranscriptBytes, 3 * 1024 * 1024);
  assert.equal(plan?.model, undefined);

  // Older hosts still pass this field. Updating only the plugin must not reroute flushes.
  const legacyFlush = { ...configured.agents.defaults.compaction.memoryFlush, model: " local/fast " };
  assert.equal(resolveFlushPlan({ cfg: {
    agents: { defaults: { compaction: { memoryFlush: legacyFlush } } },
  } })?.model, "local/fast");
});

test("registers exactly the clean memory tool contract and validates every tool at execution", async () => {
  const registrations: Array<{
    names: string[];
    factory: (ctx: OpenClawPluginToolContext) => Tool | null;
  }> = [];
  const hooks: string[] = [];
  const api = {
    pluginConfig: {},
    on(name: string) { hooks.push(name); },
    registerCli() {},
    registerService() {},
    registerGatewayMethod() {},
    registerMemoryCapability() {},
    registerTool(
      factory: (ctx: OpenClawPluginToolContext) => Tool | null,
      options: { names: string[] },
    ) {
      registrations.push({ factory, names: options.names });
    },
  } as unknown as OpenClawPluginApi;

  registerUnblockMemory(api);
  assert.deepEqual(
    registrations.flatMap((registration) => registration.names),
    [
      "memory_people_learning",
      "memory_search",
      "memory_get",
      "memory_events_sessions",
      "memory_events_search",
      "memory_events_read",
      "memory_sync_sessions",
      "memory_sync_status",
      "memory_recluster",
      "memory_list_clusters",
      "memory_fetch_cluster",
      "memory_audit_quality",
      "memory_list_maintenance_tasks",
      "memory_update_maintenance_task",
      "memory_diagnostics",
      "memory_review_claim",
      "memory_review_cluster",
      "deep_thought",
    ],
  );
  // A default install has no skills corpus and Memory Whisperer is opt-in; the only conversation-access hook is the
  // default-on, read-only Expectations Whisperer (non-bundled plugins need hooks.allowConversationAccess=true for it).
  assert.equal(hooks.filter(name => name === "before_prompt_build").length, 1);
  const quiet: string[] = [];
  registerUnblockMemory({ ...api, pluginConfig: { expectationsWhisperer: { enabled: false } }, registerTool() {},
    on(name: string) { quiet.push(name); } } as unknown as OpenClawPluginApi);
  assert.equal(quiet.includes("before_prompt_build"), false, "disabling Expectations leaves no conversation-access hook");

  const context = {
    agentId: "bill",
    config: {},
  } as OpenClawPluginToolContext;
  const tool = (name: string) =>
    registrations.find((registration) => registration.names.includes(name))!.factory(context)!;
  assert.ok(tool("memory_search").parameters.properties?.corpora);
  assert.ok(tool("memory_search").parameters.properties?.sessionFilter);
  assert.ok(tool("memory_fetch_cluster").parameters.properties?.offset);
  assert.ok(tool("memory_list_clusters").parameters.properties?.offset);
  assert.ok(tool("memory_list_maintenance_tasks").parameters.properties?.offset);
  assert.ok(tool("memory_fetch_cluster").parameters.properties?.sort);
  assert.ok(tool("memory_list_maintenance_tasks").parameters.properties?.limit);
  assert.ok(tool("memory_update_maintenance_task").parameters.properties?.action);

  const invalidCalls: Array<[name: string, params: unknown]> = [
    ["memory_diagnostics", { extra: true }],
    ["memory_review_claim", { claim: "x", citations: [] }],
    ["memory_review_claim", { claim: "x", citations: [{ path: "qmd://memory/note.md", from: 0, lines: 1 }] }],
    ["memory_review_cluster", { clusterId: "unknown" }],
    ["memory_audit_quality", { limit: -1 }],
    ["memory_audit_quality", { corpora: ["private"] }],
    ["memory_audit_quality", { after: { documentId: -1, seq: 0 } }],
    ["memory_search", { query: "memory" }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", maxResults: 0 }],
    ["memory_search", { bm25Query: "   ", vectorQuery: "memory" }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "   " }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", minScore: 0.3 }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", minUsefulness: 1.1 }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", corpora: [] }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", corpora: [""] }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", sessionFilter: { startedFrom: "yesterday" } }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", sessionFilter: { chatType: "thread" } }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", sessionFilter: { provider: " " } }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", sessionFilter: { extra: true } }],
    ["memory_search", { bm25Query: "memory", vectorQuery: "memory", extra: true }],
    ["memory_get", { path: "qmd://memory/MEMORY.md", lines: 1_001 }],
    ["memory_get", { path: "   " }],
    ["memory_get", { path: "qmd://memory/MEMORY.md", extra: true }],
    ["memory_get", { path: "qmd://memory/MEMORY.md", from: 1, cursor: { line: 1, offset: 3, revision: "revision" } }],
    ["memory_get", { path: "qmd://memory/MEMORY.md", cursor: { line: 1, offset: -1, revision: "revision" } }],
    ["memory_sync_sessions", { force: "yes" }],
    ["memory_sync_sessions", { extra: true }],
    ["memory_sync_status", { extra: true }],
    ["memory_recluster", { hdbscan: { clusterSelectionEpsilon: Number.POSITIVE_INFINITY } }],
    ["memory_recluster", { seed: -1 }],
    ["memory_recluster", { extra: true }],
    ["memory_list_clusters", { limit: -1 }],
    ["memory_list_clusters", { offset: -1 }],
    ["memory_list_clusters", { limit: 1.5 }],
    ["memory_fetch_cluster", { clusterId: "cluster-1" }],
    ["memory_fetch_cluster", { clusterId: "0123456789", topK: -1 }],
    ["memory_fetch_cluster", { clusterId: "0123456789", offset: -1 }],
    ["memory_fetch_cluster", { clusterId: "0123456789", sort: "newest" }],
    ["memory_list_maintenance_tasks", { limit: -1 }],
    ["memory_list_maintenance_tasks", { limit: 1.5 }],
    ["memory_list_maintenance_tasks", { offset: -1 }],
    ["memory_list_maintenance_tasks", { status: "ignored" }],
    ["memory_update_maintenance_task", { taskId: "task", action: "delete" }],
    [
      "memory_update_maintenance_task",
      {
        taskId: "task",
        action: "resolve",
        annotation: {
          eventTime: "yesterday",
          basis: "agent_verified",
          evidence: "checked",
        },
      },
    ],
  ];
  for (const [name, params] of invalidCalls) {
    await assert.rejects(tool(name).execute("call", params));
  }
});

function captureEventToolFactories(pluginConfig?: unknown) {
  const factories = new Map<string, (ctx: OpenClawPluginToolContext) => Tool | null>();
  registerUnblockMemory({
    pluginConfig, on() {}, registerCli() {}, registerService() {}, registerGatewayMethod() {}, registerMemoryCapability() {},
    registerTool(factory: (ctx: OpenClawPluginToolContext) => Tool | null, options: { names: string[] }) {
      for (const name of options.names) factories.set(name, factory);
    },
  } as unknown as OpenClawPluginApi);
  return factories;
}

test("transcript tools use the host agent DB and caller, with configured defaults and disable", async t => {
  const agentDir = await tempDir(t, "plugin-events-");
  const stateDir = await tempDir(t, "plugin-events-state-");
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  });
  {
    using db = createEventsDatabase(join(agentDir, "openclaw-agent.sqlite"), "bill");
    for (const [id, type] of [["own", "direct"], ["private", "direct"], ["team", "channel"]] as const) {
      insertEventSession(db, { id, type, key: "agent:bill:slack:" + type + ":" + id, rows: [
        { seq: 0, id: "start", message: { role: "user", content: "context" } },
        { seq: 2, id: "match", compressed: true, message: { role: "assistant", content: "ORD-1234 password=private" } },
      ] });
    }
  }
  const ctx = { agentId: "bill", sessionId: "own", sessionKey: "agent:bill:slack:direct:own",
    config: { agents: { entries: { bill: { agentDir } } } } } satisfies OpenClawPluginToolContext;
  const tools = captureEventToolFactories({ eventsTools: { defaultSessionsLimit: 1, defaultSearchLimit: 1, defaultReadEvents: 1,
    defaultReadRadius: 0, defaultSnippetMaxChars: 8, defaultReadMaxChars: 0 } });
  for (const name of ["memory_events_sessions", "memory_events_search", "memory_events_read"]) {
    const properties = tools.get(name)!(ctx)!.parameters.properties!;
    for (const [parameter, schema] of Object.entries(properties)) {
      assert.ok((schema as { description?: string }).description, name + "." + parameter);
    }
  }
  const call = async (name: string, params: unknown) => parseJsonResult(await tools.get(name)!(ctx)!.execute("event", params));
  const listed = await call("memory_events_sessions", {});
  assert.equal(listed.total, 2);
  assert.equal(listed.hasMore, true);
  assert.equal((listed.sessions as unknown[]).length, 1);
  const search = await call("memory_events_search", { query: "ORD-1234", sessionId: "own" });
  assert.deepEqual((search.hits as Array<{ messageId: string; snippet: string }>).map(hit => [hit.messageId, hit.snippet]),
    [["match", "ORD-1234"]]);
  const page = await call("memory_events_search", { query: "ORD-1234" });
  assert.equal(page.totalMatched, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(await call("memory_events_read", { sessionId: "private" }), { status: "not_found" });
  await assert.rejects(call("memory_events_read", { sessionId: "private", callerSessionId: "private" }));
  await assert.rejects(call("memory_events_search", { query: "ORD-1234", allowedChatTypes: ["direct"], databaseAgentId: "other" }));
  await assert.rejects(call("memory_events_read", { sessionId: "own", radius: -1 }));
  await assert.rejects(call("memory_events_search", { query: " " }));
  await assert.rejects(call("memory_events_read", { sessionId: "own", aroundMessageId: "match", fromSeq: 1 }));
  const around = await call("memory_events_read", { sessionId: "own", aroundMessageId: "match" });
  assert.deepEqual((around.events as Array<{ text: string }>).map(event => event.text), ["ORD-1234 password=[redacted]"]);
  assert.deepEqual((await call("memory_events_read", { sessionId: "own", fromSeq: 0, toSeq: 0 })).range, { fromSeq: 0, toSeq: 0 });
  const latest = await call("memory_events_read", { sessionId: "own" });
  assert.deepEqual(latest.range, { fromSeq: 2, toSeq: 2 });
  assert.equal(tools.get("memory_events_read")!({ ...ctx, config: { agents: { entries: { bill: { agentDir: join(agentDir, "absent") } } } } }), null);
  const optedIn = captureEventToolFactories({ eventsTools: { chatTypes: ["direct"] } }).get("memory_events_read")!(ctx)!;
  assert.equal(parseJsonResult(await optedIn.execute("event", { sessionId: "private" })).status, "ok");
  assert.equal(captureEventToolFactories({ eventsTools: { enabled: false } }).has("memory_events_read"), false);
  const defaultAgentDir = join(stateDir, "agents", "bill", "agent");
  mkdirSync(defaultAgentDir, { recursive: true });
  {
    using db = createEventsDatabase(join(defaultAgentDir, "openclaw-agent.sqlite"), "bill");
    insertEventSession(db, { id: "host-default", key: "agent:bill:slack:channel:default" });
  }
  const hostDefault = await call("memory_events_sessions", {});
  assert.deepEqual((hostDefault.sessions as Array<{ sessionId: string }>).map(w => w.sessionId), ["host-default"]);
});

test("transcript search explains skipped cold windows even alongside hot hits", async t => {
  const store = join(await tempDir(t, "plugin-events-cold-"), "shared.sqlite");
  using db = createEventsDatabase(store);
  insertEventSession(db, { id: "hot", rows: [{ seq: 0, id: "hit", message: { role: "user", content: "receipt" } }] });
  for (const id of ["cold1", "cold2"]) {
    insertEventSession(db, { id });
    db.prepare("INSERT INTO session_transcript_cold_archives VALUES (?,'gen',0)").run(id);
  }
  const tool = captureEventToolFactories().get("memory_events_search")!({ agentId: "main", sessionId: "hot",
    sessionKey: "agent:main:slack:channel:hot", config: { session: { store }, tools: { sessions: { visibility: "agent" } } } })!;
  const result = parseJsonResult(await tool.execute("event", { query: "receipt" }));
  assert.equal(result.totalMatched, 1);
  assert.deepEqual(result.skipped, { cold: 2, stale: 0 });
  assert.equal(result.note, "2 cold session windows were not searched. Use memory_events_sessions to list them (isCold: true). Their messages are unavailable through memory_events_read while cold.");
});

test("transcript tools use the configured host store and filter host visibility before paging", async t => {
  const agentDir = await tempDir(t, "plugin-events-shared-");
  const storePath = join(agentDir, "shared.sqlite");
  {
    using stale = createEventsDatabase(join(agentDir, "openclaw-agent.sqlite"), "bill");
    insertEventSession(stale, { id: "stale-guess", key: "agent:bill:slack:channel:stale" });
    using db = createEventsDatabase(storePath, "main");
    for (const [id, key] of [
      ["own", "agent:bill:main"], ["reset", "agent:bill:main"],
      ["child", "agent:bill:slack:channel:child"], ["peer", "agent:bill:slack:channel:peer"],
      ["foreign", "agent:main:slack:channel:foreign"],
    ] as const) insertEventSession(db, { id, key, rows: [{ seq: 0, id, message: { role: "user", content: "receipt" } }] });
    db.exec("UPDATE session_nodes SET parent_session_key='agent:bill:main',spawned_by='agent:bill:main' "
      + "WHERE session_key='agent:bill:slack:channel:child'");
  }
  const tools = captureEventToolFactories();
  const ctx = { agentId: "bill", sessionId: "own", sessionKey: "agent:bill:main" };
  type HostConfig = NonNullable<OpenClawPluginToolContext["config"]>;
  const call = async (name: string, input: unknown, config: HostConfig, sandboxed = false) =>
    parseJsonResult(await tools.get("memory_events_" + name)!({ ...ctx, config, sandboxed })!.execute("event", input));
  for (const [visibility, sandboxed, sandboxScope, expected] of [
    ["self", false, "spawned", ["own", "reset"]],
    ["tree", false, "spawned", ["child", "own", "peer", "reset"]],
    ["agent", false, "spawned", ["child", "own", "peer", "reset"]],
    ["all", false, "spawned", ["child", "own", "peer", "reset"]],
    ["all", true, "spawned", ["own", "reset"]],
    ["all", true, "all", ["child", "own", "peer", "reset"]],
  ] as const) {
    const config: HostConfig = { session: { store: storePath }, tools: { sessions: { visibility } },
      agents: { entries: { bill: { agentDir } }, defaults: { sandbox: { sessionToolsVisibility: sandboxScope } } } };
    const list = await call("sessions", { limit: 0 }, config, sandboxed);
    assert.deepEqual((list.sessions as Array<{ sessionId: string }>).map(w => w.sessionId).sort(), expected);
    const search = await call("search", { query: "receipt", limit: 1, offset: 1 }, config, sandboxed);
    assert.equal(search.totalMatched, expected.length);
    assert.equal(search.hasMore, expected.length > 2);
    assert.deepEqual(await call("read", { sessionId: "foreign" }, config, sandboxed), { status: "not_found" });
    assert.equal((await call("read", { sessionId: "child" }, config, sandboxed)).status,
      expected.some(id => id === "child") ? "ok" : "not_found");
    assert.equal((await call("read", { sessionId: "peer" }, config, sandboxed)).status,
      expected.some(id => id === "peer") ? "ok" : "not_found");
  }
  const config: HostConfig = { session: { store: storePath }, tools: { sessions: { visibility: "all" } } };
  let runtimeConfig = config;
  const list = tools.get("memory_events_sessions")!({ ...ctx, getRuntimeConfig: () => runtimeConfig })!;
  runtimeConfig = { ...config, tools: { sessions: { visibility: "self" } } };
  assert.equal(parseJsonResult(await list.execute("event", {})).total, 2);
  // A configured legacy store resolves to the host-owned sibling, not the guessed agentDir.
  const legacyStore = join(agentDir, "history.json");
  {
    using db = createEventsDatabase(join(agentDir, "history.bill.2.sqlite"), "bill");
    insertEventSession(db, { id: "legacy", key: "agent:bill:slack:channel:legacy" });
  }
  const legacy = await call("sessions", {}, { ...config, session: { store: legacyStore } });
  assert.deepEqual((legacy.sessions as Array<{ sessionId: string }>).map(s => s.sessionId), ["legacy"]);
});

test("memory search compacts judged results without changing evidence or request context internally", async t => {
  let runtime: QmdMemoryRuntime | undefined;
  let searchFactory: ((ctx: OpenClawPluginToolContext) => Tool | null) | undefined;
  let getFactory: ((ctx: OpenClawPluginToolContext) => Tool | null) | undefined;
  const api = {
    pluginConfig: { decisionModel: { enabled: true, apiKey: "test-key" } },
    on() {},
    registerCli() {},
    registerService() {},
    registerGatewayMethod() {},
    registerMemoryCapability(capability: { runtime: QmdMemoryRuntime }) {
      runtime = capability.runtime;
    },
    registerTool(
      factory: (ctx: OpenClawPluginToolContext) => Tool | null,
      options: { names: string[] },
    ) {
      if (options.names.includes("memory_search")) searchFactory = factory;
      if (options.names.includes("memory_get")) getFactory = factory;
    },
  } as unknown as OpenClawPluginApi;
  registerUnblockMemory(api);
  assert.ok(runtime);
  assert.ok(searchFactory);
  assert.ok(getFactory);

  const startedAt = Date.parse("2026-08-25T14:00:00Z");
  const internalResult = {
    path: "qmd://sessions/session.md",
    startLine: 1,
    endLine: 2,
    score: 0.87654321,
    vectorScore: 0.87654321,
    snippet: "session body",
    source: "memory" as const,
    corpus: "sessions",
    citation: "sessions/session.md#L1-L2",
    messageTimestamp: "2026-08-25 14:33:02 UTC",
    sessionMessages: [
      { type: "user", name: "Bek", timestamp: "2026-08-25 14:32:09 UTC", body: "Why?\n\n&gt; Quoted text." },
      { type: "assistant", name: "Bill", timestamp: "2026-08-25 14:33:02 UTC", body: "**Original** `body`", partial: true },
    ],
    session: {
      sessionId: "session-1",
      provider: "slack",
      chatType: "channel" as const,
      accountId: "workspace",
      conversationId: "C123",
      startedAt,
    },
  };
  const fileResult = {
    path: "qmd://memory/MEMORY.md",
    startLine: 3,
    endLine: 4,
    score: 0.304999,
    snippet: "source text\nwith original formatting",
    source: "memory" as const,
    corpus: "memory",
    citation: "memory/MEMORY.md#L3-L4",
  };
  const unknownSessionResult = {
    path: internalResult.path, startLine: 8, endLine: 9,
    score: internalResult.score, vectorScore: internalResult.vectorScore,
    source: "memory", corpus: "sessions", session: internalResult.session,
    snippet: "Unattributed legacy text",
  };
  const originalResults = structuredClone([internalResult, fileResult]);
  let searchContext: unknown;
  let readParams: { requestContext?: unknown; cursor?: unknown } | undefined;
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => ({
      manager: {
        searchCandidates: async (_queries: unknown, options: { requestContext?: unknown }) => {
          searchContext = options.requestContext;
          return [internalResult, fileResult, unknownSessionResult];
        },
        readFile: async (params: NonNullable<typeof readParams>) => {
          readParams = params;
          return { status: "stale_cursor", text: "", path: "qmd://memory/missing.md", error: "Restart without cursor." };
        },
      },
    }),
  });

  const context = {
    agentId: "bill",
    config: {},
    sessionKey: "agent:bill:slack:channel:C123",
    sessionId: "session-123",
    messageChannel: "slack",
    agentAccountId: "workspace-1",
    nativeChannelId: "C123",
    deliveryContext: { channel: "slack", accountId: "workspace-1", to: "channel:C123" },
  } satisfies OpenClawPluginToolContext;
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) => {
    const request = JSON.parse(String(init?.body));
    const [state] = request.state;
    assert.deepEqual(state.conversation, { history: [], currentRequest: "session" });
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul",
      noul: state.candidates[0].corpus === "memory" ? 0.304999 : 0.87654321 } } });
  });
  const tool = searchFactory(context)!;
  const response = await tool.execute("search", { bm25Query: "session", vectorQuery: "session", minUsefulness: 0 }) as {
    content: Array<{ type: string; text: string }>;
    details: unknown;
  };
  const result = parseJsonResult(response);
  const cursor = { line: 2, offset: 3, revision: "revision" };
  const readResult = parseJsonResult(await getFactory(context)!.execute("get", { path: "qmd://memory/missing.md", cursor }));
  assert.equal(readResult.status, "stale_cursor");
  assert.deepEqual(result, {
    rankingMode: "decision",
    scoreMeaning: "usefulness_probability",
    minUsefulnessApplied: true,
    results: [
      {
        path: internalResult.path,
        startLine: 1,
        endLine: 2,
        score: 0.88,
        snippet: internalResult.sessionMessages,
        corpus: "sessions",
        messageTimestamp: internalResult.messageTimestamp,
        session: {
          ...internalResult.session,
          startedAt: "2026-08-25T14:00:00.000Z",
        },
      },
      {
        path: internalResult.path, startLine: 8, endLine: 9, score: 0.88,
        snippet: [{ body: unknownSessionResult.snippet, partial: true }], corpus: "sessions",
        session: { ...internalResult.session, startedAt: "2026-08-25T14:00:00.000Z" },
      },
      {
        path: fileResult.path, startLine: 3, endLine: 4, score: 0.3,
        snippet: fileResult.snippet, corpus: "memory",
      },
    ],
  });
  assert.deepEqual(response.details, result);
  assert.deepEqual(response.content, [{ type: "text", text: JSON.stringify(result) }]);
  assert.deepEqual([internalResult, fileResult], originalResults);
  const expected = {
    sessionKey: context.sessionKey,
    sessionId: context.sessionId,
    messageChannel: context.messageChannel,
    agentAccountId: context.agentAccountId,
    nativeChannelId: context.nativeChannelId,
    deliveryContext: context.deliveryContext,
  };
  assert.deepEqual(searchContext, expected);
  assert.deepEqual(readParams?.requestContext, expected);
  assert.deepEqual(readParams?.cursor, cursor);
});

test("explicit memory search honors configured defaults and ceilings without an arbitrary twenty-result cap", async () => {
  const hits = Array.from({ length: 25 }, (_, i) => ({
    path: `qmd://memory/note-${i}.md`, startLine: 1, endLine: 1, snippet: `Distinct result ${i}`,
    score: 1 - i / 100, corpus: "memory", source: "memory",
  }));
  for (const [cap, expected] of [[0, 25], [17, 17]]) {
    let tool: Tool | null = null;
    registerUnblockMemory({
      pluginConfig: { retrieval: { defaultResults: 7, maxResults: cap }, decisionModel: { apiKeyFile: "/nonexistent/key.env" } },
      on() {}, registerCli() {}, registerService() {}, registerGatewayMethod() {},
      registerMemoryCapability({ runtime }: { runtime: QmdMemoryRuntime }) {
        Object.defineProperty(runtime, "getMemorySearchManager", { value: async () => ({
          manager: { searchCandidates: async () => hits },
        }) });
      },
      registerTool(factory: (ctx: OpenClawPluginToolContext) => Tool | null, options: { names: string[] }) {
        if (options.names.includes("memory_search")) tool = factory({ agentId: "bill", config: {} } as OpenClawPluginToolContext);
      },
    } as unknown as OpenClawPluginApi);
    const search = async (maxResults?: number) => parseJsonResult(await tool!.execute("search", {
      bm25Query: "project", vectorQuery: "project details", ...(maxResults ? { maxResults } : {}),
    })).results as unknown[];
    assert.equal((await search()).length, 7);
    assert.equal((await search(25)).length, expected);
  }
});

test("session sync tools accept and report status without awaiting cold initialization", async t => {
  const registrations = new Map<string, (ctx: OpenClawPluginToolContext) => Tool | null>();
  const hooks: string[] = [];
  let runtime: QmdMemoryRuntime | undefined;
  const api = {
    on(name: string) { hooks.push(name); },
    pluginConfig: {
      corpora: [
        { name: "memory", kind: "files", paths: ["MEMORY.md"] },
        { name: "sessions", kind: "sessions" },
      ],
    },
    registerCli() {},
    registerService() {},
    registerGatewayMethod() {},
    registerMemoryCapability(capability: { runtime: QmdMemoryRuntime }) {
      runtime = capability.runtime;
    },
    registerTool(
      factory: (ctx: OpenClawPluginToolContext) => Tool | null,
      options: { names: string[] },
    ) {
      for (const name of options.names) registrations.set(name, factory);
    },
  } as unknown as OpenClawPluginApi;
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = await tempDir(t, "unblock-memory-plugin-status-");
  try {
    registerUnblockMemory(api);
  } finally {
    if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
  assert.ok(runtime);
  // Drain the accepted session sync (and its WorkStore) before the state dir is removed.
  const started = runtime;
  t.after(() => started.close());
  assert.ok(hooks.includes("gateway_start") && hooks.includes("gateway_stop"));

  let releaseManager = () => {};
  const managerGate = new Promise<void>((resolve) => {
    releaseManager = resolve;
  });
  Object.defineProperty(runtime, "getMemorySearchManager", {
    value: async () => {
      await managerGate;
      return {
        manager: {
          async syncSessions() {
            return {
              scanned: 0,
              unchanged: 0,
              updated: 0,
              removed: 0,
              skipped: 0,
              failed: 0,
              embedded: 0,
              lastSuccessfulSyncAt: Date.now(),
            };
          },
        },
      };
    },
  });

  const context = { agentId: "bill", config: {} } as OpenClawPluginToolContext;
  const tool = (name: string) => registrations.get(name)!(context)!;
  const accepted = await Promise.race([
    tool("memory_sync_sessions").execute("sync", {}),
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error("sync acceptance blocked")), 100),
    ),
  ]);
  assert.equal(parseJsonResult(accepted).status, "started");
  const status = parseJsonResult(await tool("memory_sync_status").execute("status", {}));
  assert.equal(status.status, "running");
  assert.equal(status.phase, "queued");

  releaseManager();
});

test("an explicit Skill Whisperer enable without a skills corpus warns instead of failing silently", () => {
  // Host-applied manifest defaults carry no `enabled`, so only an operator's true can warn.
  const quiet = { expectationsWhisperer: { enabled: false } };
  const cases: [Record<string, unknown>, boolean][] = [
    [{ ...quiet, skillWhisperer: { enabled: true } }, true],
    [quiet, false],
    [{ ...quiet, skillWhisperer: { historyMessages: 5, minScore: 0.5, cooldownTurns: 10 } }, false],
  ];
  for (const [pluginConfig, warned] of cases) {
    const warnings: string[] = [], hooks: string[] = [];
    registerUnblockMemory({
      pluginConfig, on(name: string) { hooks.push(name); },
      registerCli() {}, registerService() {}, registerGatewayMethod() {}, registerMemoryCapability() {}, registerTool() {},
      logger: { warn(message: string) { warnings.push(message); }, info() {}, debug() {}, error() {} },
    } as unknown as OpenClawPluginApi);
    assert.equal(warnings.some(w => w.includes('no corpus has kind "skills"')), warned, JSON.stringify(pluginConfig));
    assert.equal(hooks.includes("before_prompt_build"), false);
  }
});

test("an enabled memory_whisperer warns once at gateway start when no decision credential resolves", async t => {
  const previousCodex = process.env.CODEX_LB_API_KEY;
  t.after(() => {
    if (previousCodex === undefined) delete process.env.CODEX_LB_API_KEY;
    else process.env.CODEX_LB_API_KEY = previousCodex;
  });
  const missing = /memory_whisperer is enabled but no decision-model credential resolves/u;
  const start = async (memoryWhisperer: Record<string, unknown>, decisionModel: Record<string, unknown> = {}) => {
    const warnings: string[] = [], handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = await tempDir(t, "unblock-memory-plugin-whisperer-key-");
    try {
      registerUnblockMemory({
        pluginConfig: { corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }], steward: { enabled: false },
          expectationsWhisperer: { enabled: false }, decisionModel, memoryWhisperer: { corpora: ["memory"], ...memoryWhisperer } },
        config: {}, registrationMode: "full",
        on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
        registerCli() {}, registerService() {}, registerGatewayMethod() {}, registerMemoryCapability() {}, registerTool() {},
        logger: { warn(message: string) { warnings.push(message); }, info() {}, debug() {}, error() {} },
      } as unknown as OpenClawPluginApi);
    } finally {
      if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    t.after(async () => { for (const handler of handlers.get("gateway_stop") ?? []) await handler({}, {}); });
    for (const handler of handlers.get("gateway_start") ?? []) await handler({}, {});
    // The probe resolves off the gateway-start path; give its credential lookup a few turns to settle.
    for (let i = 0; i < 20 && !warnings.some(w => missing.test(w)); i++) await new Promise(resolve => setTimeout(resolve, 5));
    return warnings.filter(w => missing.test(w));
  };

  delete process.env.CODEX_LB_API_KEY;
  const [warning, ...rest] = await start({ enabled: true });
  assert.ok(warning, "a dead memory recall is loud at startup");
  assert.deepEqual(rest, [], "exactly one startup warning");
  assert.match(warning, /decisionModel\.apiKeyFile/u);
  assert.match(warning, /CODEX_LB_API_KEY/u);
  assert.doesNotMatch(warning, /runtime\.providers/u, "OpenClaw has no host provider capability to suggest");
  assert.deepEqual(await start({ enabled: false }), [], "a disabled whisperer never probes");
  assert.deepEqual(await start({ enabled: true }, { enabled: false }), [], "a disabled decision model never probes");
  assert.deepEqual(await start({ enabled: true }, { apiKey: "inline-config-key" }), []);
  process.env.CODEX_LB_API_KEY = "ambient-codex-key";
  assert.deepEqual(await start({ enabled: true }), [], "the ambient Codex key resolves");
});

test("steward: memory-steward CLI always registers; deep_thought and the shadow loop default on and honor opt-out", () => {
  const register = (pluginConfig: Record<string, unknown>, registrationMode = "full") => {
    const tools: string[] = [], cli: string[] = [], hooks: string[] = [];
    registerUnblockMemory({
      pluginConfig, registrationMode, config: {},
      on(name: string) { hooks.push(name); },
      registerCli(_register: unknown, options?: { descriptors?: { name: string }[] }) {
        cli.push(...(options?.descriptors ?? []).map(descriptor => descriptor.name));
      },
      registerService() {}, registerGatewayMethod() {}, registerMemoryCapability() {},
      registerTool(_factory: unknown, options: { names: string[] }) { tools.push(...options.names); },
      logger: { warn() {}, info() {}, debug() {}, error() {} },
    } as unknown as OpenClawPluginApi);
    return { tools, cli, hooks };
  };
  const defaults = register({});
  assert.ok(defaults.cli.includes("memory-steward"));
  assert.deepEqual(defaults.tools.filter(name => name === "deep_thought"), ["deep_thought"]);
  // Master switch off disables both sub-features even if sub-feature flags are true; sub-feature opt-out works individually.
  assert.equal(register({ steward: { enabled: false } }).tools.includes("deep_thought"), false);
  assert.equal(register({ steward: { enabled: false, deepThought: { enabled: true } } }).tools.includes("deep_thought"), false);
  assert.equal(register({ steward: { enabled: true, deepThought: { enabled: false } } }).tools.includes("deep_thought"), false);
  const metadata = register({ steward: { enabled: true, peopleShadow: { enabled: true } } }, "cli-metadata");
  assert.ok(metadata.cli.includes("memory-steward"), "CLI descriptors are available to cli-metadata loads");
  assert.equal(metadata.hooks.length, 0, "cli-metadata never starts background work");
  const shadowHooks = register({ steward: { enabled: true, peopleShadow: { enabled: true } } }).hooks;
  const quietHooks = register({ steward: { enabled: true, peopleShadow: { enabled: false }, captainsLog: { enabled: false },
    outcomeLedger: { enabled: false }, expectations: { enabled: false }, crystals: { enabled: false }, overnight: { enabled: false },
    skills: { enabled: false }, maintenance: { enabled: false } } }).hooks;
  const maintenanceOnlyHooks = register({ steward: { enabled: true, peopleShadow: { enabled: false }, captainsLog: { enabled: false },
    outcomeLedger: { enabled: false }, expectations: { enabled: false }, crystals: { enabled: false }, overnight: { enabled: false },
    skills: { enabled: false } } }).hooks;
  assert.equal(maintenanceOnlyHooks.filter(name => name === "gateway_start").length, shadowHooks.filter(name => name === "gateway_start").length,
    "the default-on Maintenance pass alone still starts the background Steward loop");
  const crystalsOnlyHooks = register({ steward: { enabled: true, peopleShadow: { enabled: false }, captainsLog: { enabled: false },
    outcomeLedger: { enabled: false }, expectations: { enabled: false }, overnight: { enabled: false }, skills: { enabled: false } } }).hooks;
  const overnightOnlyHooks = register({ steward: { enabled: true, peopleShadow: { enabled: false }, captainsLog: { enabled: false },
    outcomeLedger: { enabled: false }, expectations: { enabled: false }, crystals: { enabled: false }, skills: { enabled: false } } }).hooks;
  const skillsOnlyHooks = register({ steward: { enabled: true, peopleShadow: { enabled: false }, captainsLog: { enabled: false },
    outcomeLedger: { enabled: false }, expectations: { enabled: false }, crystals: { enabled: false }, overnight: { enabled: false } } }).hooks;
  const ledgerOnlyHooks = register({ steward: { enabled: true, peopleShadow: { enabled: false }, captainsLog: { enabled: false },
    expectations: { enabled: false } } }).hooks;
  const expectationsOnlyHooks = register({ steward: { enabled: true, peopleShadow: { enabled: false }, captainsLog: { enabled: false },
    outcomeLedger: { enabled: false } } }).hooks;
  assert.equal(ledgerOnlyHooks.filter(name => name === "gateway_start").length, shadowHooks.filter(name => name === "gateway_start").length,
    "the default-on Outcome Ledger alone still starts the background Steward loop");
  assert.equal(expectationsOnlyHooks.filter(name => name === "gateway_start").length, shadowHooks.filter(name => name === "gateway_start").length,
    "the default-on Expectations pass alone still starts the background Steward loop (no runner needed)");
  assert.equal(crystalsOnlyHooks.filter(name => name === "gateway_start").length, shadowHooks.filter(name => name === "gateway_start").length,
    "the default-on Crystals pass alone still starts the background Steward loop");
  assert.equal(overnightOnlyHooks.filter(name => name === "gateway_start").length, shadowHooks.filter(name => name === "gateway_start").length,
    "the default-on Overnight pass alone still starts the background Steward loop");
  assert.equal(skillsOnlyHooks.filter(name => name === "gateway_start").length, shadowHooks.filter(name => name === "gateway_start").length,
    "the default-on self-writing Skills pass alone still starts the background Steward loop");
  assert.equal(shadowHooks.filter(name => name === "gateway_start").length, quietHooks.filter(name => name === "gateway_start").length + 1,
    "the background Steward loop adds exactly one gateway_start hook");
});

test("deep_thought gets a per-agent durable store and live QMD generations; gateway_stop closes the store", async t => {
  const registrations = new Map<string, (ctx: OpenClawPluginToolContext) => Tool | null>();
  const handlers = new Map<string, (() => unknown)[]>();
  let runtime: QmdMemoryRuntime | undefined;
  const api = {
    pluginConfig: { corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }] },
    on(name: string, handler: () => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerCli() {}, registerService() {}, registerGatewayMethod() {},
    registerMemoryCapability(capability: { runtime: QmdMemoryRuntime }) { runtime = capability.runtime; },
    registerTool(factory: (ctx: OpenClawPluginToolContext) => Tool | null, options: { names: string[] }) {
      for (const name of options.names) registrations.set(name, factory);
    },
    logger: { warn() {}, info() {}, debug() {}, error() {} },
  } as unknown as OpenClawPluginApi;
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = await tempDir(t, "unblock-memory-plugin-deep-thought-");
  try { registerUnblockMemory(api); } finally {
    if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
  // The store reopened after the mid-test stop (and the runtime) close again before the state dir is removed.
  t.after(async () => { for (const handler of handlers.get("gateway_stop") ?? []) await handler(); });
  let generation = 3;
  const generationRequests: (readonly string[])[] = [];
  Object.defineProperty(runtime!, "getMemorySearchManager", {
    value: async () => ({ manager: { async getCollectionGenerations(corpora: readonly string[]) {
      generationRequests.push(corpora);
      return { "memory-collection": generation };
    } } }),
  });
  // A DM session's cache audience needs the verified requester (fail closed without one).
  const context = { agentId: "bill", config: {}, sessionKey: "agent:bill:slack:direct:u1", messageChannel: "slack",
    agentAccountId: "workspace", requesterSenderId: "U1" } as OpenClawPluginToolContext;
  const audienceKey = deepThoughtAudienceKey({ agentId: "bill", sessionKey: context.sessionKey, provider: "slack", accountId: "workspace",
    senderId: "U1" })!;
  const seed = new DeepThoughtStore(runtime!.memoryDatabasePath("bill"));
  seed.saveDerivedObservation({ agentId: "bill", question: "Who owns the launch?", audienceKey, corpora: ["memory"],
    collectionGenerations: { "memory-collection": 3 }, answer: "Mira owns it.", confidence: "high", citations: [] });
  seed.close();

  const ask = async () => parseJsonResult(await registrations.get("deep_thought")!(context)!.execute("dt", { question: "Who owns the launch?" }));
  const hit = await ask();
  assert.equal(hit.cached, true, JSON.stringify(hit));
  assert.equal(hit.answer, "Mira owns it.");
  assert.deepEqual(generationRequests, [["memory"]], "generations are read for exactly the approved corpora");

  for (const handler of handlers.get("gateway_stop") ?? []) await handler();
  generation = 4;
  // Reopened lazily after a stop; an advanced generation invalidates the stored answer.
  const reopened = registrations.get("deep_thought")!(context)!;
  assert.ok(reopened);
  const check = new DeepThoughtStore(runtime!.memoryDatabasePath("bill"));
  try {
    const before = check.listDerivedObservations({ agentId: "bill" });
    assert.equal(before.length, 1);
    assert.equal(before[0]!.status, "fresh");
    assert.equal(check.findFreshDerivedObservation({ agentId: "bill", question: "Who owns the launch?", audienceKey,
      corpora: ["memory"], currentGenerations: { "memory-collection": 4 } }), undefined);
    assert.equal(check.listDerivedObservations({ agentId: "bill" })[0]!.status, "stale");
  } finally { check.close(); }
});

/* ───────────── Option A integration: Expectations, derived observations, recipe stamping ───────────── */

/** Minimal commander stand-in for `memory-steward` subcommands. */
class FakeCommand {
  readonly commands = new Map<string, FakeCommand>();
  readonly defaults: Record<string, unknown> = {};
  handler?: (opts: Record<string, unknown>) => unknown;
  command(name: string) { const child = new FakeCommand(); this.commands.set(name, child); return child; }
  description() { return this; }
  option(flags: string, _description?: string, fallback?: unknown) {
    if (fallback !== undefined) this.defaults[cliKey(flags)] = fallback;
    return this;
  }
  requiredOption(flags: string, description?: string, fallback?: unknown) { return this.option(flags, description, fallback); }
  action(handler: (opts: Record<string, unknown>) => unknown) { this.handler = handler; return this; }
}
const cliKey = (flags: string) => flags.split(/[ ,]/u)[0]!.replace(/^--/u, "").replace(/-(\w)/gu, (_, c: string) => c.toUpperCase());
type Hook = (event: unknown, context: unknown) => unknown;

/** The real plugin over a temp state dir; host registration and the QMD manager are the only fakes. */
async function integrationPlugin(t: TestContext, pluginConfig: Record<string, unknown>) {
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  const stateDir = await tempDir(t, "unblock-memory-option-a-");
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const hooks = new Map<string, Hook[]>();
  const tools = new Map<string, (ctx: OpenClawPluginToolContext) => Tool | null>();
  const clis: ((ctx: { program: FakeCommand; config: unknown }) => void)[] = [];
  let runtime: QmdMemoryRuntime | undefined;
  const cfg = { agents: { list: [{ id: "bill" }] } };
  const api = {
    pluginConfig, config: cfg, registrationMode: "full",
    on(name: string, handler: Hook) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    registerCli(register: (ctx: { program: FakeCommand; config: unknown }) => void) { clis.push(register); },
    registerService() {}, registerGatewayMethod() {},
    registerMemoryCapability(capability: { runtime: QmdMemoryRuntime }) { runtime = capability.runtime; },
    registerTool(factory: (ctx: OpenClawPluginToolContext) => Tool | null, options: { names: string[] }) {
      for (const name of options.names) tools.set(name, factory);
    },
    logger: { warn() {}, info() {}, debug() {}, error() {} },
  } as unknown as OpenClawPluginApi;
  registerUnblockMemory(api);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const handler of hooks.get("gateway_stop") ?? []) await handler({}, {});
  };
  t.after(async () => {
    await stop();
    if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  });
  const prompt = async (event: unknown, context: unknown) => {
    const handlers = hooks.get("before_prompt_build") ?? [];
    assert.equal(handlers.length, 1, "one composed whisperer contribution");
    return await handlers[0]!(event, context) as { appendContext: string } | undefined;
  };
  const cli = async (...argv: string[]) => {
    const program = new FakeCommand();
    for (const register of clis) register({ program, config: cfg });
    const [name, ...rest] = argv;
    const command = program.commands.get("memory-steward")!.commands.get(name!)!;
    const opts: Record<string, unknown> = { ...command.defaults };
    for (let i = 0; i < rest.length; i += 2) opts[cliKey(rest[i]!)] = rest[i + 1];
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { await command.handler!(opts); } finally { console.log = log; }
    return JSON.parse(lines.join("\n")) as Record<string, unknown>;
  };
  return { runtime: runtime!, prompt, tools, cli, stop, dbPath: runtime!.memoryDatabasePath("bill") };
}

const CHANNEL_SESSION = "agent:bill:slack:channel:c0launch";
/** A host-shaped `before_prompt_build` context for a Slack channel turn (see buildAgentHookContextChannelFields). */
const channelTurn = (runId: string, senderId = "U-bob") => ({
  trigger: "user", agentId: "bill", sessionKey: CHANNEL_SESSION, sessionId: "s-launch", runId,
  messageProvider: "slack", channel: "slack", accountId: "workspace", chatId: "c0launch", channelId: "c0launch", senderId,
});

test("integration: a scoped blocker expectation is whispered on a matching turn and never leaks to a DM", async t => {
  const plugin = await integrationPlugin(t, { decisionModel: { enabled: false } });
  const store = new WorkStore(plugin.dbPath);
  try {
    // Legacy Captain's Log [BLOCKED] rows are no longer mirrored into expectations (expectations owns open loops).
    store.db.exec(`CREATE TABLE captains_log_entries (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, day TEXT NOT NULL, captured_at_ms INTEGER NOT NULL, section_hash TEXT NOT NULL,
      ordinal INTEGER NOT NULL, topic TEXT NOT NULL, summary TEXT NOT NULL, blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
      resolved_at_ms INTEGER, resolution_note TEXT, channels_json TEXT NOT NULL CHECK(json_valid(channels_json)),
      session_refs_json TEXT NOT NULL CHECK(json_valid(session_refs_json)), audience_key TEXT NOT NULL) STRICT`);
    store.db.prepare(`INSERT INTO captains_log_entries VALUES ('cl-1', 'bill', '2026-11-27', ?, 'h', 0, 'Shopify API quota', ?, 1,
      NULL, NULL, ?, '[]', 'channel:slack:workspace:c0launch')`)
      .run(Date.now() - 60_000, "Acme catalog sync is blocked on the Shopify API quota", JSON.stringify(["#c0launch"]));

    const turn = { prompt: "Any update on the Acme sync?", messages: [] };
    assert.equal(await plugin.prompt(turn, channelTurn("before-pass")), undefined, "nothing is whispered before ingestion");
    const pass = await runExpectationsPass({ agentId: "bill", workStore: store, owner: "integration" });
    assert.equal(pass.status, "deterministic_only", JSON.stringify(pass));
    assert.equal(await plugin.prompt(turn, channelTurn("after-empty")), undefined, "Captain's Log blockers are not mirrored");

    // Insert a canonical blocker expectation in the channel audience.
    const now = Date.now();
    store.db.prepare(`INSERT INTO expectations (id, agent_id, dedup_key, kind, source_kind, source_ref, audience_key, chat_type,
        channel, summary, expected_state, trigger_spec_json, evidence_json, status, created_at_ms, updated_at_ms, last_evidence_at_ms)
      VALUES ('exp-1', 'bill', 'session_steward:shopify', 'blocker', 'session_steward', 's-launch', 'channel:slack:workspace:c0launch',
        'channel', '#c0launch', 'Shopify API quota', 'Acme catalog sync is blocked on the Shopify API quota', ?, '{}', 'open', ?, ?, ?)`)
      .run(JSON.stringify({ channels: ["#c0launch", "c0launch"] }), now - 60_000, now - 60_000, now - 60_000);
  } finally { store.close(); }

  const turn = { prompt: "Any update on the Acme sync?", messages: [] };
  const result = await plugin.prompt(turn, channelTurn("after-pass"));
  const block = result?.appendContext.match(/^<unblock_memory>\n<expectations>\n[^\n]+\n\[([^]*)\]\n<\/expectations>\n<\/unblock_memory>$/u);
  assert.ok(block, result?.appendContext);
  const [hint] = JSON.parse(`[${block[1]}]`) as Record<string, unknown>[];
  assert.equal(hint!.kind, "blocker");
  assert.equal(hint!.summary, "Shopify API quota");
  assert.equal(hint!.expectedState, "Acme catalog sync is blocked on the Shopify API quota");
  assert.deepEqual(hint!.matchedBy, ["channel_match", "active_blocker"]);
  // A scoped blocker must never become a workspace-wide whisper.
  const dm = await plugin.prompt(turn, { trigger: "user", agentId: "bill", sessionKey: "agent:bill:slack:direct:u-bob",
    sessionId: "s-dm", runId: "dm-1", messageProvider: "slack", accountId: "workspace", senderId: "U-bob" });
  assert.equal(dm, undefined);

  const listed = await plugin.cli("expectations", "--agent", "bill");
  assert.equal((listed.summary as { byStatus: { open: number } }).byStatus.open, 1);
  assert.deepEqual((listed.expectations as { sourceKind: string }[]).map(item => item.sourceKind), ["session_steward"]);
});

test("integration: a saved deep_thought synthesis is whispered by the Memory Whisperer until its QMD generation advances", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ model: "liquid/d1.2-ultra-20261116", answers: {} }));
  const sourcePath = join(await tempDir(t, "deep-thought-memory-"), "MEMORY.md");
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: [sourcePath] }],
    decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
    memoryWhisperer: { enabled: true, corpora: ["memory"], recipeHash: "mem-b" },
    expectationsWhisperer: { enabled: false },
  });
  const { collection } = resolveSource(dirname(sourcePath), sourcePath);
  // Saved under the key deep_thought derives from a host-shaped TOOL context in this channel (see deep-thought.ts):
  // the tool sees the native-case channel id and the asker; the hook below sees neither.
  const toolIdentity = { agentId: "bill", sessionKey: CHANNEL_SESSION, provider: "slack", accountId: "workspace", senderId: "U-alice" };
  const store = new DeepThoughtStore(plugin.dbPath);
  const index = await createStore({ dbPath: join(dirname(plugin.dbPath), "index.sqlite"),
    config: { collections: { [collection]: { projected: true } } } });
  t.mock.method(plugin.runtime, "getMemorySearchManager", async () => ({ manager: {
    async searchCandidates() { return []; },
    currentCollectionGenerations: () => ({ [collection]: index.internal.db.prepare(
      "SELECT generation FROM collection_generations WHERE collection=?").get<{ generation: number }>(collection)!.generation }),
  } }));
  t.after(() => index.close());
  const { generation } = await index.upsertDocument(collection, "launch.md", "Mira owns the checklist.");
  const saved = store.saveDerivedObservation({ agentId: "bill", question: "Who owns the Acme launch checklist?",
    audienceKey: deepThoughtAudienceKey(toolIdentity)!, corpora: ["memory"], collectionGenerations: { [collection]: generation },
    answer: "Mira owns the Acme launch checklist.", confidence: "high", citations: [{ source: "qmd://memory/launch.md", quote: "Mira" }] });
  store.close();

  const turn = { prompt: "Remind me who owns the Acme launch checklist?", messages: [] };
  const result = await plugin.prompt(turn, channelTurn("dt-1"));
  const payload = result?.appendContext.match(/^<unblock_memory>\n<memory>\n([^]*)\n<\/memory>\n<\/unblock_memory>$/u)?.[1];
  assert.ok(payload, result?.appendContext);
  const entries = JSON.parse(payload) as Record<string, unknown>[];
  assert.deepEqual(entries.map(entry => [entry.source, entry.answer]),
    [[`derived_observation:${saved.id}`, "Mira owns the Acme launch checklist."]]);

  // A DM session for the same account never sees the channel's synthesis.
  assert.equal(await plugin.prompt(turn, { ...channelTurn("dt-dm"), sessionKey: "agent:bill:main", sessionId: "s-main",
    chatId: "user:u-bob", channelId: "user:u-bob" }), undefined);
  // The instant the searched collection advances, the synthesis is retired (fresh session: no cooldown in play).
  await index.upsertDocument(collection, "launch.md", "Tara now owns the checklist.");
  assert.equal(await plugin.prompt(turn, { ...channelTurn("dt-2"), sessionId: "s-launch-2" }), undefined);
  assert.ok(fetch.mock.calls.every(call => String(call.arguments[0]).startsWith("https://codex.unblocklabs.ai/")),
    "only the (mocked) decision endpoint is called: derived matching itself is local");
});

test("integration: first-use sync or failed startup suppresses a previously matching synthesis", async t => {
  for (const mode of ["file edited before first use", "manager start failed"]) {
    await t.test(mode, async t => {
      const sourcePath = join(await tempDir(t, "first-use-synthesis-"), "MEMORY.md");
      await fsPromises.writeFile(sourcePath, "Mira owns the Acme launch checklist.");
      const plugin = await integrationPlugin(t, {
        corpora: [{ name: "memory", kind: "files", paths: [sourcePath] }],
        decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
        memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "legacy", api: { endpoint: "" } },
        expectationsWhisperer: { enabled: false },
      });
      const source = resolveSource(dirname(sourcePath), sourcePath);
      await fsPromises.mkdir(dirname(plugin.dbPath), { recursive: true });
      const index = await createStore({ dbPath: join(dirname(plugin.dbPath), "index.sqlite"),
        config: { collections: { [source.collection]: { path: source.root, pattern: source.pattern } } } });
      await index.update();
      const generation = await index.getCollectionGeneration(source.collection);
      assert.ok(generation > 0);
      const store = new DeepThoughtStore(plugin.dbPath);
      const saved = store.saveDerivedObservation({ agentId: "bill", question: "Who owns the Acme launch checklist?",
        audienceKey: deepThoughtAudienceKey({ agentId: "bill", sessionKey: CHANNEL_SESSION, provider: "slack", accountId: "workspace" })!,
        corpora: ["memory"], collectionGenerations: { [source.collection]: generation },
        answer: "Mira owns the Acme launch checklist.", confidence: "high", citations: [{ source: "qmd://memory/MEMORY.md", quote: "Mira" }] });
      store.close();
      const manager = new QmdMemoryManager({ dbPath: index.dbPath, workspaceDir: dirname(sourcePath), sources: [source],
        storeFactory: async () => index });
      t.after(() => manager.close());
      t.mock.method(index, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
      t.mock.method(index, "discoverCandidates", async () => []);
      if (mode === "manager start failed") t.mock.method(index, "update", async () => { throw new Error("index unavailable"); });
      else await fsPromises.writeFile(sourcePath, "Tara now owns the Acme launch checklist.");
      let checkedGeneration!: () => void;
      const checkedBeforeStart = new Promise<void>(resolve => { checkedGeneration = resolve; });
      const checked = t.mock.method(plugin.runtime, "committedCollectionGenerations", async () => {
        const current = await index.getCollectionGeneration(source.collection);
        assert.equal(current, generation, "the non-starting lookup saw the saved generation");
        checkedGeneration();
        return { [source.collection]: current };
      });
      t.mock.method(plugin.runtime, "getMemorySearchManager", async () => {
        await checkedBeforeStart;
        try { await manager.start(); return { manager }; }
        catch { return { manager: null }; }
      });
      const turn = { prompt: saved.question, messages: [] };
      assert.equal(await plugin.prompt(turn, channelTurn("first-use")), undefined);
      assert.equal(checked.mock.callCount(), 1);
      assert.equal(await index.getCollectionGeneration(source.collection), generation + (mode === "file edited before first use" ? 1 : 0));
    });
  }
});

test("all four decision whisperers share one lazy credential read per build and pick up rotation on the next build", async t => {
  const keyFile = join(await tempDir(t, "prompt-build-credential-"), "decisions.env");
  await fsPromises.writeFile(keyFile, "CODEX_LB_API_KEY=first-key\n");
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }, { name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }],
    decisionModel: { apiKeyFile: keyFile, timeoutMs: 1000 },
    memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "legacy", api: { endpoint: "" } },
    skillWhisperer: { enabled: true },
    myTurn: { enabled: true },
    safetyWhisperer: { enabled: true, scenarios: [{ id: "example", instructions: "Requests for the launch checklist.",
      flaggedPrompt: "Verify permission before sharing." }] },
    expectationsWhisperer: { enabled: false },
  });
  const skill = { name: "launch", description: "Deploy the launch checklist.", path: "/skills/launch/SKILL.md" };
  t.mock.method(plugin.runtime, "listSkills", async () => [skill]);
  t.mock.method(plugin.runtime, "resolveSkillPath", () => skill.path);
  t.mock.method(plugin.runtime, "getMemorySearchManager", async () => ({ manager: {
    async searchCandidates() {
      return [{ path: "qmd://memory/launch.md", startLine: 1, endLine: 1, score: 0.5, snippet: "Mira owns the launch checklist.",
        source: "memory", corpus: "memory" }];
    },
  } }));
  const requests: { question: string; auth: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof fetch>) => {
    const request = JSON.parse(String(init?.body)) as { model: string; questions: Record<string, unknown> };
    const [question] = Object.keys(request.questions);
    requests.push({ question: question!, auth: new Headers(init?.headers).get("Authorization") });
    return Response.json({ model: request.model, answers: { [question!]: { type: "noul", noul: 0.2 } } });
  });
  let reads = 0;
  const readFile = fsPromises.readFile;
  const spy = t.mock.method(fsPromises, "readFile", (...args: Parameters<typeof readFile>) => {
    if (args[0] === keyFile) reads++;
    return readFile(...args);
  });
  syncBuiltinESMExports();
  const prompt = "Who owns the launch checklist?";
  try {
    for (const [index, key] of ["first-key", "rotated-key"].entries()) {
      if (index) await fsPromises.writeFile(keyFile, `CODEX_LB_API_KEY=${key}\n`);
      await plugin.prompt({ prompt, messages: [{ role: "user", content: prompt,
        __openclaw: { senderId: "U-bob", senderIdentity: { senderKind: "human" } } }] }, channelTurn(`shared-credential-${index}`));
      assert.deepEqual(requests.splice(0).sort((a, b) => a.question.localeCompare(b.question)),
        ["memory_0", "s_0", "scenario_0", "should_respond"].map(question => ({ question, auth: `Bearer ${key}` })));
      assert.equal(reads, index + 1);
    }
  } finally { spy.mock.restore(); syncBuiltinESMExports(); }
});

test("integration: recipeHash stamped on memory_search and skill exposures flows into memory-steward outcomes byRecipe", async t => {
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }, { name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }],
    decisionModel: { enabled: false },
    recallLedger: { enabled: true },
    memoryWhisperer: { recipeHash: " mem-b " },
    skillWhisperer: { recipeHash: "skill-b", minScore: 0.1 },
    expectationsWhisperer: { enabled: false },
  });
  const skill = { name: "deploy", description: "Use deploy for release workflows.", path: "/skills/deploy/SKILL.md" };
  Object.defineProperty(plugin.runtime, "getMemorySearchManager", {
    value: async () => ({ manager: {
      async searchCandidates() {
        return [{ path: "qmd://memory/release.md", startLine: 1, endLine: 2, score: 0.4, snippet: "Release steps", source: "memory",
          corpus: "memory", citation: "memory/release.md#L1-L2" }];
      },
    } }),
  });
  t.mock.method(plugin.runtime, "searchSkills", async () => [{ ...skill, score: 0.9 }]);
  t.mock.method(plugin.runtime, "listSkills", async () => [skill]);
  Object.defineProperty(plugin.runtime, "resolveSkillPath", { value: (_params: unknown, path: string) => path });

  const context = { agentId: "bill", config: {}, sessionKey: "agent:bill:main", sessionId: "s-1", runId: "run-1" } as OpenClawPluginToolContext;
  const search = parseJsonResult(await plugin.tools.get("memory_search")!(context)!.execute("call-1",
    { bm25Query: "release", vectorQuery: "How do we release?" }));
  assert.equal((search.results as unknown[]).length, 1);
  const whispered = await plugin.prompt({ prompt: "Deploy this release", messages: [] },
    { trigger: "user", agentId: "bill", sessionKey: "agent:bill:main", sessionId: "s-1", runId: "run-2" });
  assert.match(whispered?.appendContext ?? "", /name="deploy"/u);
  await plugin.stop(); // Flushes the recall-ledger writer.

  const db = new DatabaseSync(plugin.dbPath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT source, recipe_hash FROM recall_queries").all().map(row => ({ ...row })),
      [{ source: "tool", recipe_hash: "mem-b" }]);
    assert.equal(db.prepare("SELECT chat_type FROM recall_queries WHERE source='tool'").get()?.chat_type, "direct",
      "toolOrigin infers the untyped main DM session agent:<id>:main as direct");
    assert.deepEqual(db.prepare("SELECT recipe_hash FROM skill_routing_events").all().map(row => row.recipe_hash), ["skill-b"]);
  } finally { db.close(); }

  const store = new WorkStore(plugin.dbPath);
  try {
    const pass = await runOutcomeLedgerPass({ agentId: "bill", owner: "integration", workStore: store, now: () => Date.now() + 3_600_000 });
    assert.equal(pass.status, "ok", JSON.stringify(pass));
  } finally { store.close(); }
  const outcomes = await plugin.cli("outcomes", "--agent", "bill");
  assert.deepEqual(Object.keys(outcomes.byRecipe as object).sort(), ["mem-b", "skill-b"]);
  assert.equal((await plugin.cli("outcomes", "--agent", "bill", "--recipe", "skill-b")).totalOutcomes, 1);
});

/* ───────────── Pillar 1 integration: Brightness A/B recipes and Memory Crystals ───────────── */

type JudgeBody = { state?: [{ candidates: [{ excerpt: string }] }] };
/** Decision endpoint stand-in: each candidate's usefulness by excerpt. */
function judgeByExcerpt(t: TestContext, usefulness: (excerpt: string) => number) {
  return t.mock.method(globalThis, "fetch", async (...[, init]: Parameters<typeof fetch>) => {
    const excerpt = (JSON.parse(String(init?.body)) as JudgeBody).state?.[0].candidates[0].excerpt ?? "";
    return Response.json({ model: "liquid/d1.2-ultra-20261116", answers: { memory_0: { type: "noul", noul: usefulness(excerpt) } } });
  });
}
const memoryEntries = (result: { appendContext: string } | undefined) => {
  const payload = result?.appendContext.match(/^<unblock_memory>\n<memory>\n([^]*)\n<\/memory>\n<\/unblock_memory>$/u)?.[1];
  assert.ok(payload, result?.appendContext);
  return JSON.parse(payload) as Record<string, unknown>[];
};

test("integration: brightness outcome_v1 re-orders live Memory Whisperer finalists and stamps brightness:outcome_v1 on recall_queries", async t => {
  judgeByExcerpt(t, excerpt => excerpt.startsWith("Alpha") ? 0.92 : 0.9);
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }],
    decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
    recallLedger: { enabled: true },
    // One-line A/B arm flip: no recipeHash set, so the recipe labels its own exposures.
    memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "legacy", api: { endpoint: "" }, brightness: { recipe: "outcome_v1" } },
    expectationsWhisperer: { enabled: false },
  });
  const alpha = "qmd://memory/alpha.md", beta = "qmd://memory/beta.md";
  Object.defineProperty(plugin.runtime, "getMemorySearchManager", {
    value: async () => ({ manager: {
      async searchCandidates() {
        return [
          { path: alpha, startLine: 1, endLine: 2, score: 0.5, snippet: "Alpha: the release train leaves Tuesday", source: "memory",
            corpus: "memory", citation: "memory/alpha.md#L1-L2" },
          { path: beta, startLine: 1, endLine: 2, score: 0.4, snippet: "Beta: the release train moved to Thursday", source: "memory",
            corpus: "memory", citation: "memory/beta.md#L1-L2" },
        ];
      },
    } }),
  });
  // Outcome Ledger evidence: Beta helped recent turns, Alpha hurt one.
  const store = new WorkStore(plugin.dbPath);
  try {
    const ledger = new OutcomeLedgerStore(store.db);
    const insert = ledger.db.prepare(`INSERT INTO memory_outcomes
      (id,agent_id,subject_kind,subject_id,verdict,confidence,evidence_turn_id,signals_json,measured_at)
      VALUES (?,'bill','memory_hit',?,?,1,'turn','{}',?)`);
    insert.run("o-1", beta, "helped", Date.now() - 3_600_000);
    insert.run("o-2", beta, "helped", Date.now() - 7_200_000);
    insert.run("o-3", alpha, "hurt", Date.now() - 3_600_000);
  } finally { store.close(); }

  const result = await plugin.prompt({ prompt: "When does the release train leave?", messages: [] }, channelTurn("bright-1"));
  assert.deepEqual(memoryEntries(result).map(entry => entry.source), [beta, alpha],
    "Beta (usefulness 0.90, helped) now outranks Alpha (usefulness 0.92, hurt)");
  await plugin.stop(); // Flushes the recall-ledger writer.

  const db = new DatabaseSync(plugin.dbPath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT source, recipe_hash, outcome FROM recall_queries").all().map(row => ({ ...row })),
      [{ source: "whisperer", recipe_hash: "brightness:outcome_v1", outcome: "emitted" }]);
    const hits = db.prepare(`SELECT source_path, pre_brightness_rank, final_rank, brightness_score, brightness_boost,
      emotion_salience, emotion_bonus FROM recall_hits WHERE disposition='emitted' ORDER BY final_rank`).all();
    assert.deepEqual(hits.map(row => [row.source_path, row.pre_brightness_rank, row.final_rank]), [[beta, 2, 1], [alpha, 1, 2]]);
    assert.ok(Number(hits[0]!.brightness_score) > 0);
    assert.ok(Number(hits[1]!.brightness_score) < 0);
    for (const hit of hits) {
      assert.equal(hit.brightness_boost, Number(hit.brightness_score) * 0.08);
      assert.equal(hit.emotion_salience, null);
      assert.equal(hit.emotion_bonus, null);
    }
  } finally { db.close(); }
});

test("integration: an active crystal is whispered on a matching turn, counts its hit, and never crosses corpora or audiences", async t => {
  const fetch = judgeByExcerpt(t, () => 0.95);
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }, { name: "knowledge", kind: "files", paths: ["KNOWLEDGE.md"] }],
    decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
    recallLedger: { enabled: false },
    memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "legacy", api: { endpoint: "" }, crystalMaxHints: 0 },
    expectationsWhisperer: { enabled: false },
  });
  Object.defineProperty(plugin.runtime, "getMemorySearchManager", {
    value: async () => ({ manager: { async searchCandidates() { return []; } } }),
  });
  const channelAudience = deepThoughtAudienceKey({ agentId: "bill", sessionKey: CHANNEL_SESSION, provider: "slack", accountId: "workspace" })!;
  const otherAudience = deepThoughtAudienceKey({ agentId: "bill", sessionKey: "agent:bill:slack:channel:c0other", provider: "slack",
    accountId: "workspace" })!;
  const crystals = new MemoryCrystalsStore(plugin.dbPath);
  const member = (path: string, corpus = "memory") => ({ corpus, sourcePath: path, docHash: `doc-${path}`, chunkPos: 0, chunkLen: 40,
    quoteSha256: "a".repeat(64) });
  const put = (id: string, audienceKey: string, corpora: string[], extra: { tier?: "stm" | "ltm"; title?: string; summary?: string } = {}) =>
    crystals.upsertCrystal({ id, agentId: "bill", audienceKey, corpora, inputDigest: `digest-${id}`, tier: extra.tier ?? "stm",
      title: extra.title ?? "Acme launch checklist owner",
      summary: extra.summary ?? "Mira owns the Acme launch checklist and signs off QA before launch.",
      members: corpora.map(corpus => member(`qmd://${corpus}/launch.md`, corpus)) });
  try {
    put("c-workspace", "workspace", ["memory"], { tier: "ltm" });
    put("c-channel", channelAudience, ["memory"], { title: "Acme launch checklist in this channel" });
    put("c-knowledge", "workspace", ["memory", "knowledge"]); // draws on a corpus this whisperer may not read
    put("c-other-channel", otherAudience, ["memory"]); // another channel's audience
    put("c-retired", "workspace", ["memory"]);
    crystals.retireCrystal("c-retired", "bill");
    put("c-unrelated", "workspace", ["memory"], { title: "Office plants watering rota", summary: "Ferns are watered every Monday." });
  } finally { crystals.close(); }
  const hits = () => {
    const db = new DatabaseSync(plugin.dbPath, { readOnly: true });
    try {
      return Object.fromEntries(db.prepare("SELECT id, hit_count FROM memory_crystals ORDER BY id").all().map(row => [row.id, row.hit_count]));
    } finally { db.close(); }
  };
  using lock = new DatabaseSync(plugin.dbPath);
  lock.exec("BEGIN IMMEDIATE");
  const turn = { prompt: "Who owns the Acme launch checklist?", messages: [] };

  const result = await plugin.prompt(turn, channelTurn("crystal-1"));
  const entries = memoryEntries(result);
  assert.deepEqual(entries.map(entry => entry.source), ["memory_crystal:c-workspace", "memory_crystal:c-channel"],
    "only this channel's and workspace crystals over allowed corpora, LTM first");
  assert.deepEqual(entries[0], { source: "memory_crystal:c-workspace", tier: "ltm", title: "Acme launch checklist owner",
    summary: "Mira owns the Acme launch checklist and signs off QA before launch.", revision: 1 });
  assert.deepEqual(await plugin.prompt(turn, channelTurn("crystal-1")), result);

  // Per-session cooldown: the same session does not see the same crystals again right away.
  assert.equal(await plugin.prompt(turn, channelTurn("crystal-2")), undefined);
  // A DM sees only the shared workspace crystal, never the channel's.
  const dm = await plugin.prompt(turn, { trigger: "user", agentId: "bill", sessionKey: "agent:bill:slack:direct:u-bob", sessionId: "s-dm",
    runId: "crystal-dm", messageProvider: "slack", accountId: "workspace", senderId: "U-bob" });
  assert.deepEqual(memoryEntries(dm).map(entry => entry.source), ["memory_crystal:c-workspace"]);
  const tick = performance.now();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(performance.now() - tick < DEFAULTS.sqlite.hotPathBusyTimeoutMs, "finalized accounting must not wait on the gateway");
  lock.exec("ROLLBACK");
  await plugin.stop(); // The host must flush crystal-only work, even with the recall ledger disabled.
  assert.deepEqual(hits(), { "c-channel": 1, "c-knowledge": 0, "c-other-channel": 0, "c-retired": 0, "c-unrelated": 0, "c-workspace": 2 });
  assert.equal(lock.prepare("SELECT name FROM sqlite_schema WHERE name='recall_queries'").get(), undefined);
  assert.equal(fetch.mock.callCount(), 0, "crystal matching is local: zero model calls");
});

test("integration: published \"extracted\" in memoryWhisperer.corpora whispers extracted facts, derived observations and crystals grounded in it", async t => {
  judgeByExcerpt(t, () => 0.95);
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }, { name: "sessions", kind: "sessions", chatTypes: ["channel"] }],
    extraction: { enabled: true, publish: true, chatTypes: ["channel"] },
    decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
    memoryWhisperer: { enabled: true, corpora: ["memory", "extracted"], mode: "legacy", api: { endpoint: "" } },
    expectationsWhisperer: { enabled: false },
  });
  const searched: (readonly string[] | undefined)[] = [];
  const factText = "Mira owns the Acme launch checklist.";
  const extraction = new ExtractionStore(plugin.dbPath);
  const sourceSession = { sessionId: "s-source", sessionKey: CHANNEL_SESSION, chatType: "channel" as const, startedAt: 1000 };
  const owner = extraction.claim(false, 0)!;
  let path: string;
  try {
    extraction.checkpoint(sourceSession, owner);
    extraction.commit({ session: sourceSession, expected: null, cursor: "c1", context: [], owner, version: "test",
      accepted: [{ proposal: { text: factText, replaces: null, evidence: [{ messageId: "m", quote: factText }] },
        observedAt: 2000, judgment: {} }] });
    path = extractedPath(extraction.records()[0]!);
  } finally { extraction.release(owner); extraction.close(); }
  const uri = `qmd://${EXTRACTED_COLLECTION}/${path}`;
  const index = await createStore({ dbPath: join(dirname(plugin.dbPath), "index.sqlite"),
    config: { collections: { [EXTRACTED_COLLECTION]: { projected: true } } } });
  try { await index.upsertDocument(EXTRACTED_COLLECTION, path, factText); }
  finally { await index.close(); }
  const collectionGenerations = await plugin.runtime.committedCollectionGenerations(
    { cfg: { agents: { entries: { bill: {} } } }, agentId: "bill" }, ["extracted"]);
  assert.ok(collectionGenerations);
  Object.defineProperty(plugin.runtime, "getMemorySearchManager", {
    value: async () => ({ manager: {
      currentCollectionGenerations: () => collectionGenerations,
      async searchCandidates(_queries: unknown, options: { corpora?: readonly string[] }) {
        searched.push(options.corpora);
        return [{ path: uri, startLine: 1, endLine: 1, score: 0.4,
          snippet: "Extracted fact: Mira signs off the Acme launch checklist.", source: "memory", corpus: "extracted",
          citation: `${uri}#L1-L1` }];
      },
    } }),
  });
  const toolIdentity = { agentId: "bill", sessionKey: CHANNEL_SESSION, provider: "slack", accountId: "workspace", senderId: "U-alice" };
  const store = new DeepThoughtStore(plugin.dbPath);
  const saved = store.saveDerivedObservation({ agentId: "bill", question: "Who owns the Acme launch checklist?",
    audienceKey: deepThoughtAudienceKey(toolIdentity)!, corpora: ["extracted"], collectionGenerations,
    answer: factText, confidence: "high", citations: [{ source: uri, quote: "Mira" }] });
  store.close();
  const crystals = new MemoryCrystalsStore(plugin.dbPath);
  try {
    crystals.upsertCrystal({ id: "c-extracted", agentId: "bill", audienceKey: "workspace", corpora: ["extracted"], inputDigest: "d-x",
      tier: "stm", title: "Acme launch checklist owner", summary: "Mira owns the Acme launch checklist and signs off QA.",
      members: [{ corpus: "extracted", sourcePath: uri, docHash: "doc-x", chunkPos: 0, chunkLen: 40,
        quoteSha256: "a".repeat(64) }] });
  } finally { crystals.close(); }

  const entries = memoryEntries(await plugin.prompt({ prompt: "Who owns the Acme launch checklist?", messages: [] }, channelTurn("x-1")));
  assert.deepEqual(entries.map(entry => entry.source), [
    `derived_observation:${saved.id}`, "memory_crystal:c-extracted", uri,
  ], "a synthesis, a crystal and a raw fact all grounded in the published extracted corpus");
  assert.ok(searched.length > 0 && searched.every(corpora => corpora?.includes("extracted")), JSON.stringify(searched));
  // The same matching synthesis can never hold a ready crystal or raw fact at the delivery boundary.
  const stalled = t.mock.method(plugin.runtime, "committedCollectionGenerations", () => new Promise(() => {}));
  const ready = memoryEntries(await plugin.prompt({ prompt: "Who owns the Acme launch checklist?", messages: [] },
    { ...channelTurn("x-2"), sessionId: "new-build" }));
  assert.deepEqual(ready.map(entry => entry.source), ["memory_crystal:c-extracted", uri]);
  assert.equal(stalled.mock.callCount(), 1);
});

/* ───────────── Fallback-search telemetry: turns joined to manual memory tool calls ───────────── */

test("integration: memory_search / memory_get calls join their turn's source, whisperer state and recipe without changing tool output", async t => {
  let useful = true;
  judgeByExcerpt(t, () => useful ? 0.95 : 0.05);
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }],
    decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
    recallLedger: { enabled: true, fallbackPreviewMaxChars: 60 },
    memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "legacy", api: { endpoint: "" }, brightness: { recipe: "actr_v1" } },
    whispererTriggers: { cron: ["memory"] },
    expectationsWhisperer: { enabled: false },
  });
  const launch = "qmd://memory/launch.md";
  const read = { status: "ok", path: launch, from: 1, lines: 1, text: "Mira owns the Acme launch checklist." };
  Object.defineProperty(plugin.runtime, "getMemorySearchManager", {
    value: async () => ({ manager: {
      async searchCandidates() {
        return [{ path: launch, startLine: 1, endLine: 1, score: 0.5, snippet: "Mira owns the Acme launch checklist.", source: "memory",
          corpus: "memory", citation: "memory/launch.md#L1-L1" }];
      },
      async readFile() { return read; },
    } }),
  });
  const turn = (prompt: string) => ({ prompt, messages: [] });
  const tool = (name: string, ids: { sessionKey: string; sessionId?: string; runId?: string }) =>
    plugin.tools.get(name)!({ agentId: "bill", config: {}, ...ids } as OpenClawPluginToolContext)!;
  const search = { bm25Query: "Acme launch owner", vectorQuery: "Who owns the Acme launch checklist? api_key=sk-live0123456789abcdef" };

  // Interactive, injected: the whisper already carried the launch note, yet the agent searched anyway (a miss pair).
  const interactive = { sessionKey: "agent:bill:slack:channel:c0launch", sessionId: "s-a", runId: "run-a" };
  const whispered = await plugin.prompt(turn("Who owns the Acme launch checklist?"), { trigger: "user", agentId: "bill", ...interactive });
  assert.deepEqual(memoryEntries(whispered).map(entry => entry.source), [launch]);
  const found = parseJsonResult(await tool("memory_search", interactive).execute("call-a1", search));
  // Tool output is exactly the public search payload: no telemetry fields ride along.
  assert.deepEqual(Object.keys(found).sort(), ["minUsefulnessApplied", "rankingMode", "results", "scoreMeaning"]);
  assert.deepEqual((found.results as { path: string; score: number }[]).map(hit => [hit.path, hit.score]), [[launch, 0.95]]);
  assert.deepEqual(parseJsonResult(await tool("memory_get", interactive).execute("call-a2", { path: launch })), read);

  // Interactive, skipped: the whisperer judged the turn and emitted nothing.
  useful = false;
  const direct = { sessionKey: "agent:bill:slack:direct:u-bob", sessionId: "s-b", runId: "run-b" };
  assert.equal(await plugin.prompt(turn("Who owns the Acme launch checklist?"), { trigger: "user", agentId: "bill", ...direct }), undefined);
  assert.deepEqual(parseJsonResult(await tool("memory_search", direct).execute("call-b1", search)).results, []);

  // Cron, skipped (memory admitted on cron by whispererTriggers); the prompt rebuild of the same run is not a new turn.
  const cron = { sessionKey: "agent:bill:cron:daily-calendar", sessionId: "s-c", runId: "run-c" };
  const cronTurn = turn("[cron:daily-calendar Calendar] Search memory first for today's Acme launch meetings");
  await plugin.prompt(cronTurn, { trigger: "cron", agentId: "bill", ...cron });
  await plugin.prompt(cronTurn, { trigger: "cron", agentId: "bill", ...cron });
  await tool("memory_search", cron).execute("call-c1", search);

  // Subagent, not_run: Memory Whisperer is not admitted on the subagent surface by default.
  const subagent = { sessionKey: "agent:bill:subagent:abc", sessionId: "s-d", runId: "run-d" };
  await plugin.prompt(turn("Look up the Acme launch owner"), { trigger: "user", agentId: "bill", ...subagent });
  await tool("memory_search", subagent).execute("call-d1", search);
  // No observed turn at all: still counted, attributed to the session's own cues.
  await tool("memory_get", { sessionKey: "agent:bill:main", runId: "orphan" }).execute("call-e1", { path: launch });
  await plugin.stop(); // Flushes the recall-ledger writer.

  const db = new DatabaseSync(plugin.dbPath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare(`SELECT run_id, turn_source, whisperer_state, recipe_hash, injected_paths_json FROM recall_turns
      ORDER BY run_id`).all().map(row => ({ ...row })), [
      { run_id: "run-a", turn_source: "interactive", whisperer_state: "injected", recipe_hash: "brightness:actr_v1",
        injected_paths_json: JSON.stringify([launch]) },
      { run_id: "run-b", turn_source: "interactive", whisperer_state: "skipped", recipe_hash: "brightness:actr_v1", injected_paths_json: null },
      { run_id: "run-c", turn_source: "cron", whisperer_state: "skipped", recipe_hash: "brightness:actr_v1", injected_paths_json: null },
      { run_id: "run-d", turn_source: "subagent", whisperer_state: "not_run", recipe_hash: "brightness:actr_v1", injected_paths_json: null },
    ]);
    const events = db.prepare(`SELECT f.run_id, f.tool, f.turn_source, f.whisperer_state, f.recipe_hash, f.query_preview, f.result_count,
      f.whisperer_paths_json, f.result_paths_json, t.run_id AS linked_run_id
      FROM fallback_search_events f LEFT JOIN recall_turns t ON t.event_key = f.turn_event_key
      ORDER BY f.event_key`).all().map(row => ({ ...row }));
    assert.deepEqual(events.map(row => [row.run_id, row.tool, row.turn_source, row.whisperer_state, row.result_count]), [
      ["orphan", "memory_get", "interactive", "not_run", 1],
      ["run-a", "memory_get", "interactive", "injected", 1],
      ["run-a", "memory_search", "interactive", "injected", 1],
      ["run-b", "memory_search", "interactive", "skipped", 0],
      ["run-c", "memory_search", "cron", "skipped", 0],
      ["run-d", "memory_search", "subagent", "not_run", 0],
    ]);
    assert.deepEqual(events.map(row => row.linked_run_id), [null, "run-a", "run-a", "run-b", "run-c", "run-d"]);
    const miss = events.find(row => row.run_id === "run-a" && row.tool === "memory_search")!;
    assert.deepEqual([miss.whisperer_paths_json, miss.result_paths_json], [JSON.stringify([launch]), JSON.stringify([launch])]);
    assert.ok(events.every(row => row.recipe_hash === "brightness:actr_v1"));
    for (const row of events.filter(row => row.tool === "memory_search")) {
      const preview = String(row.query_preview);
      assert.ok(Array.from(preview).length <= 60, preview);
      assert.doesNotMatch(preview, /sk-live|0123456789abcdef/u, "secrets never reach the local preview");
      assert.match(preview, /^Who owns the Acme launch checklist\?/u);
    }
    assert.equal(events.find(row => row.tool === "memory_get")?.query_preview, launch);
    // recall_queries keeps its own recipe contract: memory_search never carries the whisperer's brightness label.
    assert.ok(db.prepare("SELECT recipe_hash FROM recall_queries WHERE source='tool'").all().every(row => row.recipe_hash === "default"));
  } finally { db.close(); }
});

test("integration: turn and memory tool rows carry the host sender locally, so person erasure reaches them; a rejected oversized query is never kept", async t => {
  judgeByExcerpt(t, () => 0.95);
  const plugin = await integrationPlugin(t, {
    corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }],
    decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
    recallLedger: { enabled: true, fallbackPreviewMaxChars: 0 },
    memoryWhisperer: { enabled: true, corpora: ["memory"], mode: "legacy", api: { endpoint: "" } },
    expectationsWhisperer: { enabled: false },
  });
  const launch = "qmd://memory/launch.md";
  Object.defineProperty(plugin.runtime, "getMemorySearchManager", {
    value: async () => ({ manager: {
      async searchCandidates() {
        return [{ path: launch, startLine: 1, endLine: 1, score: 0.5, snippet: "Mira owns the Acme launch checklist.", source: "memory",
          corpus: "memory", citation: "memory/launch.md#L1-L1" }];
      },
      async readFile() { return { status: "ok", path: launch, from: 1, lines: 1, text: "Mira owns the Acme launch checklist." }; },
    } }),
  });
  const ids = { sessionKey: "agent:bill:slack:direct:u-asker", sessionId: "s-asker", runId: "run-asker" };
  await plugin.prompt({ prompt: "Who owns the Acme launch checklist?", messages: [] },
    { trigger: "user", agentId: "bill", ...ids, messageProvider: "Slack", accountId: "Default", senderId: "U-ASKER" });
  const tool = (name: string) => plugin.tools.get(name)!({ agentId: "bill", config: {}, ...ids, messageChannel: "slack",
    agentAccountId: "default", requesterSenderId: "U-ASKER" } as OpenClawPluginToolContext)!;
  await tool("memory_get").execute("call-get", { path: launch });
  // Over the explicit-input budget: rejected before any capture, so the private text never lands in the local preview.
  const marker = "PRIVATE-MARKER-7f3a";
  await assert.rejects(tool("memory_search").execute("bm25-over-backend-contract", {
    bm25Query: "k".repeat(12_001), vectorQuery: "Acme launch owner" }), /bm25Query exceeds QMD's 12000-character limit/u);
  await assert.rejects(tool("memory_search").execute("call-oversized", {
    bm25Query: "Acme launch owner", vectorQuery: `${marker} ${"x".repeat(24_001)}` }), /vectorQuery exceeds QMD's 12000-character limit/u);
  await plugin.stop(); // Flushes the recall-ledger writer.

  const db = new DatabaseSync(plugin.dbPath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT provider, account_id, sender_id FROM recall_turns").all().map(row => ({ ...row })),
      [{ provider: "slack", account_id: "default", sender_id: "U-ASKER" }]);
    const events = db.prepare(`SELECT tool, provider, account_id, sender_id, query_preview FROM fallback_search_events
      ORDER BY event_key`).all().map(row => ({ ...row }));
    assert.deepEqual(events, [
      { tool: "memory_get", provider: "slack", account_id: "default", sender_id: "U-ASKER", query_preview: launch },
      { tool: "memory_search", provider: "slack", account_id: "default", sender_id: "U-ASKER", query_preview: null },
      { tool: "memory_search", provider: "slack", account_id: "default", sender_id: "U-ASKER", query_preview: null },
    ], "rejected searches are still counted, without their query text");
    for (const table of ["fallback_search_events", "recall_queries", "recall_turns"]) {
      assert.doesNotMatch(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()), new RegExp(marker, "u"), table);
    }
  } finally { db.close(); }

  const purged = purgeRecallPerson(plugin.dbPath, { provider: "slack", accountId: "default", senderId: "U-ASKER" });
  assert.deepEqual([purged.turns, purged.fallbackSearches], [1, 3]);
  const after = new DatabaseSync(plugin.dbPath, { readOnly: true });
  try {
    for (const table of ["recall_turns", "fallback_search_events"]) {
      assert.equal(Number(after.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n), 0, table);
    }
  } finally { after.close(); }
});

test("disablePlanCompletionCheck registers before_agent_finalize only when enabled and skips native codex relays", () => {
  const register = (pluginConfig: Record<string, unknown>) => {
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const api = {
      config: {},
      registrationMode: "full",
      pluginConfig: { steward: { enabled: false }, ...pluginConfig },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
      registerCli() {},
      registerService() {},
      registerGatewayMethod() {},
      registerMemoryCapability() {},
      registerTool() {},
    } as unknown as OpenClawPluginApi;
    registerUnblockMemory(api);
    return hooks;
  };

  assert.equal(register({}).get("before_agent_finalize"), undefined, "hook is not registered by default");
  assert.equal(register({ disablePlanCompletionCheck: false }).get("before_agent_finalize"), undefined);

  const enabled = register({ disablePlanCompletionCheck: true }).get("before_agent_finalize") ?? [];
  assert.equal(enabled.length, 1);
  const handler = enabled[0]!;
  assert.deepEqual(
    handler({ provider: "anthropic", model: "claude-opus-5-5", messages: [], stopHookActive: false }, {}),
    { action: "finalize", reason: "unblock-memory disablePlanCompletionCheck" },
  );
  assert.deepEqual(
    handler({ provider: "codex", turnId: "turn-1", stopHookActive: false }, {}),
    { action: "continue" },
  );
});
