// Steward expectations, part 1 of 2: unified extraction + judgment per audience, privacy isolation, recurrence, and validation.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ExpectationsStore } from "../src/expectations-store.js";
import type { ResolvedExpectation } from "../src/steward-expectations.js";
import type { WorkStore } from "../src/work-store.js";
import { fixture, INTERVAL, MINUTE, START } from "./helpers/steward-expectations.js";

function addPeopleTodo(db: DatabaseSync, id: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS people_todos (
    id TEXT PRIMARY KEY, deduplication_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, context_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'overflow')),
    occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count > 0), first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
    resolved_at TEXT, resolution_note TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, status TEXT NOT NULL, injection_enabled INTEGER NOT NULL) STRICT;
    INSERT OR IGNORE INTO people VALUES ('person-1', 'active', 1);`);
  db.prepare("INSERT INTO people_todos VALUES (?, ?, 'missing_dossier', ?, 'open', 1, 'x', 'x', NULL, NULL)")
    .run(id, `k-${id}`, JSON.stringify({ personId: "person-1" }));
}

test("a failed Expectations audience retries without replaying successful audiences", async t => {
  let failing = true;
  const f = fixture(t, {
    extract: prompt => {
      if (failing && JSON.stringify(prompt).includes("PRIVATE_B")) return new Response("bad", { status: 400 });
      return { expectations: [{ kind: "commitment", summary: "Send the weekly update", expectedState: "Update sent",
        sessionRefs: [prompt.sessions[0]!.ref] }] };
    },
  });
  f.seed("a", "PRIVATE_A We will send the weekly update.");
  f.seed("b", "PRIVATE_B We will send the weekly update.");
  const first = await f.run();
  assert.equal(first.status, "failed");
  assert.equal(first.extracted, 1, "the healthy audience commits despite the failed one");
  const afterFirst = f.prompts.length;
  failing = false;
  f.advance(INTERVAL);
  assert.equal((await f.run()).status, "completed");
  const retry = f.prompts.slice(afterFirst);
  assert.equal(retry.length, 1);
  assert.match(JSON.stringify(retry), /PRIVATE_B/u);
  assert.doesNotMatch(JSON.stringify(retry), /PRIVATE_A/u);
  assert.equal(f.rows().filter(item => item.summary === "Send the weekly update").length, 2);
});

test("a kept commitment reopens only when a cited message grounds a newer occurrence", async t => {
  const f = fixture(t, {
    extract: prompt => ({ expectations: [{ kind: "commitment", summary: "Send the weekly update", expectedState: "Update sent", sessionRefs: ["s1"],
      evidenceTimestamp: prompt.sessions[0]!.messages.find(message => message.text.startsWith("New week"))?.at }] }),
  });
  f.seed("ops", "I will send the weekly update.");
  await f.run();
  const store = new ExpectationsStore(f.workStore.db);
  const first = f.rows()[0]!;
  assert.ok(store.resolveExpectation({ id: first.id, agentId: "main", status: "kept", resolvedAtMs: START + MINUTE }));
  f.seed("ops", "Unrelated chatter.", "channel", START + 5 * MINUTE, 2);
  f.advance(INTERVAL);
  await f.run();
  assert.equal(f.rows()[0]?.status, "kept", "the newest session message is not itself evidence of recurrence");
  f.seed("ops", "New week: I will send the weekly update.", "channel", START + INTERVAL + 5 * MINUTE, 3);
  f.advance(INTERVAL);
  await f.run();
  const reopened = f.rows()[0]!;
  assert.equal(reopened.status, "open");
  assert.equal(reopened.resolvedAtMs, null);
  assert.equal(reopened.createdAtMs, START + INTERVAL + 5 * MINUTE);
});

test("a pooled DM window is never attributed to its primary peer and missing identity holds the earliest unread time", async t => {
  const f = fixture(t);
  f.seed("mixed", "Alice's confidential commitment.", "direct", START - 3 * MINUTE);
  f.seed("mixed", "Bob's distinct commitment.", "direct", START - MINUTE, 2);
  f.database().exec(`UPDATE session_windows SET session_key='agent:main:main' WHERE session_id='mixed';
    CREATE TABLE session_conversations(session_id TEXT, conversation_id TEXT, role TEXT);
    INSERT INTO session_conversations VALUES ('mixed', 'conversation-mixed', 'primary'), ('mixed', 'conversation-bob', 'participant')`);
  f.seed("waiting", "This evidence needs an identity.", "direct", START - 8 * MINUTE);
  f.database().exec("UPDATE conversations SET native_direct_user_id=NULL, peer_id=NULL WHERE conversation_id='conversation-waiting'");

  await f.run({ excludeChatTypes: [], lookbackMinutes: 10 });
  assert.equal(f.prompts.length, 0);
  assert.equal(JSON.parse(f.item()!.artifactJson!).resumeAtMs, START - 8 * MINUTE);
  f.database().exec("UPDATE conversations SET native_direct_user_id='known-peer' WHERE conversation_id='conversation-waiting'");
  f.advance(INTERVAL);
  await f.run({ excludeChatTypes: [], lookbackMinutes: 10 });
  assert.match(f.promptText(), /This evidence needs an identity/u);
  assert.doesNotMatch(f.promptText(), /confidential commitment|distinct commitment/u);
});

test("a unified judgment cannot resolve a row changed and reopened during inference", async t => {
  const f = fixture(t, { extract: prompt => {
    const store = new ExpectationsStore(f.workStore.db);
    const item = f.rows()[0]!;
    store.resolveExpectation({ id: item.id, agentId: "main", status: "broken", resolvedAtMs: item.updatedAtMs });
    store.upsertExpectation({ ...item, reopen: true, nowMs: item.updatedAtMs });
    return { expectations: [], judgments: prompt.openExpectations.map(expectation => ({ ref: expectation.ref, verdict: "kept", surpriseScore: 0,
      resolutionNote: "Done", sessionRefs: ["s1"] })) };
  } });
  f.expect({ summary: "The weekly update is sent", audienceKey: "channel:slack:workspace:native-ops", chatType: "channel" });
  f.seed("ops", "The weekly update went out.");
  const verdict = await f.run();
  assert.equal(verdict.resolved, 0);
  assert.equal(f.rows()[0]?.status, "open");
});

test("deterministic-only pass runs with no runner, no model cost, and survives a model outage", async t => {
  const f = fixture(t, { extract: () => new Response("boom", { status: 400 }) });
  addPeopleTodo(f.workStore.db, "todo-1");
  const result = await f.run({ runner: undefined });
  assert.equal(result.status, "deterministic_only");
  assert.equal(result.nextDueAt, START + INTERVAL);
  assert.equal(result.deterministic?.peopleTodos.upserted, 1);
  assert.deepEqual(f.rows().map(row => row.dedupKey), ["people_todo:todo-1"]);
  assert.equal(f.prompts.length, 0);
  assert.equal((await f.run({ runner: undefined })).status, "not_due");

  f.workStore.db.exec("UPDATE people_todos SET status='resolved', resolved_at='2026-11-27T17:30:00Z'");
  f.seed("public", "We will ship the Acme fix today.");
  f.advance(INTERVAL);
  const failed = await f.run();
  assert.equal(failed.status, "failed");
  assert.equal(failed.deterministic?.peopleTodos.resolved, 1, "deterministic writes commit before the model call");
  assert.equal(f.rows()[0]?.status, "kept");
  assert.equal(f.item()?.strikes, 1);
  assert.equal(JSON.parse(f.item()?.artifactJson ?? "{}").lastCapturedAtMs, 0);

  f.advance(INTERVAL);
  assert.equal((await f.run({ databasePath: undefined })).status, "deterministic_only");
});

test("extracts grounded items and judges open items in a single call per audience without re-reading seen messages", async t => {
  const f = fixture(t, { extract: prompt => {
    const text = JSON.stringify(prompt.sessions);
    if (text.includes("Priya")) {
      return { expectations: [
        { kind: "commitment", summary: "Priya ships the Acme invoice fix", expectedState: "Acme invoices render correctly",
          dueAt: "2026-11-28T17:00:00Z", subjectLabel: "Priya", keywords: ["invoice", "acme"], sessionRefs: ["s1", "s99"] },
        { kind: "commitment", summary: "Invented promise", expectedState: "Nothing", sessionRefs: ["s99"] },
        { kind: "blocker", summary: "Unreferenced blocker", expectedState: "Nothing", sessionRefs: [] },
      ] };
    }
    if (text.includes("Acme fix shipped")) {
      return { expectations: [], judgments: [{
        ref: prompt.openExpectations[0]!.ref, verdict: "kept", surpriseScore: 0.1,
        resolutionNote: "Shipped in channel.", sessionRefs: ["s1"], evidenceTimestamp: prompt.sessions[0]!.messages[0]!.at,
      }] };
    }
    return { expectations: [
      { kind: "prediction", summary: "Black Friday traffic doubles for Sakara", expectedState: "Sakara sessions >= 2x baseline",
        dueAt: "not a date", sessionRefs: ["s1"] },
    ] };
  } });
  f.seed("public", "Priya: I'll ship the Acme invoice fix by tomorrow noon. api_key=sk-live-SECRET", "channel", START - 2 * MINUTE);
  f.seed("group-chat", "Expect Sakara traffic to double on Black Friday.", "group");
  f.seed("private", "PRIVATE_DM_MARKER I promise to call you", "direct");

  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.equal(result.sessions, 2);
  assert.equal(result.extracted, 2);
  assert.equal(f.prompts.length, 2, "one call per active audience");
  assert.ok(!f.promptText().includes("PRIVATE_DM_MARKER"));
  assert.ok(!f.promptText().includes("sk-live-SECRET"));
  const commitment = f.rows().find(row => row.kind === "commitment")!;
  assert.equal(commitment.audienceKey, "channel:slack:workspace:native-public");
  assert.equal(commitment.dueAtMs, Date.parse("2026-11-28T17:00:00Z"));
  assert.deepEqual(commitment.triggerSpec, { channels: ["label-public", "native-public"], keywords: ["invoice", "acme"], dueLeadMs: 60 * MINUTE });

  f.advance(INTERVAL);
  assert.equal((await f.run()).status, "empty", "watermark prevents re-reading");
  assert.equal(f.prompts.length, 2);

  f.seed("public", "Acme fix shipped!", "channel", START + INTERVAL - MINUTE, 2);
  f.advance(INTERVAL);
  const resolved = await f.run();
  assert.equal(resolved.status, "completed");
  assert.equal(resolved.resolved, 1);
  assert.equal(f.prompts.length, 3, "single unified call resolves the commitment");
  assert.equal(f.rows().find(r => r.id === commitment.id)?.status, "kept");
  assert.equal(f.rows().find(r => r.id === commitment.id)?.surpriseScore, 0.1);
});

test("unified judgments map kept/broken/right/wrong/expired/dismissed, reject ungrounded/future-expired, and ignore pre-open evidence", async t => {
  const aud = "channel:slack:workspace:native-public";
  const f = fixture(t, { extract: prompt => ({
    expectations: [],
    judgments: [
      { ref: "e1", verdict: "kept", surpriseScore: 0.1, resolutionNote: "Shipped.", sessionRefs: ["s1"] },
      { ref: "e2", verdict: "broken", surpriseScore: 0.9, resolutionNote: "Missed.", sessionRefs: ["s1", "s42"] },
      { ref: "e3", verdict: "kept", surpriseScore: 0.3, resolutionNote: "Doubled.", sessionRefs: ["s1"] },
      { ref: "e4", verdict: "expired", surpriseScore: 0.2, resolutionNote: "Moot.", sessionRefs: [] },
      { ref: "e5", verdict: "expired", surpriseScore: 0.2, resolutionNote: "Too early.", sessionRefs: ["s1"] },
      { ref: "e6", verdict: "dismissed", surpriseScore: 0.5, resolutionNote: "Cancelled.", sessionRefs: ["s1"] },
      { ref: "e7", verdict: "broken", surpriseScore: 0.5, resolutionNote: "Hallucinated ref.", sessionRefs: ["s7"] },
      { ref: "e99", verdict: "broken", surpriseScore: 1, resolutionNote: "Unknown ref.", sessionRefs: ["s1"] },
    ],
  }) });
  const pastDue = f.expect({ dedupKey: "k1", summary: "Overdue", audienceKey: aud, chatType: "channel", dueAtMs: START - 20 * MINUTE });
  const broken = f.expect({ dedupKey: "k2", summary: "Broken", audienceKey: aud, chatType: "channel", dueAtMs: START - 15 * MINUTE });
  const pred = f.expect({ dedupKey: "k3", kind: "prediction", summary: "Pred", audienceKey: aud, chatType: "channel", dueAtMs: START - 10 * MINUTE });
  const clockExp = f.expect({ dedupKey: "k4", summary: "ClockExp", audienceKey: aud, chatType: "channel", dueAtMs: START - 5 * MINUTE });
  const futureExp = f.expect({ dedupKey: "k5", summary: "FutureExp", audienceKey: aud, chatType: "channel", dueAtMs: START + 30 * MINUTE });
  const dismissed = f.expect({ dedupKey: "k6", summary: "Dismissed", audienceKey: aud, chatType: "channel", dueAtMs: START + 40 * MINUTE });
  const ungrounded = f.expect({ dedupKey: "k7", summary: "Ungrounded", audienceKey: aud, chatType: "channel", dueAtMs: START + 50 * MINUTE });
  f.seed("public", "Update on all items.");

  const res = await f.run();
  assert.equal(res.resolved, 5);
  const byId = new Map(f.rows().map(r => [r.id, r]));
  assert.equal(byId.get(pastDue.id)?.status, "kept");
  assert.equal(byId.get(broken.id)?.status, "broken");
  assert.equal(byId.get(pred.id)?.status, "right");
  assert.equal(byId.get(clockExp.id)?.status, "expired");
  assert.equal(byId.get(clockExp.id)?.surpriseScore, null);
  assert.equal(byId.get(futureExp.id)?.status, "open", "future deadline cannot expire");
  assert.equal(byId.get(dismissed.id)?.status, "dismissed");
  assert.equal(byId.get(dismissed.id)?.surpriseScore, null);
  assert.equal(byId.get(ungrounded.id)?.status, "open");
});

test("DM privacy boundary: each audience gets its own call and never mixes markers", async t => {
  const f = fixture(t, {
    extract: prompt => ({ expectations: [{ kind: "commitment", summary: `Follow up (${prompt.audience})`, expectedState: "Done",
      sessionRefs: ["s1"] }] }),
  });
  f.seed("public", "PUBLIC_MARKER we will launch Monday.");
  f.seed("dm-a", "DM_A_MARKER I'll send you the deck.", "direct");
  f.seed("dm-b", "DM_B_MARKER call me tomorrow.", "direct");
  f.seed("dm-anon", "DM_ANON_MARKER no identity", "direct");
  f.database().exec("UPDATE conversations SET peer_id=NULL WHERE conversation_id='conversation-dm-anon'");

  await f.run();
  assert.ok(!/DM_[AB]_MARKER|DM_ANON_MARKER/u.test(f.promptText()));
  assert.ok(f.promptText().includes("PUBLIC_MARKER"));

  f.prompts.length = 0;
  f.workStore.db.exec("DELETE FROM work_items");
  const result = await f.run({ excludeChatTypes: [] });
  assert.equal(result.sessions, 3);
  assert.equal(f.prompts.length, 3);
  for (const { prompt } of f.prompts) {
    const text = JSON.stringify(prompt);
    assert.equal([/PUBLIC_MARKER/u.test(text), /DM_A_MARKER/u.test(text), /DM_B_MARKER/u.test(text)].filter(Boolean).length, 1);
  }
});

test("a lost fence during inference never writes extracted rows, resolutions or the watermark", async t => {
  let store: WorkStore | undefined;
  const f = fixture(t, {
    extract: () => {
      store!.interruptOwner("test-owner", START);
      return { expectations: [{ kind: "commitment", summary: "Should never persist", expectedState: "x", sessionRefs: ["s1"] }] };
    },
  });
  store = f.workStore;
  addPeopleTodo(f.workStore.db, "todo-1");
  f.seed("public", "We will ship it.");
  const result = await f.run({ heartbeatMs: 1 });
  assert.deepEqual([result.status, result.status === "failed" && result.reason], ["failed", "fence_lost"]);
  assert.equal(result.extracted, 0);
  assert.ok(!f.rows().some(row => row.sourceKind === "session_steward"));
  assert.ok(f.rows().some(row => row.dedupKey === "people_todo:todo-1"));
});

test("zero means unlimited for sessions and characters; explicit caps and validation still apply", async t => {
  const f = fixture(t);
  const long = "Commitment detail. ".repeat(2_000);
  for (let i = 0; i < 10; i++) f.seed(`session-${String(i).padStart(2, "0")}`, `${i}: ${long}`);
  await f.run({ maxSessionsPerRun: 0, maxCharsPerSession: 0, timeoutMs: 0 });
  assert.equal(f.prompts.flatMap(p => p.prompt.sessions).length, 10);

  f.prompts.length = 0;
  f.workStore.db.exec("DELETE FROM work_items");
  await f.run({ maxSessionsPerRun: 2, maxCharsPerSession: 1_000 });
  const capped = f.prompts.flatMap(p => p.prompt.sessions);
  assert.equal(capped.length, 2);
  assert.ok(capped.every(s => s.messages[0]!.text.length <= 1_000));

  await assert.rejects(() => f.run({ intervalMinutes: 0 }), /intervalMinutes/);
  await assert.rejects(() => f.run({ lookbackMinutes: -1 }), /lookbackMinutes/);
  await assert.rejects(() => f.run({ maxConsecutiveFailures: -1 }), /maxConsecutiveFailures/);
  await assert.rejects(() => f.run({ maxPassMinutes: -1 }), /maxPassMinutes/);
});

test("onResolved fires after commit for terminal unified judgments", async t => {
  const aud = "channel:slack:workspace:native-ops";
  const reported: [string, string, number, string | undefined][] = [];
  const f = fixture(t, { extract: prompt => ({
    expectations: [],
    judgments: prompt.openExpectations.map(item => ({
      ref: item.ref, verdict: "broken", surpriseScore: 0.7, resolutionNote: "Missed.", sessionRefs: ["s1"],
    })),
  }) });
  const item = f.expect({ dueAtMs: START - 10 * MINUTE, audienceKey: aud, chatType: "channel" });
  f.seed("ops", "The fix missed the release.");
  await f.run({ mirrorSelfWork: false, onResolved: (resolved: readonly ResolvedExpectation[]) => {
    for (const { item: { id }, status, surprise } of resolved) reported.push([id, status, surprise, f.rows()[0]?.status]);
  } });
  assert.deepEqual(reported, [[item.id, "broken", 0.7, "broken"]]);
  assert.match(f.systems[0] ?? "", /Skip the assistant's own commitments, todos and blockers/u);
});
