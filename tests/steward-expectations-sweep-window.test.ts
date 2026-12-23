// Steward expectations, part 2 of 2: watermarks, legacy artifact migration, source availability,
// provider circuit breaker, cooperative maxPassMinutes yield, still_open heartbeats, and owner=self filtering.
import assert from "node:assert/strict";
import test from "node:test";
import { EXPECTATIONS_KIND } from "../src/steward-expectations.js";
import { insertSession } from "./helpers/session-database.js";
import { fixture, INTERVAL, MINUTE, START } from "./helpers/steward-expectations.js";

test("a negative capture time is never persisted, and legacy sweep fields are accepted and cleared on write", async t => {
  const f = fixture(t);
  f.seed("ops", "We will ship the Acme invoice fix by Friday.");
  const lookbackMinutes = Math.ceil(START / MINUTE) + 60 * 24 * 365;
  assert.notEqual((await f.run({ lookbackMinutes, maxSessionsPerRun: 1 })).status, "failed");
  const persisted = JSON.parse(f.item()!.artifactJson!);
  assert.ok(persisted.lastCapturedAtMs >= 0);

  // Inject a pre-0.31.20 watermark with negative times and 1,303-style heldItems.
  f.workStore.db.prepare("UPDATE work_items SET artifact_json=? WHERE kind=?").run(JSON.stringify({
    ...persisted,
    lastCapturedAtMs: -42,
    sweptAtMs: { legacy: -7 },
    pendingSweepAudiences: ["channel:slack:T1:C1"],
    heldItems: ["item-1", "item-2"],
  }), EXPECTATIONS_KIND);
  f.advance(INTERVAL);
  const recovered = await f.run({ lookbackMinutes, maxSessionsPerRun: 1 });
  assert.notEqual(recovered.status, "failed");
  const cleaned = JSON.parse(f.item()!.artifactJson!);
  assert.ok(cleaned.lastCapturedAtMs >= 0);
  assert.equal(cleaned.sweptAtMs, undefined);
  assert.equal(cleaned.pendingSweepAudiences, undefined);
  assert.equal(cleaned.heldItems, undefined);
});

test("a cold-archived session with zero hot rows holds capture time at the owed window", async t => {
  const f = fixture(t);
  const db = f.database();
  db.exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
  insertSession(db, { sessionId: "frozen", chatType: "channel" });
  db.prepare("INSERT INTO session_transcript_cold_archives VALUES ('frozen', 5, ?)").run(START - 30 * MINUTE);
  db.prepare("UPDATE session_windows SET ended_at = ? WHERE session_id = 'frozen'").run(START - 40 * MINUTE);
  f.seed("live", "Unrelated chatter.", "channel", START - 5 * MINUTE);
  const result = await f.run();
  assert.equal(result.status, "completed");
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.equal(watermark.lastCapturedAtMs, START - 70 * MINUTE, "capture time holds at the window the archive may still owe");
});

test("a missing transcript DB persists its first missed window: restored at T+60m, a message from T-60m is still extracted", async t => {
  const f = fixture(t);
  f.expect({ sourceKind: "session_steward", audienceKey: "channel:slack:workspace:other", chatType: "channel" });
  assert.partialDeepStrictEqual(await f.run({ undatedExpireMinutes: 30 }), { status: "empty", deterministic: { expired: { undated: 1 } } });
  const held = JSON.parse(f.item()!.artifactJson!);
  assert.equal(held.lastCapturedAtMs, 0, "capture time is unchanged");
  assert.equal(held.resumeAtMs, START - 70 * MINUTE, "the first missed window start is persisted");
  f.seed("restored", "We will ship the Acme invoice fix by Friday.", "channel", START - 60 * MINUTE);
  f.advance(INTERVAL);
  await f.run();
  const extraction = f.prompts.find(prompt => prompt.kind === "extract");
  assert.match(JSON.stringify(extraction), /We will ship the Acme invoice fix by Friday/u);
  const watermark = JSON.parse(f.item()!.artifactJson!);
  assert.equal(watermark.resumeAtMs, undefined, "the completed read spends the hold");
  assert.equal(watermark.lastCapturedAtMs, START + INTERVAL);
});

test("maxPassMinutes yields cooperatively between audience calls and commits finished audiences", async t => {
  let seen = 0;
  const f = fixture(t, {
    extract: prompt => {
      seen++;
      if (seen === 1) f.advance(2 * MINUTE);
      return { expectations: [{ kind: "commitment", summary: `Item ${seen}`, expectedState: "Done", sessionRefs: [prompt.sessions[0]!.ref] }] };
    },
  });
  f.seed("a", "First audience.");
  f.seed("b", "Second audience.");
  for (const id of ["b", "other"]) f.expect({ dedupKey: id, sourceKind: "session_steward",
    audienceKey: "channel:slack:workspace:native-" + id, chatType: "channel" });
  const first = await f.run({ maxPassMinutes: 1, undatedExpireMinutes: 30 });
  assert.equal(first.deterministic?.expired.undated, 1);
  assert.equal(f.rows().find(row => row.dedupKey === "b")?.status, "open");
  assert.equal(first.status, "completed");
  assert.equal(seen, 1, "stopped before calling second audience once wall-clock budget elapsed");
  assert.equal(first.extracted, 1);
  const wm = JSON.parse(f.item()!.artifactJson!);
  assert.equal(wm.lastCapturedAtMs, 0, "watermark stays held until remaining audience runs");
  assert.ok((first.nextDueAt ?? 0) <= START + 2 * MINUTE + 15 * MINUTE, "schedules prompt retry");
  f.advance(16 * MINUTE);
  const second = await f.run({ maxPassMinutes: 1 });
  assert.equal(second.status, "completed");
  assert.equal(seen, 2);
});

test("still_open judgment refreshes last_evidence_at_ms only with a grounded evidenceTimestamp", async t => {
  const f = fixture(t, {
    extract: prompt => {
      const msgAt = prompt.sessions[0]!.messages[0]!.at;
      const one = prompt.openExpectations.find(e => e.summary === "One")!;
      const two = prompt.openExpectations.find(e => e.summary === "Two")!;
      return {
        expectations: [],
        judgments: [
          { ref: one.ref, verdict: "still_open", resolutionNote: "Still waiting.", sessionRefs: ["s1"], evidenceTimestamp: msgAt },
          { ref: two.ref, verdict: "still_open", resolutionNote: "No timestamp.", sessionRefs: ["s1"] },
        ],
      };
    },
  });
  const aud = "channel:slack:workspace:native-ops";
  const old = START - 2 * 24 * 60 * MINUTE;
  const e1 = f.expect({ dedupKey: "k1", summary: "One", audienceKey: aud, chatType: "channel", nowMs: old });
  const e2 = f.expect({ dedupKey: "k2", summary: "Two", audienceKey: aud, chatType: "channel", nowMs: old });
  f.seed("ops", "Still waiting on vendor.", "channel", START - MINUTE);
  const res = await f.run();
  assert.equal(res.swept, 1);
  assert.equal(res.resolved, 0);
  const byId = new Map(f.rows().map(r => [r.id, r]));
  assert.equal(byId.get(e1.id)?.lastEvidenceAtMs, START - MINUTE);
  assert.equal(byId.get(e2.id)?.lastEvidenceAtMs, old);
});

test("mirrorSelfWork=false deterministically drops owner=self while keeping other and world", async t => {
  const f = fixture(t, {
    extract: () => ({
      expectations: [
        { kind: "commitment", owner: "self", summary: "I will deploy", expectedState: "Deployed", sessionRefs: ["s1"] },
        { kind: "commitment", owner: "other", summary: "Dana sends contract", expectedState: "Received", sessionRefs: ["s1"] },
        { kind: "prediction", owner: "world", summary: "Traffic spikes", expectedState: "2x traffic", sessionRefs: ["s1"] },
      ],
    }),
  });
  f.seed("ops", "Deploy, contract, traffic.");
  const res = await f.run({ mirrorSelfWork: false });
  assert.equal(res.extracted, 2);
  assert.deepEqual(f.rows().map(r => r.summary).sort(), ["Dana sends contract", "Traffic spikes"]);
});

test("backlogged completion beats TTL, while stale peers expire once", async t => {
  const f = fixture(t, { extract: prompt => ({
    expectations: [], judgments: [{ ref: prompt.openExpectations.find(item => item.summary === "Invoice")!.ref,
      verdict: "kept", sessionRefs: ["s1"], evidenceTimestamp: prompt.sessions[0]!.messages[0]!.at, resolutionNote: "Paid." }],
  }) });
  const occurrenceAtMs = START - 50 * MINUTE;
  const input = { sourceKind: "session_steward", audienceKey: "channel:slack:workspace:native-ops",
    chatType: "channel", nowMs: START, occurrenceAtMs } as const;
  const item = f.expect({ ...input, summary: "Invoice" });
  assert.equal(item.createdAtMs, occurrenceAtMs);
  assert.equal(item.updatedAtMs, START);
  f.expect({ ...input, dedupKey: "peer", summary: "Other" });
  f.seed("ops", "Invoice paid.", "channel", START - MINUTE);
  const run = () => f.run({ undatedExpireMinutes: 30, ignoreDueAt: true });
  assert.partialDeepStrictEqual(await run(), { resolved: 1, deterministic: { expired: { undated: 1 } } });
  assert.equal(f.rows().find(row => row.id === item.id)?.status, "kept");
  assert.partialDeepStrictEqual(await run(), { resolved: 0, deterministic: { expired: { undated: 0 } } });
  assert.equal(f.prompts.length, 1);
});

for (const code of ["budget_exhausted", "context_overflow"] as const) {
  test("Expectations consumes just the oversized slice for " + code, async t => {
    const f = fixture(t);
    f.seed("ops", "Too large.");
    let calls = 0;
    const run = () => f.run({ ignoreDueAt: true, runner: { async complete() {
      calls++;
      return { ok: false, code, error: code, retryable: false, usage: { requests: 1 } };
    } } });
    assert.deepEqual((await run()).errors, [code]);
    assert.equal(JSON.parse(f.item()!.artifactJson!).resumeAtMs, undefined);
    assert.equal((await run()).status, "empty");
    assert.equal(calls, 1);
    f.seed("ops", "New evidence", "channel", START, 2);
    await run();
    assert.equal(calls, 2);
  });
}

test("pooled unread DM holds capture across passes without holding unrelated TTL expiry", async t => {
  const f = fixture(t);
  f.seed("mixed", "Confidential", "direct");
  f.database().exec(`UPDATE session_windows SET session_key='agent:main:main';
    CREATE TABLE session_conversations(session_id TEXT, conversation_id TEXT, role TEXT);
    INSERT INTO session_conversations VALUES ('mixed','conversation-mixed','primary'), ('mixed','other','participant')`);
  for (const dedupKey of ["a", "b"]) {
    f.expect({ dedupKey, sourceKind: "session_steward", chatType: "channel", audienceKey: "channel:slack:workspace:ops" });
    const result = await f.run({ excludeChatTypes: [], undatedExpireMinutes: 30 });
    assert.equal(result.deterministic?.expired.undated, 1);
    assert.equal(JSON.parse(f.item()!.artifactJson!).resumeAtMs, START - MINUTE);
    f.advance(INTERVAL);
  }
  assert.equal(f.prompts.length, 0);
});

test("a failed audience holds only its own pending evidence, never other TTLs or legacy blockers", async t => {
  const f = fixture(t, { extract: () => ({ expectations: [], judgments: [
    { ref: "e1", verdict: "kept", sessionRefs: ["s1"], resolutionNote: "Done" },
  ] }) });
  for (const id of ["a", "b"]) f.expect({ dedupKey: id, sourceKind: "session_steward", chatType: "channel",
    audienceKey: "channel:slack:workspace:native-" + id });
  f.workStore.db.exec(`CREATE TABLE captains_log_entries (agent_id TEXT, blocked INTEGER, captured_at_ms INTEGER,
    resolved_at_ms INTEGER, resolution_note TEXT);
    INSERT INTO captains_log_entries VALUES ('main',1,1,NULL,NULL)`);
  f.seed("a", "Completed.");
  const ttl = { blockerAutoExpireMinutes: 30, undatedExpireMinutes: 30, ignoreDueAt: true };
  const failed = await f.run({ ...ttl, runner: { async complete() { throw new Error("down"); } } });
  assert.partialDeepStrictEqual(failed, { status: "failed", deterministic: { expired: { undated: 1, legacyCaptainsLog: 1 } } });
  assert.deepEqual(Object.fromEntries(f.rows().map(row => [row.dedupKey, row.status])), { a: "open", b: "expired" });
  assert.partialDeepStrictEqual(await f.run(ttl), { resolved: 1, deterministic: { expired: { undated: 0, legacyCaptainsLog: 0 } } });
  assert.equal(f.rows().find(row => row.dedupKey === "a")?.status, "kept");
});

test("a session cap protects later attributed evidence until judged while unrelated TTLs run", async t => {
  const f = fixture(t);
  for (const id of ["a", "b", "c"]) f.expect({ dedupKey: id, sourceKind: "session_steward", chatType: "channel",
    audienceKey: "channel:slack:workspace:native-" + id });
  f.seed("a", "First.");
  f.seed("b", "Second.");
  const run = () => f.run({ maxSessionsPerRun: 1, undatedExpireMinutes: 30, ignoreDueAt: true });
  assert.equal((await run()).deterministic?.expired.undated, 2);
  assert.deepEqual(f.rows().filter(row => row.status === "open").map(row => row.dedupKey), ["b"]);
  assert.equal((await run()).deterministic?.expired.undated, 1);
  assert.equal(f.prompts.length, 2);
});

test("a thrown transcript read still runs fenced TTL maintenance", async t => {
  const f = fixture(t);
  f.seed("bad", "Unreadable.");
  f.database().exec("UPDATE transcript_events SET event_json='{'");
  f.expect({ sourceKind: "session_steward", audienceKey: "channel:slack:workspace:other", chatType: "channel" });
  const result = await f.run({ undatedExpireMinutes: 30 });
  assert.partialDeepStrictEqual(result, { status: "failed", deterministic: { expired: { undated: 1 } } });
  assert.equal(f.rows()[0]?.status, "expired");
  assert.equal(f.prompts.length, 0);
});
