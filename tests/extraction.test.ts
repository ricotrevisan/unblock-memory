import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import { ErrorCodes } from "openclaw/plugin-sdk/gateway-runtime";
import { resolveConfig } from "../src/config.js";
import { DEFAULTS } from "../src/defaults.js";
import { emptyProposalDrops, EXTRACTION_INPUT_TARGET, EXTRACTION_VERSION, extractWithDecisionModel, validateExtractedMemories, type ExtractionMessage, type MemoryProposal } from "../src/extraction-model.js";
import { buildCompleteRevision, ExtractionLeaseLostError, extractionPolicyFingerprint, extractionReport, ExtractionStore, readExtractedKeys, readExtractedRecords, type ExtractionSession } from "../src/extraction-store.js";
import { extractionRunFingerprint, runExtraction } from "../src/extraction-worker.js";
import { readExtractionPage, type ExtractionPage } from "../src/extraction-source.js";
import { registerExtraction } from "../src/extraction-runtime.js";
import { registerUnblockMemory } from "../src/plugin.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { EXTRACTED_COLLECTION, extractedPath, syncExtractedIndex } from "../src/extraction-index.js";
import { QmdMemoryManager } from "../src/manager.js";
import { QmdMemoryRuntime } from "../src/runtime.js";
import { readPurgeDebt, recordPurgeDebt } from "../src/qmd-purge-debt.js";
import { resolveSource } from "../src/sources.js";
import { extractionSessions } from "../src/extraction-source.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { tempDir, type AfterContext } from "./helpers/temp-dir.js";

const session: ExtractionSession = { sessionId: "s1", sessionKey: "agent:main:slack:channel:test", chatType: "channel", startedAt: 1 };
const messages: ExtractionMessage[] = [{ id: "m1", speaker: "Bek", role: "user", text: "My favorite color is red.", timestamp: 1000 }];
const proposal: MemoryProposal = { text: "Bek's favorite color is red.", replaces: null, evidence: [{ messageId: "m1", quote: messages[0]!.text }] };
const config = (extra: object = {}) => resolveConfig({
  corpora: [{ name: "memory", kind: "files", paths: ["memory/**/*.md"] }, { name: "sessions", kind: "sessions", chatTypes: ["channel"] }],
  decisionModel: { apiKey: "test-key" }, extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0 }, ...extra });
const signal = () => new AbortController().signal;
const thresholds = config().extraction;
type ValidationParams = Parameters<typeof validateExtractedMemories>[0];
const acceptAll = async ({ proposals, thresholds }: ValidationParams) => proposals.map(() => ({
  accepted: true, reason: "judged" as const, scores: { supported: 1, useful: 1 }, thresholds,
}));
const validateOne = async ({ proposal, ...params }: Omit<ValidationParams, "proposals"> & { proposal: MemoryProposal }) =>
  (await validateExtractedMemories({ ...params, proposals: [proposal] }))[0]!;
/** QMD's real projected reconcile, minus inline embedding (no model downloads in tests). */
function withoutEmbedding(qmd: QMDStore): Pick<QMDStore, "syncProjectedCollection" | "internal"> {
  return { internal: qmd.internal, syncProjectedCollection: (collection, documents, options) =>
    qmd.syncProjectedCollection(collection, documents, { ...options, embed: false }) };
}

async function fixture(t: AfterContext) {
  const dir = await tempDir(t, "extracted-memory-test-");
  return { dir, storePath: join(dir, "unblock-memory.sqlite") };
}
function page(cursor: string, entries = messages): ExtractionPage {
  return { kind: "page", cursor, messages: entries, hasMore: false, entryCount: entries.length };
}

test("extraction defaults off; approval must be a configured session subset", () => {
  assert.equal(resolveConfig(undefined).extraction.enabled, false);
  assert.equal(config().extraction.publish, false);
  assert.throws(() => config({ extraction: { enabled: true } }), /explicit/);
  assert.throws(() => config({ extraction: { enabled: true, chatTypes: ["direct"] } }), /subset/);
  // The old 50-batch ceiling is gone: large values and `0` (unlimited within the run deadline) are accepted.
  assert.equal(config({ extraction: { maxBatches: 100 } }).extraction.maxBatches, 100);
  assert.equal(config({ extraction: { maxBatches: 0 } }).extraction.maxBatches, 0);
  for (const value of [-1, 1.5, "3"]) assert.throws(() => config({ extraction: { maxBatches: value } }), /maxBatches/);
  assert.throws(() => config({ extraction: { maxEntryBytes: null } }), /extraction\.maxEntryBytes/);
  assert.equal(thresholds.minSupport, 0.9);
  for (const key of ["minSupport", "minRetention", "minReplacement"]) {
    for (const value of [-0.1, 1.1, NaN, "0.9"]) assert.throws(() => config({ extraction: { [key]: value } }), new RegExp(key));
  }
});

test("the worker validates four verbatim d1.2 proposals with one dated transcript and no host LLM", async t => {
  const f = await fixture(t);
  const cfg = config({ decisionModel: { apiKey: "test-key", endpoint: "https://decisions.example/v1/decisions", model: "liquid/d1.2" } });
  const quotes = ["My favorite color is *red*.", "I drink dark roast coffee.", "I prefer rain to snow.", "I start work at six."];
  const source = quotes.map((quote, i) => ({ ...messages[0]!, id: `m${i + 1}`, timestamp: (i + 1) * 1000,
    text: i === 0 ? `🎨 Note:  ${quote}  ` : quote }));
  const validationRequests: { state: unknown; questions: Record<string, { instructions: unknown }> }[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "liquid/d1.2");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-key");
    if (url.endsWith("/extractions")) {
      assert.equal(body.fields.memories.type, "list");
      assert.equal(body.fields.memories.items, "text");
      const spans = quotes.map((quote, i) => {
        const start = body.state.indexOf(quote);
        const padding = i === 0 ? 2 : 0;
        return [start - padding, start + quote.length + padding];
      });
      return Response.json({ model: body.model, answers: { memories: {
        value: quotes, spans, p_null: 0.03,
      } } });
    }
    assert.equal(url, "https://decisions.example/v1/decisions");
    validationRequests.push(body);
    return Response.json({ answers: Object.fromEntries(Object.entries(body.questions).map(([key, question]) => [key,
      (question as { type: string }).type === "choice"
        ? { type: "choice", choice: "supported", confidence: 0.99, probabilities: { supported: 0.99, contradicted: 0, unsupported: 0.01 } }
        : { type: "noul", noul: key === "retain_2" ? 0.1 : 0.99 },
    ])) });
  });
  const result = await runExtraction({ config: cfg, storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [session], since: 0, signal: signal(), readPage: async () => page("c1", source) });
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), ["https://decisions.example/v1/extractions", "https://decisions.example/v1/decisions"]);
  assert.equal(result.accepted, 3);
  assert.equal(result.rejected, 1);
  const { state, questions } = validationRequests[0]!;
  assert.deepEqual(state, [{
    messages: source.map(message => ({ ...message, sourceDate: new Date(message.timestamp).toISOString() })),
    newMessageIds: source.map(message => message.id),
    proposals: quotes.map((quote, i) => ({ text: `Bek: ${quote}`, evidence: [{ messageId: source[i]!.id, quote }] })),
  }]);
  for (const i of quotes.keys()) {
    for (const rubric of ["support", "retain"]) {
      assert.match(JSON.stringify(questions[`${rubric}_${i}`]!.instructions), new RegExp(`proposals\\[${i}\\]`));
    }
  }
  const store = new ExtractionStore(f.storePath);
  try {
    const records = store.records();
    assert.deepEqual(records.map(record => record.text).sort(), [quotes[0], quotes[1], quotes[3]].map(quote => `Bek: ${quote}`).sort());
    assert.deepEqual(records.find(record => record.text === `Bek: ${quotes[0]}`)?.evidence, [{ messageId: "m1", quote: quotes[0] }]);
  } finally { store.close(); }
});

test("span mapping keeps a cross-turn exchange and rejects context-only, low confidence and duplicate spans", async t => {
  const question: ExtractionMessage = { id: "q", speaker: "Bill", role: "assistant", text: 'Is your favorite color blue?', timestamp: 1000 };
  const answer: ExtractionMessage = { ...messages[0]!, text: "No, it is red. I also like jazz.", timestamp: 2000 };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.match(url, /\/extractions$/u);
    const { state, model } = JSON.parse(String(init.body));
    const start = state.indexOf(question.text);
    const end = state.indexOf("No, it is red.") + "No, it is red.".length;
    return Response.json({ model, answers: { memories: {
      value: ["resolved exchange", question.text, "I also like jazz.", "duplicate", 42, "  "],
      spans: [[start, end], [start, start + question.text.length], [end + 1, end + 18], [start, end], [start, end], [start, end]],
      confidences: [0.99, 0.99, 0.49, 0.99, 0.99, 0.99],
    } } });
  });
  const params = { messages: [question, answer], newIds: ["m1"], apiKey: "test", signal: signal(),
    maxFactChars: 0, maxQuoteChars: 0, maxEvidencePerProposal: 0 };
  assert.deepEqual(await extractWithDecisionModel(params), [{
    text: "Bill: Is your favorite color blue? / Bek: No, it is red.", replaces: null,
    evidence: [{ messageId: "q", quote: question.text }, { messageId: "m1", quote: "No, it is red." }],
  }]);
  assert.deepEqual(await extractWithDecisionModel({ ...params, maxEvidencePerProposal: 1 }), []);
  assert.deepEqual(await extractWithDecisionModel({ ...params, maxQuoteChars: 10 }), []);
  const [short] = await extractWithDecisionModel({ ...params, maxFactChars: 8 });
  assert.ok(short && short.text.length <= 8 && short.text.endsWith("…"));
  assert.equal(short.evidence[0]?.quote, question.text);
});

test("no-span responses match exact new-message text; empty and null responses yield no proposals", async t => {
  let answer: { value: unknown[] | null; p_null?: number } = { value: [messages[0]!.text, "invented"] };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    Response.json({ model: JSON.parse(String(init.body)).model, answers: { memories: answer } }));
  const params = { messages: [{ ...messages[0]!, id: "old" }, ...messages], newIds: ["m1"], existing: [], apiKey: "test", signal: signal() };
  assert.deepEqual(await extractWithDecisionModel(params), [{ ...proposal, text: `Bek: ${messages[0]!.text}` }]);
  const later = { ...messages[0]!, id: "later" };
  answer = { value: [later.text, later.text] };
  const multiple = { ...params, messages: [...params.messages, later], newIds: ["m1", "later"] };
  assert.deepEqual((await extractWithDecisionModel({ ...multiple, maxProposals: 0 }))
    .map(p => p.evidence[0]!.messageId), ["m1", "later"]);
  assert.equal((await extractWithDecisionModel({ ...multiple, maxProposals: 1 })).length, 1);
  for (answer of [{ value: [] }, { value: null, p_null: 0.97 }, { value: [messages[0]!.text], p_null: 1 }]) {
    assert.deepEqual(await extractWithDecisionModel(params), []);
  }
});

test("missing quotes and context-only citations never reach decision model", async t => {
  t.mock.method(globalThis, "fetch", () => { assert.fail("invalid evidence must not be sent"); });
  for (const p of [{ ...proposal, evidence: [{ messageId: "m1", quote: "blue" }] }, proposal]) {
    const result = await validateOne({ proposal: p, messages, newIds: p === proposal ? [] : ["m1"], existing: [], apiKey: "test", signal: signal(), thresholds });
    assert.equal(result.accepted, false); assert.equal(result.reason, "invalid_evidence");
  }
});

test("support and retention must both meet the gate; malformed responses fail closed", async t => {
  let support = 0.98, useful = 0.98;
  t.mock.method(globalThis, "fetch", async () => Response.json({ answers: { support_0: { type: "choice", choice: "supported", confidence: support, probabilities: { supported: support, unsupported: 1-support, contradicted: 0 } },
    retain_0: { type: "noul", noul: useful } } }));
  const params = { proposal, messages, newIds: ["m1"], apiKey: "test", signal: signal(), thresholds };
  assert.equal((await validateOne(params)).accepted, true);
  useful = 0.89; assert.equal((await validateOne(params)).accepted, false);
  assert.equal((await validateOne({ ...params, thresholds: { ...thresholds, minRetention: 0.85 } })).accepted, true);
  useful = 0.98; support = 0.89; assert.equal((await validateOne(params)).accepted, false);
  support = 0.8;
  assert.equal((await validateOne({ ...params, thresholds: { ...thresholds, minSupport: 0.8 } })).accepted, true);
  assert.equal((await validateOne({ ...params, thresholds: { ...thresholds, minRetention: 0.1 } })).accepted, false);
  useful = NaN; await assert.rejects(validateOne(params), /invalid noul answer/i);
});

test("citations preserve source formatting; separated spans must be separate quotes", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ answers: {
      support_0: { type: "choice", choice: "supported", confidence: 0.99, probabilities: { supported: 0.99, unsupported: 0.01, contradicted: 0 } },
      retain_0: { type: "noul", noul: 0.99 },
    } });
  });
  const source = [{ ...messages[0]!, text: "Classify by *effect*, not verb.\n\nSearch via POST is still a read." }];
  const input = { messages: source, newIds: ["m1"], existing: [], apiKey: "test", signal: signal(), thresholds };
  const fact = { ...proposal, text: "The classifier uses effect, not verb; POST search can be read." };
  for (const quote of ["Classify by effect, not verb.", "Classify by *effect*, not verb. Search via POST is still a read."]) {
    assert.equal((await validateOne({ ...input, proposal: { ...fact, evidence: [{ messageId: "m1", quote }] } })).reason, "invalid_evidence");
  }
  assert.equal(calls, 0);
  assert.equal((await validateOne({ ...input, proposal: { ...fact, evidence: [
    { messageId: "m1", quote: "Classify by *effect*, not verb." },
    { messageId: "m1", quote: "Search via POST is still a read." },
  ] } })).accepted, true);
  assert.equal(calls, 1);
});

test("search-path extracted lookups are read-only: no file creation, no DDL, narrow allowlist keys", async t => {
  const f = await fixture(t);
  assert.deepEqual(readExtractedRecords(f.storePath), []);
  assert.deepEqual(readExtractedKeys(f.storePath), []);
  assert.equal(existsSync(f.storePath), false, "a missing store is never created by search");
  const store = new ExtractionStore(f.storePath);
  try {
    const owner = store.claim(false, 0)!;
    store.checkpoint(session, owner);
    store.commit({ session, expected: null, cursor: "c1", context: messages, accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
    const [record] = store.records();
    assert.ok(record);
    const schema = () => store.db.prepare("SELECT group_concat(sql, ';') sql FROM sqlite_schema").get()!.sql;
    const before = schema();
    assert.deepEqual(readExtractedRecords(f.storePath), store.records());
    assert.deepEqual(readExtractedRecords(f.storePath, { paths: [`${record.id}/${record.revision}`] }), [record]);
    assert.deepEqual(readExtractedRecords(f.storePath, { paths: ["not-a-key"] }), []);
    assert.deepEqual(readExtractedKeys(f.storePath), [{ id: record.id, revision: record.revision, metadata: record.metadata }]);
    assert.equal(schema(), before);
  } finally { store.close(); }
});

test("commit deduplicates retries and is fenced by checkpoint and lease", async t => {
  const f = await fixture(t), store = new ExtractionStore(f.storePath);
  try {
    const owner = store.claim(false, 0)!; assert.ok(owner); assert.equal(store.claim(false, 0), undefined);
    store.checkpoint(session, owner);
    const commit = { session, expected: null, cursor: "c1", context: messages, accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" };
    assert.equal(store.commit(commit), 1);
    assert.throws(() => store.commit(commit), /checkpoint/);
    assert.equal(store.commit({ ...commit, expected: "c1", cursor: "c2" }), 0);
    store.reset(session.sessionId, "reset", owner); assert.deepEqual(store.records(), []);
    store.release(owner); assert.throws(() => store.renew(owner), /lease/);
    assert.equal(store.db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  } finally { store.close(); }
});

test("legacy and new digests deduplicate the same evidence, not the same text", async t => {
  const root = await tempDir(t, "extraction-legacy-digest-");
  const store = new ExtractionStore(join(root, "memory.sqlite"));
  try {
    const owner = store.claim(false, 0)!;
    store.checkpoint(session, owner);
    const evidence = [{ messageId: "question", quote: "Coffee?" }, { messageId: "reply", quote: "Dark roast." }];
    const text = "Bek drinks dark roast";
    const legacyDigest = createHash("sha256").update(text.toLowerCase()).digest("hex");
    store.db.prepare("INSERT INTO extracted_memories VALUES('legacy',2,?,?,?,?,1000,'active','{}','v1',1000)")
      .run(session.sessionId, text, legacyDigest, JSON.stringify(evidence));
    const commit = (expected: string | null, cursor: string, cites: MemoryProposal["evidence"]) =>
      store.commit({ session, owner, version: "test", context: [], expected, cursor,
        accepted: [{ proposal: { text, replaces: null, evidence: cites }, observedAt: 2000, judgment: {} }] });
    assert.equal(commit(null, "1", [...evidence].reverse()), 0, "upgrade replay preserves the legacy occurrence");
    const other = [evidence[0]!, { messageId: "reply", quote: "I prefer dark roast." }];
    assert.equal(commit("1", "2", other), 1, "a distinct quote on the same message is a new occurrence");
    assert.equal(commit("2", "3", [{ ...other[1]!, quote: " I prefer   dark roast. " }, other[0]!]), 0);
    assert.deepEqual(store.records().map(r => [r.revision, r.evidence]), [[2, evidence], [1, other]]);
  } finally { store.close(); }
});

test("missing decision model key and disabled extraction do not open storage or call models", async t => {
  const f = await fixture(t);
  for (const cfg of [config({ decisionModel: { apiKeyFile: join(f.dir, "absent") } }), resolveConfig(undefined)]) {
    const result = await runExtraction({ config: cfg, storePath: f.storePath, agentId: "main", agentName: "Bill",
      sessions: () => { assert.fail("must not scan source"); }, signal: signal() });
    assert.ok(["unavailable", "disabled"].includes(result.status)); assert.equal(existsSync(f.storePath), false);
  }
});

test("a removed host session withdraws its active facts without a decision credential", async t => {
  const f = await fixture(t);
  const databasePath = join(f.dir, "openclaw-agent.sqlite");
  using host = createAgentDatabase(databasePath);
  host.exec("ALTER TABLE session_windows ADD COLUMN updated_at INTEGER; ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER");
  insertSession(host, { sessionId: session.sessionId, chatType: session.chatType });
  const facts = new ExtractionStore(f.storePath);
  t.after(() => facts.close());
  const owner = facts.claim(false, 0)!;
  facts.checkpoint(session, owner);
  facts.commit({ session, expected: null, cursor: "c1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
  facts.release(owner);
  assert.equal(facts.records().length, 1);
  host.prepare("DELETE FROM session_windows WHERE session_id=?").run(session.sessionId);
  const run = await runExtraction({ databasePath, storePath: f.storePath, agentId: "main", agentName: "Bill", signal: signal(),
    config: config({ decisionModel: { enabled: false } }), extract: async () => assert.fail("unexpected extraction model call") });
  assert.equal(run.status, "unavailable");
  assert.deepEqual(facts.records(), []);
});

test("scheduled cadence survives reopening the store, while manual runs remain possible", async t => {
  const f = await fixture(t), first = new ExtractionStore(f.storePath);
  const owner = first.claim(true, 3_600_000)!; assert.ok(owner); first.release(owner); first.close();
  const reopened = new ExtractionStore(f.storePath);
  try {
    assert.equal(reopened.claim(true, 3_600_000), undefined);
    const manual = reopened.claim(false, 3_600_000)!; assert.ok(manual); reopened.release(manual);
  } finally { reopened.close(); }
});

test("unlimited maxBatches drains pending batches across and within sessions", async t => {
  for (const maxBatches of [0, Infinity]) await t.test(String(maxBatches), async t => {
    const f = await fixture(t);
    const large = { ...messages[0]!, id: "large", text: " ordinary".repeat(EXTRACTION_INPUT_TARGET * 2) };
    const resolved = config({ extraction: { enabled: true, chatTypes: ["channel"], maxBatches: 0, historyMessages: 0 } });
    const result = await runExtraction({
      config: { ...resolved, extraction: { ...resolved.extraction, maxBatches } },
      storePath: f.storePath, agentId: "main", agentName: "Bill", since: 0, signal: signal(),
      sessions: () => [session, { ...session, sessionId: "s2" }, { ...session, sessionId: "s3" }],
      readPage: async (_agent, _name, candidate, cursor) =>
        cursor === "c1" ? page("c1", []) : page("c1", candidate.sessionId === "s1" ? [large] : messages),
      extract: async () => [], validate: acceptAll,
    });
    assert.equal(result.status, "completed");
    assert.ok(result.processed > 3, "the large session requires more than one chunk");
    const store = new ExtractionStore(f.storePath);
    try { assert.deepEqual(["s1", "s2", "s3"].map(id => store.readCheckpoint(id)?.cursor), ["c1", "c1", "c1"]); }
    finally { store.close(); }
  });
});

test("registered Gateway extraction with maxBatches zero finishes a multi-chunk session in one RPC", async t => {
  const { dir } = await fixture(t);
  const oldStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = dir;
  t.after(() => { if (oldStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = oldStateDir; });
  const db = createAgentDatabase(join(dir, "openclaw-agent.sqlite"));
  insertSession(db, { sessionId: "long", chatType: "channel", message: { type: "message", message: { role: "user", content: "seed" } } });
  db.exec("ALTER TABLE session_windows ADD COLUMN updated_at INTEGER; ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER");
  db.close();
  const host = `export async function readSessionTranscriptVisibleMessageDelta({cursor}) {
    return {kind:"page",cursor:"complete",hasMore:false,entries:cursor ? [] : [{
      entryId:"large",createdAt:"2026-11-20T00:00:00Z",message:{role:"user",content:" ordinary".repeat(${EXTRACTION_INPUT_TARGET * 2})}
    }]};
  }`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "openclaw/plugin-sdk/session-transcript-runtime"
      ? { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(host) } : next(specifier, context);
  } });
  t.after(() => hook.deregister());
  const model = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    Response.json({ model: JSON.parse(String(init.body)).model, answers: { memories: { value: [] } } }));
  type Rpc = (req: { params: unknown; respond: (ok: boolean, data?: unknown) => void }) => Promise<void>;
  let rpc: Rpc | undefined;
  registerUnblockMemory({
    config: { agents: { entries: { main: { agentDir: dir, workspace: dir } } } },
    pluginConfig: {
      corpora: [{ name: "memory", kind: "files", paths: ["MEMORY.md"] },
        { name: "sessions", kind: "sessions", chatTypes: ["channel"], syncIntervalMinutes: 0 }],
      decisionModel: { apiKey: "test-key" },
      extraction: { enabled: true, chatTypes: ["channel"], maxBatches: 0, historyMessages: 0, intervalMinutes: 0 },
      steward: { enabled: false },
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} }, on() {}, registerCli() {}, registerService() {},
    registerMemoryCapability() {}, registerTool() {},
    registerGatewayMethod(name: string, handler: Rpc) { if (name === "unblock-memory.extract") rpc = handler; },
  } as unknown as OpenClawPluginApi);
  assert.ok(rpc);
  let outcome: unknown;
  await rpc({ params: { agentId: "main", since: 0 }, respond(ok, data) { assert.ok(ok); outcome = data; } });
  const store = new ExtractionStore(join(dir, "agents", "main", "unblock-memory", "unblock-memory.sqlite"));
  try {
    const checkpoint = store.readCheckpoint("long");
    assert.equal(checkpoint?.error, null);
    assert.partialDeepStrictEqual(outcome, { status: "completed", failed: 0 });
    assert.ok(model.mock.callCount() > 1, "the RPC must revisit the partial chunk");
    assert.equal(checkpoint?.cursor, "complete");
  } finally { store.close(); }
});

test("incremental worker skips unchanged pages, retries failures and never loses its cursor", async t => {
  const f = await fixture(t); let calls = 0, fail = true;
  const opts = { config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [session], since: 0, signal: signal(),
    readPage: async (_id: string, _name: string, _s: ExtractionSession, cursor: string | null) => cursor === "c1" ? page("c1", []) : page("c1"),
    extract: async () => { calls++; if (fail) throw new Error("private source must never leak into status"); return [proposal]; },
    validate: acceptAll };
  assert.equal((await runExtraction(opts)).status, "completed");
  const check = new ExtractionStore(f.storePath); assert.equal(check.readCheckpoint(session.sessionId)?.cursor, null); check.close();
  fail = false;
  assert.equal((await runExtraction(opts)).accepted, 1);
  const repeated = await runExtraction(opts); assert.equal(repeated.unchanged, 1); assert.equal(calls, 2);
  const nextMessage = { ...messages[0]!, id: "m2", timestamp: 2000, text: "I live in Brooklyn." };
  const next = await runExtraction({ ...opts,
    readPage: async (_id, _name, _s, cursor) => cursor === "c2" ? page("c2", []) : page("c2", [nextMessage]),
    extract: async () => { calls++; return [{ text: "Bek lives in Brooklyn.", replaces: null, evidence: [{ messageId: "m2", quote: nextMessage.text }] }]; },
  });
  assert.equal(next.accepted, 1); assert.equal(calls, 3);
  const store = new ExtractionStore(f.storePath); assert.equal(store.records().length, 2); assert.equal(store.readCheckpoint(session.sessionId)?.cursor, "c2"); store.close();
});

test("completed source revisions skip delta reads, while appends, resets and broader backfills remain discoverable", async t => {
  const f = await fixture(t), sourcePath = join(f.dir, "agent.sqlite"), db = createAgentDatabase(sourcePath);
  t.after(() => db.close());
  insertSession(db, { sessionId: "s1", chatType: "channel", message: { type: "message", message: { role: "user", content: messages[0]!.text } } });
  db.exec("ALTER TABLE session_windows ADD COLUMN updated_at INTEGER; ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER");
  let reads = 0, extractions = 0;
  const opts = { config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill", signal: signal(), since: 1000,
    sessions: () => extractionSessions(sourcePath, "main", ["channel"]),
    readPage: async (_agent: string, _name: string, _session: ExtractionSession, cursor: string | null): Promise<ExtractionPage> => {
      reads++;
      const generation = String(db.prepare("SELECT generation FROM transcript_rewrite_watermarks").get()!.generation);
      if (cursor && !cursor.startsWith(generation + ":")) return { kind: "reset", cursor: generation + ":0" };
      const tail = Number(db.prepare("SELECT MAX(seq) tail FROM transcript_events").get()!.tail);
      const at = cursor ? Number(cursor.split(":").at(-1)) : 0;
      return { kind: "page", cursor: generation + ":" + tail, hasMore: false, entryCount: tail - at,
        messages: at < tail ? [{ ...messages[0]!, id: "m" + tail, timestamp: tail * 1000 }] : [] };
    }, extract: async () => { extractions++; return []; } };
  await runExtraction(opts);
  const afterFirst = reads;
  assert.equal(extractions, 1);
  await runExtraction(opts);
  assert.equal(reads, afterFirst, "an exhausted unchanged revision must not reopen its delta");
  db.prepare("INSERT INTO transcript_events VALUES('s1',2,?,4000)").run(JSON.stringify({ type: "message", message: { role: "user", content: "New message" } }));
  await runExtraction(opts);
  assert.equal(extractions, 2, "appends change the watermark and are processed");
  db.prepare("UPDATE transcript_rewrite_watermarks SET generation='rewritten'").run();
  await runExtraction(opts);
  await runExtraction(opts);
  assert.equal(extractions, 3, "a source reset must resume rather than mark the new branch complete");
  await runExtraction({ ...opts, since: 0 });
  assert.equal(extractions, 4, "broader explicit backfill invalidates the completed revision");
});

test("rewrite during inference withdraws old evidence and discards the stale completion", async t => {
  const f = await fixture(t);
  const result = await runExtraction({ config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [session], since: 0, signal: signal(),
    readPage: async (_id, _name, _s, cursor) => cursor === "c1" ? { kind: "reset", cursor: "new-generation" } : page("c1"),
    extract: async () => [proposal], validate: acceptAll });
  assert.equal(result.accepted, 0);
  const store = new ExtractionStore(f.storePath); assert.deepEqual(store.records(), []); assert.equal(store.readCheckpoint(session.sessionId)?.cursor, "new-generation"); store.close();
});

test("single-session run does not withdraw another eligible session's memories", async t => {
  const f = await fixture(t), store = new ExtractionStore(f.storePath), other = { ...session, sessionId: "s2" };
  const owner = store.claim(false, 0)!; store.checkpoint(other, owner);
  store.commit({ session: other, expected: null, cursor: "c1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
  store.release(owner); store.close();
  await runExtraction({ config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [session, other], sessionId: "s1", since: 0, signal: signal(), readPage: async () => page("c1", []) });
  const reopened = new ExtractionStore(f.storePath); assert.equal(reopened.records("s2").length, 1); reopened.close();
});

test("scheduled run resumes an approved historical backfill rather than skipping unfinished history", async t => {
  const f = await fixture(t); let calls = 0;
  const opts = { config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [session], signal: signal(),
    readPage: async (_id: string, _name: string, _s: ExtractionSession, cursor: string | null) =>
      cursor === null ? page("c1", [{ ...messages[0]!, id: "context", text: "Hello" }]) : cursor === "c1" ? page("c2") : page("c2", []),
    extract: async ({ newIds }: { newIds: string[] }) => { calls++; return newIds.includes("m1") ? [proposal] : []; },
    validate: acceptAll };
  await runExtraction({ ...opts, since: 0 });
  const next = await runExtraction({ ...opts, scheduled: true });
  assert.equal(next.accepted, 1); assert.equal(calls, 2);
  const store = new ExtractionStore(f.storePath); assert.equal(store.readCheckpoint(session.sessionId)?.since, 0); store.close();
});

test("QMD projection and authoritative reads reject withdrawn versions without a Markdown file", async t => {
  const f = await fixture(t), store = new ExtractionStore(f.storePath), owner = store.claim(false, 0)!;
  store.checkpoint(session, owner);
  store.commit({ session, expected: null, cursor: "c1", context: messages, accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
  const qmd = await createStore({ dbPath: join(f.dir, "index.sqlite"), config: { collections: { [EXTRACTED_COLLECTION]: { projected: true } } } });
  const manager = new QmdMemoryManager({ dbPath: qmd.dbPath, curationPath: f.storePath, workspaceDir: f.dir,
    sources: [resolveSource(f.dir, "memory", "memory")], extraction: { ...config().extraction, publish: true }, storeFactory: async () => qmd });
  try {
    await syncExtractedIndex(withoutEmbedding(qmd), store.records());
    const hash = createHash("sha256").update(proposal.text).digest("hex");
    const model = qmd.internal.llm!.embedModelName;
    qmd.internal.ensureVecTable(2);
    qmd.internal.insertEmbedding(hash, 0, 0, new Float32Array([1, 0]), model, "now", 1, undefined, proposal.text.length);
    t.mock.method(qmd.internal.llm!, "embed", async () => ({ embedding: [1, 0], model }));
    const path = `qmd://${EXTRACTED_COLLECTION}/${extractedPath(store.records()[0]!)}`;
    assert.equal((await manager.readFile({ relPath: path })).status, "ok");
    const hits = await manager.search("red", { corpora: ["extracted"] });
    assert.equal(hits.length, 1); assert.equal(hits[0]!.snippet, proposal.text);
    assert.deepEqual(await manager.search("red", { corpora: ["extracted"], sessionFilter: { chatType: "direct" } }), []);
    store.reset(session.sessionId, null, owner);
    assert.equal((await manager.readFile({ relPath: path })).status, "not_found");
    assert.deepEqual(await manager.search("red", { corpora: ["extracted"] }), []);
    await assert.rejects(syncExtractedIndex({ internal: qmd.internal, syncProjectedCollection: async () => {
      throw new Error(`Projected collection '${EXTRACTED_COLLECTION}' has 1 failed embedding chunks`);
    } }, []), /failed embedding chunks/);
    // Retraction goes through QMD's projected API and purges the withdrawn plaintext.
    const retracted = await syncExtractedIndex(withoutEmbedding(qmd), store.records());
    assert.equal(retracted.retracted, 1);
    assert.equal(qmd.internal.db.prepare("SELECT 1 FROM content WHERE hash=?").get(hash), undefined);
    assert.equal(qmd.internal.db.prepare("SELECT 1 FROM documents WHERE collection=?").get(EXTRACTED_COLLECTION), undefined);
  } finally { store.close(); await manager.close(); }
});

test("an acknowledged extraction revision skips replacement, but pending embeddings, purge debt and failed withdrawal retry", async t => {
  const f = await fixture(t), store = new ExtractionStore(f.storePath), owner = store.claim(false, 0)!;
  const qmd = await createStore({ dbPath: join(f.dir, "index.sqlite"),
    config: { collections: { [EXTRACTED_COLLECTION]: { projected: true }, unrelated: { projected: true } } } });
  const manager = new QmdMemoryManager({ dbPath: qmd.dbPath, curationPath: f.storePath, workspaceDir: f.dir,
    sources: [], extraction: { ...config().extraction, publish: true }, storeFactory: async () => qmd });
  const publish = qmd.syncProjectedCollection.bind(qmd);
  const embed = t.mock.method(qmd, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
  let fail = false;
  const replace = t.mock.method(qmd, "syncProjectedCollection", (...[collection, documents, options]: Parameters<typeof publish>) => {
    if (fail) throw new Error("interrupted publication");
    return publish(collection, documents, options);
  });
  try {
    await manager.syncExtracted();
    await qmd.upsertDocument("unrelated", "unembedded.md", "An unrelated vector is pending.");
    assert.equal((await qmd.getStatus()).needsEmbedding, 1);
    await manager.syncExtracted();
    assert.equal(replace.mock.callCount(), 1, "an unrelated embedding cannot invalidate a ready receipt");

    store.checkpoint(session, owner);
    store.commit({ session, expected: null, cursor: "c1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
    await manager.syncExtracted();
    assert.equal(replace.mock.callCount(), 2, "new active fact changes the revision");
    assert.ok((await qmd.getStatus()).needsEmbedding > 0);
    await manager.syncExtracted();
    assert.equal(replace.mock.callCount(), 3, "a receipt cannot suppress embedding repair");
    const db = qmd.internal.db;
    const { hash } = db.prepare("SELECT hash FROM documents WHERE collection=? AND active=1").get<{ hash: string }>(EXTRACTED_COLLECTION)!;
    const model = qmd.internal.llm!.embedModelName;
    db.prepare(`INSERT INTO content_vectors (hash,seq,pos,model,embed_fingerprint,total_chunks,embedded_at)
      VALUES (?,0,0,?,'obsolete',1,'2000-01-01')`).run(hash, model);
    await manager.syncExtracted();
    assert.equal(replace.mock.callCount(), 4, "a complete obsolete vector fingerprint still needs repair");
    db.prepare("DELETE FROM content_vectors WHERE hash=?").run(hash);
    db.prepare("INSERT INTO content_embedding_empty VALUES (?,?,'obsolete')").run(hash, model);
    await manager.syncExtracted();
    assert.equal(replace.mock.callCount(), 5, "an obsolete empty receipt still needs repair");

    store.reset(session.sessionId, null, owner);
    fail = true;
    await assert.rejects(manager.syncExtracted(), /interrupted publication/);
    assert.ok(readPurgeDebt(qmd.internal.db));
    fail = false;
    await manager.syncExtracted();
    assert.equal(qmd.internal.getActiveDocumentPaths(EXTRACTED_COLLECTION).length, 0);
    assert.equal(readPurgeDebt(qmd.internal.db), undefined);
    recordPurgeDebt(qmd.internal.db, "removed");
    embed.mock.mockImplementationOnce(async () => { throw new Error("interrupted embedding"); });
    await assert.rejects(manager.syncExtracted(), /interrupted embedding/);
    assert.equal(readPurgeDebt(qmd.internal.db), undefined, "same revision still settles unresolved debt");
    await manager.syncExtracted();
    assert.equal(replace.mock.callCount(), 9, "the old receipt cannot suppress retry once purge debt is settled");
  } finally { store.close(); await manager.close(); }
});

test("extracted facts survive manager startup and ordinary file sync", async t => {
  const f = await fixture(t), store = new ExtractionStore(f.storePath), owner = store.claim(false, 0)!;
  const dbPath = join(f.dir, "index.sqlite");
  store.checkpoint(session, owner);
  store.commit({ session, expected: null, cursor: "c1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
  const qmd = await createStore({ dbPath, config: { collections: { [EXTRACTED_COLLECTION]: { projected: true, includeByDefault: false } } } });
  await syncExtractedIndex(withoutEmbedding(qmd), store.records());
  // Avoid downloading a model: this regression is about document lifecycle, not embeddings.
  qmd.internal.db.prepare("INSERT OR REPLACE INTO store_config(key,value) VALUES('embedding_chunk_strategy','semantic')").run();
  await qmd.close();
  const manager = new QmdMemoryManager({ dbPath, curationPath: f.storePath, workspaceDir: f.dir,
    sources: [resolveSource(f.dir, "memory", "memory")], extraction: { ...config().extraction, publish: true } });
  try {
    await manager.start();
    const path = `qmd://${EXTRACTED_COLLECTION}/${extractedPath(store.records()[0]!)}`;
    assert.equal((await manager.readFile({ relPath: path })).status, "ok");
    // No new files: sync must not treat DB-projected facts as missing Markdown.
    await manager.sync();
    const indexed = await createStore({ dbPath });
    try { assert.equal(indexed.internal.getActiveDocumentPaths(EXTRACTED_COLLECTION).length, 1); }
    finally { await indexed.close(); }
  } finally { await manager.close(); store.close(); }
});

test("disabling publication prunes the collection and re-enabling restores the same fact revision", async t => {
  const f = await fixture(t), facts = new ExtractionStore(f.storePath), owner = facts.claim(false, 0)!;
  t.after(() => facts.close());
  facts.checkpoint(session, owner);
  facts.commit({ session, expected: null, cursor: "c1", context: [],
    accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
  const dbPath = join(f.dir, "index.sqlite");
  const params = { dbPath, curationPath: f.storePath, workspaceDir: f.dir, sources: [] };
  const openPublisher = async () => {
    const index = await createStore({ dbPath, config: { collections: { [EXTRACTED_COLLECTION]: { projected: true } } } });
    const manager = new QmdMemoryManager({ ...params, extraction: { ...config().extraction, publish: true }, embeddings: false, storeFactory: async () => index });
    return { index, manager };
  };
  const first = await openPublisher();
  try {
    await first.manager.syncExtracted();
    assert.equal(first.index.internal.getActiveDocumentPaths(EXTRACTED_COLLECTION).length, 1);
  } finally { await first.manager.close(); }
  const disabled = new QmdMemoryManager(params);
  try { await disabled.probeEmbeddingAvailability(); } finally { await disabled.close(); }
  const enabled = await openPublisher();
  try {
    assert.deepEqual(enabled.index.internal.getActiveDocumentPaths(EXTRACTED_COLLECTION), [], "off pruned the published facts");
    await enabled.manager.syncExtracted();
    assert.deepEqual(enabled.index.internal.getActiveDocumentPaths(EXTRACTED_COLLECTION), facts.records().map(extractedPath));
  } finally { await enabled.manager.close(); }
});

test("an extraction run without credentials still retries a previously failed withdrawal", async t => {
  const f = await fixture(t);
  const oldStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = f.dir;
  t.after(() => { if (oldStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = oldStateDir; });
  const storePath = join(f.dir, "agents", "main", "unblock-memory", "unblock-memory.sqlite");
  const facts = new ExtractionStore(storePath), owner = facts.claim(false, 0)!;
  const host = createAgentDatabase(join(f.dir, "openclaw-agent.sqlite"));
  host.exec("ALTER TABLE session_windows ADD COLUMN updated_at INTEGER; ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER");
  host.close();
  const cfg = config({ decisionModel: { apiKeyFile: join(f.dir, "missing.env") },
    extraction: { enabled: true, chatTypes: ["channel"], publish: true, intervalMinutes: 0 } });
  const index = await createStore({ dbPath: join(f.dir, "index.sqlite"),
    config: { collections: { [EXTRACTED_COLLECTION]: { projected: true } } } });
  const manager = new QmdMemoryManager({ dbPath: index.dbPath, curationPath: storePath,
    workspaceDir: f.dir, sources: [], extraction: cfg.extraction, embeddings: false, storeFactory: async () => index });
  t.after(async () => { facts.close(); await manager.close(); });
  const sync = index.syncProjectedCollection.bind(index);
  let fail = false;
  t.mock.method(index, "syncProjectedCollection", (...[collection, docs, options]: Parameters<typeof sync>) => {
    if (fail) throw new Error("publication interrupted");
    return sync(collection, docs, options);
  });
  facts.checkpoint(session, owner);
  facts.commit({ session, expected: null, cursor: "c1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
  await manager.syncExtracted();
  facts.reset(session.sessionId, null, owner);
  facts.release(owner);
  fail = true;
  await assert.rejects(manager.syncExtracted(), /publication interrupted/);
  assert.ok(readPurgeDebt(index.internal.db));
  fail = false;
  const runtime = new QmdMemoryRuntime(cfg.corpora, { stateRoot: f.dir });
  t.after(() => runtime.close());
  t.mock.method(runtime, "syncExtracted", (...[, signal]: Parameters<typeof runtime.syncExtracted>) => manager.syncExtracted(signal));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected model request"); });
  type Rpc = (req: { params: unknown; respond: (ok: boolean, data?: unknown) => void }) => Promise<void>;
  let rpc: Rpc | undefined;
  registerExtraction({ config: { agents: { entries: { main: { workspace: f.dir, agentDir: f.dir } } } },
    registerCli() {}, on() {}, registerGatewayMethod(_name: string, handler: Rpc) { rpc = handler; },
  } as unknown as OpenClawPluginApi, cfg, runtime);
  assert.ok(rpc);
  let outcome: unknown;
  await rpc({ params: { agentId: "main" }, respond(ok, data) { assert.ok(ok); outcome = data; } });
  assert.deepEqual(outcome, { status: "unavailable", reason: "Decision model API key not configured" });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(index.internal.getActiveDocumentPaths(EXTRACTED_COLLECTION), []);
  assert.equal(readPurgeDebt(index.internal.db), undefined);
});

test("an extracted fact cursor resumes its active revision but cannot read withdrawn text", async t => {
  const root = await tempDir(t, "extracted-memory-read-");
  const storePath = join(root, "unblock-memory.sqlite");
  const store = new ExtractionStore(storePath);
  const manager = new QmdMemoryManager({ dbPath: join(root, "index.sqlite"),
    curationPath: storePath, workspaceDir: root,
    sources: [resolveSource(root, "memory", "memory")], extraction: { ...config().extraction, publish: true } });
  try {
    const owner = store.claim(false, 0)!;
    const text = "🌈".repeat(DEFAULTS.memoryWhisperer.memoryGetMaxChars);
    store.checkpoint(session, owner);
    store.commit({ session, expected: null, cursor: "c1", context: messages,
      accepted: [{ proposal: { ...proposal, text }, observedAt: 1000, judgment: {} }], owner, version: "test" });
    const relPath = `qmd://${EXTRACTED_COLLECTION}/${extractedPath(store.records()[0]!)}`;
    const first = await manager.readFile({ relPath });
    assert.equal(first.status, "ok");
    assert.ok(first.nextCursor);
    const cursor = first.nextCursor;
    const tail = await manager.readFile({ relPath, cursor, lines: 1 });
    assert.equal(tail.status, "ok");
    assert.equal(first.text.slice(0, first.contentChars) + tail.text.slice(0, tail.contentChars), text);
    assert.equal(tail.nextFrom, 2, "after the long text, continue at the observed date");
    store.reset(session.sessionId, null, owner);
    const withdrawn = await manager.readFile({ relPath, cursor });
    assert.equal(withdrawn.status, "stale_cursor");
    assert.equal(withdrawn.text, "");
  } finally { await manager.close(); store.close(); }
});

test("lost-lease fencing rejects checkpoint, error, and empty-page completion writes", async t => {
  const f = await fixture(t), store = new ExtractionStore(f.storePath);
  try {
    const owner1 = store.claim(false, 0)!;
    store.checkpoint(session, owner1);
    store.error(session.sessionId, "prior_error", owner1);
    // Expire owner1's lease and let owner2 take ownership.
    store.db.prepare("UPDATE extraction_worker SET lease_until=0 WHERE id=1").run();
    const owner2 = store.claim(false, 0)!;
    assert.ok(owner2 && owner2 !== owner1);

    assert.throws(() => store.checkpoint({ ...session, sessionKey: "mutated" }, owner1, 0), ExtractionLeaseLostError);
    assert.throws(() => store.error(session.sessionId, "stale_error", owner1), ExtractionLeaseLostError);
    assert.throws(() => store.completeEmpty({ sessionId: session.sessionId, expected: null, owner: owner1, completeRevision: "rev-1" }), ExtractionLeaseLostError);

    // None of owner1's fenced writes mutated the session row.
    const state = store.readCheckpoint(session.sessionId)!;
    assert.equal(state.error, "prior_error");
    assert.equal(state.completeRevision, null);
    assert.notEqual(state.since, 0);

    // Worker-level: if lease is lost during inference/read, runExtraction fails with lease loss and does not clobber error.
    store.release(owner2);
  } finally { store.close(); }

  let stoleLease = false;
  await assert.rejects(runExtraction({
    config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [session], since: 0, signal: signal(),
    readPage: async () => {
      if (!stoleLease) {
        stoleLease = true;
        const thief = new ExtractionStore(f.storePath);
        try {
          thief.db.prepare("UPDATE extraction_worker SET lease_until=0 WHERE id=1").run();
          assert.ok(thief.claim(false, 0));
        } finally { thief.close(); }
      }
      return page("c1", []);
    },
  }), ExtractionLeaseLostError);

  const verify = new ExtractionStore(f.storePath);
  try {
    assert.equal(verify.readCheckpoint(session.sessionId)?.error, "prior_error");
  } finally { verify.close(); }
});

test("empty-page completion clears a prior session error and updates complete_revision", async t => {
  const f = await fixture(t);
  const s = { ...session, sourceRevision: '["g1",1]' };
  // First run fails with source_unavailable, setting session error.
  const first = await runExtraction({
    config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [s], since: 0, signal: signal(),
    readPage: async () => ({ kind: "unavailable" }),
  });
  assert.equal(first.status, "completed");
  assert.equal(first.failed, 1);
  let store = new ExtractionStore(f.storePath);
  try {
    assert.equal(store.readCheckpoint(s.sessionId)?.error, "source_unavailable");
  } finally { store.close(); }

  // Second run returns an empty exhausted page; error must be cleared and complete_revision recorded.
  let reads = 0;
  const second = await runExtraction({
    config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [s], since: 0, signal: signal(),
    readPage: async () => { reads++; return page("c1", []); },
  });
  assert.equal(second.status, "completed");
  assert.equal(second.unchanged, 1);
  assert.equal(reads, 1);
  store = new ExtractionStore(f.storePath);
  try {
    const state = store.readCheckpoint(s.sessionId)!;
    assert.equal(state.error, null);
    assert.ok(state.completeRevision);
  } finally { store.close(); }

  // Third run with same sourceRevision and policy skips without calling readPage.
  const third = await runExtraction({
    config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [s], since: 0, signal: signal(),
    readPage: async () => { reads++; return page("c1", []); },
  });
  assert.equal(third.unchanged, 1);
  assert.equal(reads, 1);
});

test("policy and prompt version changes invalidate complete_revision and re-scan cleanly", async t => {
  const f = await fixture(t);
  const s = { ...session, sourceRevision: '["g1",1]' };
  const m2: ExtractionMessage = { id: "m2", speaker: "Bek", role: "user", text: "I prefer dark roast coffee.", timestamp: 2000 };
  const p2: MemoryProposal = { text: "Bek prefers dark roast coffee.", replaces: null, evidence: [{ messageId: "m2", quote: m2.text }] };
  let reads = 0, extractions = 0;

  const makeOpts = (extraCfg: object = {}, version?: string) => ({
    config: config(extraCfg), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [s], since: 0, signal: signal(), version,
    readPage: async (_id: string, _name: string, _s: ExtractionSession, cursor: string | null) => {
      reads++;
      return cursor === "c1" ? page("c1", []) : page("c1", [messages[0]!, m2]);
    },
    extract: async () => { extractions++; return [proposal, p2]; },
    validate: async ({ proposals, thresholds: t }: ValidationParams) => proposals.map(prop => ({
      accepted: prop.text === proposal.text || t.minSupport <= 0.85,
      reason: "judged" as const,
      scores: { supported: prop.text === proposal.text ? 0.99 : 0.85, useful: 0.99 },
      thresholds: config(extraCfg).extraction,
    })),
  });

  // Initial scan under default minSupport=0.9 accepts only proposal 1.
  const r1 = await runExtraction(makeOpts({}, "lasting-facts-v11"));
  assert.equal(r1.accepted, 1);
  assert.equal(extractions, 1);
  const readsAfter1 = reads;

  // Same policy & prompt version skips cleanly without reading delta.
  const r2 = await runExtraction(makeOpts({}, "lasting-facts-v11"));
  assert.equal(r2.unchanged, 1);
  assert.equal(reads, readsAfter1);

  // Lowering minSupport policy invalidates complete_revision, rewinds cursor, preserves existing fact, and extracts p2.
  const r3 = await runExtraction(makeOpts({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, minSupport: 0.8 } }, "lasting-facts-v11"));
  assert.equal(r3.accepted, 1);
  assert.equal(extractions, 2);
  let store = new ExtractionStore(f.storePath);
  try { assert.equal(store.records().length, 2); } finally { store.close(); }

  // Changing prompt version invalidates complete_revision and triggers a clean re-scan.
  const r4 = await runExtraction(makeOpts({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, minSupport: 0.8 } }, "lasting-facts-v12"));
  assert.equal(r4.processed, 1);
  assert.equal(extractions, 3);
  const readsAfter4 = reads;

  // Repeating under v12 skips again.
  const r5 = await runExtraction(makeOpts({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, minSupport: 0.8 } }, "lasting-facts-v12"));
  assert.equal(r5.unchanged, 1);
  assert.equal(reads, readsAfter4);

  // Legacy plain-string complete_revision (pre-policy binding) also invalidates and re-scans cleanly.
  store = new ExtractionStore(f.storePath);
  try {
    store.db.prepare("UPDATE extraction_sessions SET complete_revision=? WHERE session_id=?").run('["g1",1]', s.sessionId);
  } finally { store.close(); }
  const r6 = await runExtraction(makeOpts({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, minSupport: 0.8 } }, "lasting-facts-v12"));
  assert.equal(r6.processed, 1);
  assert.equal(extractions, 4);
});

test("later corrections and restatements append dated observations without replacement calls", async t => {
  const f = await fixture(t);
  const quotes = ["I love Adidas.", "I only wear Yeezys now.", "I love Adidas."];
  let turn = 0;
  const calls: string[][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { model, state, questions } = JSON.parse(String(init.body));
    if (url.endsWith("/extractions")) {
      calls.push(["extract"]);
      const quote = quotes[turn]!, start = state.lastIndexOf(quote);
      return Response.json({ model, answers: { memories: { value: [quote], spans: [[start, start + quote.length]] } } });
    }
    calls.push(Object.keys(questions).sort());
    return Response.json({ answers: {
      support_0: { type: "choice", choice: "supported", confidence: 1, probabilities: { supported: 1, unsupported: 0, contradicted: 0 } },
      retain_0: { type: "noul", noul: 1 },
    } });
  });
  const opts = { config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [session], since: 0, signal: signal() };
  for (; turn < quotes.length; turn++) {
    const id = String(turn + 1);
    const result = await runExtraction({ ...opts, readPage: async (_a, _n, _s, cursor) =>
      page(id, cursor === id ? [] : [{ ...messages[0]!, id, text: quotes[turn]!, timestamp: (turn + 1) * 1000 }]) });
    assert.equal(result.accepted, 1, `observation ${id} must be stored`);
  }
  assert.deepEqual(calls, quotes.flatMap(() => [["extract"], ["retain_0", "support_0"]]));
  const store = new ExtractionStore(f.storePath);
  try {
    const active = store.records(session.sessionId);
    assert.deepEqual(active.map(r => [r.text, r.observedAt, r.evidence]), quotes.map((quote, i) =>
      [`Bek: ${quote}`, (i + 1) * 1000, [{ messageId: String(i + 1), quote }]]));
    assert.equal(new Set(active.map(r => r.id)).size, 3);
    assert.ok(active.every(r => r.revision === 1));
  } finally { store.close(); }
});

test("extraction-runtime gateway_stop aborts and drains in-flight RPC runs before resolving", async () => {
  const hooks = new Map<string, () => void | Promise<void>>();
  let rpcHandler: ((req: { params: unknown; respond: (ok: boolean, data?: unknown, err?: unknown) => void }) => Promise<void>) | undefined;
  const api = {
    config: { agents: { entries: { main: { workspace: tmpdir() } } } },
    logger: { warn() {} },
    registerCli() {},
    on(name: string, fn: () => void | Promise<void>) { hooks.set(name, fn); },
    registerGatewayMethod(name: string, fn: typeof rpcHandler) { if (name === "unblock-memory.extract") rpcHandler = fn; },
  } as unknown as OpenClawPluginApi;

  let runStarted!: () => void;
  const started = new Promise<void>(resolve => { runStarted = resolve; });
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
  let observedAbort = false;
  let cleanedUp = false;
  let launchCount = 0;

  registerExtraction(api, config(), undefined, {
    runExtraction: async ({ signal: runSignal }) => {
      launchCount++;
      runStarted();
      await new Promise<void>(resolve => {
        if (runSignal.aborted) { observedAbort = true; resolve(); return; }
        runSignal.addEventListener("abort", () => { observedAbort = true; resolve(); }, { once: true });
      });
      await cleanupGate;
      cleanedUp = true;
      throw runSignal.reason ?? new Error("aborted");
    },
  });

  assert.ok(rpcHandler);
  assert.ok(hooks.has("gateway_stop"));

  const responses: { ok: boolean; data?: unknown }[] = [];
  const rpcPromise = rpcHandler!({
    params: { agentId: "main" },
    respond: (ok, data) => { responses.push({ ok, data }); },
  });
  await started;

  let stopResolved = false;
  const stopPromise = Promise.resolve(hooks.get("gateway_stop")!()).then(() => { stopResolved = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(observedAbort, true, "gateway_stop must abort in-flight RPC signal");
  assert.equal(stopResolved, false, "gateway_stop must wait until in-flight RPC drains");

  // New RPCs launched while stopped are rejected immediately without starting work.
  await rpcHandler!({ params: { agentId: "main" }, respond: (ok, data) => { responses.push({ ok, data }); } });
  assert.equal(launchCount, 1);
  assert.equal(responses[0]!.ok, false);

  releaseCleanup();
  await stopPromise;
  await rpcPromise;
  assert.equal(cleanedUp, true);
  assert.equal(stopResolved, true);
  assert.equal(responses.length, 2);
  assert.equal(responses[1]!.ok, false);
});

test("the extractor only checkpoints visible evidence, not synthetic wake-only pages", async t => {
  const root = await tempDir(t, "extraction-synthetic-");
  const storePath = join(root, "memory.sqlite");
  const entries = [{ entryId: "wake", message: { role: "user", content: "Continue the OpenClaw runtime event." },
    createdAt: "2026-11-27T00:00:00Z" }];
  const readPage: typeof readExtractionPage = (agentId, agentName, source, cursor, _read, abort) =>
    readExtractionPage(agentId, agentName, source, cursor, async () => ({
      kind: "page", cursor: String(entries.length), hasMore: false, entries: entries.slice(Number(cursor ?? 0)),
    }), abort);
  const seen: string[] = [];
  const run = () => runExtraction({ config: config(), storePath, agentId: "main", agentName: "Bill",
    signal: signal(), since: 0, sessions: () => [{ ...session, sourceRevision: String(entries.length) }], readPage,
    extract: async ({ messages }) => { seen.push(...messages.map(message => message.text)); return []; },
  });
  await run();
  const store = new ExtractionStore(storePath);
  t.after(() => store.close());
  assert.deepEqual(seen, []);
  assert.equal(store.report().sessions[0]?.checkpointed, 0);
  entries.push({ entryId: "human", message: { role: "user", content: "The accounts route now requires a workspace ID." },
    createdAt: "2026-11-27T00:01:00Z" });
  await run();
  assert.deepEqual(seen, [entries[1]!.message.content]);
  assert.equal(store.report().sessions[0]?.checkpointed, 1);
});

test("readExtractionPage propagates cancellation before and during host page reads", async () => {
  const preAborted = new AbortController();
  preAborted.abort(new Error("already cancelled"));
  let readCalls = 0;
  await assert.rejects(
    readExtractionPage("main", "Bill", session, null, async () => { readCalls++; return { kind: "missing" }; }, preAborted.signal),
    /already cancelled/,
  );
  assert.equal(readCalls, 0);

  const midAbort = new AbortController();
  const pending = readExtractionPage("main", "Bill", session, null, async () => {
    readCalls++;
    return new Promise(() => {});
  }, midAbort.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(readCalls, 1);
  midAbort.abort(new Error("lease aborted"));
  await assert.rejects(pending, /lease aborted/);
});

test("entry-size retry has no plugin ceiling by default and honors an explicit byte cap", async () => {
  const requiredBytes = 64 * 1024 * 1024 + 1;
  const read = async ({ maxBytes }: { maxBytes: number }) => ({
    kind: "page", cursor: "c1", hasMore: false, entries: [],
    ...(maxBytes < requiredBytes ? { requiredBytes } : {}),
  });
  assert.equal((await readExtractionPage("main", "Bill", session, null, read)).kind, "page");
  await assert.rejects(readExtractionPage("main", "Bill", session, null, read, undefined, undefined,
    { maxEntryBytes: requiredBytes - 1 }), /configured byte limit/);
  const cappedHost = async ({ maxBytes }: { maxBytes: number }) => {
    if (maxBytes >= requiredBytes) throw new RangeError("maxBytes must be an integer between 1 and 67108864");
    return read({ maxBytes });
  };
  await assert.rejects(readExtractionPage("main", "Bill", session, null, cappedHost),
    /67108865 bytes.*OpenClaw SDK's 64 MiB read capacity/);
});

test("each proposal limit override invalidates a completed extraction policy", async t => {
  const { storePath } = await fixture(t);
  const source = { ...session, sourceRevision: '["g1",1]' };
  const cfg = config();
  const run = (limits: Partial<typeof cfg.extraction> = {}) => runExtraction({
    config: { ...cfg, extraction: { ...cfg.extraction, ...limits } }, storePath, agentId: "main", agentName: "Bill",
    sessions: () => [source], since: 0, signal: signal(),
    readPage: async (_id, _name, _session, cursor) => page("c1", cursor ? [] : messages),
    extract: async () => [],
  });
  for (const key of ["maxProposals", "maxFactChars", "maxQuoteChars", "maxEvidencePerProposal"] as const) {
    assert.equal((await run()).processed, 1);
    assert.equal((await run()).unchanged, 1);
    assert.equal((await run({ [key]: 0 })).processed, 1, key);
    assert.equal((await run({ [key]: 0 })).unchanged, 1, key);
  }
});

test("unlimited quotes that cannot fit validation are rejected without wedging extraction", async t => {
  const { storePath } = await fixture(t);
  const cfg = config({ extraction: { enabled: true, chatTypes: ["channel"], maxQuoteChars: 0 } });
  const source = { ...session, sourceRevision: '["g1",2]' };
  // Low token count, but >120 KB in UTF-8: transcript + exact quote cannot fit in one validation state.
  const longQuote = "I prefer" + "\u3000".repeat(41_000) + "red.";
  const short = messages[0]!;
  const long = { ...short, id: "m2", timestamp: 2000, text: longQuote };
  const validated: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/extractions")) {
      const quotes = [longQuote, short.text];
      const spans = quotes.map(quote => {
        const start = body.state.indexOf(quote);
        assert.ok(start >= 0, "both quotes share the extraction chunk");
        return [start, start + quote.length];
      });
      return Response.json({ model: body.model, answers: { memories: { value: quotes, spans, p_null: 0.03 } } });
    }
    assert.ok(Buffer.byteLength(JSON.stringify(body.state)) <= DEFAULTS.extraction.validatorBatchMaxStateBytes);
    for (const claim of body.state[0].proposals) validated.push(claim.text);
    return Response.json({ answers: {
      support_0: { type: "choice", choice: "supported", confidence: 1, probabilities: { supported: 1, contradicted: 0, unsupported: 0 } },
      retain_0: { type: "noul", noul: 1 },
    } });
  });
  const run = () => runExtraction({ config: cfg, storePath, agentId: "main", agentName: "Bill", sessions: () => [source],
    since: 0, signal: signal(), readPage: async (_id, _name, _session, cursor) => page("c1", cursor ? [] : [short, long]) });
  const result = await run();
  assert.deepEqual(result, { status: "completed", processed: 1, accepted: 1, rejected: 1, unchanged: 0, failed: 0 });
  assert.deepEqual(validated, [`Bek: ${short.text}`]);
  assert.equal((await run()).unchanged, 1, "cursor and completion revision advance");
});

test("policy change and unversioned legacy partial cursors rewind before processing or certifying completion", async t => {
  const f = await fixture(t);
  const s = { ...session, sourceRevision: '["g1",2]' };
  const m1: ExtractionMessage = { id: "m1", speaker: "Bek", role: "user", text: "I prefer dark roast coffee.", timestamp: 1000 };
  const pad: ExtractionMessage = { id: "pad", speaker: "Bek", role: "user", text: " project".repeat(EXTRACTION_INPUT_TARGET), timestamp: 1500 };
  const m2: ExtractionMessage = { id: "m2", speaker: "Bek", role: "user", text: "I live in Brooklyn.", timestamp: 2000 };
  const p1: MemoryProposal = { text: "Bek prefers dark roast coffee.", replaces: null, evidence: [{ messageId: "m1", quote: m1.text }] };
  const p2: MemoryProposal = { text: "Bek lives in Brooklyn.", replaces: null, evidence: [{ messageId: "m2", quote: m2.text }] };

  const observedCursors: (string | null)[] = [];
  const makeOpts = (extraCfg: object = {}, version = "lasting-facts-v11") => ({
    config: config(extraCfg), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [s], since: 0, signal: signal(), version,
    readPage: async (_id: string, _name: string, _s: ExtractionSession, cursor: string | null): Promise<ExtractionPage> => {
      observedCursors.push(cursor);
      if (cursor === null) return { kind: "page", cursor: "c1", hasMore: true, entryCount: 2, messages: [m1, pad] };
      if (cursor === "c1") return { kind: "page", cursor: "c2", hasMore: false, entryCount: 1, messages: [m2] };
      return { kind: "page", cursor: "c2", hasMore: false, entryCount: 0, messages: [] };
    },
    extract: async ({ newIds }: { newIds: string[] }) =>
      newIds.includes("m1") ? [p1] : newIds.includes("m2") ? [p2] : [],
    validate: async ({ proposals, thresholds: t }: ValidationParams) => proposals.map(prop => ({
      accepted: prop.text === p2.text || t.minSupport <= 0.85,
      reason: "judged" as const,
      scores: { supported: prop.text === p2.text ? 0.99 : 0.85, useful: 0.99 },
      thresholds: config(extraCfg).extraction,
    })),
  });

  // Policy A (minSupport=0.9, maxBatches=1) commits partial cursor c1 (complete_revision remains NULL) and rejects p1.
  const cfgA = { extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, maxBatches: 1, minSupport: 0.9 } };
  const cfgB = { extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, maxBatches: 1, minSupport: 0.8 } };
  const fpA = extractionPolicyFingerprint({ version: "lasting-facts-v11", ...config(cfgA).extraction, extractorModel: config(cfgA).decisionModel.model, validatorModel: config(cfgA).decisionModel.model });
  const fpB = extractionPolicyFingerprint({ version: "lasting-facts-v11", ...config(cfgB).extraction, extractorModel: config(cfgB).decisionModel.model, validatorModel: config(cfgB).decisionModel.model });

  const r1 = await runExtraction(makeOpts(cfgA));
  assert.equal(r1.status, "completed");
  assert.equal(r1.accepted, 0);
  assert.equal(r1.rejected, 1);
  let store = new ExtractionStore(f.storePath);
  try {
    const cp = store.readCheckpoint(s.sessionId)!;
    assert.equal(cp.cursor, "c1");
    assert.equal(cp.completeRevision, null);
    assert.equal(cp.policyFingerprint, fpA);
    // Store-level fencing refuses to advance or certify a Policy A cursor under Policy B.
    const owner = store.claim(false, 0)!;
    try {
      assert.throws(() => store.commit({
        session: s, expected: "c1", cursor: "c2", context: [m2], accepted: [], owner,
        version: "lasting-facts-v11", completeRevision: buildCompleteRevision(s.sourceRevision, fpB), policyFingerprint: fpB,
      }), /checkpoint/);
      assert.throws(() => store.completeEmpty({
        sessionId: s.sessionId, expected: "c1", owner,
        completeRevision: buildCompleteRevision(s.sourceRevision, fpB), policyFingerprint: fpB,
      }), /checkpoint/);
    } finally { store.release(owner); }
  } finally { store.close(); }

  // Policy B runs next: must rewind to cursor=null and reprocess page 1 (accepting p1) instead of resuming c1.
  const r2 = await runExtraction(makeOpts(cfgB));
  assert.equal(r2.status, "completed");
  assert.equal(r2.accepted, 1);
  assert.deepEqual(observedCursors, [null, "c1", "c1", null, "c1"],
    "Policy B verifies Policy A's partial cursor against the source, then rewinds instead of resuming it");
  store = new ExtractionStore(f.storePath);
  try {
    const cp = store.readCheckpoint(s.sessionId)!;
    assert.equal(cp.cursor, "c1");
    assert.equal(cp.completeRevision, null);
    assert.equal(cp.policyFingerprint, fpB);
    assert.deepEqual(store.records(s.sessionId).map(r => r.text), [p1.text]);
  } finally { store.close(); }

  // Second Policy B run resumes c1 cleanly, extracts p2, and certifies complete_revision under Policy B.
  const r3 = await runExtraction(makeOpts(cfgB));
  assert.equal(r3.status, "completed");
  assert.equal(r3.accepted, 1);
  store = new ExtractionStore(f.storePath);
  try {
    const cp = store.readCheckpoint(s.sessionId)!;
    assert.equal(cp.cursor, "c2");
    assert.equal(cp.completeRevision, buildCompleteRevision(s.sourceRevision, fpB));
    assert.equal(cp.policyFingerprint, fpB);
    assert.deepEqual(store.records(s.sessionId).map(r => r.text), [p1.text, p2.text]);
  } finally { store.close(); }

  // Third Policy B run skips without reopening delta.
  const readsBeforeSkip = observedCursors.length;
  const r4 = await runExtraction(makeOpts(cfgB));
  assert.equal(r4.unchanged, 1);
  assert.equal(observedCursors.length, readsBeforeSkip);

  // Legacy pre-migration database with an unversioned partial cursor (no policy_fingerprint column) migrates and rewinds.
  const legacy = await fixture(t);
  const raw = new DatabaseSync(legacy.storePath);
  try {
    raw.exec(`
      CREATE TABLE memory_schema (component TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
      INSERT INTO memory_schema VALUES ('storage', 1), ('extraction', 1);
      CREATE TABLE extraction_worker (
        id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
        next_run INTEGER NOT NULL DEFAULT 0, live_since INTEGER NOT NULL
      ) STRICT;
      INSERT INTO extraction_worker(id, live_since) VALUES (1, 0);
      CREATE TABLE extraction_sessions (
        session_id TEXT PRIMARY KEY, metadata TEXT NOT NULL CHECK(json_valid(metadata)), cursor TEXT,
        extract_since INTEGER NOT NULL,
        context TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(context)), updated_at INTEGER NOT NULL,
        error TEXT, complete_revision TEXT
      ) STRICT;
      CREATE TABLE extracted_memories (
        id TEXT NOT NULL, revision INTEGER NOT NULL, session_id TEXT NOT NULL REFERENCES extraction_sessions(session_id),
        text TEXT NOT NULL, digest TEXT NOT NULL, evidence TEXT NOT NULL CHECK(json_valid(evidence)),
        observed_at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','superseded','withdrawn')),
        judgment TEXT NOT NULL CHECK(json_valid(judgment)), prompt_version TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(id,revision)
      ) STRICT;
      CREATE UNIQUE INDEX extracted_current ON extracted_memories(id) WHERE status='active';
      CREATE UNIQUE INDEX extracted_duplicate ON extracted_memories(session_id,digest) WHERE status='active';
    `);
    raw.prepare("INSERT INTO extraction_sessions(session_id,metadata,cursor,extract_since,context,updated_at,error,complete_revision) VALUES(?,?,?,?,?,?,NULL,NULL)")
      .run(s.sessionId, JSON.stringify(s), "c1", 0, JSON.stringify([m1]), Date.now());
  } finally { raw.close(); }

  const legacyCursors: (string | null)[] = [];
  const legacyRun = await runExtraction({
    ...makeOpts(cfgB),
    storePath: legacy.storePath,
    readPage: async (_id, _name, _s, cursor) => {
      legacyCursors.push(cursor);
      if (cursor === null) return { kind: "page", cursor: "c1", hasMore: true, entryCount: 2, messages: [m1, pad] };
      if (cursor === "c1") return { kind: "page", cursor: "c2", hasMore: false, entryCount: 1, messages: [m2] };
      return { kind: "page", cursor: "c2", hasMore: false, entryCount: 0, messages: [] };
    },
  });
  assert.equal(legacyRun.status, "completed");
  assert.equal(legacyRun.accepted, 1);
  assert.deepEqual(legacyCursors.slice(0, 2), ["c1", null],
    "unversioned legacy partial cursor is verified against the source, then rewinds to null");
  const legacyStore = new ExtractionStore(legacy.storePath);
  try {
    const cp = legacyStore.readCheckpoint(s.sessionId)!;
    assert.equal(cp.cursor, "c1");
    assert.equal(cp.policyFingerprint, fpB);
    assert.deepEqual(legacyStore.records(s.sessionId).map(r => r.text), [p1.text]);
  } finally { legacyStore.close(); }
});

test("extraction-runtime gateway_stop then gateway_start with extraction disabled returns disabled on RPC", async () => {
  const hooks = new Map<string, () => void | Promise<void>>();
  let rpcHandler: ((req: { params: unknown; respond: (ok: boolean, data?: unknown, err?: { code?: string; message?: string }) => void }) => Promise<void>) | undefined;
  const api = {
    config: { agents: { entries: { main: { workspace: tmpdir() } } } },
    logger: { warn() {} },
    registerCli() {},
    on(name: string, fn: () => void | Promise<void>) { hooks.set(name, fn); },
    registerGatewayMethod(name: string, fn: typeof rpcHandler) { if (name === "unblock-memory.extract") rpcHandler = fn; },
  } as unknown as OpenClawPluginApi;

  const disabledConfig = resolveConfig(undefined);
  assert.equal(disabledConfig.extraction.enabled, false);
  let scheduledRuns = 0;
  registerExtraction(api, disabledConfig, undefined, {
    runExtraction: async ({ config: runCfg, scheduled }) => {
      if (scheduled) scheduledRuns++;
      return { status: runCfg.extraction.enabled ? ("completed" as const) : ("disabled" as const) } as Awaited<ReturnType<typeof runExtraction>>;
    },
  });

  assert.ok(rpcHandler);
  assert.ok(hooks.has("gateway_stop"));
  assert.ok(hooks.has("gateway_start"), "gateway_start must be registered even when extraction is disabled");

  const invoke = async () => {
    let reply: { ok: boolean; data?: unknown; err?: { code?: string; message?: string } } | undefined;
    await rpcHandler!({ params: { agentId: "main" }, respond: (ok, data, err) => { reply = { ok, data, err }; } });
    return reply!;
  };

  assert.deepEqual(await invoke(), { ok: true, data: { status: "disabled" }, err: undefined });

  await hooks.get("gateway_stop")!();
  const whileStopped = await invoke();
  assert.equal(whileStopped.ok, false);
  assert.equal(whileStopped.err?.code, ErrorCodes.UNAVAILABLE);

  await hooks.get("gateway_start")!();
  assert.equal(scheduledRuns, 0, "gateway_start must not trigger scheduled ticks when extraction is disabled");
  assert.deepEqual(await invoke(), { ok: true, data: { status: "disabled" }, err: undefined });
});

test("upgrading a v0.15.x node is forward-only: same policy fingerprint, no cursor rewind, no resurrected rows", async t => {
  const f = await fixture(t);
  const cfg = config();
  assert.equal(EXTRACTION_VERSION, DEFAULTS.extraction.version, "the prompt version is unchanged");
  // The exact v0.15.3 fingerprint recipe, computed independently of extractionPolicyFingerprint.
  const legacy = createHash("sha256").update(JSON.stringify({
    version: DEFAULTS.extraction.version, historyMessages: cfg.extraction.historyMessages,
    minSupport: cfg.extraction.minSupport, minRetention: cfg.extraction.minRetention,
    minReplacement: cfg.extraction.minReplacement,
    extractorModel: cfg.decisionModel.model ?? null, validatorModel: cfg.decisionModel.model ?? null,
  })).digest("hex");
  assert.equal(extractionPolicyFingerprint({ version: EXTRACTION_VERSION, ...cfg.extraction,
    extractorModel: cfg.decisionModel.model, validatorModel: cfg.decisionModel.model }), legacy);
  // Seed a v0.15.x checkpoint: an advanced cursor, one active fact and one superseded revision.
  const store = new ExtractionStore(f.storePath), owner = store.claim(false, 0)!;
  store.checkpoint(session, owner, 0, legacy);
  store.commit({ session, expected: null, cursor: "c1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }],
    owner, version: DEFAULTS.extraction.version, policyFingerprint: legacy });
  store.db.prepare(`INSERT INTO extracted_memories VALUES('old',1,'s1','Bek liked blue.','d','[]',500,'superseded','{}','v11',1)`).run();
  store.release(owner); store.close();
  const cursors: (string | null)[] = [];
  const next = { ...messages[0]!, id: "m2", timestamp: 2000, text: "I live in Brooklyn." };
  const result = await runExtraction({ config: cfg, storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [session],
    signal: signal(), validate: acceptAll,
    readPage: async (_id, _name, _s, cursor) => { cursors.push(cursor); return cursor === "c2" ? page("c2", []) : page("c2", [next]); },
    extract: async () => [{ text: "Bek lives in Brooklyn.", replaces: null, evidence: [{ messageId: "m2", quote: next.text }] }] });
  assert.equal(result.accepted, 1);
  assert.equal(cursors[0], "c1", "resumes the stored cursor");
  assert.ok(!cursors.includes(null), "never replays history from the start");
  const reopened = new ExtractionStore(f.storePath);
  try {
    assert.equal(reopened.readCheckpoint("s1")?.policyFingerprint, legacy);
    assert.deepEqual(reopened.records("s1").map(r => r.text), [proposal.text, "Bek lives in Brooklyn."]);
    assert.equal(reopened.db.prepare("SELECT status FROM extracted_memories WHERE id='old'").get()?.status, "superseded");
  } finally { reopened.close(); }
});

test("a non-default validatorBatchMaxStateBytes changes the run fingerprint; the legacy default keeps exact parity", () => {
  const legacy = "legacy-fingerprint";
  assert.equal(DEFAULTS.extraction.validatorBatchMaxStateBytes, 240_000);
  assert.equal(extractionRunFingerprint(legacy, {}), legacy, "bundled defaults keep the legacy fingerprint");
  assert.equal(extractionRunFingerprint(legacy, {}, 240_000), legacy);
  const raised = extractionRunFingerprint(legacy, {}, 480_000);
  assert.notEqual(raised, legacy, "raising the validator budget reopens proposals rejected as state_too_large");
  assert.notEqual(extractionRunFingerprint(legacy, {}, 120_000), raised);
  // Proposal-limit overrides alone keep their pre-existing recipe.
  assert.equal(extractionRunFingerprint(legacy, { maxProposals: 3 }, 240_000),
    createHash("sha256").update(JSON.stringify({ legacyFingerprint: legacy, proposalLimits: { maxProposals: 3 } })).digest("hex"));
  assert.notEqual(extractionRunFingerprint(legacy, { maxProposals: 3 }, 480_000), extractionRunFingerprint(legacy, { maxProposals: 3 }));
});

test("an intentional rewind verifies the stored cursor first, so a rewritten source withdraws stale observations", async t => {
  for (const [name, rewind] of [
    ["broader backfill", { since: 0, config: config() }],
    ["policy change", { since: undefined, config: config({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, minSupport: 0.8 } }) }],
  ] as const) {
    await t.test(name, async t => {
      const f = await fixture(t);
      const store = new ExtractionStore(f.storePath), owner = store.claim(false, 0)!;
      store.checkpoint(session, owner, 5000);
      store.commit({ session, expected: null, cursor: "g1:1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
      store.release(owner); store.close();
      const cursors: (string | null)[] = [];
      const fresh = { ...messages[0]!, id: "n1", timestamp: 6000, text: "I moved to Queens." };
      const result = await runExtraction({ config: rewind.config, storePath: f.storePath, agentId: "main", agentName: "Bill",
        sessions: () => [session], since: rewind.since, signal: signal(), validate: acceptAll,
        readPage: async (_id, _name, _s, cursor) => {
          cursors.push(cursor);
          // The session was rewritten: the old generation's cursor no longer exists.
          if (cursor?.startsWith("g1:")) return { kind: "reset", cursor: "g2:0" };
          return page("g2:1", [fresh]);
        },
        extract: async () => [{ text: "Bek moved to Queens.", replaces: null, evidence: [{ messageId: "n1", quote: fresh.text }] }] });
      assert.equal(result.status, "completed");
      assert.deepEqual(cursors.slice(0, 2), ["g1:1", null], "verifies the old cursor before replaying from the start");
      const reopened = new ExtractionStore(f.storePath);
      try {
        assert.deepEqual(reopened.records("s1").map(r => r.text), ["Bek moved to Queens."], "deleted-source observations are withdrawn");
        assert.equal(reopened.db.prepare("SELECT status FROM extracted_memories WHERE text=?").get(proposal.text)?.status, "withdrawn");
      } finally { reopened.close(); }
    });
  }
  await t.test("an unavailable source keeps the cursor for the next verification", async t => {
    const f = await fixture(t);
    const store = new ExtractionStore(f.storePath), owner = store.claim(false, 0)!;
    store.checkpoint(session, owner, 5000);
    store.commit({ session, expected: null, cursor: "g1:1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
    store.release(owner); store.close();
    const result = await runExtraction({ config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
      sessions: () => [session], since: 0, signal: signal(), readPage: async () => ({ kind: "unavailable" }) });
    assert.equal(result.status === "completed" && result.failed, 1);
    const reopened = new ExtractionStore(f.storePath);
    try {
      assert.equal(reopened.readCheckpoint("s1")?.cursor, "g1:1");
      assert.equal(reopened.readCheckpoint("s1")?.since, 5000);
      assert.equal(reopened.records("s1").length, 1);
    } finally { reopened.close(); }
  });
});

test("a failed policy replay retains the evidence fence across a later source rewrite", async t => {
  for (const credentials of ["configured", "missing", "invalid"]) await t.test(credentials, async t => {
    const f = await fixture(t);
    let generation = "g1";
    const run = (cfg = config(), extract: NonNullable<Parameters<typeof runExtraction>[0]["extract"]> = async () => [proposal]) =>
      runExtraction({ config: cfg, storePath: f.storePath, agentId: "main", agentName: "Bill",
        sessions: () => [session], since: 0, signal: signal(), validate: acceptAll, extract,
        readPage: async (_id, _name, _session, cursor) => {
          if (cursor && !cursor.startsWith(generation + ":")) return { kind: "reset", cursor: generation + ":0" };
          return page(generation + ":1", !cursor && generation === "g1" ? messages : []);
        },
      });

    assert.equal((await run()).accepted, 1);
    const replay = config({ extraction: { enabled: true, chatTypes: ["channel"], minSupport: 0.8 } });
    assert.equal((await run(replay, async () => { throw new Error("provider unavailable"); })).failed, 1);
    assert.deepEqual(readExtractedRecords(f.storePath).map(record => record.text), [proposal.text], "same-branch replay retains prior evidence");

    generation = "g2";
    const cfg = credentials === "configured" ? replay : {
      ...replay,
      decisionModel: { ...replay.decisionModel, enabled: credentials === "invalid", apiKey: "invalid key" },
    };
    const extract = t.mock.fn(async () => []);
    if (credentials === "invalid") await assert.rejects(run(cfg, extract), { code: "invalid_credential" });
    else assert.equal((await run(cfg, extract)).status, credentials === "configured" ? "completed" : "unavailable");
    assert.equal(extract.mock.callCount(), 0);
    assert.deepEqual(readExtractedRecords(f.storePath), [], "rewritten evidence is withdrawn even though replay cleared its scan cursor");
  });
});

test("replay cannot replace the old evidence fence if the branch changes after its initial check", async t => {
  const f = await fixture(t);
  const fresh = { ...messages[0]!, id: "m2", text: "My favorite color is blue." };
  const replacement: MemoryProposal = {
    ...proposal, text: "Bek's favorite color is blue.", evidence: [{ messageId: fresh.id, quote: fresh.text }],
  };
  let generation = "g1";
  let rewriteOnReplay = false;
  const run = (version: string, extract: NonNullable<Parameters<typeof runExtraction>[0]["extract"]>) =>
    runExtraction({ config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
      sessions: () => [session], since: 0, signal: signal(), version, validate: acceptAll, extract,
      readPage: async (_id, _name, _session, cursor) => {
        if (rewriteOnReplay && cursor === null) generation = "g2";
        if (cursor && !cursor.startsWith(generation + ":")) return { kind: "reset", cursor: generation + ":0" };
        return page(generation + ":1", cursor ? [] : generation === "g1" ? messages : [fresh]);
      },
    });

  assert.equal((await run("before", async () => [proposal])).accepted, 1);
  rewriteOnReplay = true;
  assert.equal((await run("after", async () => [])).status, "completed");
  assert.deepEqual(readExtractedRecords(f.storePath), [], "the finished G2 replay must not certify G1 facts");
  assert.equal((await run("after", async () => [replacement])).accepted, 1);
  assert.deepEqual(readExtractedRecords(f.storePath).map(record => record.text), [replacement.text]);
});

test("legacy migration withholds active facts whose scan cursor does not prove their evidence", async t => {
  const f = await fixture(t);
  const store = new ExtractionStore(f.storePath);
  try {
    const owner = store.claim(false, 0)!;
    store.checkpoint(session, owner, 0);
    store.commit({ session, expected: null, cursor: "g1:1", context: [], accepted: [{ proposal, observedAt: 1000, judgment: {} }],
      owner, version: "test" });
    store.release(owner);
    // Before anchors existed, a replay could leave a new branch's cursor alongside old active facts.
    store.db.exec("ALTER TABLE extraction_sessions DROP COLUMN source_fences; UPDATE extraction_sessions SET cursor='g2:1'");
  } finally { store.close(); }

  const reopened = new ExtractionStore(f.storePath);
  try {
    assert.deepEqual(reopened.records(), [], "migration itself must withhold the uncertified facts");
    assert.equal(reopened.readCheckpoint(session.sessionId)?.cursor, null, "queue a replay from the start");
    assert.equal(reopened.db.prepare("SELECT status FROM extracted_memories WHERE text=?").get(proposal.text)?.status, "withdrawn");
  } finally { reopened.close(); }
});

test("bounded proof-only runs rotate verified sessions and reach a later rewritten branch", async t => {
  const f = await fixture(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const later = { ...session, sessionId: "s2" };
  const seed = new ExtractionStore(f.storePath);
  try {
    const owner = seed.claim(false, 0)!;
    for (const candidate of [session, later]) {
      seed.checkpoint(candidate, owner, 0);
      seed.commit({ session: candidate, expected: null, cursor: "g1:1", context: [],
        accepted: [{ proposal, observedAt: 1000, judgment: {} }], owner, version: "test" });
    }
    seed.release(owner);
  } finally { seed.close(); }
  const checked: string[] = [];
  const run = () => runExtraction({
    config: config({ decisionModel: { enabled: false },
      extraction: { enabled: true, chatTypes: ["channel"], maxBatches: 1 } }),
    storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [session, later], signal: signal(),
    readPage: async (_id, _name, candidate) => {
      checked.push(candidate.sessionId);
      return candidate.sessionId === later.sessionId ? { kind: "reset", cursor: "g2:0" } : page("g1:1", []);
    },
    extract: async () => assert.fail("unexpected model request"),
  });
  assert.equal((await run()).status, "unavailable");
  assert.deepEqual(checked, [session.sessionId]);
  assert.equal(readExtractedRecords(f.storePath).length, 2);
  assert.equal((await run()).status, "unavailable");
  assert.deepEqual(checked, [session.sessionId, later.sessionId]);
  assert.deepEqual(readExtractedRecords(f.storePath).map(record => record.sessionId), [session.sessionId]);
});

test("a repeated no-span quote never rebinds to an unrelated speaker", async t => {
  const text = "The launch moved to Friday.";
  const bek: ExtractionMessage = { id: "bek", speaker: "Bek", role: "user", text, timestamp: 1000 };
  const rico: ExtractionMessage = { id: "rico", speaker: "Rico", role: "user", text, timestamp: 2000 };
  const bekAgain: ExtractionMessage = { ...bek, id: "bek-again", timestamp: 3000 };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    Response.json({ model: JSON.parse(String(init.body)).model, answers: { memories: { value: [text, text, text] } } }));
  const proposals = await extractWithDecisionModel({ messages: [bek, rico, bekAgain], newIds: ["bek", "rico", "bek-again"],
    apiKey: "test", signal: signal() });
  assert.deepEqual(proposals.map(p => [p.text, p.evidence[0]!.messageId]), [[`Bek: ${text}`, "bek"], [`Bek: ${text}`, "bek-again"]]);
  const single = await extractWithDecisionModel({ messages: [bek, rico], newIds: ["bek", "rico"], apiKey: "test", signal: signal() });
  assert.deepEqual(single.map(p => p.evidence[0]!.messageId), ["bek"], "the repeat is dropped, not given to Rico");
});

test("scheduled extraction failures log a sanitized agent/error summary instead of discarding the cause", async () => {
  const hooks = new Map<string, () => void | Promise<void>>();
  const warnings: string[] = [];
  const api = {
    config: { agents: { entries: { main: { workspace: tmpdir() } } } },
    logger: { warn(message: string) { warnings.push(message); } },
    registerCli() {}, registerGatewayMethod() {},
    on(name: string, fn: () => void | Promise<void>) { hooks.set(name, fn); },
  } as unknown as OpenClawPluginApi;
  let failed!: () => void;
  const done = new Promise<void>(resolve => { failed = resolve; });
  registerExtraction(api, config({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 60 } }), undefined, {
    runExtraction: async () => {
      setImmediate(failed);
      throw Object.assign(new TypeError("database is locked\nPRIVATE transcript text"), { code: "SQLITE_BUSY",
        detail: "sk-live-abcdefghijklmnop" });
    },
  });
  await hooks.get("gateway_start")!();
  await done; await new Promise(resolve => setImmediate(resolve));
  await hooks.get("gateway_stop")!();
  assert.equal(warnings.length, 1);
  const logged = JSON.parse(warnings[0]!.slice(warnings[0]!.indexOf("{")));
  assert.deepEqual(logged, { agentId: "main", error: "TypeError", code: "SQLITE_BUSY", message: "database is locked" });
  assert.ok(!warnings[0]!.includes("PRIVATE"), "only the first message line is logged, never transcript content");
});

test("extraction sessions fail closed when the conversation kind disagrees with the window chat type", async t => {
  const root = await tempDir(t, "extraction-chat-kind-");
  const path = join(root, "agent.sqlite"), db = createAgentDatabase(path);
  t.after(() => db.close());
  insertSession(db, { sessionId: "agree", chatType: "channel" });
  insertSession(db, { sessionId: "disagree", chatType: "channel" });
  db.exec("ALTER TABLE session_windows ADD COLUMN updated_at INTEGER; ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER");
  db.prepare("UPDATE conversations SET kind='direct' WHERE conversation_id='conversation-disagree'").run();
  assert.deepEqual(extractionSessions(path, "main", ["channel"]).map(s => s.sessionId), ["agree"]);
  assert.deepEqual(extractionSessions(path, "main", ["channel", "direct"]).map(s => s.sessionId), ["agree"],
    "a window/conversation disagreement is skipped even when both types are allowed");
});

test("undatable non-conversation SDK events are filtered instead of wedging the session; undated visible text still fails", async () => {
  const page = (entries: unknown[]) => readExtractionPage("main", "Bill", session, null, async () =>
    ({ kind: "page", cursor: "c", hasMore: false, entries }));
  const result = await page([
    { entryId: "tool", message: { role: "toolResult", content: "irrelevant" } },
    { entryId: "compaction", message: null },
    { entryId: "human", message: { role: "user", content: "Deploys now go through staging first." }, createdAt: "2026-11-27T00:01:00Z" },
  ]);
  assert.equal(result.kind, "page");
  assert.deepEqual(result.kind === "page" && result.messages.map(m => m.id), ["human"]);
  await assert.rejects(page([{ entryId: "undated", message: { role: "user", content: "Visible but undated" } }]),
    /no source date/);
});

test("validatorConcurrency defaults serial, accepts zero (unlimited) and reaches the validator", async t => {
  assert.equal(config().extraction.validatorConcurrency, DEFAULTS.extraction.validatorConcurrency);
  assert.equal(config().extraction.validatorConcurrency, 1);
  assert.equal(config({ extraction: { enabled: true, chatTypes: ["channel"], validatorConcurrency: 0 } }).extraction.validatorConcurrency, 0);
  for (const value of [-1, 1.5, "2", null]) {
    assert.throws(() => config({ extraction: { enabled: true, chatTypes: ["channel"], validatorConcurrency: value } }), /validatorConcurrency/);
  }
  const f = await fixture(t);
  const seen: (number | undefined)[] = [];
  await runExtraction({ config: config({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, validatorConcurrency: 3 } }),
    storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [session], since: 0, signal: signal(),
    readPage: async () => page("c1"), extract: async () => [proposal],
    validate: async params => { seen.push(params.concurrency); return acceptAll(params); } });
  assert.deepEqual(seen, [3]);
});

const packFixture = (count: number) => {
  const source = Array.from({ length: count }, (_, i) => ({ ...messages[0]!, id: `m${i}`, timestamp: 1000 + i, text: `Fact number ${i}.` }));
  const proposals = source.map((m): MemoryProposal => ({ text: `Bek: ${m.text}`, replaces: null, evidence: [{ messageId: m.id, quote: m.text }] }));
  return { source, proposals, newIds: source.map(m => m.id) };
};
const packFacts = (init: RequestInit) => (JSON.parse(String(init.body)).state[0].proposals as { text: string }[])
  .map(p => Number(/Fact number (\d+)/u.exec(p.text)![1]));

test("validatorConcurrency judges packs concurrently and preserves exact output order", async t => {
  const { source, proposals, newIds } = packFixture(11); // validatorBatchSize 4 -> 3 packs
  for (const concurrency of [1, 2, 0]) {
    let inFlight = 0, peak = 0;
    const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const facts = packFacts(init);
      inFlight++; peak = Math.max(peak, inFlight);
      // Earlier packs finish last, so completion order is the reverse of dispatch order.
      await new Promise(resolve => setTimeout(resolve, 30 - facts[0]! * 2));
      inFlight--;
      return Response.json({ answers: Object.fromEntries(facts.flatMap((fact, i) => [
        [`support_${i}`, { type: "choice", choice: "supported", confidence: 0.99, probabilities: { supported: 0.99, contradicted: 0, unsupported: 0.01 } }],
        [`retain_${i}`, { type: "noul", noul: fact % 3 === 0 ? 0.1 : 0.99 }],
      ])) });
    });
    const judgments = await validateExtractedMemories({ proposals, messages: source, newIds, apiKey: "test", signal: signal(),
      thresholds, concurrency });
    assert.equal(fetch.mock.callCount(), 3);
    assert.equal(peak, concurrency === 1 ? 1 : concurrency === 2 ? 2 : 3, `concurrency ${concurrency}`);
    assert.deepEqual(judgments.map(j => j.accepted), proposals.map((_, i) => i % 3 !== 0));
    assert.deepEqual(judgments.map(j => j.reason === "judged" ? j.scores.useful : undefined), proposals.map((_, i) => i % 3 === 0 ? 0.1 : 0.99));
    fetch.mock.restore();
  }
});

test("validatorConcurrency aborts in-flight sibling packs and stops dispatch on the first pack failure", async t => {
  const { source, proposals, newIds } = packFixture(16); // 4 packs
  const aborted: number[] = [];
  const dispatched: number[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const first = packFacts(init)[0]!;
    dispatched.push(first);
    if (first === 0) {
      await new Promise(resolve => setTimeout(resolve, 10));
      return new Response("boom", { status: 500 });
    }
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => { aborted.push(first); reject(init.signal!.reason); };
      if (init.signal!.aborted) onAbort(); else init.signal!.addEventListener("abort", onAbort, { once: true });
    });
  });
  const caller = new AbortController();
  await assert.rejects(validateExtractedMemories({ proposals, messages: source, newIds, apiKey: "test", signal: caller.signal,
    thresholds, concurrency: 3 }), /HTTP 500/u);
  assert.equal(fetch.mock.callCount(), 3, "the fourth pack is never dispatched");
  assert.deepEqual(dispatched, [0, 4, 8]);
  assert.deepEqual(aborted.sort((a, b) => a - b), [4, 8], "in-flight siblings are cancelled");
  assert.equal(caller.signal.aborted, false, "the caller's signal is never aborted by a local failure");

  // A caller abort still propagates as the caller's reason.
  fetch.mock.mockImplementation(async (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) =>
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })));
  const cancelled = new AbortController();
  const pending = validateExtractedMemories({ proposals, messages: source, newIds, apiKey: "test", signal: cancelled.signal,
    thresholds, concurrency: 0 });
  setTimeout(() => cancelled.abort(new Error("caller cancelled")), 5);
  await assert.rejects(pending, /caller cancelled/u);
});

test("an unchanged complete session skips the checkpoint write; policy, backfill, metadata and anchor rewrites still write", async t => {
  const f = await fixture(t);
  let meta: ExtractionSession = { ...session, sourceRevision: "r1" };
  let rewritten = false, extractions = 0;
  const base = { config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill", signal: signal(), since: 1000 as number | undefined,
    sessions: () => [meta], validate: acceptAll,
    readPage: async (_id: string, _name: string, _s: ExtractionSession, cursor: string | null): Promise<ExtractionPage> => {
      if (rewritten && cursor?.startsWith("g1:")) return { kind: "reset", cursor: "g2:0" };
      if (cursor === "g1:1" || cursor === "g2:1") return page(cursor, []);
      return page(rewritten ? "g2:1" : "g1:1");
    },
    extract: async () => { extractions++; return [proposal]; } };
  const first = await runExtraction(base);
  assert.equal(first.status === "completed" && first.accepted, 1);
  const checkpoints = t.mock.method(ExtractionStore.prototype, "checkpoint");
  const renews = t.mock.method(ExtractionStore.prototype, "renew");
  const observer = new DatabaseSync(f.storePath);
  t.after(() => observer.close());
  const row = () => observer.prepare("SELECT metadata,cursor,extract_since,complete_revision,policy_fingerprint,updated_at,source_fences FROM extraction_sessions WHERE session_id='s1'").get();
  const run = async (extra: Partial<typeof base> = {}) => {
    checkpoints.mock.resetCalls(); renews.mock.resetCalls();
    const result = await runExtraction({ ...base, ...extra });
    assert.equal(result.status, "completed");
    return result as Extract<typeof result, { status: "completed" }>;
  };

  const before = row();
  for (const since of [1000, 2000, undefined]) {
    const result = await run({ since });
    assert.equal(result.unchanged, 1);
    assert.equal(checkpoints.mock.callCount(), 0, `since ${since}: no BEGIN IMMEDIATE checkpoint`);
    assert.equal(renews.mock.callCount(), 0, `since ${since}: no lease-renew write`);
  }
  assert.deepEqual(row(), before, "an unchanged session row is untouched");
  assert.equal(extractions, 1);

  meta = { ...meta, startedAt: 2 };
  assert.equal((await run()).unchanged, 1);
  assert.equal(checkpoints.mock.callCount(), 1, "a metadata change still writes");
  assert.equal(JSON.parse(String(row()!.metadata)).startedAt, 2);
  await run();
  assert.equal(checkpoints.mock.callCount(), 0);

  await run({ since: 0 });
  assert.equal(checkpoints.mock.callCount(), 1, "a broader backfill is never skipped");
  assert.equal(extractions, 2);
  assert.equal(Number(row()!.extract_since), 0);
  await run({ since: 0 });
  assert.equal(checkpoints.mock.callCount(), 0);

  const policy = config({ extraction: { enabled: true, chatTypes: ["channel"], intervalMinutes: 0, minSupport: 0.8 } });
  await run({ config: policy });
  assert.equal(checkpoints.mock.callCount(), 1, "a policy change still replays");
  assert.equal(extractions, 3);
  await run({ config: policy });
  assert.equal(checkpoints.mock.callCount(), 0);

  // Anchors are verified before the precheck: a rewritten retained fence withdraws facts even when the
  // session's source revision did not move, so the precheck never certifies a stale completion.
  observer.prepare("UPDATE extraction_sessions SET source_fences='[\"g1:0\",\"g1:1\"]' WHERE session_id='s1'").run();
  rewritten = true;
  await run({ config: policy });
  assert.equal(checkpoints.mock.callCount(), 1, "an anchor rewrite resets and rescans");
  assert.equal(extractions, 4);
  assert.equal(row()!.cursor, "g2:1");
  assert.equal(observer.prepare("SELECT status FROM extracted_memories WHERE text=? ORDER BY created_at").get(proposal.text)?.status, "withdrawn");
  // A moved source revision is never skipped.
  meta = { ...meta, sourceRevision: "r2" };
  await run({ config: policy });
  assert.equal(checkpoints.mock.callCount(), 1, "a new source revision still checkpoints");

  const store = new ExtractionStore(f.storePath);
  try {
    const completeRevision = String(row()!.complete_revision);
    const fp = String(row()!.policy_fingerprint);
    const owner = store.claim(false, 0)!;
    const version = () => Number(observer.prepare("PRAGMA data_version").get()!.data_version);
    const v = version();
    assert.equal(store.isUnchangedSession(meta, owner, completeRevision, fp), true);
    assert.equal(version(), v, "the precheck itself never writes");
    assert.equal(store.isUnchangedSession(meta, "someone-else", completeRevision, fp), false, "a lost lease falls through to checkpoint()");
    assert.equal(store.isUnchangedSession({ ...meta, sessionId: "missing" }, owner, completeRevision, fp), false);
    store.release(owner);
  } finally { store.close(); }
});

test("proposal drops are counted by the stage that stopped each item", async t => {
  const question: ExtractionMessage = { id: "q", speaker: "Bill", role: "assistant", text: "Is your favorite color blue?", timestamp: 1000 };
  const answer: ExtractionMessage = { ...messages[0]!, text: "No, it is red. I also like jazz.", timestamp: 2000 };
  let reply: (state: string) => object = () => ({});
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { state, model } = JSON.parse(String(init.body));
    return Response.json({ model, answers: { memories: reply(state) } });
  });
  const params = { messages: [question, answer], newIds: ["m1"], apiKey: "test", signal: signal(),
    maxFactChars: 0, maxQuoteChars: 0, maxEvidencePerProposal: 0 };
  const spanned = (state: string) => {
    const start = state.indexOf(question.text);
    const end = state.indexOf("No, it is red.") + "No, it is red.".length;
    return {
      value: ["resolved exchange", question.text, "I also like jazz.", "duplicate", 42, "  "],
      spans: [[start, end], [start, start + question.text.length], [end + 1, end + 18], [start, end], [start, end], [start, end]],
      confidences: [0.99, 0.99, 0.49, 0.99, 0.99, 0.99],
    };
  };
  const run = async (overrides: object = {}) => {
    const drops = emptyProposalDrops();
    const proposals = await extractWithDecisionModel({ ...params, ...overrides }, undefined, drops);
    return { proposals: proposals.length, drops };
  };

  reply = spanned;
  assert.deepEqual(await run(), { proposals: 1, drops: { ...emptyProposalDrops(),
    returned: 6, blank: 2, lowConfidence: 1, noNewEvidence: 1, duplicate: 1 } });
  assert.deepEqual(await run({ maxEvidencePerProposal: 1 }), { proposals: 0, drops: { ...emptyProposalDrops(),
    returned: 6, blank: 2, lowConfidence: 1, noNewEvidence: 1, evidenceLimits: 2 } },
    "a two-quote exchange over the evidence limit is counted there, before the duplicate check");

  reply = () => ({ value: ["No, it is red.", "I also like jazz.", "Bek prefers tea."], confidences: [0.9, 0.9, 0.9] });
  assert.deepEqual(await run(), { proposals: 2, drops: { ...emptyProposalDrops(), returned: 3, unmappedQuote: 1 } },
    "an item whose text is in no new message has no quote to cite");
  assert.deepEqual(await run({ maxProposals: 1 }), { proposals: 1, drops: { ...emptyProposalDrops(), returned: 3, overCap: 2 } },
    "items after the proposal cap are counted, not examined");

  reply = () => ({ value: [], p_null: 1 });
  assert.deepEqual(await run(), { proposals: 0, drops: emptyProposalDrops() }, "an empty answer is distinguishable from an answer that was all dropped");
  reply = () => ({ value: ["No, it is red.", "I also like jazz."], p_null: 1 });
  assert.deepEqual(await run(), { proposals: 0, drops: { ...emptyProposalDrops(), returned: 2, nullAnswer: 2 } },
    "nonempty p_null=1 answers are counted in returned and nullAnswer instead of looking empty");
  assert.deepEqual((await extractWithDecisionModel(params)), [], "callers that do not ask for counts are unaffected");
});

test("each committed chunk records where its candidates stopped, without their text", async t => {
  const f = await fixture(t);
  const source = ["likes red", "ships on Friday", "maybe likes jazz", "is the tech lead", "prefers tea", "uses vim"].map((text, i) =>
    ({ ...messages[0]!, id: `m${i + 1}`, text: `Bek ${text}.`, timestamp: (i + 1) * 1000 }));
  const proposals = source.map(message => ({ text: `SECRET-FACT ${message.text}`, replaces: null, evidence: [{ messageId: message.id, quote: message.text }] }));
  const judged = (supported: number, useful: number, accepted = false, supportChoice?: "supported" | "contradicted" | "unsupported") => ({
    accepted, reason: "judged" as const, ...(supportChoice ? { supportChoice } : {}),
    scores: { supported, useful }, thresholds: { minSupport: 0.9, minRetention: 0.9 },
  });
  const result = await runExtraction({ config: config(), storePath: f.storePath, agentId: "main", agentName: "Bill",
    sessions: () => [session], since: 0, signal: signal(), readPage: async () => page("c1", source),
    extract: async (_params, _tokens, drops) => {
      Object.assign(drops!, { returned: 10, lowConfidence: 3, noNewEvidence: 1 });
      return proposals;
    },
    validate: async () => [
      judged(0.99, 0.97, true, "supported"),
      judged(0.99, 0.6124, false, "supported"),          // lasting-fact gate
      judged(0.7996, 0.99, false, "supported"),          // support gate: rounds to 0.800, must NOT pass 0.8 unrounded
      judged(0.55, 0.95, false, "unsupported"),          // below threshold AND unsupported choice: must NOT count in wouldPassAt
      judged(0.95, 0.95, false),                         // both scores clear, mock omits supportChoice -> notSupported
      { accepted: false, reason: "invalid_evidence" as const },
    ],
  });
  assert.deepEqual(result, { status: "completed", processed: 1, accepted: 1, rejected: 5, unchanged: 0, failed: 0 },
    "the run result keeps its shape");

  const store = new ExtractionStore(f.storePath);
  try {
    const rows = store.db.prepare("SELECT session_id,prompt_version,stats FROM extraction_funnel").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.session_id, session.sessionId);
    assert.equal(rows[0]!.prompt_version, EXTRACTION_VERSION);
    assert.doesNotMatch(String(rows[0]!.stats), /SECRET-FACT|Bek |Friday|jazz/u, "counts and scores only");
    const expected = {
      retentionDays: 90, chunks: 1, sessions: 1, newMessages: 6, returned: 10,
      dropped: { nullAnswer: 0, blank: 0, lowConfidence: 3, unmappedQuote: 0, evidenceLimits: 0, noNewEvidence: 1, duplicate: 0, overCap: 0 },
      proposed: 6,
      rejected: { invalidEvidence: 1, stateTooLarge: 0, supportBelowThreshold: 1, retentionBelowThreshold: 1, notSupported: 2, evidenceUnavailable: 0 },
      accepted: 1, written: 1,
      // 4 judged rejections (even count!):
      // supported sorted: [0.55, 0.8, 0.95, 0.99] -> median (0.8 + 0.95) / 2 = 0.875
      // useful sorted:    [0.612, 0.95, 0.95, 0.99] -> median 0.95
      // wouldPassAt: 0.7996/0.99 passes from 0.7 down (NOT 0.8!); 0.99/0.6124 passes from 0.6 down; unsupported choice never counts.
      rejectedScores: { judged: 4, supported: { min: 0.55, median: 0.875, max: 0.99 }, useful: { min: 0.612, median: 0.95, max: 0.99 },
        wouldPassAt: { "0.8": 0, "0.7": 1, "0.6": 2, "0.5": 2 } },
    };
    assert.partialDeepStrictEqual(store.report().funnel, expected);
    assert.partialDeepStrictEqual(extractionReport(store.db), { funnel: expected });
    const firstPage = extractionReport(store.db, 1) as { next?: string; funnel?: unknown };
    assert.ok(firstPage.funnel, "the paginated report sends the summary with its first page");
    assert.equal("funnel" in extractionReport(store.db, 1, firstPage.next), false, "and not again on later pages");
  } finally { store.close(); }
});

test("funnel rows expire after 90 days on reads and commits, and failed or unchanged chunks are not counted", async t => {
  const f = await fixture(t);
  const store = new ExtractionStore(f.storePath);
  try {
    store.db.prepare("INSERT INTO extraction_funnel(session_id,processed_at,prompt_version,stats) VALUES('old',?,'v','{}')")
      .run(Date.now() - 91 * 24 * 60 * 60 * 1000);
    assert.equal(store.report().funnel, undefined, "expired rows are excluded on read even before any new commit");
    store.db.prepare("INSERT INTO extraction_funnel(session_id,processed_at,prompt_version,stats) VALUES('recent',?,'v','{}')")
      .run(Date.now() - 89 * 24 * 60 * 60 * 1000);
    assert.equal(store.report().funnel?.chunks, 1, "only rows inside the 90-day window are included");
  } finally { store.close(); }
  const run = (validate: Parameters<typeof runExtraction>[0]["validate"], cursor: string) => runExtraction({ config: config(),
    storePath: f.storePath, agentId: "main", agentName: "Bill", sessions: () => [{ ...session, sourceRevision: cursor }], since: 0,
    signal: signal(), readPage: async () => page(cursor), extract: async () => [proposal], validate });

  const failed = await run(async () => { throw new Error("validator down"); }, "c1");
  assert.equal(failed.failed, 1);
  const after = new ExtractionStore(f.storePath);
  try {
    assert.deepEqual(after.db.prepare("SELECT session_id FROM extraction_funnel ORDER BY id").all().map(row => row.session_id), ["old", "recent"],
      "a failed chunk is uncommitted, so it adds no funnel row and prunes nothing");
    assert.equal(after.report().funnel?.chunks, 1, "read cutoff still hides expired rows after a failed chunk");
  } finally { after.close(); }

  assert.equal((await run(acceptAll, "c1")).accepted, 1);
  assert.equal((await run(acceptAll, "c1")).unchanged, 1, "unchanged session skips without adding another funnel row");
  const done = new ExtractionStore(f.storePath);
  try {
    assert.deepEqual(done.db.prepare("SELECT session_id FROM extraction_funnel ORDER BY id").all().map(row => row.session_id), ["recent", session.sessionId]);
    assert.equal(done.report().funnel?.chunks, 2, "a row with no counts is tolerated and unchanged reruns do not inflate counts");
    done.db.exec("DROP TABLE extraction_funnel");
    assert.equal("funnel" in extractionReport(done.db), false, "a store without the table reports as before");
  } finally { done.close(); }
});

test("runExtraction routes proposal extraction and validation to separate models, endpoints, and credentials", async t => {
  const f = await fixture(t);
  const splitConfig = {
    ...config(),
    decisionModel: {
      enabled: true,
      endpoint: "https://decisions.example.test/v1/decisions",
      model: "openai/gpt-6-luna-decisions",
      apiKey: "validator-key",
      timeoutMs: 4000,
    },
    extractionModel: {
      endpoint: "https://extract.example.test/v1/extractions",
      model: "liquid/d1.2-ultra",
      apiKey: "extractor-key",
      timeoutMs: 1234,
    },
  };
  let extractArgs: Record<string, unknown> | undefined;
  let validateArgs: Record<string, unknown> | undefined;
  const run = await runExtraction({
    agentId: "main",
    agentName: "Bill",
    storePath: f.storePath,
    config: splitConfig,
    since: 0,
    signal: signal(),
    sessions: () => [session],
    readPage: async (_id, _name, _s, cursor) => cursor === "c1" ? page("c1", []) : page("c1"),
    extract: async params => {
      extractArgs = { apiKey: params.apiKey, endpoint: params.endpoint, model: params.model, timeoutMs: params.timeoutMs };
      return [proposal];
    },
    validate: async params => {
      validateArgs = { apiKey: params.apiKey, endpoint: params.endpoint, model: params.model };
      return acceptAll(params);
    },
  });
  assert.equal(run.status, "completed");
  assert.deepEqual(extractArgs, {
    apiKey: "extractor-key",
    endpoint: "https://extract.example.test/v1/extractions",
    model: "liquid/d1.2-ultra",
    timeoutMs: undefined,
  });
  assert.deepEqual(validateArgs, {
    apiKey: "validator-key",
    endpoint: "https://decisions.example.test/v1/decisions",
    model: "openai/gpt-6-luna-decisions",
  });

  // Missing extraction key with no existing store fails unavailable and does not create the store file.
  const f2 = await fixture(t);
  const noExtKey = await runExtraction({
    agentId: "main",
    agentName: "Bill",
    storePath: f2.storePath,
    config: {
      ...splitConfig,
      extractionModel: { endpoint: "https://extract.example.test/v1/extractions", model: "liquid/d1.2-ultra" },
    },
    since: 0,
    signal: signal(),
    sessions: () => [session],
    readPage: async (_id, _name, _s, cursor) => cursor === "c1" ? page("c1", []) : page("c1"),
  });
  assert.deepEqual(noExtKey, { status: "unavailable", reason: "Extraction model API key not configured" });
  assert.equal(existsSync(f2.storePath), false);
});

test("swapping decisionModel.model or extractionModel.model resumes existing extraction checkpoints without replay", async t => {
  const f = await fixture(t);
  const initialCfg = config();
  const initialFp = extractionPolicyFingerprint({
    version: EXTRACTION_VERSION,
    ...initialCfg.extraction,
    extractorModel: DEFAULTS.decisionModel.model,
    validatorModel: DEFAULTS.decisionModel.model,
  });
  const store = new ExtractionStore(f.storePath), owner = store.claim(false, 0)!;
  store.checkpoint(session, owner, 0, initialFp);
  store.commit({
    session, expected: null, cursor: "c1", context: [],
    accepted: [{ proposal, observedAt: 1000, judgment: {} }],
    owner, version: EXTRACTION_VERSION, policyFingerprint: initialFp,
  });
  store.release(owner); store.close();

  const cursors: (string | null)[] = [];
  const next = { ...messages[0]!, id: "m2", timestamp: 2000, text: "I live in Brooklyn." };
  const swappedCfg = {
    ...initialCfg,
    decisionModel: { ...initialCfg.decisionModel, model: "openai/gpt-6-luna-decisions" },
    extractionModel: { endpoint: "https://codex.unblocklabs.ai/v1/extractions", model: "liquid/d1.2" },
  };
  const result = await runExtraction({
    config: swappedCfg,
    storePath: f.storePath,
    agentId: "main",
    agentName: "Bill",
    sessions: () => [session],
    signal: signal(),
    validate: acceptAll,
    readPage: async (_id, _name, _s, cursor) => {
      cursors.push(cursor);
      return cursor === "c2" ? page("c2", []) : page("c2", [next]);
    },
    extract: async () => [{ text: "Bek lives in Brooklyn.", replaces: null, evidence: [{ messageId: "m2", quote: next.text }] }],
  });
  assert.equal(result.status, "completed");
  assert.equal(result.accepted, 1);
  assert.equal(cursors[0], "c1", "resumes from existing checkpoint after swapping models");
  assert.ok(!cursors.includes(null), "never rewinds or replays history on model swap");
});
