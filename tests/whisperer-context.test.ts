import assert from "node:assert/strict";
import test from "node:test";
import type { CanonicalEvent, ConversationRecord } from "@unblocklabs/ooda-sdk";
import { resolveConfig } from "../src/config.js";
import { oodaMessage, oodaTranscriptEvent } from "../src/ooda-transcript-reader.js";
import { responseEpisodes } from "../src/response-episodes.js";
import { projectDecodedMessage } from "../src/session-projector.js";
import { visibleTranscriptMessage } from "../src/steward-transcript.js";
import { messageText, recentSkillMessages } from "../src/whisperer-context.js";

const CANARY = "PRIVATE_RAW_DRAFT_CANARY_9821";
const ANALYSIS_CANARY = "PRIVATE_ANALYSIS_CANARY_7734";

test("messageText enforces openclawDisplayContent overrides and excludes assistant analysis across all messy shapes", () => {
  const suppressedCases: Array<[string, Record<string, unknown>]> = [
    ["empty string override", { role: "assistant", content: CANARY, openclawDisplayContent: "" }],
    ["empty array override", { role: "assistant", content: CANARY, openclawDisplayContent: [] }],
    ["null override", { role: "assistant", content: CANARY, openclawDisplayContent: null }],
    ["own undefined override", { role: "assistant", content: CANARY, openclawDisplayContent: undefined }],
    ["malformed object override", { role: "assistant", content: CANARY, openclawDisplayContent: { text: "oops" } }],
    ["thinking-only override", { role: "assistant", content: CANARY, openclawDisplayContent: [{ type: "thinking", thinking: CANARY }] }],
    ["analysis channel without override", { role: "assistant", channel: "analysis", content: ANALYSIS_CANARY }],
    ["analysis channel even with visible override", { role: "assistant", channel: "analysis", content: ANALYSIS_CANARY, openclawDisplayContent: "visible" }],
  ];
  for (const [label, msg] of suppressedCases) {
    assert.equal(messageText(msg), undefined, `must suppress: ${label}`);
  }

  assert.deepEqual(
    messageText({ role: "assistant", content: CANARY, openclawDisplayContent: "Visible reply" }),
    { role: "assistant", text: "Visible reply" },
  );
  assert.deepEqual(
    messageText({ role: "assistant", content: CANARY, openclawDisplayContent: [{ type: "text", text: "Block reply" }] }),
    { role: "assistant", text: "Block reply" },
  );
  assert.deepEqual(
    messageText({ role: "assistant", channel: "commentary", content: "Visible commentary" }),
    { role: "assistant", text: "Visible commentary" },
  );
  assert.deepEqual(
    messageText({ role: "user", content: "Ordinary user message" }),
    { role: "user", text: "Ordinary user message" },
  );
});

test("shared hostile-message matrix: hidden drafts and analysis never leak through Response Audit, Skill history, Steward, Session Projector, or OODA", () => {
  const hostileHistory = [
    { role: "user", content: "Earlier question" },
    { role: "assistant", channel: "analysis", content: ANALYSIS_CANARY },
    { role: "assistant", content: CANARY, openclawDisplayContent: "" },
    { role: "assistant", content: CANARY, openclawDisplayContent: "Clean visible reply" },
  ];

  // 1. Skill / Safety whisperer history reader: suppressed entries must not consume slots or leak canaries.
  const skillHistory = recentSkillMessages(hostileHistory, 3);
  assert.deepEqual(skillHistory, [
    { role: "user", text: "Earlier question" },
    { role: "assistant", text: "Clean visible reply" },
  ]);

  // 2. Response Audit episode extractor: raw drafts never reach episode answer/before/followup; empty override produces 0 episodes.
  const auditConfig = resolveConfig({
    decisionModel: { apiKey: "fake-secret", timeoutMs: 1000 },
    responseAudit: { enabled: true, senderIds: ["U1"], intervalMinutes: 0 },
  }).responseAudit;
  const session = { sessionId: "s1", accountId: "default", chatType: "direct", conversationId: "D1", provider: "slack" };
  const baseMs = Date.now() - 10_000;
  const makeRow = (seq: number, message: Record<string, unknown>) => ({
    seq,
    createdAt: baseMs + seq * 1000,
    eventJson: JSON.stringify({ type: "message", id: `e${seq}`, message }),
  });
  const human = (text: string) => ({
    role: "user",
    content: text,
    __openclaw: { senderId: "U1", senderIdentity: { id: "U1", senderKind: "human" }, transport: { channel: "slack", conversationRef: "D1" } },
  });
  const extracted = responseEpisodes(session, [
    makeRow(1, human("Check status")),
    makeRow(2, { role: "assistant", content: CANARY, openclawDisplayContent: "Visible status update", model: "agent-model", stopReason: "stop" }),
    makeRow(3, human("Thanks, looks good")),
    makeRow(4, { role: "assistant", content: CANARY, openclawDisplayContent: "Happy to help", model: "agent-model", stopReason: "stop" }),
  ], auditConfig);
  assert.equal(extracted.episodes.length, 1);
  const serialized = JSON.stringify(extracted.episodes);
  assert.doesNotMatch(serialized, new RegExp(`${CANARY}|${ANALYSIS_CANARY}`, "u"));
  assert.match(serialized, /Visible status update/u);

  // Explicit empty override on terminal assistant reply produces zero eligible episodes (positive control above produced 1).
  const emptyTerminal = responseEpisodes(session, [
    makeRow(1, human("Check status")),
    makeRow(2, { role: "assistant", content: CANARY, openclawDisplayContent: "", model: "agent-model", stopReason: "stop" }),
    makeRow(3, human("Hello?")),
    makeRow(4, { role: "assistant", content: "Here now", model: "agent-model", stopReason: "stop" }),
  ], auditConfig);
  assert.equal(emptyTerminal.episodes.length, 0);

  // 3. Steward transcript reader and Session Projector stay aligned on the same hostile messages.
  const stewardVisible = visibleTranscriptMessage(
    { type: "message", message: { role: "assistant", content: CANARY, openclawDisplayContent: "Steward visible" } },
    /^$/u,
    undefined,
  );
  assert.equal(stewardVisible?.input.text, "Steward visible");
  assert.equal(
    visibleTranscriptMessage({ type: "message", message: { role: "assistant", content: CANARY, openclawDisplayContent: "" } }, /^$/u, undefined),
    undefined,
  );
  const meta = { sessionId: "s1", agentId: "main", agentName: "Agent", chatType: "channel" as const, startedAt: 1_700_000_000_000 };
  const projectedText = [
    { role: "user", content: "Check status" },
    { role: "assistant", channel: "analysis", content: ANALYSIS_CANARY },
    { role: "assistant", content: CANARY, openclawDisplayContent: "" },
    { role: "assistant", content: CANARY, openclawDisplayContent: "Projected visible" },
  ].map((msg, i) => projectDecodedMessage(msg, { createdAt: 1_700_000_000_000 + i * 1000 }, meta)?.text ?? "").join("\n");
  assert.doesNotMatch(projectedText, new RegExp(`${CANARY}|${ANALYSIS_CANARY}`, "u"));
  assert.match(projectedText, /Projected visible/u);

  // 4. OODA canonical adapter honors visibility.display for mixed Pi commentary/final blocks without leaking raw commentary.
  const oodaEvent: CanonicalEvent = {
    eventId: "ev-1",
    sessionId: "s-ooda",
    seq: 2,
    parentEventId: "ev-0",
    runId: "run-1",
    kind: "assistant",
    role: "assistant",
    senderId: null,
    senderName: null,
    trustTier: "internal",
    visibility: { isHidden: false, isSynthetic: false, deliveryMirror: false, display: "PUBLIC_FINAL_ONLY" },
    payload: {
      text: "PUBLIC_FINAL_ONLY",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: CANARY },
          { type: "text", text: "PUBLIC_FINAL_ONLY" },
        ],
      },
    },
    occurredAt: 1_700_000_000_000,
    observedAt: 1_700_000_000_000,
    idempotencyKey: null,
  };
  const normalized = oodaMessage(oodaEvent);
  assert.deepEqual(messageText(normalized), { role: "assistant", text: "PUBLIC_FINAL_ONLY" });
  assert.doesNotMatch(JSON.stringify(normalized), new RegExp(CANARY, "u"));

  // 5. OODA canonical transcript adapter maps visibility.taint -> __openclaw.turnTainted so Response Audit excludes tainted turns.
  const conv: ConversationRecord = {
    conversationId: "D1",
    medium: "slack",
    accountId: "default",
    chatType: "direct",
    nativeChannelId: "D1",
    nativePeerId: "U1",
    threadId: null,
    label: null,
    createdAt: baseMs,
    updatedAt: baseMs,
  };
  const makeOodaRow = (seq: number, ev: Partial<CanonicalEvent>) => {
    const full: CanonicalEvent = {
      eventId: `ev-taint-${seq}`,
      sessionId: "s-ooda",
      seq,
      parentEventId: seq > 1 ? `ev-taint-${seq - 1}` : null,
      runId: "run-taint",
      kind: "user",
      role: "user",
      senderId: "U1",
      senderName: "Bek",
      trustTier: "internal",
      visibility: { isHidden: false, isSynthetic: false, deliveryMirror: false, isBot: false },
      payload: { text: "Check status" },
      occurredAt: baseMs + seq * 1000,
      observedAt: baseMs + seq * 1000,
      idempotencyKey: null,
      ...ev,
    };
    return { seq, createdAt: full.occurredAt, eventJson: JSON.stringify(oodaTranscriptEvent(full, conv)) };
  };
  const cleanOoda = responseEpisodes(session, [
    makeOodaRow(1, { kind: "user", role: "user", payload: { text: "Check status" } }),
    makeOodaRow(2, { kind: "assistant", role: "assistant", senderId: null, payload: { text: "Clean answer", final: true, model: "m1" } }),
    makeOodaRow(3, { kind: "user", role: "user", payload: { text: "Thanks" } }),
    makeOodaRow(4, { kind: "assistant", role: "assistant", senderId: null, payload: { text: "Welcome", final: true, model: "m1" } }),
  ], auditConfig);
  assert.equal(cleanOoda.episodes.length, 1, "positive control: untainted OODA turn produces 1 episode");
  const taintedOoda = responseEpisodes(session, [
    makeOodaRow(1, { kind: "user", role: "user", payload: { text: "Check status" } }),
    makeOodaRow(2, {
      kind: "assistant", role: "assistant", senderId: null,
      visibility: { isHidden: false, isSynthetic: false, deliveryMirror: false, taint: "untrusted_tool" },
      payload: { text: "Tainted answer", final: true, model: "m1" },
    }),
    makeOodaRow(3, { kind: "user", role: "user", payload: { text: "Thanks" } }),
    makeOodaRow(4, { kind: "assistant", role: "assistant", senderId: null, payload: { text: "Welcome", final: true, model: "m1" } }),
  ], auditConfig);
  assert.equal(taintedOoda.episodes.length, 0, "tainted OODA assistant turn is excluded via __openclaw.turnTainted");
});
