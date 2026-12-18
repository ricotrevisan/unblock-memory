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
import { resolveExpectationVerdicts, type ExpectationDecide } from "../src/steward-expectations.js";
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
  const h = await oodaMemory(t, { decisionModel: { enabled: true, apiKey: "test-key" } }, "slack", { signals: b.signals });
  assert.equal(b.listeners.size, 0, "registration alone never subscribes");
  await h.service.start();
  await eventually(() => b.cursor(), cursor => cursor === 2 && b.listeners.size === 1);
  await h.service.stop();
  assert.equal(b.listeners.size, 0, "stop unsubscribes");
  assert.equal(resolveOodaConfig(h.host).config.steward.expectations.mirrorSelfWork, false, "OODA: objectives own the agent's own work");
  assert.equal(resolveConfig({}).steward.expectations.mirrorSelfWork, true, "OpenClaw keeps mirroring");
});
