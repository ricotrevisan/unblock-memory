import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { openInsideOutStore, purgeInsideOutPerson } from "../src/inside-out-store.js";
import {
  getSubjectOutcomeStats, OUTCOME_LEDGER_KIND, OutcomeLedgerStore, runOutcomeLedgerPass,
  summarizeOutcomeMetrics, type OutcomeLedgerPassOptions,
} from "../src/outcome-ledger.js";
import { PeopleStore } from "../src/people-store.js";
import { purgeRecallPerson, writeRecallBatch, type RecallHitRecord, type RecallLedgerEvent } from "../src/recall-ledger.js";
import { ResponseAuditStore } from "../src/response-store.js";
import { WorkStore } from "../src/work-store.js";
import { compiledModule, runPlainNode } from "./helpers/plain-node.js";

const day = 86_400_000;
const base = Date.UTC(2026, 10, 20);
const agentId = "main";
const job = { kind: OUTCOME_LEDGER_KIND, scope: agentId, mode: "run" } as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "outcome-ledger-"));
  const dbPath = join(root, "unblock-memory.sqlite");
  const store = new OutcomeLedgerStore(dbPath);
  const workStore = new WorkStore(store.db);
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  const run = (at: number, extra?: Partial<OutcomeLedgerPassOptions>) => runOutcomeLedgerPass({
    agentId, owner: "worker", workStore, intervalMinutes: 1, lookbackMs: 5 * day, matchWindowMs: 100,
    leaseMs: 500, heartbeatMs: 100, now: () => at, ...extra,
  });
  return { dbPath, db: store.db, store, workStore, run };
}

function hit(path: string, disposition: RecallHitRecord["disposition"] = "emitted", rank = 1, line = 5): RecallHitRecord {
  return { sourcePath: path, corpus: "memory", rawLeafId: `${path}:${line}`, passageId: `${path}:${line}`,
    startLine: line, endLine: line + 2, observedAtBasis: "unknown", retrievalRank: rank, disposition };
}

function query(runId: string, at: number, hits: RecallHitRecord[], sessionId = "session", recipeHash?: string): RecallLedgerEvent {
  return { kind: "query", record: { agentId, eventKey: runId, sessionId, runId, createdAtMs: at, source: "whisperer",
    provider: "slack", accountId: "workspace", senderId: "sender", queryFallback: false, corpora: ["memory"],
    rankingMode: "decision", outcome: "emitted", recipeHash, hits } };
}

function route(runId: string, at: number, emitted: string[], hasRunId = true): RecallLedgerEvent {
  return { kind: "skill_routing", record: { agentId, eventKey: runId, sessionId: "session",
    runId: hasRunId ? runId : undefined, createdAtMs: at,
    mode: "direct", candidateCount: emitted.length, emitted, scores: [], outcome: "emitted" } };
}

function open(runId: string, at: number, skillPath: string): RecallLedgerEvent {
  return { kind: "skill_open", record: { agentId, sessionId: "session", runId, createdAtMs: at, skillPath,
    wasWhispered: true, wasPinned: true, toolName: "skills_read" } };
}

function read(runId: string, at: number, sourcePath: string, sessionId = "session", startLine = 5): RecallLedgerEvent {
  return { kind: "read", record: { agentId, eventKey: `${runId}/${startLine}/${at}`, sessionId, runId, readAtMs: at,
    sourcePath, startLine, lineCount: 2, status: "ok" } };
}

function auditPayload(outcome: "success" | "correction") {
  const noul = (value: number) => ({ noul: value });
  return JSON.stringify({
    quality: { underdelivery: noul(0) },
    retrospective: { judgment: {
      correction: noul(outcome === "correction" ? 0.99 : 0), deliveryAdmission: noul(0), regression: noul(0),
      outcome: { choice: outcome === "success" ? "acknowledged_success" : "unknown", confidence: 0.95 },
      scopeClarification: noul(0), reason: { choice: "none_or_unclear", confidence: 0.95 },
    } },
  });
}

for (const [offset, runId] of [[30, "b"], [0, "b"], [0, undefined], [30, undefined], [0, "a"]] as const)
test(`observed turns bound outcome attribution (offset=${offset}, run=${runId ?? "unknown"})`, async t => {
  const { dbPath, db, run } = fixture(t);
  writeRecallBatch(dbPath, [
    query("a", base, [hit("qmd://memory/guide.md")]),
    { kind: "turn", record: { agentId, eventKey: "observed-turn", sessionId: "session", runId, createdAtMs: base + offset,
      turnSource: "interactive", whispererState: "skipped" } },
  ]);
  new ResponseAuditStore(dbPath).close();
  db.prepare(`INSERT INTO response_results (cohort,id,session_id,input_hash,episode_at,active,status,assessed_at,result)
    VALUES ('current','b-answer','session','hash',?,1,'ok',?,?)`).run(base + 40, base + 50, auditPayload("correction"));
  assert.equal((await run(base + 200, { responseCohort: "current" })).status, "ok");
  assert.equal(db.prepare("SELECT verdict FROM memory_outcomes WHERE evidence_turn_id='query:a'").get()?.verdict, runId === "a" ? "hurt" : "ignored");
});

test("plain Node loads the ledger without OpenClaw, registers v1 and supports borrowed connections", () => {
  // Compiled dist/ under plain Node (no tsx), with the OpenClaw SDK unresolvable, on a fresh in-memory database.
  runPlainNode(`
    const { DatabaseSync } = await import("node:sqlite");
    const { OutcomeLedgerStore } = await import(${JSON.stringify(compiledModule(new URL("../src/outcome-ledger.ts", import.meta.url)))});
    const db = new DatabaseSync(":memory:");
    new OutcomeLedgerStore(db).close();
    db.close();
  `);
  const db = new DatabaseSync(":memory:");
  try {
    new OutcomeLedgerStore(db).close();
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component=?").get(OUTCOME_LEDGER_KIND)?.version, 1);
    assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name='memory_outcomes'").get()?.strict, 1);
    assert.throws(() => db.exec(`INSERT INTO memory_outcomes VALUES
      ('invalid','main','memory_hit','doc','default','helped',1.01,'turn',NULL,'{}',0)`), /CHECK constraint/);
    db.exec("UPDATE memory_schema SET version=2");
    assert.throws(() => new OutcomeLedgerStore(db), /Unsupported outcome ledger schema version/);
  } finally { db.close(); }
});

test("People receipts are index-seeked by window yet keep first-injection (min) semantics", async t => {
  const { dbPath, db, run } = fixture(t);
  const people = new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1000 });
  const personId = people.upsertIdentity({ provider: "slack", accountScope: "workspace", externalId: "sender" }).person.id;
  const receipts: [string, string, number][] = [
    // `straddle` was first injected before the sweep window: its exposure belongs to that earlier time, not this sweep.
    ["straddle", "t1", base - 10 * day], ["straddle", "t2", base + 10],
    ["inside", "t3", base + 20], ["inside", "t4", base + 30],
  ];
  for (const [runId, thread] of receipts) people.recordWhisperReceipt({ runId, personId, threadKey: thread, contribution: "c",
    dossierRevision: "revision", validUntil: null });
  people.close();
  const setTime = db.prepare("UPDATE person_whisper_receipts SET injected_at=? WHERE thread_key=?");
  for (const [, thread, at] of receipts) setTime.run(new Date(at).toISOString(), thread);

  assert.equal((await run(base + 1_000)).status, "ok");
  assert.deepEqual(db.prepare("SELECT evidence_turn_id e, measured_at FROM memory_outcomes WHERE subject_kind='person_whisper'")
    .all().map(row => row.e), ["receipt:inside"]);
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='person_whisper_receipts' AND name LIKE 'person_whisper_receipts_%'")
    .all().map(row => row.name).sort();
  assert.deepEqual(indexes, ["person_whisper_receipts_injected", "person_whisper_receipts_run"]);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT min(p.injected_at) FROM person_whisper_receipts p
    WHERE p.run_id IN (SELECT w.run_id FROM person_whisper_receipts w WHERE w.injected_at BETWEEN ? AND ?)
    GROUP BY p.person_id,p.run_id`).all("2026-01-01", "2026-12-31").map(row => String(row.detail));
  assert.ok(plan.every(detail => !/^SCAN [pw]\b/u.test(detail)), plan.join("; "));
});

test("joins delivered memory, opened skills and People receipts; deduplicates turns and rolls up recipes", async t => {
  const { dbPath, db, store, run } = fixture(t);
  const memory = "qmd://memory/guide.md", hidden = "qmd://memory/not-delivered.md", unopened = "/skills/unopened/SKILL.md";
  const skill = "/skills/guide/SKILL.md";
  writeRecallBatch(dbPath, [
    query("good", base, [hit(memory), hit(memory, "emitted", 2, 20), hit(hidden, "below_threshold", 3)]),
    route("good", base, [skill, skill, unopened], false),
    read("good", base + 10, memory), open("good", base + 12, skill),
    query("bad", base + 200, [hit(memory), hit(hidden, "below_threshold", 2)], "session", "trial-b"),
    route("bad", base + 200, [skill, unopened]),
    open("bad", base + 210, skill), open("another-run", base + 210, unopened),
    query("unknown", base + 400, [hit(memory, "returned")]),
    read("another-run", base + 405, memory), read("unknown", base + 410, memory, "session", 20),
    // A later run's shortfall must not get pulled backward to the unevaluated run.
    route("later", base + 470, []),
  ]);
  new ResponseAuditStore(dbPath).close();
  const insertAudit = db.prepare(`INSERT INTO response_results
    (cohort,id,session_id,input_hash,episode_at,active,status,assessed_at,result) VALUES
    ('current',?,'session','hash',?,1,?,?,?)`);
  insertAudit.run("good-answer", base + 50, "ok", base + 100, auditPayload("success"));
  insertAudit.run("bad-answer", base + 250, "ok", base + 300, auditPayload("correction"));
  insertAudit.run("later-answer", base + 495, "ok", base + 500, auditPayload("correction"));
  const people = new PeopleStore(dbPath, { maxOpenTodos: 10, maxBlurbChars: 1000 });
  const personId = people.upsertIdentity({ provider: "slack", accountScope: "workspace", externalId: "sender" }).person.id;
  for (const runId of ["good", "bad", "unlinked"]) {
    people.recordWhisperReceipt({ runId, personId, threadKey: JSON.stringify(["slack:workspace:C1:thread", runId]),
      contribution: "private contribution must not be copied", dossierRevision: "revision", validUntil: null });
  }
  people.close();
  const setReceiptTime = db.prepare("UPDATE person_whisper_receipts SET injected_at=? WHERE run_id=?");
  for (const [runId, offset] of [["good", 2], ["bad", 202], ["unlinked", 260]] as const) {
    setReceiptTime.run(new Date(base + offset).toISOString(), runId);
  }

  assert.equal((await run(base + 1_000, { responseCohort: "current" })).status, "ok");
  const summary = summarizeOutcomeMetrics(store, { agentId });
  // Below-threshold candidates were never shown to the model, so they are not scored at all.
  assert.equal(summary.totalOutcomes, 10);
  assert.deepEqual(summary.byVerdict, { helped: 3, ignored: 4, hurt: 3 });
  assert.deepEqual(summary.bySubjectKind, { memory_hit: 3, skill: 4, person_whisper: 3 });
  assert.equal(db.prepare("SELECT count(*) n FROM memory_outcomes WHERE subject_id=?").get(hidden)?.n, 0);
  assert.equal(summary.whisperUsedRate, 1 / 3);
  assert.equal(summary.skillOpenRate, 0.5);
  assert.equal(summary.shortfallsPer100Turns, 25);
  assert.deepEqual(summary.byRecipe["trial-b"]?.byVerdict, { helped: 0, ignored: 0, hurt: 1 });
  assert.equal(summary.byRecipe.default?.totalOutcomes, 9);
  assert.equal(summary.byRecipe["trial-b"]?.shortfallsPer100Turns, 100);
  assert.equal(summarizeOutcomeMetrics(db, { agentId, recipeHash: "trial-b", sinceMs: base + 200, untilMs: base + 201 }).totalOutcomes, 1);
  assert.equal(summarizeOutcomeMetrics(db, { agentId, untilMs: base }).shortfallsPer100Turns, null);
  assert.equal(summarizeOutcomeMetrics(db, { agentId: "other" }).totalOutcomes, 0);
  assert.deepEqual(getSubjectOutcomeStats(db, { agentId, subjectKind: "memory_hit", subjectId: memory }),
    { helped: 1, ignored: 1, hurt: 1, netScore: 0 });
  assert.deepEqual(getSubjectOutcomeStats(db, { agentId, subjectKind: "person_whisper", subjectId: personId, sinceMs: base + 200 }),
    { helped: 0, ignored: 1, hurt: 1, netScore: -1 });
  const unknown = db.prepare("SELECT id,verdict,signals_json FROM memory_outcomes WHERE evidence_turn_id='query:unknown'");
  const before = unknown.get();
  assert.equal(before?.verdict, "ignored");
  assert.equal(JSON.parse(String(before?.signals_json)).read, false);
  assert.equal(db.prepare("SELECT count(*) n FROM memory_outcomes WHERE signals_json LIKE '%private contribution%'").get()?.n, 0);

  // Audit is asynchronous. A subsequent sweep updates the existing outcome in place.
  insertAudit.run("late-answer", base + 450, "ok", base + 2_000, auditPayload("success"));
  assert.equal((await run(base + 61_000, { responseCohort: "current" })).status, "ok");
  assert.equal(unknown.get()?.id, before?.id);
  assert.equal(unknown.get()?.verdict, "helped");
  assert.equal(summarizeOutcomeMetrics(db, { agentId }).totalOutcomes, 10);
});

test("unstamped historical exposure tables stay in the default cohort without a schema upgrade", async t => {
  const { dbPath, db, run } = fixture(t);
  writeRecallBatch(dbPath, [
    query("legacy", base, [hit("qmd://memory/guide.md")]),
    route("legacy", base, ["/skills/guide/SKILL.md"]),
  ]);
  const hasRecipe = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='recipe_hash'");
  const tables = ["recall_queries", "skill_routing_events"];
  for (const table of tables) {
    if (hasRecipe.get(table)) db.exec(`ALTER TABLE ${table} DROP COLUMN recipe_hash`);
  }
  assert.equal((await run(base + 1_000, { recipeHash: "current" })).status, "ok");
  const { byRecipe } = summarizeOutcomeMetrics(db, { agentId });
  assert.deepEqual(Object.keys(byRecipe), ["default"]);
  assert.deepEqual(byRecipe.default?.bySubjectKind, { memory_hit: 1, skill: 1, person_whisper: 0 });
  for (const table of tables) assert.equal(hasRecipe.get(table), undefined);
});

test("a zero late-evidence rescan re-scores the full lookback", async t => {
  const { dbPath, db, run } = fixture(t);
  const old = base - 3 * day;
  writeRecallBatch(dbPath, [query("old", old, [hit("qmd://memory/older.md")])]);
  new ResponseAuditStore(dbPath).close();
  const options = { responseCohort: "current" };
  const verdict = () => db.prepare("SELECT verdict FROM memory_outcomes").get()?.verdict;
  assert.equal((await run(base, options)).status, "ok");
  assert.equal(verdict(), "ignored");
  db.prepare(`INSERT INTO response_results (cohort,id,session_id,input_hash,episode_at,active,status,assessed_at,result)
    VALUES ('current','late','session','hash',?,1,'ok',?,?)`).run(old + 20, base + 1, auditPayload("success"));
  assert.equal((await run(base + 60_000, options)).status, "ok");
  assert.equal(verdict(), "ignored");
  assert.equal((await run(base + 120_000, { ...options, lateEvidenceRescanMs: 0 })).status, "ok");
  assert.equal(verdict(), "helped");
});

test("undelivered candidates are not scored, purge legacy rows and do not dilute whisperUsedRate", async t => {
  const { dbPath, db, run } = fixture(t);
  const shown = "qmd://memory/shown.md";
  const rejected = ["below_threshold", "rank_limit", "cooldown", "judge_failed", "unjudged_cap",
    "redundant", "payload_limit", "below_threshold", "rank_limit"] as const;
  writeRecallBatch(dbPath, [query("turn", base, [hit(shown),
    ...rejected.map((disposition, index) => hit(`qmd://memory/candidate-${index}.md`, disposition, index + 2))]),
    read("turn", base + 10, shown)]);
  // A row an earlier version scored for an unshown candidate is removed when its window is re-swept.
  new OutcomeLedgerStore(db).close();
  const legacyId = createHash("sha256")
    .update(JSON.stringify([agentId, "memory_hit", "qmd://memory/candidate-0.md", "query:turn", "default"])).digest("hex");
  db.prepare(`INSERT INTO memory_outcomes VALUES (?,?,'memory_hit','qmd://memory/candidate-0.md','default','ignored',0.8,
    'query:turn','session',?,?)`).run(legacyId, agentId, JSON.stringify({ delivered: false, read: false }), base);

  assert.equal((await run(base + 1_000)).status, "ok");
  const rows = db.prepare("SELECT subject_id,verdict FROM memory_outcomes").all();
  assert.deepEqual(rows.map(row => [row.subject_id, row.verdict]), [[shown, "helped"]]);
  const summary = summarizeOutcomeMetrics(db, { agentId });
  assert.equal(summary.whisperUsedRate, 1);
  assert.deepEqual(summary.byVerdict, { helped: 1, ignored: 0, hurt: 0 });
});

test("disabled Response Audit (no cohort) never attaches historical audit rows", async t => {
  const { dbPath, db, run } = fixture(t);
  const memory = "qmd://memory/guide.md";
  writeRecallBatch(dbPath, [query("turn", base, [hit(memory)])]);
  new ResponseAuditStore(dbPath).close();
  db.prepare(`INSERT INTO response_results (cohort,id,session_id,input_hash,episode_at,active,status,assessed_at,result)
    VALUES ('old-cohort','stale','session','hash',?,1,'ok',?,?)`).run(base + 20, base + 30, auditPayload("correction"));

  assert.equal((await run(base + 1_000)).status, "ok");
  const row = db.prepare("SELECT verdict,evidence_turn_id,signals_json FROM memory_outcomes").get();
  assert.equal(row?.verdict, "ignored");
  const signals = JSON.parse(String(row?.signals_json));
  assert.equal(signals.responseOutcome, null);
  assert.equal(signals.responseEpisodeId, null);
  assert.equal(signals.turnId, "run:turn");

  // The same row is attached once its cohort is the configured one.
  assert.equal((await run(base + 61_000, { responseCohort: "old-cohort" })).status, "ok");
  assert.equal(db.prepare("SELECT verdict FROM memory_outcomes").get()?.verdict, "hurt");
});

test("records a personal valence drop as telemetry without blaming the exposure for it", async t => {
  const { dbPath, db, run } = fixture(t);
  const memory = "qmd://memory/guide.md";
  writeRecallBatch(dbPath, [
    query("blunt", base, [hit(memory)], "blunt"), read("blunt", base + 5, memory, "blunt"),
    query("drop", base, [hit(memory)], "drop"), read("drop", base + 5, memory, "drop"),
  ]);
  openInsideOutStore(dbPath).close();
  const grade = db.prepare(`INSERT INTO inside_out (interaction_id,rubric,session_id,message_id,assistant_id,human_key,
    sender_id,channel,source,target_at,reviewed_at,model,context_trimmed,joy,sadness,fear,anger,disgust,surprise,person_id)
    VALUES (?,'v1',?,'message','assistant',?,'sender','slack','transcript',?,?,'model',0,?,0,0,?,0,0,?)`);
  const add = (person: string, session: string, at: number, joy: number, anger: number) =>
    grade.run(`${person}/${at}`, session, JSON.stringify(["slack", "workspace", "sender"]), at, at + 200, joy, anger, person);
  for (const offset of [200, 300, 400]) {
    add("blunt", "history", base - offset, 0.1, 0.65);
    add("drop", "history", base - offset, 0.7, 0.2);
  }
  add("blunt", "blunt", base + 40, 0.1, 0.67);
  add("drop", "drop", base + 40, 0.1, 0.6);
  add("drop", "drop", base + 500, 0, 1); // Future grade is not part of the prior baseline.

  assert.equal((await run(base + 1_000, { baselineMinInteractions: 3 })).status, "ok");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_inside_out_session_target'").get()?.["1"], 1);
  const rows = db.prepare("SELECT session_id,verdict,signals_json FROM memory_outcomes ORDER BY session_id").all();
  // The drop is the human's own emotion (grief, bad news): the read memory still counts as used, never as hurt.
  assert.deepEqual(rows.map(row => [row.session_id, row.verdict]), [["blunt", "helped"], ["drop", "helped"]]);
  const [blunt, drop] = rows.map(row => JSON.parse(String(row.signals_json)));
  assert.deepEqual([blunt.baselineCount, drop.baselineCount], [3, 3]);
  assert.equal(blunt.sharpDrop, false, "blunt feedback near this person's usual tone is not a drop");
  assert.equal(drop.sharpDrop, true);
  assert.equal(drop.insideOutDelta, -1);
  assert.ok(drop.insideOutDelta < 0);
  assert.equal(drop.insideOutValence, -0.5);
  assert.equal(drop.insideOutIntensity, null, "grades without an intensity answer stay unknown, not 0");
  assert.equal(drop.negative, false);
  assert.equal(drop.reason, "read");
  assert.equal(summarizeOutcomeMetrics(db, { agentId }).shortfallsPer100Turns, 0);
  assert.deepEqual(summarizeOutcomeMetrics(db, { agentId }).byVerdict, { helped: 2, ignored: 0, hurt: 0 });
});

test("an earlier grade for a different account cannot hide the matching grade", async t => {
  const { dbPath, db, run } = fixture(t);
  writeRecallBatch(dbPath, [query("run", base, [hit("qmd://memory/guide.md")])]);
  openInsideOutStore(dbPath).close();
  const grade = db.prepare(`INSERT INTO inside_out (interaction_id,rubric,session_id,message_id,assistant_id,human_key,
    sender_id,channel,source,target_at,reviewed_at,model,context_trimmed,joy,sadness,fear,anger,disgust,surprise)
    VALUES (?,'v1','session','message','assistant',?,'sender','slack','transcript',?,?,'model',0,?,0,0,0,0,0)`);
  grade.run("wrong", JSON.stringify(["slack", "other-workspace", "sender"]), base + 10, base + 30, 0.2);
  grade.run("right", JSON.stringify(["slack", "workspace", "sender"]), base + 20, base + 30, 0.8);
  assert.equal((await run(base + 1_000)).status, "ok");
  assert.equal(JSON.parse(String(db.prepare("SELECT signals_json FROM memory_outcomes").get()?.signals_json)).insideOutValence, 0.8);
});

test("a person purge between outcome evaluation and chunk publication cannot resurrect emotion", async t => {
  const { dbPath, db, workStore, run } = fixture(t);
  const memory = "qmd://memory/guide.md";
  writeRecallBatch(dbPath, [query("run", base, [hit(memory)]), query("unlinked-run", base, [hit(memory)], "unlinked")]);
  openInsideOutStore(dbPath).close();
  const grade = db.prepare(`INSERT INTO inside_out (interaction_id,rubric,session_id,message_id,assistant_id,human_key,
    sender_id,channel,source,target_at,reviewed_at,model,context_trimmed,joy,sadness,fear,anger,disgust,surprise,intensity,person_id)
    VALUES (?,'v1',?,'message','assistant',?,'sender','slack','transcript',?,?,'model',0,0.8,0,0,0,0,0,2.5,?)`);
  const human = JSON.stringify(["slack", "workspace", "sender"]);
  grade.run("reply", "session", human, base + 20, base + 30, "person");
  grade.run("history", "past", human, base - 60, base - 50, "person");
  grade.run("unlinked", "unlinked", human, base + 20, base + 30, null);
  const withFence = workStore.withFence.bind(workStore);
  let purged = false;
  t.mock.method(workStore, "withFence", (claim: Parameters<WorkStore["withFence"]>[0], write: (db: DatabaseSync) => unknown) => {
    if (!purged) {
      assert.deepEqual(db.prepare("SELECT id FROM memory_outcomes").all(), []);
      assert.equal(purgeInsideOutPerson(dbPath, "person", { grades: true }).grades, 2);
      purged = true;
    }
    return withFence(claim, write);
  });
  assert.equal((await run(base + 1_000, { publicationChunkSize: 2, baselineMinInteractions: 1 })).status, "ok");
  assert.ok(purged);
  const outcomes = db.prepare("SELECT session_id,signals_json FROM memory_outcomes ORDER BY session_id").all();
  assert.deepEqual(outcomes.map(row => row.session_id), ["session", "unlinked"]);
  for (const row of outcomes) {
    const signals = JSON.parse(String(row.signals_json));
    assert.equal(signals.delivered, true, "the non-emotion outcome still publishes");
    for (const key of ["insideOutValence", "insideOutIntensity", "insideOutDelta", "baselineCount", "sharpDrop"]) {
      assert.equal(Object.hasOwn(signals, key), false, `${row.session_id}: ${key}`);
    }
  }
});

test("zero lookback includes older exposures even after a bounded pass advanced the watermark", async t => {
  const { dbPath, db, run } = fixture(t);
  writeRecallBatch(dbPath, [query("old", base - 20 * day, [hit("qmd://memory/old.md")])]);
  assert.equal((await run(base + 1_000)).status, "ok");
  assert.equal(db.prepare("SELECT subject_id FROM memory_outcomes").get(), undefined);
  assert.equal((await run(base + 61_000, { lookbackMs: 0 })).status, "ok");
  assert.equal(db.prepare("SELECT subject_id FROM memory_outcomes").get()?.subject_id, "qmd://memory/old.md");
});

test("publication chunk two cannot restore recall evidence erased after chunk one", async t => {
  const { dbPath, db, workStore, run } = fixture(t);
  const retained = "qmd://memory/keep.md", removed = "qmd://memory/erase.md";
  writeRecallBatch(dbPath, [query("keep", base, [hit(retained)]), query("erase", base + 1, [hit(removed)])]);
  using eraser = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  const withFence = workStore.withFence.bind(workStore);
  let published = 0;
  t.mock.method(workStore, "withFence", (claim: Parameters<WorkStore["withFence"]>[0], write: (db: DatabaseSync) => unknown) => {
    const result = withFence(claim, write);
    if (++published === 1) {
      assert.equal(db.prepare("SELECT subject_id FROM memory_outcomes").get()?.subject_id, retained);
      assert.equal(eraser.prepare("DELETE FROM recall_queries WHERE event_key='erase'").run().changes, 1);
      assert.equal(eraser.prepare("SELECT 1 FROM recall_hits WHERE source_path=?").get(removed), undefined);
    }
    return result;
  });
  assert.partialDeepStrictEqual(await run(base + 1_000, { publicationChunkSize: 1 }), { status: "ok", measured: 1 });
  assert.deepEqual(db.prepare("SELECT subject_id, evidence_turn_id FROM memory_outcomes").all().map(row =>
    [row.subject_id, row.evidence_turn_id]), [[retained, "query:keep"]]);
});

test("a sharp valence drop without a Response Audit shortfall is not hurt; a reported shortfall still is", async t => {
  const { dbPath, db, run } = fixture(t);
  const memory = "qmd://memory/guide.md";
  writeRecallBatch(dbPath, [
    query("grief", base, [hit(memory)], "grief"),
    query("shortfall", base, [hit(memory)], "shortfall"),
  ]);
  openInsideOutStore(dbPath).close();
  new ResponseAuditStore(dbPath).close();
  const grade = db.prepare(`INSERT INTO inside_out (interaction_id,rubric,session_id,message_id,assistant_id,human_key,
    sender_id,channel,source,target_at,reviewed_at,model,context_trimmed,joy,sadness,fear,anger,disgust,surprise,person_id,intensity)
    VALUES (?,'v1',?,'message','assistant',?,'sender','slack','transcript',?,?,'model',0,?,?,0,0,0,0,'person',?)`);
  const human = JSON.stringify(["slack", "workspace", "sender"]);
  for (const offset of [200, 300, 400]) grade.run(`history/${offset}`, "history", human, base - offset, base, 0.8, 0.05, 0.5);
  // Quiet, devastating news after a delivered memory: valence collapses and intensity is 3.
  grade.run("grief/reply", "grief", human, base + 40, base + 60, 0.05, 0.95, 3);
  grade.run("shortfall/reply", "shortfall", human, base + 40, base + 60, 0.8, 0.05, 0.5);
  const shortfall = auditPayload("correction");
  db.prepare(`INSERT INTO response_results (cohort,id,session_id,input_hash,episode_at,active,status,assessed_at,result)
    VALUES ('current','answer','shortfall','hash',?,1,'ok',?,?)`).run(base + 20, base + 30, shortfall);

  assert.equal((await run(base + 1_000, { baselineMinInteractions: 3, responseCohort: "current" })).status, "ok");
  const rows = new Map(db.prepare("SELECT session_id,verdict,confidence,signals_json FROM memory_outcomes").all()
    .map(row => [String(row.session_id), { verdict: row.verdict, confidence: row.confidence, signals: JSON.parse(String(row.signals_json)) }]));
  const grief = rows.get("grief")!;
  assert.equal(grief.signals.sharpDrop, true);
  assert.ok(grief.signals.insideOutDelta < 0);
  assert.equal(grief.signals.insideOutValence, 0.05 - 0.95);
  assert.equal(grief.signals.insideOutIntensity, 3);
  assert.equal(grief.signals.negative, false);
  assert.notEqual(grief.verdict, "hurt");
  assert.equal(grief.verdict, "ignored", "delivered but unread, no audit outcome");
  const reported = rows.get("shortfall")!;
  assert.equal(reported.verdict, "hurt");
  assert.equal(reported.confidence, 0.9);
  assert.equal(reported.signals.reason, "reported_shortfall");
  assert.equal(reported.signals.sharpDrop, false);
  const summary = summarizeOutcomeMetrics(db, { agentId });
  assert.equal(summary.shortfallsPer100Turns, 50, "only the audited shortfall turn counts; the grief turn does not");
  assert.deepEqual(getSubjectOutcomeStats(db, { agentId, subjectKind: "memory_hit", subjectId: memory }),
    { helped: 0, ignored: 1, hurt: 1, netScore: -1 });
});

test("legacy valence-drop hurt rows outside the rescan window are restated and stop counting as shortfalls", async t => {
  const { db, store, run } = fixture(t);
  const legacy = (id: string, subject: string, signals: Record<string, unknown>) => db.prepare(`INSERT INTO memory_outcomes VALUES
    (?,?,'memory_hit',?,'default','hurt',0.7,?,'session',?,?)`).run(id, agentId, subject, `query:${id}`,
    JSON.stringify({ delivered: true, opened: false, read: false, responseOutcome: null, insideOutDelta: -0.9, negative: true,
      turnId: `run:${id}`, reason: "personal_valence_drop", ...signals }), base - 30 * day);
  legacy("old-read", "qmd://memory/read.md", { read: true });
  legacy("old-unread", "qmd://memory/unread.md", {});
  db.prepare(`INSERT INTO memory_outcomes VALUES ('real','main','memory_hit','qmd://memory/bad.md','default','hurt',0.9,
    'query:real','session',?,?)`).run(JSON.stringify({ delivered: true, read: true, responseOutcome: "reported_shortfall",
    negative: true, turnId: "run:real", reason: "reported_shortfall" }), base - 30 * day);
  assert.equal(summarizeOutcomeMetrics(store, { agentId }).shortfallsPer100Turns, 100 / 3,
    "metrics already ignore the legacy valence-drop negative flag before any repair");

  assert.equal((await run(base)).status, "ok");
  const rows = new Map(db.prepare("SELECT id,verdict,confidence,signals_json FROM memory_outcomes").all()
    .map(row => [String(row.id), { verdict: row.verdict, confidence: row.confidence, signals: JSON.parse(String(row.signals_json)) }]));
  assert.deepEqual([rows.get("old-read")?.verdict, rows.get("old-read")?.confidence, rows.get("old-read")?.signals.reason], ["helped", 0.8, "read"]);
  assert.deepEqual([rows.get("old-unread")?.verdict, rows.get("old-unread")?.confidence, rows.get("old-unread")?.signals.reason],
    ["ignored", 0.5, "no_use_or_outcome_signal"]);
  assert.equal(rows.get("old-read")?.signals.sharpDrop, true);
  assert.equal(rows.get("old-read")?.signals.negative, false);
  assert.equal(rows.get("old-read")?.signals.insideOutDelta, -0.9, "telemetry is kept");
  assert.equal(rows.get("real")?.verdict, "hurt", "agent-attributed shortfalls are untouched");
  assert.deepEqual(summarizeOutcomeMetrics(store, { agentId }).byVerdict, { helped: 1, ignored: 1, hurt: 1 });
  const before = db.prepare("SELECT signals_json FROM memory_outcomes ORDER BY id").all();
  assert.equal((await run(base + 61_000)).status, "ok");
  assert.deepEqual(db.prepare("SELECT signals_json FROM memory_outcomes ORDER BY id").all(), before, "the repair is idempotent");

  // The repair is stamped in the watermark and runs once per database: later passes never rescan for the legacy reason.
  const stamped = db.prepare("SELECT artifact_json j FROM work_items WHERE kind='outcome_ledger'").get();
  assert.equal(JSON.parse(String(stamped?.j)).valenceAttributionRepaired, true);
  legacy("late-legacy", "qmd://memory/late.md", { read: true });
  let scanned = false;
  const prepare = db.prepare;
  t.mock.method(db, "prepare", function(this: typeof db, sql: string) {
    if (sql.includes("personal_valence_drop")) scanned = true;
    return prepare.call(this, sql);
  });
  assert.equal((await run(base + 122_000)).status, "ok");
  assert.equal(scanned, false, "no json_extract repair scan after the stamp");
  assert.equal(db.prepare("SELECT verdict FROM memory_outcomes WHERE id='late-legacy'").get()?.verdict, "hurt");
});

test("leases gate periodic work, tied timestamps page without loss, and a failed commit rolls back rows and cursor", async t => {
  const { dbPath, db, workStore, run } = fixture(t);
  const one = "qmd://memory/one.md", two = "qmd://memory/two.md", three = "qmd://memory/three.md";
  writeRecallBatch(dbPath, [
    query("old", base - 2 * day, [hit("qmd://memory/old.md")]),
    query("tied", base, [hit(one), hit(two, "emitted", 2), hit(three, "emitted", 3)]),
  ], { prune: false });
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('inside_out','response_results','person_whisper_receipts')").all().length, 0);
  workStore.enqueue({ ...job, recipeHash: "default" });
  const expired = workStore.claim({ ...job, owner: "crashed", leaseMs: 500, now: base + 500 })!;
  assert.deepEqual(await run(base + 999), { status: "already_running" });
  const first = await run(base + 1_000, { maxRowsPerPass: 1, retentionDays: 0 });
  assert.deepEqual(first, { status: "ok", measured: 1, pruned: 0, lastMeasuredAtMs: base - 2 * day, nextDueAt: base + 61_000 });
  assert.throws(() => workStore.withFence(expired, () => assert.fail("expired owner must not publish")), /Work fence lost/);
  assert.deepEqual(await run(base + 60_999), { status: "not_due" });
  assert.equal((await run(base + 61_000, { maxRowsPerPass: 1 })).status, "ok");
  const cursor = workStore.get(job.kind, job.scope)?.artifactJson;
  assert.equal(JSON.parse(String(cursor)).lastMeasuredAtMs, base);
  assert.equal(summarizeOutcomeMetrics(db, { agentId }).totalOutcomes, 2);

  // The page writes "three" first and then "two"; the trigger fails the second insert.
  db.exec(`CREATE TRIGGER fail_outcome BEFORE INSERT ON memory_outcomes
    WHEN NEW.subject_id='qmd://memory/two.md' BEGIN SELECT RAISE(ABORT, 'injected commit failure'); END`);
  assert.deepEqual(await run(base + 121_000, { maxRowsPerPass: 0 }), { status: "failed", reason: "injected commit failure" });
  assert.equal(summarizeOutcomeMetrics(db, { agentId }).totalOutcomes, 2);
  assert.equal(workStore.get(job.kind, job.scope)?.artifactJson, cursor);
  db.exec("DROP TRIGGER fail_outcome");

  const replay = await run(base + 181_000, { maxRowsPerPass: 0, retentionDays: 0 });
  assert.deepEqual(replay, { status: "ok", measured: 2, pruned: 0, lastMeasuredAtMs: base + 900, nextDueAt: base + 241_000 });
  assert.deepEqual(JSON.parse(String(workStore.get(job.kind, job.scope)?.artifactJson)),
    { schemaVersion: 1, lastMeasuredAtMs: base + 900, valenceAttributionRepaired: true });
  const ids = () => db.prepare("SELECT id FROM memory_outcomes ORDER BY id").all().map(row => row.id);
  const recovered = ids();
  assert.equal(recovered.length, 4);
  // Steady-state sweeps re-score a bounded window behind the watermark, not the whole lookback.
  const resweep = await run(base + 241_000, { retentionDays: 0 });
  assert.equal(resweep.status === "ok" && resweep.measured, 3);
  assert.deepEqual(ids(), recovered);
  const pruned = await run(base + 301_000, { retentionDays: 1 });
  assert.equal(pruned.status === "ok" && pruned.pruned, 1);
  assert.equal(summarizeOutcomeMetrics(db, { agentId }).totalOutcomes, 3);
});

test("an unlimited sweep publishes bounded chunks and stops publishing on attempt takeover", async t => {
  const { dbPath, db, workStore, run } = fixture(t);
  writeRecallBatch(dbPath, Array.from({ length: 24 }, (_, i) =>
    query(`chunk:${i}`, base + i, [hit(`qmd://memory/chunk-${i}.md`)])));
  const external = new WorkStore(dbPath);
  t.after(() => external.close());
  const size = () => Number(db.prepare("SELECT count(*) n FROM memory_outcomes").get()?.n);
  const at = base + 1_000;
  let partial = 0;
  const takeover = (async () => {
    do {
      await setImmediate();
      partial = size();
    } while (!partial);
    assert.ok(partial < 24 && partial % 3 === 0, `only whole chunks are visible before takeover: ${partial}`);
    assert.equal(external.interruptOwner("worker", at), 1);
    assert.ok(external.claim({ ...job, owner: "successor", leaseMs: 500, now: at }));
  })();
  const result = await run(at, { publicationChunkSize: 3, maxRowsPerPass: 0 });
  await takeover;
  assert.deepEqual(result, { status: "failed", reason: "fence_lost" });
  assert.equal(size(), partial);
  assert.equal(workStore.get(job.kind, job.scope)?.artifactJson, null);
  assert.equal((await run(at + 1_000, { publicationChunkSize: 3, maxRowsPerPass: 0 })).status, "ok");
  assert.equal(size(), 24);
});

test("a rejected candidate becomes eligible after an overlapping read and is removed if the read disappears", async t => {
  const { db, dbPath, run } = fixture(t);
  const path = "qmd://memory/read.md";
  writeRecallBatch(dbPath, [query("turn", base, [hit(path, "rank_limit")]), read("turn", base + 1, path)]);
  assert.partialDeepStrictEqual(await run(base + 1000), { measured: 1 });
  assert.equal(db.prepare("SELECT verdict FROM memory_outcomes").get()?.verdict, "helped");
  db.exec("DELETE FROM recall_reads");
  assert.partialDeepStrictEqual(await run(base + 61000), { measured: 0 });
  assert.equal(db.prepare("SELECT count(*) n FROM memory_outcomes").get()?.n, 0);
});

test("person purge removes query, linked routing and turn outcomes without crossing agents", async t => {
  const { dbPath, db, run } = fixture(t);
  writeRecallBatch(dbPath, [query("purge", base, [hit("path")]), route("purge", base, ["skill"]),
    { kind: "turn", record: { agentId, eventKey: "observed", sessionId: "session", runId: "purge", createdAtMs: base,
      turnSource: "interactive", whispererState: "skipped" } }]);
  assert.partialDeepStrictEqual(await run(base + 1000), { measured: 2 });
  const add = db.prepare(`INSERT INTO memory_outcomes (id,agent_id,subject_kind,subject_id,verdict,confidence,evidence_turn_id,signals_json,measured_at)
    VALUES (?,?,'skill','skill','hurt',1,?,'{}',?)`);
  add.run("legacy", agentId, "skill_route:1", base);
  add.run("turn", agentId, "observed", base);
  add.run("other", "other", "query:purge", base);
  add.run("keep", agentId, "query:keep", base);
  db.prepare("INSERT INTO recall_queries (event_key,created_at_ms,agent_id,source,sender_id,corpora_json,ranking_mode,outcome) VALUES ('1',?,?,'whisperer','other','[]','decision','emitted')").run(base, agentId);
  add.run("numeric", agentId, "query:1", base);
  const purge = () => purgeRecallPerson(dbPath, { provider: "slack", senderId: "sender" });
  assert.partialDeepStrictEqual(purge(), { queries: 1, skillEvents: 1, turns: 1 });
  assert.deepEqual(db.prepare("SELECT id FROM memory_outcomes ORDER BY id").all().map(row => row.id), ["keep", "numeric", "other"]);
  assert.partialDeepStrictEqual(purge(), { queries: 0, skillEvents: 0, turns: 0 });
  assert.partialDeepStrictEqual(await run(base + 61000), { measured: 0 });
});

test("person purge erases query-only receipt outcomes and backing whisper receipts so rescan stays empty", async t => {
  const { dbPath, db, run } = fixture(t);
  writeRecallBatch(dbPath, [query("old-run", base, [hit("path")])]);
  db.exec(`CREATE TABLE IF NOT EXISTS person_whisper_receipts (
    thread_key TEXT NOT NULL, person_id TEXT NOT NULL, run_id TEXT NOT NULL,
    contribution TEXT NOT NULL, injected_at TEXT NOT NULL, PRIMARY KEY (thread_key, person_id))`);
  db.prepare(`INSERT INTO person_whisper_receipts (thread_key, person_id, run_id, contribution, injected_at)
    VALUES ('t1', 'p1', 'old-run', 'note', ?)`).run(new Date(base).toISOString());
  assert.equal(db.prepare("SELECT count(*) AS n FROM recall_turns").get()?.n, 0);
  assert.partialDeepStrictEqual(await run(base + 1000), { status: "ok" });
  assert.ok(db.prepare("SELECT count(*) AS n FROM memory_outcomes WHERE agent_id=? AND evidence_turn_id='receipt:old-run'").get(agentId)?.n === 1);
  const add = db.prepare(`INSERT INTO memory_outcomes (id,agent_id,subject_kind,subject_id,verdict,confidence,evidence_turn_id,signals_json,measured_at)
    VALUES (?,?,'skill','skill','hurt',1,?,'{}',?)`);
  add.run("other-agent", "other", "receipt:old-run", base);
  add.run("other-run", agentId, "receipt:other-run", base);
  const purge = () => purgeRecallPerson(dbPath, { provider: "slack", senderId: "sender" });
  assert.partialDeepStrictEqual(purge(), { queries: 1, turns: 0 });
  assert.equal(db.prepare("SELECT count(*) AS n FROM person_whisper_receipts WHERE run_id='old-run'").get()?.n, 0);
  assert.deepEqual(db.prepare("SELECT id FROM memory_outcomes ORDER BY id").all().map(row => row.id), ["other-agent", "other-run"]);
  assert.partialDeepStrictEqual(await run(base + 61000), { status: "ok" });
  assert.deepEqual(db.prepare("SELECT id FROM memory_outcomes ORDER BY id").all().map(row => row.id), ["other-agent", "other-run"]);
  assert.equal(purge().queries, 0);
});

test("mid-sweep person purge cannot resurrect erased whisper receipts in later publication chunks", async t => {
  const { dbPath, db, run } = fixture(t);
  writeRecallBatch(dbPath, [query("chunk-1", base, [hit("path-1")]), query("chunk-2", base + 1, [hit("path-2")])]);
  db.exec(`CREATE TABLE IF NOT EXISTS person_whisper_receipts (
    thread_key TEXT NOT NULL, person_id TEXT NOT NULL, run_id TEXT NOT NULL,
    contribution TEXT NOT NULL, injected_at TEXT NOT NULL, PRIMARY KEY (thread_key, person_id))`);
  db.prepare(`INSERT INTO person_whisper_receipts (thread_key, person_id, run_id, contribution, injected_at)
    VALUES ('t2', 'p2', 'chunk-2', 'note', ?)`).run(new Date(base + 1).toISOString());
  const external = new WorkStore(dbPath);
  t.after(() => external.close());
  let purged = false;
  const race = (async () => {
    while (!Number(db.prepare("SELECT count(*) n FROM memory_outcomes").get()?.n)) await setImmediate();
    purgeRecallPerson(dbPath, { provider: "slack", senderId: "sender" });
    purged = true;
  })();
  const result = await run(base + 1000, { publicationChunkSize: 1, maxRowsPerPass: 0 });
  await race;
  assert.equal(purged, true);
  assert.equal(result.status, "ok");
  assert.equal(db.prepare("SELECT count(*) n FROM memory_outcomes WHERE evidence_turn_id='receipt:chunk-2'").get()?.n, 0);
});
