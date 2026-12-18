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
  assert.notEqual((await f.run()).status, "failed");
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
  const first = await f.run({ maxPassMinutes: 1 });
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
