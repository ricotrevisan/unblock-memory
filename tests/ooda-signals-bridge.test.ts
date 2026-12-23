import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { matchSignal, type MatchableSignal, type OodaSignals, type SignalRecord } from "@unblocklabs/ooda-sdk";
import { resolveConfig } from "../src/config.js";
import { ExpectationsStore, type ExpectationInput } from "../src/expectations-store.js";
import { resolveOodaConfig } from "../src/ooda-config.js";
import {
  createExpectationSignals, expectationResolvedSignal, fallbackMatchSignal, SIGNALS_CONSUMER, triggerMatches, type SignalDecisionState,
} from "../src/ooda-signals-bridge.js";
import { skillSources } from "../src/steward-runtime.js";
import { resolveExpectationVerdicts, verifyExpectationsFromSignal, type ExpectationDecide } from "../src/steward-expectations.js";
import { disableAllStewards } from "./helpers/steward-config.js";
import { eventually, oodaMemory } from "./fixtures/ooda-memory.js";

const NOW = Date.now();
const OPS = { scope: "channel", medium: "slack", accountId: "T1", channelId: "C0OPS" } as const;
const DECISION_MODEL = { enabled: true, endpoint: "https://decisions.invalid/v1/decisions", model: "liquid/d1.2-ultra" };

/** In-memory Signal Bus with the host contract: monotonic seq, per-source dedupe, named cursors that never move back. */
function bus(...seeded: Partial<SignalRecord>[]) {
  const log: SignalRecord[] = [], acks: number[] = [], cursors = new Map<string, number>();
  const listeners = new Set<(signal: SignalRecord) => void | Promise<void>>();
  const commit = (input: Partial<SignalRecord>) => {
    const seq = log.length + 1;
    const record: SignalRecord = { seq, signalId: `sig-${seq}`, source: "test", kind: "test", key: null, dedupeKey: null, actor: null, ts: NOW,
      createdAt: NOW, pointer: null, summary: null, runId: null, sessionId: null, expiresAt: null, disposition: "pending",
      dispositionMeta: null, audience: { scope: "owner" }, payload: {}, gate: "auto", selfCaused: false, ...input };
    log.push(record);
    for (const listener of listeners) void listener(record);
    return record;
  };
  seeded.forEach(commit);
  const signals: OodaSignals = {
    async emit(input) {
      const prior = log.find(record => record.source === input.source && input.dedupeKey && record.dedupeKey === input.dedupeKey);
      return prior ? { record: prior, deduplicated: true } : { record: commit(input as Partial<SignalRecord>), deduplicated: false };
    },
    async since(cursor) {
      const after = typeof cursor === "number" ? cursor : cursors.get(cursor) ?? 0;
      const page = log.filter(record => record.seq > after);
      return { signals: page, nextSeq: page.at(-1)?.seq ?? after };
    },
    async ack(consumer, seq) { acks.push(seq); cursors.set(consumer, Math.max(cursors.get(consumer) ?? 0, seq)); },
    onCommitted(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async state() { return null; },
    async listState() { return []; },
  };
  return { signals, log, acks, listeners, commit, cursor: () => cursors.get(SIGNALS_CONSUMER) ?? 0,
    emitted: () => log.filter(record => record.source === "unblock-memory") };
}

function memory(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ooda-signals-"));
  const dbPath = join(root, "unblock-memory.sqlite"), store = new ExpectationsStore(dbPath);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const expect = (input: Partial<ExpectationInput> & Pick<ExpectationInput, "summary">) => store.upsertExpectation({
    agentId: "bill", dedupKey: input.summary, kind: "commitment", sourceKind: "manual", sourceRef: "operator", audienceKey: "workspace",
    chatType: "workspace", expectedState: "Observed", nowMs: NOW - 60_000, ...input,
  }).expectation;
  return { dbPath, store, expect, row: (id: string) => store.getExpectation(id, "bill")! };
}

const warnings = (t: TestContext) => ({ warn: (message: string, fields?: Record<string, unknown>) => {
  t.diagnostic(`${message} ${JSON.stringify(fields)}`);
} });

test("the bridge catches up from its durable cursor, matches via matchSignal, never loops on its own signals, and acks monotonically", async t => {
  const m = memory(t);
  const dm = m.expect({ summary: "Rico sends the Acme invoice by Friday", audienceKey: "direct:slack:T1:U_BEK", chatType: "direct",
    triggerSpec: { keywords: ["invoice"] } });
  const ops = m.expect({ summary: "The Acme deploy stays green", kind: "prediction", audienceKey: "channel:slack:T1:c0ops", chatType: "channel",
    channel: "ops", triggerSpec: { channels: ["C0OPS"] } });
  const ws = m.expect({ summary: "Workspace invoice goal", audienceKey: "workspace", chatType: "workspace",
    triggerSpec: { keywords: ["secret-workspace"] } });
  const otherDm = m.expect({ summary: "Alice DM commitment", audienceKey: "direct:slack:T1:U_ALICE", chatType: "direct",
    triggerSpec: { keywords: ["secret-workspace"] } });
  const b = bus(
    { source: "unblock-memory", kind: "expectation.resolved", summary: "Acme invoice paid" },
    { source: "ooda-slack", kind: "message.ambient", actor: "U_RICO", summary: "Rico: Acme invoice sent", audience: { ...OPS, channelId: "C0GEN" } },
    // Private to one person: it may not resolve #ops, workspace, or another person's DM expectation.
    { source: "ooda-slack", kind: "message.ambient", summary: "deploy rolled back secret-workspace", audience: { scope: "principal", principalId: "p1" },
      pointer: { medium: "slack", channelId: "C0OPS" } },
    { source: "harness", kind: "message.sent", summary: "Acme invoice", audience: { scope: "public" }, selfCaused: true },
  );
  const calls: [string, string[]][] = [];
  const decide: ExpectationDecide<SignalDecisionState> = async (state, questions) => {
    const evidence = String(state.newSignals[0]!.summary);
    calls.push([evidence, Object.values(state.openExpectations).map(item => String((item as { summary: string }).summary))]);
    // Exact binary fractions: surprise = 1 - p(resolved) = 0.25 for the kept item, 0.875 for the broken one.
    const probabilities = evidence.includes("invoice") ? { resolved: 0.75, broken: 0.125, still_open: 0.125 }
      : { resolved: 0.125, broken: 0.75, still_open: 0.125 };
    const choice = probabilities.resolved > probabilities.broken ? "resolved" as const : "broken" as const;
    return { answers: Object.fromEntries(Object.keys(questions).map(ref => [ref,
      { type: "choice" as const, choice, confidence: 0.75, probabilities }])) };
  };
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", dbPath: m.dbPath, logger: warnings(t),
    verify: { decisionModel: DECISION_MODEL, minConfidence: 0.7, timeoutMs: 0, batchSize: 0, decide } })!;
  t.after(() => bridge.stop());
  bridge.start();
  await eventually(() => b.cursor(), cursor => cursor === b.log.length && calls.length === 1);
  b.commit({ source: "ooda-slack", kind: "message.ambient", summary: "deploy rolled back", audience: OPS });
  await eventually(() => b.cursor(), cursor => cursor === b.log.length && b.emitted().length === 3);
  await bridge.stop();

  assert.deepEqual(calls, [["Rico: Acme invoice sent", [dm.summary]], ["deploy rolled back", [ops.summary]]],
    "self-emitted, self-caused and wider-audience signals never reach d1.2");
  assert.deepEqual(b.acks, b.log.map(record => record.seq), "every signal, ours included, is acked once and in order");
  assert.deepEqual([m.row(dm.id).status, m.row(dm.id).surpriseScore, m.row(ops.id).status, m.row(ops.id).surpriseScore,
    m.row(ws.id).status, m.row(otherDm.id).status],
    ["kept", 0.25, "wrong", 0.875, "open", "open"]);
  const [, resolved, broken] = b.emitted();
  assert.deepEqual({ ...resolved, seq: 0 }, { ...resolved, seq: 0, kind: "expectation.resolved", key: `expectation:${dm.id}`,
    dedupeKey: `expectation:${dm.id}:resolved:r${dm.revision}`, audience: { scope: "owner" }, gate: "skip",
    summary: "Resolved commitment: Rico sends the Acme invoice by Friday", payload: { expectationId: dm.id, kind: "commitment",
      status: "resolved", surprise: 0.25, expectedState: "Observed", summary: "Resolved commitment: Rico sends the Acme invoice by Friday" } });
  assert.deepEqual([broken!.audience, broken!.gate, broken!.payload.status, broken!.payload.surprise], [OPS, "auto", "broken", 0.875],
    "a channel expectation stays in its exact channel (native id case restored from its trigger)");
});

test("the fallback predicate agrees with the SDK's matchSignal on every clause the bridge builds", () => {
  const item = (triggerSpec: Parameters<typeof triggerMatches>[0]["triggerSpec"]) => ({ triggerSpec, subjectPersonId: null });
  const signals: MatchableSignal[] = [
    { source: "s", kind: "k", summary: "Acme INVOICE sent" },
    { source: "s", kind: "k", payload: { items: [{ note: "the invoice cleared" }] } },
    { source: "s", kind: "k", summary: "invoice", selfCaused: true },
    { source: "s", kind: "k", actor: "U_RICO", pointer: { channelId: "C0OPS" } },
    { source: "s", kind: "k", audience: OPS },
    { source: "s", kind: "k", summary: "unrelated", actor: "U_OTHER", audience: { scope: "public" } },
  ];
  const clauses = [item({ keywords: ["Invoice"] }), item({ channels: ["C0OPS"] }), item({ personIds: ["p1"], senderIds: ["U_RICO"] }),
    item({ channels: ["C0OPS"], keywords: ["invoice"] })].flatMap(triggerMatches);
  const verdicts = clauses.flatMap(clause => signals.map(signal => {
    assert.equal(fallbackMatchSignal(clause, signal), matchSignal(clause, signal), JSON.stringify({ clause, signal }));
    return matchSignal(clause, signal);
  }));
  assert.ok(verdicts.includes(true) && verdicts.includes(false));
  assert.deepEqual(triggerMatches(item({ channels: ["C0OPS"], keywords: ["invoice"] })), [{ keywords: ["invoice"] }],
    "keywords define the topic; channels and people only stand in when there are none");
});

test("Steward resolutions emit calibrated surprise in the expectation's own audience; DMs are never widened", async t => {
  const m = memory(t);
  const audienceKey = "direct:slack:T1:U_RICO";
  const dm = m.expect({ summary: "Rico pays the Acme invoice", audienceKey, chatType: "direct" });
  const b = bus();
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", dbPath: m.dbPath, logger: warnings(t) })!;
  bridge.start();
  assert.equal(b.listeners.size, 0, "without d1.2 verification the bridge only emits");
  const resolved = await resolveExpectationVerdicts({
    db: m.store.db, agentId: "bill", candidates: [dm], nowMs: NOW, minConfidence: 0.85, timeoutMs: 15_000, batchSize: 24,
    evidenceKey: "newSignals", state: openExpectations => ({ newSignals: [{ summary: "Rico refused to pay." }], openExpectations }),
    label: "Signal Bus", evidence: { source: "signal_decision" },
    decide: async (_state, questions) => ({ answers: Object.fromEntries(Object.keys(questions).map(ref => [ref, { type: "choice" as const,
      choice: "broken" as const, confidence: 0.875, probabilities: { broken: 0.875, resolved: 0.0625, still_open: 0.0625 } }])) }),
    onResolved: bridge.emitResolved,
  });
  await bridge.stop();
  assert.equal(resolved, 1);
  assert.equal(m.row(dm.id).surpriseScore, 0.9375);
  assert.deepEqual(b.log.map(record => [record.audience, record.payload.status, record.payload.surprise, record.gate]),
    [[{ scope: "owner" }, "broken", 0.9375, "auto"]]);

  const base = { item: m.row(dm.id), surprise: 0.5 };
  const group = expectationResolvedSignal({ ...base, item: { ...base.item, audienceKey: "group:slack:T1:g0priv", chatType: "group" }, status: "kept" });
  assert.deepEqual([group?.audience, group?.gate], [{ scope: "channel", medium: "slack", accountId: "T1", channelId: "g0priv" }, "auto"]);
  const workspace = expectationResolvedSignal({ ...base, item: { ...base.item, audienceKey: "workspace", chatType: "workspace" }, status: "right" });
  assert.deepEqual(workspace?.audience, { scope: "owner" }, "workspace rows are not public");
  assert.equal(expectationResolvedSignal({ ...base, status: "expired" }), undefined, "expiries and dismissals are not surprises");
});

test("the OODA plugin tails host.signals only while running, no-ops without them, and defaults mirrorSelfWork off", async t => {
  assert.equal(createExpectationSignals({ signals: undefined, agentId: "bill", dbPath: "/unused", logger: warnings(t) }), undefined);
  const b = bus({ source: "ooda-slack", kind: "message.ambient", summary: "Nothing is waiting on this" },
    { source: "unblock-memory", kind: "expectation.resolved" });
  const h = await oodaMemory(t, { steward: disableAllStewards({ expectations: { enabled: true, signalBridge: true, extract: false } }),
    decisionModel: { enabled: true, apiKey: "test-key" } }, "slack", { signals: b.signals });
  assert.equal(b.listeners.size, 0, "registration alone never subscribes");
  await h.service.start();
  await eventually(() => b.cursor(), cursor => cursor === 2 && b.listeners.size === 1);
  await h.service.stop();
  assert.equal(b.listeners.size, 0, "stop unsubscribes");
  assert.equal(resolveOodaConfig(h.host).config.steward.expectations.mirrorSelfWork, false, "OODA: objectives own the agent's own work");
  assert.equal(resolveConfig({}).steward.expectations.mirrorSelfWork, true, "OpenClaw keeps mirroring");
});

test("OODA keeps bundled skills searchable and stops verification when Steward is disabled", async t => {
  const b = bus({ summary: "incoming" });
  const h = await oodaMemory(t, { steward: { enabled: false, apiKey: "steward-test", endpoint: "https://steward.invalid/v1/responses",
    expectations: { enabled: true, signalBridge: true } },
    decisionModel: { enabled: true, apiKey: "test-key" } }, "slack", { signals: b.signals });
  const { env, config } = resolveOodaConfig(h.host);
  assert.equal(config.corpora.find(c => c.kind === "skills")?.paths.length, 2);
  assert.deepEqual(skillSources(config, env.workspaceDir)?.map(s => s.root), [join(env.workspaceDir, "skills")]);
  await h.service.start();
  assert.equal(b.listeners.size, 0);
  assert.deepEqual(b.acks, []);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const data = ++calls === 1
      ? { expectations: [{ kind: "commitment", summary: "Send invoice", expectedState: "Sent", sessionRefs: ["s1"] }] }
      : { expectations: [], judgments: [{ ref: "e1", verdict: "kept", sessionRefs: ["s1"], resolutionNote: "Sent" }] };
    return Response.json({ status: "completed", output: [{ type: "message", role: "assistant",
      content: [{ type: "output_text", text: JSON.stringify(data) }] }] });
  });
  const run = () => h.rpc("steward.expectations", { run: true });
  assert.partialDeepStrictEqual(await run(), { extracted: 1 });
  h.commit(h.main.context.sessionKey, h.main.context.principal, "Invoice sent.", false);
  assert.partialDeepStrictEqual(await run(), { resolved: 1 });
  assert.deepEqual(b.emitted().map(row => row.payload.status), ["resolved"]);
  assert.deepEqual(b.acks, []);
  assert.equal(b.listeners.size, 0);
  await h.service.stop();
});

test("a failed verification leaves the signal unacked and retries only the remaining open batch", async t => {
  const m = memory(t);
  const items = ["first", "second"].map(summary => m.expect({ summary, triggerSpec: { keywords: ["paid"] } }));
  const b = bus({ summary: "Paid", audience: OPS });
  const calls: string[] = [];
  let warnings = 0;
  const bridge = createExpectationSignals({ signals: b.signals, dbPath: m.dbPath, agentId: "bill",
    logger: { warn() { warnings++; } },
    verify: { decisionModel: DECISION_MODEL, batchSize: 1, minConfidence: 0.8, timeoutMs: 0, decide: async state => {
      calls.push(JSON.stringify(state.openExpectations));
      if (calls.length === 2) throw new Error("503");
      return { answers: { e1: { type: "choice", choice: "resolved", confidence: 1, probabilities: { resolved: 1, broken: 0, still_open: 0 } } } };
    } } })!;
  t.after(() => bridge.stop());
  bridge.start();
  await eventually(() => warnings, n => n === 1);
  assert.deepEqual(b.acks, []);
  assert.equal(items.filter(item => m.row(item.id).status === "kept").length, 1);
  assert.equal(b.emitted().length, 1);
  b.commit({ summary: "wake" });
  await eventually(() => b.cursor(), cursor => cursor === b.log.length);
  assert.equal(calls.length, 3);
  assert.equal(calls[2], calls[1]);
  assert.equal(b.emitted().length, 2);
  assert.deepEqual(b.acks, b.log.map(record => record.seq));
});

const openVerdict = { type: "choice", choice: "still_open", confidence: 1,
  probabilities: { resolved: 0, broken: 0, still_open: 1 } } as const;
const verification = { decisionModel: DECISION_MODEL, batchSize: 1, minConfidence: 0.8, timeoutMs: 0 };

test("signal retry skips still-open and low-confidence revisions, bounds payload and wakes without a commit", async t => {
  const m = memory(t);
  for (const summary of ["one", "two", "three"]) m.expect({ summary, triggerSpec: { keywords: ["paid"] } });
  const b = bus({ audience: OPS, payload: { detail: "😀".repeat(9000) + "paid" } });
  const calls: string[] = [], payloads: unknown[] = [];
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", dbPath: m.dbPath, logger: warnings(t),
    verify: { ...verification, decide: async state => {
      calls.push(JSON.stringify(state.openExpectations));
      payloads.push(state.newSignals[0]!.payload);
      if (calls.length === 3) throw new Error("503");
      return { answers: { e1: calls.length === 2 ? { type: "choice", choice: "resolved", confidence: 0.6,
        probabilities: { resolved: 0.6, broken: 0, still_open: 0.4 } } : openVerdict } };
    } } })!;
  t.after(() => bridge.stop());
  bridge.start();
  await eventually(() => b.cursor(), n => n === 1);
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls).size, 3);
  assert.equal(calls[3], calls[2]);
  assert.equal(b.emitted().length, 0);
  for (const payload of payloads) {
    assert.ok(typeof payload === "string" && payload.length < 8300);
    assert.match(payload, /😀 \[truncated\]$/u);
  }
});

test("persistent failures back off across commits, warn and ack at the cap, then drain newer matches", async t => {
  const m = memory(t);
  m.expect({ summary: "invoice", triggerSpec: { keywords: ["paid"] } });
  const b = bus({ audience: OPS, summary: "paid poison" }, { audience: OPS, summary: "paid later" });
  let time = NOW;
  const calls: unknown[] = [], warnings: string[] = [];
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", dbPath: m.dbPath, now: () => time,
    logger: { warn(message) { warnings.push(message); } }, verify: { ...verification, decide: async state => {
      const summary = state.newSignals[0]!.summary;
      calls.push(summary);
      if (summary === "paid poison") throw new Error("503");
      return { answers: { e1: openVerdict } };
    } } })!;
  t.after(() => bridge.stop());
  bridge.start();
  for (const [i, delay] of [1000, 2000].entries()) {
    await eventually(() => warnings.length, n => n === i + 1);
    time += delay - 1;
    b.commit({});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, i + 1);
    assert.deepEqual(b.acks, []);
    time++;
    b.commit({});
  }
  await eventually(() => b.cursor(), n => n === b.log.length);
  assert.deepEqual(calls, ["paid poison", "paid poison", "paid poison", "paid later"]);
  assert.match(warnings[2]!, /Acknowledging failed signal/u);
  assert.deepEqual(b.acks, b.log.map(row => row.seq));
});

async function checkMalformedSignal(t: TestContext, invalid: Partial<SignalRecord>) {
  const m = memory(t);
  m.expect({ summary: "invoice", triggerSpec: { keywords: ["paid"] } });
  const b = bus({ audience: OPS, summary: "paid poison", ...invalid }, { audience: OPS, summary: "paid later" });
  let time = NOW;
  const attempts: unknown[] = [], judged: unknown[] = [];
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", dbPath: m.dbPath, now: () => time,
    maxSignalVerifyAttempts: 2, logger: { warn(_message, fields) { attempts.push(fields?.attempts); } },
    verify: { ...verification, decide: async state => {
      judged.push(state.newSignals[0]!.summary);
      return { answers: { e1: openVerdict } };
    } } })!;
  t.after(() => bridge.stop());
  bridge.start();
  await eventually(() => attempts.length, n => n === 1);
  time += 999;
  b.commit({});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([attempts, b.acks, judged], [[1], [], []]);
  time++;
  b.commit({});
  await eventually(() => b.cursor(), n => n === b.log.length);
  assert.deepEqual(attempts, [1, 2]);
  assert.deepEqual(b.acks, [1, 2, 3, 4]);
  assert.deepEqual(judged, ["paid later"]);
}

test("invalid timestamps back off and ack at the cap", t => checkMalformedSignal(t, { ts: Number.MAX_SAFE_INTEGER }));
test("unserializable payloads back off and ack at the cap", t => checkMalformedSignal(t, { payload: { value: 1n } }));

test("store open failures pause the cursor without spending signal attempts", async t => {
  const m = memory(t);
  m.expect({ summary: "invoice", triggerSpec: { keywords: ["paid"] } });
  const b = bus({ audience: OPS, summary: "paid" });
  let time = NOW, opens = 0, warnings = 0, calls = 0;
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", now: () => time,
    get dbPath() { return ++opens <= 3 ? join(m.dbPath, "blocked") : m.dbPath; },
    maxSignalVerifyAttempts: 1, logger: { warn() { warnings++; } },
    verify: { ...verification, decide: async () => { calls++; return { answers: { e1: openVerdict } }; } } })!;
  t.after(() => bridge.stop());
  bridge.start();
  for (const [i, delay] of [1000, 2000, 4000].entries()) {
    await eventually(() => opens, n => n === i + 1);
    time += delay - 1;
    b.commit({});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([opens, warnings, b.cursor(), calls], [i + 1, 1, 0, 0]);
    time++;
    b.commit({});
  }
  await eventually(() => b.cursor(), n => n === b.log.length);
  assert.deepEqual([opens, warnings, calls], [4, 1, 1]);
  assert.deepEqual(b.acks, b.log.map(row => row.seq));
});

test("missing verdicts and deterministic HTTP errors are acked immediately", async t => {
  const m = memory(t);
  m.expect({ summary: "invoice", triggerSpec: { keywords: ["paid"] } });
  const b = bus({ audience: OPS, summary: "paid" }, { audience: OPS, summary: "paid" });
  let calls = 0;
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", dbPath: m.dbPath, logger: warnings(t),
    verify: { ...verification, decide: async () => {
      if (++calls === 1) return { answers: {} };
      throw Object.assign(new Error("too large"), { status: 413 });
    } } })!;
  t.after(() => bridge.stop());
  bridge.start();
  await eventually(() => b.cursor(), n => n === 2);
  assert.equal(calls, 2);
  assert.deepEqual(b.acks, [1, 2]);
});

test("unavailable credentials pause with exponential backoff and warn once without spending the signal's retry limit", async t => {
  const m = memory(t);
  m.expect({ summary: "invoice", triggerSpec: { keywords: ["paid"] } });
  const b = bus({ audience: OPS, summary: "paid" });
  let time = NOW, lookups = 0, warnings = 0, requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({ model: DECISION_MODEL.model, answers: { e1: openVerdict } });
  });
  const bridge = createExpectationSignals({ signals: b.signals, agentId: "bill", dbPath: m.dbPath, now: () => time,
    maxSignalVerifyAttempts: 1, logger: { warn() { warnings++; } },
    verify: { ...verification, hostCredential: () => ++lookups > 2 ? "available" : undefined } })!;
  t.after(() => bridge.stop());
  bridge.start();
  // First miss: warns once and pauses 60s.
  await eventually(() => lookups, n => n === 1);
  assert.equal(warnings, 1);
  b.commit({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lookups, 1);
  assert.deepEqual(b.acks, []);
  // After 60s: second miss backs off to 120s without repeating the warning.
  time += 60_000;
  b.commit({});
  await eventually(() => lookups, n => n === 2);
  assert.equal(warnings, 1);
  time += 60_000;
  b.commit({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lookups, 2);
  // After 120s total: credential is available, verifies and acks.
  time += 60_000;
  b.commit({});
  await eventually(() => b.cursor(), n => n === b.log.length);
  assert.deepEqual([lookups, requests, warnings], [3, 1, 1]);
});

test("signal checkpoints apply to the judged revision only", async t => {
  const m = memory(t);
  const original = m.expect({ summary: "Invoice" });
  let calls = 0;
  const verify = (skipExpectationKeys?: ReadonlySet<string>) => verifyExpectationsFromSignal({
    ...verification, db: m.store.db, agentId: "bill", candidates: [m.row(original.id)], nowMs: NOW, skipExpectationKeys,
    label: "Signal Bus", evidenceKey: "newSignals", evidence: {}, state: openExpectations => ({ openExpectations }),
    decide: async () => { calls++; return { answers: { e1: openVerdict } }; },
  });
  const keys = new Set((await verify()).judgedKeys);
  assert.deepEqual([...keys], [`${original.id}:${original.updatedAtMs}`]);
  assert.deepEqual((await verify(keys)).judgedKeys, []);
  assert.equal(calls, 1);
  const revised = m.expect({ summary: "Invoice", expectedState: "Paid", nowMs: NOW - 1000 });
  assert.deepEqual((await verify(keys)).judgedKeys, [`${original.id}:${revised.updatedAtMs}`]);
  assert.equal(calls, 2);
});
