import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { readCaptainsLogExcerpts } from "../src/steward-captains-log.js";
import { readExpectationExcerpts } from "../src/steward-expectations.js";
import {
  activeTranscriptWorkers, budgetSequencePrefix, drainTranscriptWorkers, owedActivityProbe, partialContentHash,
  readActiveSessionWindows, readSessionCandidates, runStewardExcerptRead, verifySweepSnapshotUnchanged,
  visibleTranscriptMessage, type StewardExcerptInput,
} from "../src/steward-transcript.js";
import { liveTranscriptMessageId } from "../src/inside-out-sources.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";

const NOW = Date.parse("2026-11-27T04:30:00Z");
const MINUTE = 60_000;

function agentDatabase(t: TestContext): { databasePath: string; db: DatabaseSync } {
  const root = mkdtempSync(join(tmpdir(), "steward-transcript-"));
  const databasePath = join(root, "agent.sqlite");
  const db = createAgentDatabase(databasePath);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return { databasePath, db };
}

function addEvent(db: DatabaseSync, sessionId: string, seq: number, at: number, text: string, role = "user") {
  const event = { type: "message", message: { role, content: [{ type: "text", text }] } };
  db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)").run(sessionId, seq, JSON.stringify(event), at);
  db.prepare("INSERT INTO session_transcript_active_events VALUES (?, ?, ?, ?)").run(sessionId, seq - 1, seq, seq - 1);
}

const input = (databasePath: string, overrides: Partial<StewardExcerptInput> = {}): StewardExcerptInput => ({
  databasePath, agentId: "main", from: NOW - 60 * MINUTE, to: NOW, cursor: {}, maxSessions: 0, maxCharsPerSession: 0, ...overrides,
});

test("window selection prunes sessions whose newest event predates the window and aggregates only past the cursor", t => {
  const { databasePath, db } = agentDatabase(t);
  for (const id of ["stale", "seen", "fresh"]) insertSession(db, { sessionId: id, chatType: "channel" });
  addEvent(db, "stale", 1, NOW - 600 * MINUTE, "Long ago");
  addEvent(db, "seen", 1, NOW - 10 * MINUTE, "Already captured");
  addEvent(db, "fresh", 1, NOW - 20 * MINUTE, "Old part");
  addEvent(db, "fresh", 2, NOW - 5 * MINUTE, "New part");
  const windows = (cursor: Record<string, number>) => readActiveSessionWindows(
    { databasePath, agentId: "main", from: NOW - 60 * MINUTE, to: NOW, cursor }, [],
    rows => [...rows].map(({ sessionId, latestSeq }) => ({ sessionId, latestSeq })));
  assert.deepEqual(windows({}), [{ sessionId: "seen", latestSeq: 1 }, { sessionId: "fresh", latestSeq: 2 }]);
  assert.deepEqual(windows({ seen: 1, fresh: 1 }), [{ sessionId: "fresh", latestSeq: 2 }]);
  assert.deepEqual(windows({ seen: 1, fresh: 2 }), []);
});

test("Steward transcript consumers read seq 0 exactly once, including a partial first message", t => {
  const { databasePath, db } = agentDatabase(t);
  insertSession(db, { sessionId: "first", chatType: "channel" });
  db.prepare("INSERT INTO transcript_events VALUES ('first',0,?,?)").run(
    JSON.stringify({ type: "message", message: { role: "user", content: "The first commitment is substantive." } }), NOW - MINUTE);
  db.exec("INSERT INTO session_transcript_active_events VALUES ('first',0,0,0)");
  for (const read of [readCaptainsLogExcerpts, readExpectationExcerpts]) {
    const first = read(input(databasePath, { maxCharsPerSession: 16 })).excerpts[0];
    assert.equal(first?.partial?.seq, 0);
    const rest = read(input(databasePath, { cursor: { first: first!.maxSeq }, partial: { first: first!.partial! } })).excerpts[0];
    assert.equal(first!.messages[0]!.text + rest!.messages[0]!.text, "The first commitment is substantive.");
    assert.equal(rest!.maxSeq, 0);
    assert.deepEqual(read(input(databasePath, { cursor: { first: 0 } })).excerpts, []);
  }
});

test("excerpt reads run on a worker thread, match the in-process read, and surface worker errors", async t => {
  const { databasePath, db } = agentDatabase(t);
  insertSession(db, { sessionId: "work", chatType: "channel" });
  addEvent(db, "work", 1, NOW - 5 * MINUTE, "Shipped the Friday release.");
  const inline = () => { throw new Error("must run off-thread"); };
  const request = input(databasePath);
  const captains = await runStewardExcerptRead("captains-log", request, undefined, inline);
  assert.deepEqual(captains, readCaptainsLogExcerpts(request));
  assert.equal((captains as ReturnType<typeof readCaptainsLogExcerpts>).excerpts[0]?.messages[0]?.text, "Shipped the Friday release.");
  const expectations = await runStewardExcerptRead("expectations", request, undefined, inline);
  assert.deepEqual(expectations, readExpectationExcerpts(request));

  await assert.rejects(runStewardExcerptRead("captains-log", { ...request, agentId: "someone-else" }, undefined, inline),
    /belongs to main, not someone-else/u);
  const aborted = new AbortController();
  aborted.abort(new Error("stop now"));
  await assert.rejects(runStewardExcerptRead("captains-log", request, aborted.signal, inline), /stop now/u);
  const midway = new AbortController();
  const pending = runStewardExcerptRead("captains-log", request, midway.signal, inline);
  midway.abort(new Error("stopped midway"));
  await assert.rejects(pending, /stopped midway/u);
});

test("an oversized first message is emitted in budget slices without advancing past its unread suffix", () => {
  const candidates = () => [{ seq: 3, text: "abcdefghij" }, { seq: 4, text: "klm" }];
  const first = budgetSequencePrefix(candidates(), 4, 2);
  assert.deepEqual(first.emitted.map(c => c.text), ["abcd"]);
  assert.equal(first.maxSeq, 2, "the clipped message stays unconsumed");
  assert.deepEqual(first.partial, { seq: 3, offset: 4, contentHash: partialContentHash("abcdefghij") });
  assert.equal(first.drained, false);
  const second = budgetSequencePrefix(candidates(), 4, first.maxSeq, first.partial);
  assert.deepEqual(second.emitted.map(c => c.text), ["efgh"]);
  assert.deepEqual(second.partial, { seq: 3, offset: 8, contentHash: partialContentHash("abcdefghij") });
  const third = budgetSequencePrefix(candidates(), 4, second.maxSeq, second.partial);
  assert.deepEqual(third.emitted.map(c => c.text), ["ij"]);
  assert.equal(third.maxSeq, 3);
  assert.equal(third.partial, undefined);
  assert.equal(third.drained, false, "the next message did not fit");
  assert.deepEqual(budgetSequencePrefix(candidates(), 0, 2), { emitted: candidates(), maxSeq: 4, drained: true });
});

test("a character budget stops the read early and holds capture time at the first unread message", t => {
  const { databasePath, db } = agentDatabase(t);
  insertSession(db, { sessionId: "busy", chatType: "channel" });
  for (let seq = 1; seq <= 50; seq++) addEvent(db, "busy", seq, NOW - (60 - seq) * MINUTE, `Message number ${seq} here.`);
  const read = readCaptainsLogExcerpts(input(databasePath, { from: NOW - 61 * MINUTE, maxCharsPerSession: 40 }));
  assert.deepEqual(read.excerpts[0]?.messages.map(m => m.text), ["Message number 1 here."]);
  assert.equal(read.excerpts[0]?.maxSeq, 1);
  assert.equal(read.resumeAtMs, NOW - 58 * MINUTE, "message 2 is still owed");
  const unlimited = readCaptainsLogExcerpts(input(databasePath, { from: NOW - 61 * MINUTE }));
  assert.equal(unlimited.excerpts[0]?.messages.length, 50);
  assert.equal(unlimited.resumeAtMs, undefined);
  const capped = readExpectationExcerpts(input(databasePath, { from: NOW - 61 * MINUTE, maxSessions: 1 }));
  assert.equal(capped.excerpts.length, 1);
  assert.equal(capped.resumeAtMs, undefined, "no other session waits behind the cap");
});

test("a higher sequence with an earlier timestamp neither hides its session nor advances capture past it", t => {
  const { databasePath, db } = agentDatabase(t);
  insertSession(db, { sessionId: "skewed", chatType: "channel" });
  // The newest sequence carries the oldest timestamp (a queued human persisted late): the old "latest seq" prune hid it.
  addEvent(db, "skewed", 1, NOW - 10 * MINUTE, "In-window message.");
  addEvent(db, "skewed", 2, NOW - 120 * MINUTE, "Backdated, before the window.");
  const read = readCaptainsLogExcerpts(input(databasePath));
  assert.deepEqual(read.excerpts[0]?.messages.map(m => m.text), ["In-window message."]);

  insertSession(db, { sessionId: "budget", chatType: "channel" });
  addEvent(db, "budget", 1, NOW - 30 * MINUTE, "First fits.");
  addEvent(db, "budget", 2, NOW - 20 * MINUTE, "Second is owed.");
  addEvent(db, "budget", 3, NOW - 50 * MINUTE, "Third is owed and earlier.");
  for (const reader of [readCaptainsLogExcerpts, readExpectationExcerpts]) {
    const capped = reader(input(databasePath, { cursor: { skewed: 2 }, maxCharsPerSession: 11 }));
    assert.deepEqual(capped.excerpts.map(e => e.messages.map(m => m.text)), [["First fits."]]);
    assert.equal(capped.resumeAtMs, NOW - 50 * MINUTE, "the true minimum outstanding time, not the next sequence's");
  }
});

test("a stale (unreadable) session holds capture time at its earliest in-window message", t => {
  const { databasePath, db } = agentDatabase(t);
  db.exec("CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER)");
  for (const id of ["ready", "lagging"]) insertSession(db, { sessionId: id, chatType: "channel" });
  addEvent(db, "ready", 1, NOW - 5 * MINUTE, "Indexed and readable.");
  addEvent(db, "lagging", 1, NOW - 40 * MINUTE, "Not indexed yet.");
  addEvent(db, "lagging", 2, NOW - 3 * MINUTE, "Still not indexed.");
  db.exec("INSERT INTO session_transcript_index_state VALUES ('ready',1,0),('lagging',1,0)");
  for (const reader of [readCaptainsLogExcerpts, readExpectationExcerpts]) {
    const read = reader(input(databasePath));
    assert.deepEqual(read.excerpts.map(e => e.sessionId), ["ready"]);
    assert.equal(read.resumeAtMs, NOW - 40 * MINUTE, "the skipped session is still owed");
  }
  // A session cap knows each unread session's exact earliest message too.
  insertSession(db, { sessionId: "later", chatType: "channel" });
  addEvent(db, "later", 1, NOW - 25 * MINUTE, "Behind the cap.");
  addEvent(db, "later", 2, NOW - MINUTE, "Newest activity.");
  db.exec("INSERT INTO session_transcript_index_state VALUES ('later',2,0)");
  const capped = readCaptainsLogExcerpts(input(databasePath, { cursor: { lagging: 2 }, maxSessions: 1 }));
  assert.deepEqual(capped.excerpts.map(e => e.sessionId), ["ready"]);
  assert.equal(capped.resumeAtMs, NOW - 25 * MINUTE);
});

test("an automation marker after the character cap still disqualifies the session", t => {
  const { databasePath, db } = agentDatabase(t);
  insertSession(db, { sessionId: "ours", chatType: "channel" });
  addEvent(db, "ours", 1, NOW - 10 * MINUTE, "A long human-looking preamble that blows the budget immediately.");
  addEvent(db, "ours", 2, NOW - 5 * MINUTE, "[cron:nightly] Write the Captain’s Log");
  const read = readCaptainsLogExcerpts(input(databasePath, { maxCharsPerSession: 10 }));
  assert.deepEqual(read.excerpts, [], "our own automation is never admitted, however early the budget ran out");
  assert.equal(read.resumeAtMs, undefined);
});

test("a 1-unit budget emits a whole emoji and never marks an unconsumed suffix drained", () => {
  const one = budgetSequencePrefix([{ seq: 1, text: "😀 hi" }], 1, 0);
  assert.deepEqual(one.emitted.map(c => c.text), ["😀"]);
  assert.equal(one.maxSeq, 0, "the rest of the message is still owed");
  assert.equal(one.drained, false);
  assert.deepEqual(one.partial, { seq: 1, offset: 2, contentHash: partialContentHash("😀 hi") });
  const rest = budgetSequencePrefix([{ seq: 1, text: "😀 hi" }], 1, 0, one.partial);
  assert.deepEqual(rest.emitted.map(c => c.text), [" "]);
  const whole = budgetSequencePrefix([{ seq: 1, text: "😀" }], 1, 0);
  assert.deepEqual({ text: whole.emitted.map(c => c.text), maxSeq: whole.maxSeq, drained: whole.drained },
    { text: ["😀"], maxSeq: 1, drained: true });
});

test("a partial resume restarts at offset 0 when the message at its sequence was rewritten", () => {
  const first = budgetSequencePrefix([{ seq: 3, text: "abcdefghij" }], 4, 2);
  assert.equal(first.partial?.offset, 4);
  const rewritten = budgetSequencePrefix([{ seq: 3, text: "ZYXWVUTSRQ" }], 4, 2, first.partial);
  assert.deepEqual(rewritten.emitted.map(c => c.text), ["ZYXW"], "a rewritten message never resumes mid-text");
  assert.equal(rewritten.partial?.contentHash, partialContentHash("ZYXWVUTSRQ"));
  const unchanged = budgetSequencePrefix([{ seq: 3, text: "abcdefghij" }], 4, 2, first.partial);
  assert.deepEqual(unchanged.emitted.map(c => c.text), ["efgh"]);
  // Older watermarks carry no hash: keep their offset (still bounded by the text).
  assert.deepEqual(budgetSequencePrefix([{ seq: 3, text: "abcdefghij" }], 4, 2, { seq: 3, offset: 4 }).emitted.map(c => c.text), ["efgh"]);
  assert.deepEqual(budgetSequencePrefix([{ seq: 3, text: "abc" }], 4, 2, { seq: 3, offset: 9 }).emitted.map(c => c.text), ["abc"]);
});

test("6,000 already-consumed sessions are filtered by a keyed cursor in milliseconds", t => {
  const { databasePath, db } = agentDatabase(t);
  // Production hosts index active events by (session_id, event_seq).
  db.exec("CREATE INDEX idx_active_event_seq ON session_transcript_active_events(session_id, event_seq)");
  const cursor: Record<string, number> = {};
  db.exec("BEGIN");
  for (let i = 0; i < 6000; i++) {
    const id = `s${i}`;
    insertSession(db, { sessionId: id, chatType: "channel" });
    for (let seq = 1; seq <= 3; seq++) addEvent(db, id, seq, NOW - (10 + seq) * MINUTE, `message ${seq}`);
    cursor[id] = 3;
  }
  addEvent(db, "s42", 4, NOW - MINUTE, "One new message.");
  db.exec("COMMIT");
  const started = performance.now();
  const windows = readActiveSessionWindows({ databasePath, agentId: "main", from: NOW - 60 * MINUTE, to: NOW, cursor }, [],
    rows => rows.map(({ sessionId, latestSeq, earliestAt }) => ({ sessionId, latestSeq, earliestAt })));
  const elapsed = performance.now() - started;
  t.diagnostic(`6000-session window scan: ${elapsed.toFixed(1)} ms`);
  assert.deepEqual(windows, [{ sessionId: "s42", latestSeq: 4, earliestAt: NOW - MINUTE }]);
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
});

test("the publication-boundary verifier probes a current index in O(1) per session: 20 × 20,000 consumed rows in < 50 ms", async t => {
  const { databasePath, db } = agentDatabase(t);
  const SESSIONS = 20, ROWS = 20_000;
  db.exec("CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER)");
  const events = db.prepare(`WITH RECURSIVE n(seq) AS (SELECT 1 UNION ALL SELECT seq + 1 FROM n WHERE seq < ${ROWS})
    INSERT INTO transcript_events SELECT ?, seq, '{}', ? FROM n`);
  const active = db.prepare(`WITH RECURSIVE n(seq) AS (SELECT 1 UNION ALL SELECT seq + 1 FROM n WHERE seq < ${ROWS})
    INSERT INTO session_transcript_active_events SELECT ?, seq - 1, seq, seq - 1 FROM n`);
  const consumed: Record<string, number> = {};
  db.exec("BEGIN");
  for (let i = 0; i < SESSIONS; i++) {
    const id = `s${i}`;
    insertSession(db, { sessionId: id, chatType: "channel" });
    // Every row is in the window but already consumed, and the index is built and current: nothing is owed.
    events.run(id, NOW - 30 * MINUTE);
    active.run(id);
    db.prepare("INSERT INTO session_transcript_index_state VALUES (?, ?, 0)").run(id, ROWS);
    consumed[id] = ROWS;
  }
  db.exec("COMMIT");
  // Record every statement owedActivityProbe prepares, to verify O(1) plans and speed.
  const prepared = new Set<string>();
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) { prepared.add(sql); return prepare.call(this, sql); };
  let best = Infinity;
  try {
    const probe = owedActivityProbe(db);
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      for (let i = 0; i < SESSIONS; i++) {
        assert.equal(probe(`s${i}`, ROWS, NOW - 60 * MINUTE, NOW), undefined, "a fully consumed, current index owes nothing");
      }
      best = Math.min(best, performance.now() - started);
    }
  } finally { DatabaseSync.prototype.prepare = prepare; }
  t.diagnostic(`owedActivityProbe, ${SESSIONS} × ${ROWS} consumed rows: ${best.toFixed(1)} ms`);
  assert.ok(best < 50, `took ${best} ms`);
  const snapshot = await verifySweepSnapshotUnchanged({ databasePath, from: NOW - 60 * MINUTE, to: NOW, generations: new Map(), consumed,
    automation: /^$/u });
  try { assert.deepEqual(snapshot?.changed, new Set(), "worker verifier agrees nothing is owed"); }
  finally { snapshot?.close(); }
  // No statement touching transcript events scans a table, or walks the session's rows under a correlated subquery.
  const probes = [...prepared].filter(sql => /\btranscript_events\b/u.test(sql) && !/^\s*(?:PRAGMA|SELECT 1 FROM (?:sqlite_schema|pragma_))/u.test(sql));
  assert.ok(probes.some(sql => /session_transcript_index_state/u.test(sql)), "the stale-index probe was prepared");
  for (const sql of probes) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { id: number; parent: number; detail: string }[];
    const coroutines = new Set(plan.flatMap(row => /^CO-ROUTINE (\S+)/u.exec(row.detail)?.[1] ?? []));
    const rows = new Map(plan.map(row => [row.id, row]));
    const correlated = (row: { parent: number }): boolean => {
      const parent = rows.get(row.parent);
      return parent !== undefined && (parent.detail.startsWith("CORRELATED") || correlated(parent));
    };
    for (const row of plan) {
      const scanned = /^SCAN (\S+)/u.exec(row.detail)?.[1];
      assert.ok(scanned === undefined || coroutines.has(scanned), `full scan in ${sql}: ${row.detail}`);
      assert.ok(!(correlated(row) && /transcript_events/u.test(row.detail)), `per-row transcript lookup in ${sql}: ${row.detail}`);
    }
  }
});

test("drainTranscriptWorkers waits until an aborted read's worker thread has actually exited", async t => {
  const { databasePath, db } = agentDatabase(t);
  insertSession(db, { sessionId: "work", chatType: "channel" });
  addEvent(db, "work", 1, NOW - 5 * MINUTE, "Shipped the Friday release.");
  await drainTranscriptWorkers(); // Earlier tests' workers.
  assert.equal(activeTranscriptWorkers(), 0);
  const controller = new AbortController();
  const pending = runStewardExcerptRead("captains-log", input(databasePath), controller.signal, () => { throw new Error("inline"); });
  assert.equal(activeTranscriptWorkers(), 1);
  controller.abort(new Error("shutdown"));
  await assert.rejects(pending, /shutdown/u);
  await drainTranscriptWorkers();
  assert.equal(activeTranscriptWorkers(), 0, "no transcript thread outlives shutdown");
});

test("candidates keep only detached visible text and ids, never the decoded row's eventJson", t => {
  const { databasePath, db } = agentDatabase(t);
  insertSession(db, { sessionId: "photo", chatType: "channel" });
  const image = { type: "image", data: "A".repeat(256 * 1024), mimeType: "image/png" };
  const event = { type: "message", message: { role: "user", content: [image, { type: "text", text: "Look at this chart." }] } };
  const eventJson = JSON.stringify(event);
  db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)").run("photo", 1, eventJson, NOW - 5 * MINUTE);
  db.prepare("INSERT INTO session_transcript_active_events VALUES (?, ?, ?, ?)").run("photo", 0, 1, 0);
  const read = readActiveSessionWindows({ databasePath, agentId: "main", from: NOW - 60 * MINUTE, to: NOW }, { kind: "unavailable" } as const,
    (_windows, reader) => readSessionCandidates(reader, "photo", { seenSeq: 0, from: NOW - 60 * MINUTE, to: NOW, maxChars: 0,
      classify: json => visibleTranscriptMessage(JSON.parse(json), /^<relevant-memories>/u), automation: /^$/u, routinePing: /^$/u,
      messageIds: true }));
  assert.equal(read.kind, "ready");
  const [candidate] = read.kind === "ready" ? read.candidates : [];
  assert.deepEqual(candidate, { role: "user", text: "Look at this chart.", seq: 1, createdAt: NOW - 5 * MINUTE,
    messageId: liveTranscriptMessageId({ eventJson, seq: 1, createdAt: NOW - 5 * MINUTE }) });
  assert.ok(JSON.stringify(candidate).length < 200, "no raw image payload rides along");
  const excerpt = readCaptainsLogExcerpts(input(databasePath)).excerpts[0]!;
  assert.equal(excerpt.messages[0]?.messageId, candidate!.messageId, "Captain's Log still joins grades by the Inside Out id");
});

test("a hot in-window event missing its active-index row still holds capture time when the index lags", t => {
  const { databasePath, db } = agentDatabase(t);
  db.exec("CREATE TABLE session_transcript_index_state (session_id TEXT PRIMARY KEY, indexed_seq INTEGER, needs_rebuild INTEGER)");
  insertSession(db, { sessionId: "hot", chatType: "channel" });
  addEvent(db, "hot", 1, NOW - 600 * MINUTE, "Indexed long ago.");
  // Appended but not yet indexed: no active-event row, so the membership filter alone would drop the whole window.
  const event = { type: "message", message: { role: "user", content: [{ type: "text", text: "Fresh, unindexed." }] } };
  db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?)").run("hot", 2, JSON.stringify(event), NOW - 7 * MINUTE);
  db.exec("INSERT INTO session_transcript_index_state VALUES ('hot',1,0)");
  for (const reader of [readCaptainsLogExcerpts, readExpectationExcerpts]) {
    const read = reader(input(databasePath));
    assert.deepEqual(read.excerpts, []);
    assert.equal(read.resumeAtMs, NOW - 7 * MINUTE, "the unindexed message is still owed");
  }
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 1, indexed_seq = 2");
  assert.equal(readCaptainsLogExcerpts(input(databasePath)).resumeAtMs, NOW - 7 * MINUTE, "a pending rebuild holds too");
  db.exec("UPDATE session_transcript_index_state SET needs_rebuild = 0");
  db.prepare("INSERT INTO session_transcript_active_events VALUES (?, ?, ?, ?)").run("hot", 1, 2, 1);
  const repaired = readCaptainsLogExcerpts(input(databasePath));
  assert.deepEqual(repaired.excerpts[0]?.messages.map(m => m.text), ["Fresh, unindexed."]);
  assert.equal(repaired.resumeAtMs, undefined);
});

test("cold-archived sessions with zero hot rows stay owed while their archive may hold unseen in-window sequences", t => {
  const { databasePath, db } = agentDatabase(t);
  db.exec("CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, last_seq INTEGER, archived_at INTEGER)");
  for (const [sessionId, lastSeq, archivedAt] of [["owed", 5, NOW - 10 * MINUTE], ["seen", 5, NOW - 10 * MINUTE],
    ["before-window", 5, NOW - 90 * MINUTE]] as const) {
    insertSession(db, { sessionId, chatType: "channel" });
    db.prepare("INSERT INTO session_transcript_cold_archives VALUES (?, ?, ?)").run(sessionId, lastSeq, archivedAt);
    // Last window activity just before each archival.
    db.prepare("UPDATE session_windows SET ended_at = ? WHERE session_id = ?").run(archivedAt - MINUTE, sessionId);
  }
  insertSession(db, { sessionId: "hot-only", chatType: "channel" });
  const windows = readActiveSessionWindows({ databasePath, agentId: "main", from: NOW - 60 * MINUTE, to: NOW, cursor: { seen: 5 } }, [],
    rows => rows.map(({ sessionId, latestSeq, earliestAt }) => ({ sessionId, latestSeq, earliestAt })));
  assert.deepEqual(windows, [{ sessionId: "owed", latestSeq: 5, earliestAt: NOW - 60 * MINUTE }],
    "only the archive with unseen sequences that may overlap the window is owed, from the window start");
  // Both passes hold capture time on it instead of certifying the window as read.
  assert.equal(readCaptainsLogExcerpts(input(databasePath, { cursor: { seen: 5 } })).resumeAtMs, NOW - 60 * MINUTE);
  const expectations = readExpectationExcerpts(input(databasePath, { cursor: { seen: 5 } }));
  assert.equal(expectations.resumeAtMs, NOW - 60 * MINUTE);
});

/** The host's `session_windows` activity columns, plus its batch archiver's marker table. */
function coldArchiveDatabase(t: TestContext) {
  const { databasePath, db } = agentDatabase(t);
  db.exec(`ALTER TABLE session_windows ADD COLUMN updated_at INTEGER;
    ALTER TABLE session_windows ADD COLUMN transcript_updated_at INTEGER;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY, generation TEXT, last_seq INTEGER, archived_at INTEGER)`);
  type Activity = { transcriptUpdatedAt?: number; updatedAt?: number; endedAt?: number; createdAt?: number };
  const window = (sessionId: string, activity: Activity = {}) => {
    db.prepare("INSERT INTO conversations VALUES (?, 'slack', 'workspace', 'channel', ?, NULL, ?, NULL, ?)")
      .run(`conversation-${sessionId}`, `peer-${sessionId}`, `native-${sessionId}`, `label-${sessionId}`);
    db.prepare(`INSERT INTO session_windows (session_id, session_key, chat_type, channel, account_id, primary_conversation_id,
        created_at, ended_at, updated_at, transcript_updated_at) VALUES (?, ?, 'channel', 'slack', 'workspace', ?, ?, ?, ?, ?)`)
      .run(sessionId, `agent:main:${sessionId}`, `conversation-${sessionId}`, activity.createdAt ?? null, activity.endedAt ?? null,
        activity.updatedAt ?? null, activity.transcriptUpdatedAt ?? null);
  };
  const archive = (sessionId: string, activity: Activity, archivedAt = NOW - 10 * MINUTE) => {
    window(sessionId, activity);
    // Hot rows deleted: only the archive marker remains.
    db.prepare("INSERT INTO session_transcript_cold_archives VALUES (?, 'g1', 5, ?)").run(sessionId, archivedAt);
  };
  return { databasePath, db, window, archive };
}

test("a months-old session batch-archived today owes nothing: it never holds resumeAtMs or blocks terminal verdicts", async t => {
  const { databasePath, db, window, archive } = coldArchiveDatabase(t);
  const august = Date.parse("2026-08-14T12:00:00Z");
  archive("august", { transcriptUpdatedAt: august, updatedAt: august + MINUTE, endedAt: august, createdAt: august - 60 * MINUTE });
  // Every timestamp null but `created_at`: that is its activity, not today's archive time.
  archive("created-only", { createdAt: august });
  window("live", { createdAt: NOW - 30 * MINUTE });
  addEvent(db, "live", 1, NOW - 5 * MINUTE, "Approved the Friday release.");
  const from = NOW - 60 * MINUTE;
  const owed = readActiveSessionWindows({ databasePath, agentId: "main", from, to: NOW }, [], rows => rows.map(row => row.sessionId));
  assert.deepEqual(owed, ["live"], "archived_at (today) alone never puts an August session inside the window");
  const captains = readCaptainsLogExcerpts(input(databasePath));
  assert.equal(captains.resumeAtMs, undefined, "Captain's Log capture time advances past the archived sessions");
  assert.deepEqual(captains.excerpts.map(excerpt => excerpt.messages.map(m => m.text)), [["Approved the Friday release."]]);
  const expectations = readExpectationExcerpts(input(databasePath));
  assert.equal(expectations.resumeAtMs, undefined, "Expectations capture time advances past the archived sessions");
  // The publication-boundary verifier agrees: no archived session blocks a terminal verdict.
  const changed = await verifySweepSnapshotUnchanged({ databasePath, from, to: NOW, generations: new Map(), consumed: { live: 1 },
    automation: /^$/u });
  try { assert.deepEqual([...changed?.changed ?? []], []); }
  finally { changed?.close(); }
});

test("a genuinely recent session archived today still holds resumeAtMs and blocks terminal verdicts", async t => {
  const { databasePath, archive } = coldArchiveDatabase(t);
  const from = NOW - 60 * MINUTE;
  archive("recent", { transcriptUpdatedAt: NOW - 20 * MINUTE, updatedAt: Date.parse("2026-08-14T12:00:00Z") });
  // No window activity timestamp at all: the archive time decides, and it is inside the window.
  archive("unknown", {});
  // Recent, but its archive ends at a sequence already consumed.
  archive("consumed", { transcriptUpdatedAt: NOW - 20 * MINUTE });
  const cursor = { consumed: 5 };
  const owed = readActiveSessionWindows({ databasePath, agentId: "main", from, to: NOW, cursor }, [],
    rows => rows.map(({ sessionId, earliestAt }) => ({ sessionId, earliestAt })).sort((a, b) => a.sessionId.localeCompare(b.sessionId)));
  assert.deepEqual(owed, [{ sessionId: "recent", earliestAt: from }, { sessionId: "unknown", earliestAt: from }]);
  assert.equal(readCaptainsLogExcerpts(input(databasePath, { cursor })).resumeAtMs, from);
  const expectations = readExpectationExcerpts(input(databasePath, { cursor }));
  assert.equal(expectations.resumeAtMs, from);
  const changed = await verifySweepSnapshotUnchanged({ databasePath, from, to: NOW, generations: new Map(), consumed: cursor,
    automation: /^$/u });
  try { assert.deepEqual([...changed?.changed ?? []].sort(), ["recent", "unknown"]); }
  finally { changed?.close(); }
});

test("a configured transcript DB that does not exist is reported as source-unavailable, not as an empty read", t => {
  const missing = join(mkdtempSync(join(tmpdir(), "steward-transcript-missing-")), "absent.sqlite");
  t.after(() => rmSync(join(missing, ".."), { recursive: true, force: true }));
  assert.deepEqual(readCaptainsLogExcerpts(input(missing)), { excerpts: [], sourceUnavailable: true });
  assert.deepEqual(readExpectationExcerpts(input(missing)), { excerpts: [], sourceUnavailable: true });
});
