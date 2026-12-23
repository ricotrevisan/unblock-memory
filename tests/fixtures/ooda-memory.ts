import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openOodaTranscriptReader } from "@unblocklabs/ooda-core/transcript-reader";
import type { CanonicalEvent, ConversationRecord, IngestCommitReceipt, IngestMessageInput, OodaHostContext,
  OodaService, OodaTool, OodaTranscriptReader, Principal, SessionRecord, ToolCallContext, ToolResultTransform,
  ToolExecutionResult, TranscriptCommitEvent, WakeContext, WakeContributor } from "@unblocklabs/ooda-sdk";
import plugin from "../../src/ooda-plugin.js";
import { deepFreeze } from "../helpers/steward-config.js";

type EventInput = Pick<CanonicalEvent, "kind" | "role" | "payload"> & Partial<Omit<CanonicalEvent, "sessionId" | "eventId" | "seq">>;
type Writer = {
  commitIngress(input: IngestMessageInput): IngestCommitReceipt;
  appendEvent(sessionId: string, input: EventInput): CanonicalEvent;
  setActiveLeaf(sessionId: string, eventId: string): void;
  getSessionById(id: string): SessionRecord;
  getConversation(id: string): ConversationRecord | null;
  recordOutboundIntent: OodaHostContext["recordOutboundIntent"];
  close(): void;
};
// The pinned core's public reader runs against its actual schema and writer, not a reimplemented SQLite fixture.
const { StateDb } = await import(new URL("./store/db.js", import.meta.resolve("@unblocklabs/ooda-core")).href) as {
  StateDb: new (path: string) => Writer;
};
const { ToolRegistry } = await import(new URL("./tools/registry.js", import.meta.resolve("@unblocklabs/ooda-core")).href) as {
  ToolRegistry: new (config: { permissions: { deny: [] } }) => {
    register(tool: OodaTool): void;
    registerResultTransform(transform: ToolResultTransform): () => void;
    execute(name: string, input: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolExecutionResult>;
  };
};

export async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean) {
  const deadline = Date.now() + 10_000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail("Condition did not become true: " + JSON.stringify(await read()));
}

export async function oodaMemory(t: TestContext, pluginConfig: Record<string, unknown> = {}, medium = "slack",
  hostOverrides: Partial<OodaHostContext> = {}) {
  const root = mkdtempSync(join(tmpdir(), "unblock-ooda-phase2-"));
  const workspace = join(root, "workspace"), dbPath = join(root, "ooda.db");
  mkdirSync(workspace);
  const writer = new StateDb(dbPath);
  // ooda-core pins its own SDK copy; name the reader through ours so the fixture's inferred type stays portable.
  const publicReader: Omit<OodaTranscriptReader, "agentId" | "dbPath" | "readerModuleUrl" | "getConversation" | "onCommitted" | "readActiveBranch"> &
    { readBranch: OodaTranscriptReader["readActiveBranch"]; close(): void } = openOodaTranscriptReader({ dbPath });
  const listeners = new Set<(event: TranscriptCommitEvent) => void | Promise<void>>();
  const reader: OodaTranscriptReader = {
    ...publicReader, readActiveBranch: publicReader.readBranch,
    agentId: "bill", dbPath, readerModuleUrl: new URL("./ooda-transcript-reader.mjs", import.meta.url).href,
    getConversation: id => writer.getConversation(id),
    onCommitted(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const tools = new Map<string, OodaTool>(), capabilities = new Map<string, unknown>();
  const rpcs = new Map<string, Parameters<OodaHostContext["registerRpc"]>[1]>();
  const registry = new ToolRegistry({ permissions: { deny: [] } });
  const transforms = new Set<ToolResultTransform>(), contributors: WakeContributor[] = [];
  let service: OodaService | undefined;
  const notExpected = () => assert.fail("Unexpected host operation");
  const logger = { debug() {}, info() {}, warn(message: string, fields?: Record<string, unknown>) {
    t.diagnostic(message + (fields ? " " + JSON.stringify(fields) : ""));
  }, error: notExpected };
  const host: OodaHostContext = {
    sdkApiVersion: 1, sdkMinorVersion: 4, agentId: "bill", agent: "bill", configPath: join(root, "ooda.json"), agentName: "Bill",
    workspace, stateDir: root, timezone: "UTC", defaults: { thinkingLevel: "off", autoApproveRunnerPrompts: false, claudeIdleTimeoutSec: 60 },
    pluginConfig: deepFreeze({ embeddings: false, decisionModel: { enabled: false }, syncIntervalMs: 0, ...pluginConfig }),
    logger, transcripts: reader, children: { onEvent: notExpected, setCardMessageId: notExpected },
    registerCapability: (name, capability) => { capabilities.set(name, capability); },
    capability: <T,>(name: string) => capabilities.get(name) as T | undefined,
    registerRpc: (name, handler) => { assert.equal(rpcs.has(name), false); rpcs.set(name, handler); },
    commitIngress: notExpected, dispatchTurn: notExpected, isSessionRunning: notExpected,
    steerSession: notExpected, abortSession: notExpected, executeTool: notExpected, listTools: notExpected, recordOutboundIntent: notExpected,
    ...hostOverrides,
  };
  await plugin.register({
    host, registerTool: tool => { tools.set(tool.name, tool); registry.register(tool); },
    registerService: value => { service = value; }, registerWakeContributor: value => { contributors.push(value); },
    registerToolResultTransform: transform => {
      transforms.add(transform);
      const off = registry.registerResultTransform(transform);
      return () => { off(); transforms.delete(transform); };
    },
    registerMedium: notExpected, registerRunner: notExpected, registerObservationSink: notExpected,
  });
  assert.ok(service);
  const runningService = service;
  t.after(async () => {
    try { await runningService.stop(); }
    finally {
      publicReader.close();
      writer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const principal: Principal = { medium, accountId: "work", userId: "U_MIRA", userName: "Mira",
    channelId: "D123", threadId: "1234.56", chatType: "direct", isBot: false };
  let eventCount = 0;
  const commit = (sessionKey: string, principal: Principal, text: string, emit = true, occurredAt?: number) => {
    const receipt = writer.commitIngress({ eventKey: `event:${++eventCount}`, sessionKey, principal, prompt: `Decorated: ${text}`, displayText: text, occurredAt });
    const context: ToolCallContext = { sessionKey, sessionId: receipt.sessionId, conversationId: receipt.conversationId,
      agentId: host.agentId, runId: `run-${eventCount}`, lane: "user", principal, workspace };
    assert.ok(receipt.eventId);
    const canonical = publicReader.readBranch(receipt.sessionId)?.events.at(-1);
    assert.ok(canonical);
    if (emit) for (const listener of listeners) void listener({
      ...canonical, conversationId: receipt.conversationId, principal, rewriteGeneration: writer.getSessionById(receipt.sessionId).rewriteGeneration,
    });
    return { context, event: canonical };
  };
  const main = commit(`${medium}:direct:mira`, principal, "Remember the cobalt lantern.");
  async function call(name: string, input: Record<string, unknown> = {}, ctx = main.context) {
    const tool = tools.get(name);
    assert.ok(tool, name);
    const result = await registry.execute(name, input, ctx);
    assert.equal(result.isError, undefined, result.content[0]?.type === "text" ? result.content[0].text : undefined);
    assert.ok(result.details, name);
    return result.details;
  }
  async function sync(force = false) {
    const started = await call("memory_sync_sessions", { force });
    assert.ok(started.status === "started" || started.status === "already_running", JSON.stringify(started));
    const receipt = await eventually(() => call("memory_sync_status"), r => r.status !== "running");
    assert.equal(receipt.status, "completed", JSON.stringify(receipt));
    assert.equal(receipt.failed, 0, JSON.stringify(receipt));
    return receipt;
  }
  function wakeContext(cleanUserText: string, overrides: Partial<WakeContext> = {}): WakeContext {
    return { ...main.context, prompt: "BUNDLED TEXT MUST NOT BECOME THE REQUEST", cleanUserText,
      recentEvents: publicReader.readBranch(main.context.sessionId)?.events ?? [], deadlineMs: 5_000, contextStrategy: "append",
      ...overrides };
  }
  async function wake(cleanUserText: string, overrides: Partial<WakeContext> = {}) {
    const ctx = wakeContext(cleanUserText, overrides);
    const results = await Promise.all(contributors.map(contributor => contributor.contribute(ctx)));
    const contextBlocks = results.flatMap(result => result?.contextBlocks ?? []);
    return contextBlocks.length ? { contextBlocks } : null;
  }
  async function rpc(name: string, params: Record<string, unknown> = {}, signal: AbortSignal = new AbortController().signal): Promise<unknown> {
    const handler = rpcs.get(name);
    assert.ok(handler, name);
    return handler(params, { signal });
  }
  return { root, workspace, dbPath, writer, publicReader, host, tools, registry, service: runningService, main, call, sync, wake, wakeContext, rpc, rpcs,
    listeners, capabilities, transforms, contributors, commit, state: join(root, "unblock-memory") };
}
