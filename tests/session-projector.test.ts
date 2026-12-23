import assert from "node:assert/strict";
import test from "node:test";
import {
  projectSession,
  projectSessionDocument,
  resolveTimezone,
  sessionContextSpans,
  sessionDocumentPath,
} from "../src/session-projector.js";

test("timezone resolution accepts IANA names and falls back for invalid or missing config", () => {
  assert.equal(resolveTimezone("America/Los_Angeles"), "America/Los_Angeles");
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  for (const configured of ["invalid/timezone", "", undefined]) {
    assert.equal(resolveTimezone(configured), fallback);
  }
});

test("projects timestamped user and assistant text while excluding internal blocks", () => {
  const projected = projectSession({
    sessionId: "session-1",
    provider: "slack",
    chatType: "channel",
    accountId: "workspace-1",
    conversationId: "C123",
    label: "project-memory",
    startedAt: Date.parse("2026-08-25T14:00:00Z"),
    agentName: "Bill",
    timezone: "UTC",
    events: [
      {
        createdAt: Date.parse("2026-08-25T14:32:09Z"),
        eventJson: JSON.stringify({
          type: "message",
          timestamp: "2026-08-25T14:32:09Z",
          message: {
            role: "user",
            content: "From: Bek (U123)\nCan you review **memory**?",
            timestamp: 1,
            __openclaw: { senderName: "Bek" },
          },
        }),
      },
      {
        createdAt: Date.parse("2026-08-25T14:33:02Z"),
        eventJson: JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "private" },
              { type: "toolCall", name: "read" },
              { type: "text", text: "Yes.\n\nIt uses vector search." },
            ],
          },
        }),
      },
      {
        createdAt: Date.parse("2026-08-25T14:33:03Z"),
        eventJson: JSON.stringify({
          type: "message",
          message: { role: "toolResult", content: "secret tool output" },
        }),
      },
      {
        createdAt: Date.parse("2026-08-25T14:33:04Z"),
        eventJson: JSON.stringify({
          type: "message",
          message: { role: "user", content: "[OpenClaw heartbeat poll]" },
        }),
      },
      {
        createdAt: Date.parse("2026-08-25T14:33:05Z"),
        eventJson: JSON.stringify({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "HEARTBEAT_OK" }] },
        }),
      },
    ],
  });

  assert.match(projected!, /## User — Bek — 2026-08-25 14:32:09 UTC\n\nCan you review \*\*memory\*\*\?/);
  assert.match(projected!, /## Assistant — Bill — 2026-08-25 14:33:02 UTC\n\nYes\.\n\nIt uses vector search\./);
  assert.doesNotMatch(projected!, /private|secret tool output|toolCall|heartbeat poll|HEARTBEAT_OK/);
  assert.match(projected!, /^# Transcript\n\n/);
  assert.doesNotMatch(projected!, /# Session|Session ID:|Provider:|Chat type:|Conversation:|Started:/);
});

test("finds the complete message and user-assistant turn around a projected position", () => {
  const projected = [
    "# Transcript\n\n",
    "## User — Rico — 2026-08-25 14:32:09 UTC\n\nPlease review memory.\n\n## Assistant — quoted format\n\n",
    "## Assistant — Bill — 2026-08-25 14:33:02 UTC\n\nI will inspect it.\n\n",
    "## Assistant — Bill — 2026-08-25 14:34:02 UTC\n\nThe index is healthy.\n\n",
    "## User — Bek — 2026-08-25 14:35:02 UTC\n\nThanks.\n",
  ].join("");
  const position = projected.indexOf("index is healthy");
  const spans = sessionContextSpans(projected, position);
  assert.equal(spans?.message.timestamp, "2026-08-25 14:34:02 UTC");
  assert.equal(sessionContextSpans(projected, 0), undefined);
  const offsetTranscript = projected.replaceAll(" UTC", " GMT+5:30");
  assert.equal(sessionContextSpans(offsetTranscript, offsetTranscript.indexOf("index is healthy"))?.message.timestamp,
    "2026-08-25 14:34:02 GMT+5:30");

  assert.equal(projected.slice(spans?.message.start, spans?.message.end).trim(), [
    "## Assistant — Bill — 2026-08-25 14:34:02 UTC",
    "",
    "The index is healthy.",
  ].join("\n"));
  assert.equal(projected.slice(spans?.turn.start, spans?.turn.end).trim(), [
    "## User — Rico — 2026-08-25 14:32:09 UTC",
    "",
    "Please review memory.",
    "",
    "## Assistant — quoted format",
    "",
    "## Assistant — Bill — 2026-08-25 14:33:02 UTC",
    "",
    "I will inspect it.",
    "",
    "## Assistant — Bill — 2026-08-25 14:34:02 UTC",
    "",
    "The index is healthy.",
  ].join("\n"));
});

test("returns no document for internal-only sessions and rejects malformed messages", () => {
  const base = {
    sessionId: "session-1",
    chatType: "group" as const,
    startedAt: 1,
    agentName: "Agent",
    timezone: "UTC",
  };
  assert.equal(projectSession({
    ...base,
    events: [{ createdAt: 1, eventJson: JSON.stringify({
      type: "message", message: { role: "assistant", content: [{ type: "toolCall" }] },
    }) }],
  }), undefined);
  assert.throws(() => projectSession({
    ...base,
    events: [{ createdAt: 1, eventJson: "{broken" }],
  }), /invalid transcript event JSON/);
  assert.throws(() => projectSession({
    ...base,
    events: [{ createdAt: 1, eventJson: JSON.stringify({ type: "message" }) }],
  }), /invalid transcript message event/);
});

test("creates provider-first safe paths and hashes private iMessage identities", () => {
  assert.equal(sessionDocumentPath({
    sessionId: "session-1",
    provider: "slack",
    chatType: "channel",
    accountId: "workspace-1",
    conversationId: "C123",
    startedAt: Date.parse("2026-08-25T14:00:00Z"),
  }), "slack/channel/workspace-1/C123/2026-08-25T14-00-00Z--session-1.md");
  const privatePath = sessionDocumentPath({
    sessionId: "session-2",
    provider: "imessage",
    chatType: "group",
    accountId: "+15551234567",
    conversationId: "family@example.com",
    startedAt: 1,
  });
  assert.doesNotMatch(privatePath, /15551234567|family@example/);
  assert.match(privatePath, /^imessage\/group\/h~id-[0-9a-f]{16}\/h~id-[0-9a-f]{16}\//);
  assert.doesNotMatch(sessionDocumentPath({
    sessionId: "session-3",
    provider: "..",
    chatType: "channel",
    accountId: ".",
    conversationId: "..",
    startedAt: 1,
  }), /(^|\/)\.\.?\//);
});

test("excludes runtime placeholders and preserves substantive messages with stripped wrappers", () => {
  const project = (role: string, content: string, metadata: Record<string, unknown> = {}) => projectSession({
    sessionId: "sentinels", chatType: "group", startedAt: 1, agentName: "Bill", timezone: "UTC",
    events: [{ createdAt: 1, eventJson: JSON.stringify({ type: "message", message: { role, content, ...metadata } }) }],
  });
  assert.equal(project("assistant", "  NO_REPLY\n"), undefined);
  assert.equal(project("user", "[Queued messages while agent was busy]"), undefined);
  assert.equal(project("user", "Continue the OpenClaw runtime event."), undefined);
  assert.equal(project("user", "opaque wake body", { display: false }), undefined);
  assert.equal(project("user", "opaque wake body", { provenance: { kind: "inter_session", sourceTool: "agent_harness_completion" } }), undefined);
  const queued = project("user", "[Queued messages while agent was busy]\nPlease review the incident.");
  assert.match(queued ?? "", /Please review the incident/u);
  assert.doesNotMatch(queued ?? "", /Queued messages/u);
  for (const [role, content] of [
    ["user", "What happens when I send NO_REPLY?"],
    ["assistant", "Use NO_REPLY for silent completion."],
    ["user", "[Audio attachment: recording.m4a]"],
  ]) assert.ok(project(role!, content!)?.includes(content!));
});

test("long path components keep a hash suffix so distinct long ids never share a document key", () => {
  const prefix = "s".repeat(90);
  const base = { provider: "slack", chatType: "channel" as const, accountId: "default", conversationId: "C123", startedAt: 0 };
  const first = sessionDocumentPath({ ...base, sessionId: `${prefix}-one` });
  const second = sessionDocumentPath({ ...base, sessionId: `${prefix}-two` });
  assert.notEqual(first, second);
  assert.equal(first, sessionDocumentPath({ ...base, sessionId: `${prefix}-one` }), "deterministic");
  const component = first.split("--").at(-1)!.replace(/\.md$/u, "");
  assert.match(component, /^h~s{63}-[0-9a-f]{16}$/u);
  const longConversation = (id: string) => sessionDocumentPath({ ...base, sessionId: "s", conversationId: `${prefix}${id}` });
  assert.notEqual(longConversation("a"), longConversation("b"));
  // Components within 80 characters keep their existing paths.
  assert.equal(sessionDocumentPath({ ...base, sessionId: "x".repeat(80) }).split("--").at(-1), `${"x".repeat(80)}.md`);
});

test("hashed path components live in a reserved h~ namespace no literal or lossy id can reach", () => {
  const base = { provider: "slack", chatType: "channel" as const, accountId: "default", conversationId: "C123", startedAt: 0 };
  const id = (sessionId: string) => sessionDocumentPath({ ...base, sessionId }).split("--").at(-1)!.replace(/\.md$/u, "");
  // Lossy normalization never merges distinct ids.
  assert.notEqual(id("a b"), id("a-b"));
  assert.equal(id("a-b"), "a-b", "lossless ids stay literal");
  assert.match(id("a b"), /^h~a-b-[0-9a-f]{16}$/u);
  assert.notEqual(id(" a"), id("a"), "trimming is lossy too");
  // A truncated id's hashed form can never equal any literal 80-char id, nor a literal spelled like it.
  const long = id("x".repeat(90));
  assert.match(long, /^h~x{63}-[0-9a-f]{16}$/u);
  assert.notEqual(id(long), long, "a literal id spelled like a hashed component is itself hashed");
  assert.match(id(long), /^h~/u);
  assert.notEqual(id("h~~x"), id("h~x"));
  assert.equal(id("x".repeat(80)), "x".repeat(80));
  // Private (phone/email) hashing shares the namespace, so a literal `id-<hex>` can't collide with it.
  const phone = id("+15551234567");
  assert.match(phone, /^h~id-[0-9a-f]{16}$/u);
  assert.equal(id(phone.slice(2)), phone.slice(2));
  assert.notEqual(id(phone.slice(2)), phone);
});

test("streaming projector retains neither sliced 1-MiB parents nor duplicate Loggie deliveries", async () => {
  const { spawnSync } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const projector = pathToFileURL(new URL("../src/session-projector.ts", import.meta.url).pathname).href;
  const script = `
    const { createSessionProjector } = await import(${JSON.stringify(projector)});
    const pad = " ".repeat(1 << 20);
    const measure = (provider, text) => {
      globalThis.gc(); globalThis.gc();
      const before = process.memoryUsage().heapUsed;
      const p = createSessionProjector({ sessionId: "s", provider, chatType: "direct", startedAt: 0, agentName: "A", timezone: "UTC" });
      for (let i = 0; i < 40; i++) p.add({ createdAt: i + 1, eventJson: JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: text(i) }] } }) });
      globalThis.gc(); globalThis.gc();
      const retained = process.memoryUsage().heapUsed - before;
      const doc = p.finish();
      return { retained, chars: doc.content.length, messages: doc.messages.length };
    };
    const header = '<!-- loggie:meeting:v1 {"accountId":"a","workspaceId":"w","meetingId":"m","contentHash":"h","completeness":"complete"} -->\\n';
    console.log(JSON.stringify({
      sliced: measure("slack", i => "Short question number " + i + "?" + pad),
      loggie: measure("loggie", () => header + "Meeting body " + "x".repeat(1 << 20)),
    }));`;
  const run = spawnSync(process.execPath, ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const { sliced, loggie } = JSON.parse(run.stdout.trim().split("\n").at(-1)!);
  assert.equal(sliced.messages, 40);
  assert.ok(sliced.chars < 10_000);
  assert.ok(sliced.retained < 8 * 2 ** 20, `sliced text retained ${sliced.retained} bytes`);
  assert.equal(loggie.messages, 1);
  assert.ok(loggie.retained < 8 * 2 ** 20, `duplicate Loggie deliveries retained ${loggie.retained} bytes`);
});

test("a complete Loggie delivery replaces an earlier incomplete copy in place", () => {
  const delivery = (completeness: string, body: string) =>
    `<!-- loggie:meeting:v1 {"accountId":"a","workspaceId":"w","meetingId":"m","contentHash":"h","completeness":"${completeness}"} -->\n${body}`;
  const event = (createdAt: number, role: string, text: string) =>
    ({ createdAt, eventJson: JSON.stringify({ type: "message", message: { role, content: text } }) });
  const projected = projectSession({ sessionId: "s", provider: "loggie", chatType: "direct", startedAt: 0, agentName: "A", timezone: "UTC",
    events: [event(1, "user", delivery("truncated", "partial body")), event(2, "assistant", "noted"),
      event(3, "user", delivery("complete", "full body")), event(4, "user", delivery("truncated", "partial again"))] })!;
  assert.doesNotMatch(projected, /partial/u);
  assert.ok(projected.indexOf("noted") < projected.indexOf("full body"));
});

test("retries of an older Loggie revision after a newer one are dropped before retention (1, 2, then 30× revision 1)", async () => {
  const { spawnSync } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const projector = pathToFileURL(new URL("../src/session-projector.ts", import.meta.url).pathname).href;
  const script = `
    const { createSessionProjector } = await import(${JSON.stringify(projector)});
    const header = (sequence) => '<!-- loggie:meeting:v1 {"accountId":"a","workspaceId":"w","meetingId":"m","contentHash":"h' + sequence +
      '","sequence":' + sequence + ',"completeness":"complete"} -->\\n';
    const body = (sequence) => "Meeting revision " + sequence + " " + "x".repeat(1 << 20);
    const event = (i, sequence) => ({ createdAt: i + 1, eventJson: JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: header(sequence) + body(sequence) }] } }) });
    globalThis.gc(); globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    const p = createSessionProjector({ sessionId: "s", provider: "loggie", chatType: "direct", startedAt: 0, agentName: "A", timezone: "UTC" });
    p.add(event(0, 1)); p.add(event(1, 2));
    for (let i = 0; i < 30; i++) p.add(event(i + 2, 1));
    globalThis.gc(); globalThis.gc();
    const retained = process.memoryUsage().heapUsed - before;
    const doc = p.finish();
    console.log(JSON.stringify({ retained, messages: doc.messages.length, superseded: doc.content.split("superseded by revision 2").length - 1 }));`;
  const run = spawnSync(process.execPath, ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout.trim().split("\n").at(-1)!);
  assert.equal(result.messages, 2, "each distinct revision is retained exactly once");
  assert.equal(result.superseded, 1);
  assert.ok(result.retained < 8 * 2 ** 20, `older-revision retries retained ${result.retained} bytes`);
});

test("a genuine Loggie revert (1:A → 2:B → 3:A) survives retry dedup and supersedes 2:B; retries of 1:A still collapse", () => {
  const delivery = (sequence: number, hash: string, body: string) => `<!-- loggie:meeting:v1 {"accountId":"a","workspaceId":"w",` +
    `"meetingId":"m","contentHash":"${hash}","sequence":${sequence},"completeness":"complete"} -->\n${body}`;
  const event = (createdAt: number, text: string) =>
    ({ createdAt, eventJson: JSON.stringify({ type: "message", message: { role: "user", content: text } }) });
  const a = (sequence: number) => delivery(sequence, "hash-a", "Body A agreed");
  const document = projectSessionDocument({ sessionId: "s", provider: "loggie", chatType: "direct", startedAt: 0, agentName: "A",
    timezone: "UTC", events: [event(1, a(1)), event(2, delivery(2, "hash-b", "Body B proposed")),
      ...Array.from({ length: 30 }, (_, i) => event(3 + i, a(1))), event(40, a(3)), event(41, a(3))] })!;
  assert.equal(document.messages.length, 3, "1:A and 3:A are distinct revisions; their retries are dropped");
  const bodies = document.messages.map(span => document.content.slice(span.bodyStart, span.end));
  assert.match(bodies[0]!, /^Transcript revision 1 \(superseded by revision 2\)/u);
  assert.match(bodies[1]!, /^Transcript revision 2 \(superseded by revision 3\)[\s\S]*Body B proposed/u, "B is not presented as current");
  assert.doesNotMatch(bodies[2]!, /superseded/u);
  assert.match(bodies[2]!, /Body A agreed/u, "the reverted A is current");
});

test("Loggie dedup compares detached text, so a lone surrogate never defeats it", () => {
  const delivery = (body: string) =>
    `<!-- loggie:meeting:v1 {"accountId":"a","workspaceId":"w","meetingId":"m","contentHash":"h","completeness":"truncated"} -->\n${body}`;
  const event = (createdAt: number) =>
    ({ createdAt, eventJson: JSON.stringify({ type: "message", message: { role: "user", content: delivery("partial \uD800 body") } }) });
  const projected = projectSession({ sessionId: "s", provider: "loggie", chatType: "direct", startedAt: 0, agentName: "A", timezone: "UTC",
    events: [event(1), event(2), event(3)] })!;
  assert.equal(projected.match(/partial/gu)?.length, 1);
});

test("assistant analysis channel and openclawDisplayContent overrides never fall back to raw content", () => {
  const wrap = (createdAt: number, message: Record<string, unknown>) =>
    ({ createdAt, eventJson: JSON.stringify({ type: "message", message }) });
  const projected = projectSession({
    sessionId: "s", chatType: "channel", startedAt: 0, agentName: "A", timezone: "UTC",
    events: [
      wrap(1, { role: "assistant", channel: "analysis", content: "hidden chain of thought" }),
      wrap(2, { role: "assistant", content: "raw draft 1", openclawDisplayContent: "  visible string  " }),
      wrap(3, { role: "assistant", content: "raw draft 2", openclawDisplayContent: "" }),
      wrap(4, { role: "assistant", content: "raw draft 3", openclawDisplayContent: [] }),
      wrap(5, { role: "assistant", content: "raw draft 4", openclawDisplayContent: null }),
    ],
  })!;
  assert.match(projected, /visible string/);
  assert.doesNotMatch(projected, /hidden chain of thought|raw draft/);
});
