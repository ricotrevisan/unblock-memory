import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import ts from "typescript";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createStore } from "@unblocklabs/qmd";
import { Value } from "typebox/value";
import { eventually, oodaMemory } from "./fixtures/ooda-memory.js";
import { record } from "../src/guards.js";

test("the emitted OODA module graph, including lazy worker entry points, is OpenClaw-free", () => {
  const seen = new Set<string>();
  function walk(file: URL) {
    if (seen.has(file.href)) return;
    seen.add(file.href);
    const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    function follow(specifier: ts.Node | undefined) {
      if (!specifier || !ts.isStringLiteralLike(specifier)) return;
      assert.doesNotMatch(specifier.text, /^openclaw(?:\/|$)/u, file.pathname);
      if (specifier.text.startsWith(".") && /\.[jt]s$/u.test(specifier.text)) {
        walk(new URL(specifier.text.replace(/\.ts$/u, ".js"), file));
      }
    }
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) follow(node.moduleSpecifier);
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) follow(node.arguments[0]);
      if (ts.isNewExpression(node) && node.expression.getText(ast) === "URL" &&
          node.arguments?.[1]?.getText(ast) === "import.meta.url") follow(node.arguments[0]);
      // Also reject SDK alias lists and constants passed to computed imports.
      if (ts.isStringLiteralLike(node) && node.text.startsWith("openclaw/")) follow(node);
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  walk(new URL("../dist/src/ooda-plugin.js", import.meta.url));
  walk(new URL("../dist/src/ooda-cli.js", import.meta.url));
  // These workers also run under plain Node without host SDK aliases.
  walk(new URL("../dist/src/inside-out-store.js", import.meta.url));
  walk(new URL("../dist/src/session-sync-worker.js", import.meta.url));
  walk(new URL("../dist/src/response-episodes-worker.js", import.meta.url));
});

test("compiled OODA entry registers with both host SDKs blocked", () => {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { createRequire, registerHooks } from "node:module";
    const require = createRequire(import.meta.url);
    assert.equal(require.resolve("@unblocklabs/unblock-memory/defaults.json"), require.resolve("./defaults.json"));
    assert.equal(require.resolve("@unblocklabs/unblock-memory/ooda"), require.resolve("./dist/src/ooda-plugin.js"));

    registerHooks({ resolve(specifier, context, nextResolve) {
      if (/^(openclaw|@unblocklabs\\/ooda-sdk)(\\/|$)/u.test(specifier)) {
        throw new Error("Blocked host SDK: " + specifier);
      }
      return nextResolve(specifier, context);
    } });
    await assert.rejects(import("openclaw/plugin-sdk/routing"), /Blocked host SDK/);
    const { default: plugin } = await import("./dist/src/ooda-plugin.js");
    const { default: entry } = await import("@unblocklabs/unblock-memory/ooda");
    const { default: manifest } = await import("@unblocklabs/unblock-memory/ooda.plugin.json", { with: { type: "json" } });
    assert.equal(plugin, entry);
    assert.deepEqual(plugin.manifest, manifest);
    const tools = new Set(), services = new Set(), contributors = new Set();
    await plugin.register({
      host: { pluginConfig: {}, agentId: "cold", agentName: "Cold", stateDir: ".", workspace: ".",
        registerRpc() {}, logger: { debug() {}, info() {}, warn() {}, error() {} },
        transcripts: { agentId: "cold", dbPath: "./ooda.db", readerModuleUrl: "file:///not-opened.mjs" } },
      registerTool: tool => tools.add(tool.name),
      registerService: service => services.add(service.id),
      registerWakeContributor: contributor => contributors.add(contributor.id),
    });
    assert.equal(tools.size, 21);
    assert.equal(contributors.size, 1);
    assert.equal(manifest.minSdkMinor, 4);
    assert.deepEqual(manifest.skills, ["./skills"]);
    assert.ok(services.has("unblock-memory-sync"));
    assert.ok(contributors.has("unblock-memory-whisperers"));
  `], { cwd: new URL("..", import.meta.url), timeout: 15_000 });
});

test("all OODA tools publish object-root MCP schemas with stable reloadable limits", async t => {
  const h = await oodaMemory(t, { people: { enabled: true, whisperer: { maxChars: 5 } } });
  assert.equal(h.tools.size, 21);
  const listedTools = () => [...h.tools.values()].map(({ name, description, parameters: inputSchema }) =>
    ({ name, description, inputSchema }));
  const list = listedTools();
  const serialized = JSON.stringify({ tools: list });
  ListToolsResultSchema.parse(JSON.parse(serialized));
  for (const { name, inputSchema: schema } of list) {
    assert.equal(schema.type, "object", name);
    assert.ok(schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties), name);
    for (const keyword of ["anyOf", "oneOf", "allOf", "not"]) assert.equal(Object.hasOwn(schema, keyword), false, `${name} ${keyword}`);
  }
  const draft = { personId: "missing", draft: { blurb: "An exact test blurb.", citations: [{ path: "qmd://memory/MEMORY.md", from: 1, lines: 1 }] } };
  const primer = h.tools.get("memory_people_prime")!;
  assert.equal(Value.Check(primer.parameters, draft), true);
  await h.service.start();
  await h.service.onConfigReload?.({ ...h.host.pluginConfig, people: { enabled: true, whisperer: { maxChars: 10 } } });
  assert.equal(JSON.stringify({ tools: listedTools() }), serialized);
  assert.equal(Value.Check(primer.parameters, draft), true, "the transport accepts a draft above the reloaded handler limit");
  const result = await h.registry.execute(primer.name, draft, h.main.context);
  assert.equal(result.isError, true);
  assert.match(String(result.details?.error), /10 characters/u);
});

test("flat OODA schemas defer exact argument alternatives to handlers", async t => {
  const h = await oodaMemory(t, { people: { enabled: true } });
  await h.service.start();
  const invalid: [string, Record<string, unknown>, RegExp][] = [
    ["memory_search", { bm25Query: "cobalt" }, /query or both bm25Query and vectorQuery/u],
    ["memory_people_inspect", { view: "person" }, /Invalid memory_people_inspect arguments/u],
    ["memory_people_update", { action: "set_injection", personId: "one" }, /Invalid memory_people_update arguments/u],
  ];
  for (const [name, input, error] of invalid) {
    assert.equal(Value.Check(h.tools.get(name)!.parameters, input), true, name);
    const result = await h.registry.execute(name, input, h.main.context);
    assert.equal(result.isError, true, name);
    assert.match(String(result.details?.error), error, name);
  }
});

test("OODA memory_search can restrict session hits to internal conversations", async t => {
  const h = await oodaMemory(t);
  const internal = h.commit("internal:daily", { ...h.main.context.principal, chatType: "internal",
    medium: "internal", accountId: "system", channelId: "daily", threadId: undefined }, "Internal cobalt lantern.");
  await h.service.start();
  await h.sync();
  const input = { query: "cobalt", corpora: ["sessions"], limit: 10 };
  const all = (await h.call("memory_search", input)).results as { session: { sessionId: string } }[];
  assert.ok(all.some(hit => hit.session.sessionId === h.main.context.sessionId));
  assert.ok(all.some(hit => hit.session.sessionId === internal.context.sessionId));
  const filtered = (await h.call("memory_search", { ...input, sessionFilter: { chatType: "internal" } })).results as typeof all;
  assert.deepEqual([...new Set(filtered.map(hit => hit.session.sessionId))], [internal.context.sessionId]);
});

test("legacy import preserves Bill's separate index and reloads legacy recall settings without re-importing", async t => {
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    const model = "liquid/d1.2-ultra-20261116";
    if (String(url).endsWith("/v1/extractions")) return Response.json({ model, answers: { topics: { type: "list", value: [] } } });
    const questions = record(record(JSON.parse(String(init?.body)))?.questions) ?? {};
    return Response.json({ model, answers: Object.fromEntries(Object.keys(questions).map(key => [key, { type: "noul", noul: 0.99 }])) });
  });
  const h = await oodaMemory(t, { decisionModel: { apiKey: "test-decision-token", endpoint: "https://example.invalid/v1/decisions" } });
  writeFileSync(join(h.workspace, "MEMORY.md"), "# Local notes\n\nKeep a silver key at the station.\n");
  const legacy = join(h.root, "old.sqlite"), destination = join(h.root, "bill-index.sqlite");
  const source = await createStore({ dbPath: legacy });
  try {
    for (const name of ["notes", "private"]) await source.addCollection(name, { projected: true });
    await source.upsertDocument("notes", "secrets/alpha.txt", "Legacy azurite note.");
    await source.upsertDocument("private", "secret.md", "Legacy zinnia note.");
  } finally { await source.close(); }
  const before = readFileSync(legacy);
  const settings = { ...h.host.pluginConfig, indexFile: destination, legacyImport: { indexPath: legacy, collections: ["notes"] },
    sessionRecall: { scope: "thread", scopeByChatType: { direct: "all", internal: "all" } } };
  await h.service.onConfigReload?.(settings);
  const group = h.commit("slack:group:other", { ...h.main.context.principal, chatType: "group", channelId: "G2", threadId: "20" }, "Group anemone incident.");
  await h.service.start();
  await h.sync();
  const hits = async (query: string, context = h.main.context) => (await h.call("memory_search", { query }, context)).results;
  const imported = await hits("azurite") as { path: string }[];
  assert.equal(imported[0]?.path, "qmd://legacy-notes/secrets/alpha.txt");
  assert.match(String((await h.call("memory_get", { path: imported[0]!.path })).text), /Legacy azurite note/);
  assert.equal((await h.call("memory_get", { path: "qmd://legacy-notes/secrets/../secrets/alpha.txt" })).status, "not_found");
  assert.match(String((await h.call("memory_get", { path: "MEMORY.md" })).text), /silver key/);
  const citation = `${h.main.context.sessionId}:${h.main.event.seq}`;
  assert.match(String((await h.call("memory_get", { path: citation })).text), /cobalt lantern/);
  assert.equal((await h.call("memory_get", { path: citation }, group.context)).status, "not_found");
  assert.deepEqual(await hits("zinnia"), []);
  assert.deepEqual(await hits("cobalt", group.context), [], "non-overridden group remains thread-scoped");
  assert.notDeepEqual(await hits("anemone"), [], "Bill's explicit direct=all override sees the group");
  assert.ok(existsSync(destination));
  assert.ok(existsSync(join(h.state, "unblock-memory.sqlite")));
  assert.equal(existsSync(join(h.state, "qmd.sqlite")), false);
  assert.deepEqual(readFileSync(legacy), before);
  assert.equal(existsSync(legacy + "-wal"), false);

  const offline = join(h.root, "offline.sqlite");
  renameSync(legacy, offline);
  await h.service.onConfigReload?.({ ...settings, sessionRecall: { scope: "all", chatTypes: ["direct", "group", "channel", "internal"] } });
  assert.deepEqual(await hits("azurite"), imported);
  assert.notDeepEqual(await hits("cobalt", group.context), [], "reload opens the configured scope without restarting OODA");
  const wake = await h.wake("Find azurite", { runId: "legacy-recall" });
  assert.match(wake?.contextBlocks?.join("\n") ?? "", /Legacy azurite note/);
  assert.equal(h.listeners.size, 1);
  assert.equal(h.transforms.size, 1);
  const alias = join(h.root, "alias.sqlite");
  linkSync(offline, alias);
  assert.throws(() => h.service.onConfigReload?.({ ...settings, indexFile: alias,
    legacyImport: { ...settings.legacyImport, indexPath: offline } }), /must differ/);
  assert.deepEqual(readFileSync(offline), before);
});

test("service start is nonblocking; immediate stop releases subscriptions and restart sees new workspace files", async t => {
  const h = await oodaMemory(t);
  await h.service.start();
  assert.equal(existsSync(h.state), false, "start did not wait for SQLite or projection setup");
  await h.service.stop();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.transforms.size, 0);
  assert.equal((await h.call("memory_sync_status")).status, "unavailable");
  await h.service.start();
  await h.sync();
  mkdirSync(join(h.workspace, "knowledge"));
  writeFileSync(join(h.workspace, "knowledge", "tulipa.md"), "# Tulipa\n\nThe quince deployment was verified.\n");
  const found = await eventually(() => h.call("memory_search", { bm25Query: "quince", vectorQuery: "quince", corpora: ["knowledge"] }),
    r => Array.isArray(r.results) && r.results.length > 0);
  assert.match(JSON.stringify(found.results), /quince deployment/);
});

test("a malformed Pi block preserves the previous session projection without blocking another session", async t => {
  const h = await oodaMemory(t);
  await h.service.start();
  // Drain start()'s automatic startup sync so its 50ms coalesced timer cannot race with the manual sync below.
  await eventually(() => h.call("memory_sync_status"), r => r.status === "completed");
  const search = async (query: string) => (await h.call("memory_search", {
    bm25Query: query, vectorQuery: query, corpora: ["sessions"],
  })).results as { path: string }[];
  const prior = (await search("cobalt"))[0];
  assert.ok(prior);
  const { sessionId, principal } = h.main.context;
  h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: {
    message: { role: "assistant", content: [{ type: "text", text: 42 }] },
  } });
  const healthy = h.commit("slack:direct:healthy", { ...principal, userId: "U_HEALTHY", channelId: "D_HEALTHY" },
    "A separate healthy session.", false);
  for (let i = 0; i < 100; i++) h.writer.appendEvent(healthy.context.sessionId, {
    kind: "assistant", role: "assistant", payload: { text: "" },
  });
  h.writer.appendEvent(healthy.context.sessionId, { kind: "assistant", role: "assistant", payload: { text: "The marzipan shipment arrived." } });
  assert.equal((await h.call("memory_sync_sessions")).status, "started");
  const receipt = await eventually(() => h.call("memory_sync_status"), r => r.status !== "running");
  assert.equal(receipt.status, "completed", JSON.stringify(receipt));
  assert.equal(receipt.failed, 1);
  assert.equal(receipt.updated, 1);
  assert.match(String((await h.call("memory_get", { path: prior.path })).text), /cobalt lantern/);
  assert.equal((await search("marzipan")).length, 1);
});

test("Events reads render a Pi tool call only on its canonical event and preserve result correlation", async t => {
  const h = await oodaMemory(t);
  const { sessionId } = h.main.context;
  const toolCallId = "call-4815";
  const assistant = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: {
    message: { role: "assistant", content: [{ type: "text", text: "I will check." },
      { type: "toolCall", id: toolCallId, name: "lookup", arguments: { key: "lantern" } }] },
  } });
  const call = h.writer.appendEvent(sessionId, { kind: "tool_call", role: "assistant", payload: {
    toolCallId, toolName: "lookup", args: { key: "lantern" },
  } });
  const result = h.writer.appendEvent(sessionId, { kind: "tool_result", role: "tool", payload: {
    toolCallId, toolName: "lookup", text: "found",
  } });
  await h.service.start();
  const read = await h.call("memory_events_read", { sessionId, fromSeq: assistant.seq, toSeq: result.seq, includeTools: true });
  const events = read.events as Record<string, unknown>[];
  assert.deepEqual(events.map(e => e.messageId), [assistant.eventId, call.eventId, result.eventId]);
  assert.equal(events[0]?.text, "I will check.");
  assert.equal(events[0]?.toolCalls, undefined);
  assert.deepEqual(events[1]?.toolCalls, [{ toolCallId, toolName: "lookup", args: '{"key":"lantern"}' }]);
  assert.equal(events[2]?.toolCallId, toolCallId);

  h.writer.setActiveLeaf(sessionId, assistant.eventId);
  const replacement = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: { text: "I have checked." } });
  const around = await h.call("memory_events_read", { sessionId, aroundMessageId: replacement.eventId, radius: 0 });
  assert.deepEqual(around.activeRange, { fromPosition: 2, toPosition: 2 });
  const before = await h.call("memory_events_read", { sessionId, toPosition: 1, maxEvents: 1 });
  assert.deepEqual(before.activeRange, { fromPosition: 1, toPosition: 1 });
  assert.deepEqual((before.events as { messageId: string }[]).map(e => e.messageId), [assistant.eventId]);
});

test("Events metadata and single-event ranges do not hydrate an unrelated active prefix", async t => {
  const h = await oodaMemory(t);
  const { sessionId } = h.main.context;
  h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: { text: "Discarded branch." } });
  h.writer.setActiveLeaf(sessionId, h.main.event.eventId);
  const latest = h.writer.appendEvent(sessionId, { kind: "assistant", role: "assistant", payload: { text: "Current leaf." } });
  {
    // Simulate an unreadable historical payload without damaging its branch metadata.
    using db = new DatabaseSync(h.dbPath);
    assert.equal(db.prepare("UPDATE events SET payload_json=? WHERE event_id=?").run("{", h.main.event.eventId).changes, 1);
  }
  await h.service.start();
  const listed = await h.call("memory_events_sessions", { limit: 1 });
  assert.equal((listed.sessions as { sessionId: string }[])[0]?.sessionId, sessionId);
  for (const args of [{ fromSeq: latest.seq, toSeq: latest.seq }, { limit: 1 }]) {
    const read = await h.call("memory_events_read", { sessionId, ...args });
    assert.deepEqual((read.events as { messageId: string }[]).map(e => e.messageId), [latest.eventId]);
    assert.deepEqual(read.range, { fromSeq: latest.seq, toSeq: latest.seq });
  }
});
