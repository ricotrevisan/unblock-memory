import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openRecallLedger, purgeRecallPerson, writeRecallBatch, type RecallHitRecord, type RecallLedgerEvent } from "../src/recall-ledger.js";
import { resolveConfig } from "../src/config.js";
import { configuredResponseCohort, responseCohort } from "../src/response-audit.js";
import { ResponseAuditStore } from "../src/response-store.js";
import { DEFAULTS } from "../src/defaults.js";
import { boundEpisodes, memorySignals, skillRouteSignals, summarizeOutcomeSignals } from "../src/outcome-signals.js";
import { auditPayload, grade, legacyOutcomes } from "./helpers/outcome-signals.js";

const base = Date.UTC(2026, 10, 20);
const agentId = "main";
const opts = { agentId, cohort: "current", nowMs: base + 3_600_000 };

test("audit evidence requires a configured cohort with a resolved model and endpoint", () => {
  const { responseAudit, decisionModel } = resolveConfig({ responseAudit: { enabled: true, senderIds: ["owner"] } });
  const config = Object.freeze({ responseAudit, decisionModel });
  assert.equal(configuredResponseCohort(config), responseCohort(responseAudit, decisionModel.model, decisionModel.endpoint));
  assert.equal(configuredResponseCohort(), undefined);
  assert.equal(configuredResponseCohort({ ...config, responseAudit: { ...responseAudit, enabled: false } }), undefined);
  for (const override of [{ model: " " }, { endpoint: "" }, { enabled: false }]) {
    assert.equal(configuredResponseCohort({ responseAudit, decisionModel: { ...decisionModel, ...override } }), undefined);
  }
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "outcome-signals-"));
  const dbPath = join(root, "unblock-memory.sqlite");
  const db = openRecallLedger(dbPath);
  t.after(() => { db.close(); rmSync(root, { recursive: true }); });
  return { dbPath, db };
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

for (const [offset, runId] of [[30, "b"], [0, "b"], [0, undefined], [30, undefined], [0, "a"]] as const)
test(`observed turns bound outcome attribution (offset=${offset}, run=${runId ?? "unknown"})`, async t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath, [
    query("a", base, [hit("qmd://memory/guide.md")]),
    { kind: "turn", record: { agentId, eventKey: "observed-turn", sessionId: "session", runId, createdAtMs: base + offset,
      turnSource: "interactive", whispererState: "skipped" } },
  ]);
  new ResponseAuditStore(dbPath).close();
  db.prepare(`INSERT INTO response_results (cohort,id,session_id,input_hash,episode_at,active,status,assessed_at,result)
    VALUES ('current','b-answer','session','hash',?,1,'ok',?,?)`).run(base + 40, base + 50, auditPayload("correction"));
  const summary = summarizeOutcomeSignals(db, opts);
  assert.equal(summary.byVerdict.hurt, runId === "a" ? 1 : 0);
  assert.equal(summary.shortfallsPer100Turns, 100);
  assert.equal(summarizeOutcomeSignals(db, { agentId }).shortfallsPer100Turns, null);
});

test("inferred cutoff, ambiguous clocks, session conflicts and expired windows fail closed without recall_turns", t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath, [
    query("a", base, [hit("one")]), route("b", base + 15, []), read("a", base + 20, "one"),
    query("tied", base + 30, [hit("two")]), route("conflict", base + 30, []),
    query("reused", base + 40, [hit("three")]), read("reused", base + 45, "three", "other"),
    query("expired", base + 50, [hit("four")]),
  ]);
  db.exec("DROP TABLE recall_turns");
  for (const offset of [25,35,46,1_800_051]) grade(db, String(offset), base + offset, "session");
  assert.deepEqual(boundEpisodes(db, opts).map(e => e.run), ["","","","b"]);
  const summary = summarizeOutcomeSignals(db, opts);
  assert.deepEqual(summary.byVerdict, { ignored: 4, helped: 0, hurt: 0 });
  assert.equal(summary.whisperUsedRate, 0);
});

test("a later tool-only run cannot attribute its shortfall to the previous whisper", t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath, [query("first",base,[hit("one")]),query("tool",base+5,[hit("manual","returned")])]);
  db.exec("UPDATE recall_queries SET source='tool' WHERE run_id='tool'");
  grade(db,"later",base+8,"session");
  assert.equal(boundEpisodes(db,opts)[0]?.run,"tool");
  assert.deepEqual(summarizeOutcomeSignals(db,opts).byVerdict,{ignored:1,hurt:1,helped:0});
});

test("raw KPI denominators, read overlap, pinned reuse and unknown provenance on a read-only connection", t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath, [
    query("a",base,[hit("one"),hit("two","emitted",2),hit("hidden","rank_limit",3)]),
    read("a",base+1,"one"),read("a",base+2,"two","session",25),
    route("a",base,["pin","fresh","unused"]),open("a",base+3,"fresh"),
    route("b",base+20,["reuse"]),open("b",base+21,"reuse"),
    route("c",base+40,["scored","unknown"]),route("d",base+60,["empty"]),
    query("manual",base+100,[hit("tool","returned")],"manual"),read("manual",base+101,"tool","manual"),
  ]);
  db.exec(`UPDATE recall_queries SET source='tool' WHERE run_id='manual';
    UPDATE skill_routing_events SET fresh_json='["fresh","unused"]' WHERE run_id='a';
    UPDATE skill_routing_events SET outcome='active_reused',scores_json='[{"path":"reuse"}]' WHERE run_id='b';
    UPDATE skill_routing_events SET scores_json='[{"path":"scored"}]' WHERE run_id='c';
    CREATE TABLE person_whisper_receipts(person_id TEXT,run_id TEXT,injected_at TEXT);
    INSERT INTO person_whisper_receipts VALUES ('private','a','${new Date(base).toISOString()}');`);
  grade(db,"bad",base+10,"session");
  grade(db,"good",base+110,"manual","success");
  grade(db,"unbound",base+110);
  grade(db,"wrong",base+110,"session","correction",true,"old");
  grade(db,"invalid",base+110);
  db.exec("UPDATE response_results SET result='{}' WHERE id='invalid'");
  using reader = new DatabaseSync(dbPath,{ readOnly:true });
  const result = summarizeOutcomeSignals(reader,opts);
  assert.deepEqual(result.signals.whispers,{ proactive:{ delivered:2,read:1 }, manual:{ delivered:1,read:1 } });
  assert.deepEqual(result.bySubjectKind,{ memory_hit:3, skill:3, person_whisper:1 });
  assert.deepEqual(result.byVerdict,{ hurt:4, ignored:2, helped:1 });
  assert.equal(result.whisperUsedRate,0.5);
  assert.equal(result.skillOpenRate,1/3);
  assert.equal(result.shortfallsPer100Turns,200/3);
  assert.equal(result.signals.audit.auditCoverage,2/3);
  assert.equal(summarizeOutcomeSignals(reader,{ ...opts, nowMs:base+150 }).skillOpenRate,null);
  assert.deepEqual(skillRouteSignals(reader,opts).filter(s=>s.fresh).map(s=>s.path).sort(),["fresh","scored","unused"]);
  assert.equal(reader.prepare("SELECT name FROM sqlite_schema WHERE name='memory_outcomes'").get(),undefined);
  assert.doesNotMatch(JSON.stringify(result),/private|session|hidden/u);
});

test("a rejected candidate contributes only while an overlapping read exists", t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath,[query("q",base,[hit("hidden","rank_limit")]),read("q",base+1,"hidden","session",10)]);
  assert.equal(summarizeOutcomeSignals(db,opts).totalOutcomes,0);
  writeRecallBatch(dbPath,[read("q",base+2,"hidden")]);
  assert.equal(summarizeOutcomeSignals(db,opts).byVerdict.helped,1);
  db.exec("DELETE FROM recall_reads");
  assert.equal(summarizeOutcomeSignals(db,opts).totalOutcomes,0);
});

test("person purge removes query, linked routing and turn outcomes without crossing agents", async t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath, [query("purge", base, [hit("path")]), route("purge", base, ["skill"]),
    { kind: "turn", record: { agentId, eventKey: "observed", sessionId: "session", runId: "purge", createdAtMs: base,
      turnSource: "interactive", whispererState: "skipped" } }]);
  legacyOutcomes(db);
  const add = db.prepare(`INSERT INTO memory_outcomes (id,agent_id,subject_kind,subject_id,verdict,confidence,evidence_turn_id,signals_json,measured_at)
    VALUES (?,?,'skill','skill','hurt',1,?,'{}',?)`);
  add.run("route", agentId, "route:purge", base);
  add.run("hit", agentId, "query:purge", base);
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
  assert.equal(summarizeOutcomeSignals(db,opts).totalOutcomes,0);
});

test("person purge erases query-only receipt outcomes and backing whisper receipts so rescan stays empty", async t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath, [query("old-run", base, [hit("path")])]);
  db.exec(`CREATE TABLE IF NOT EXISTS person_whisper_receipts (
    thread_key TEXT NOT NULL, person_id TEXT NOT NULL, run_id TEXT NOT NULL,
    contribution TEXT NOT NULL, injected_at TEXT NOT NULL, PRIMARY KEY (thread_key, person_id))`);
  db.prepare(`INSERT INTO person_whisper_receipts (thread_key, person_id, run_id, contribution, injected_at)
    VALUES ('t1', 'p1', 'old-run', 'note', ?)`).run(new Date(base).toISOString());
  assert.equal(db.prepare("SELECT count(*) AS n FROM recall_turns").get()?.n, 0);
  assert.equal(summarizeOutcomeSignals(db,opts).bySubjectKind.person_whisper,1);
  legacyOutcomes(db);
  const add = db.prepare(`INSERT INTO memory_outcomes (id,agent_id,subject_kind,subject_id,verdict,confidence,evidence_turn_id,signals_json,measured_at)
    VALUES (?,?,'skill','skill','hurt',1,?,'{}',?)`);
  add.run("target", agentId, "receipt:old-run", base);
  add.run("other-agent", "other", "receipt:old-run", base);
  add.run("other-run", agentId, "receipt:other-run", base);
  const purge = () => purgeRecallPerson(dbPath, { provider: "slack", senderId: "sender" });
  assert.partialDeepStrictEqual(purge(), { queries: 1, turns: 0 });
  assert.equal(db.prepare("SELECT count(*) AS n FROM person_whisper_receipts WHERE run_id='old-run'").get()?.n, 0);
  assert.deepEqual(db.prepare("SELECT id FROM memory_outcomes ORDER BY id").all().map(row => row.id), ["other-agent", "other-run"]);
  assert.equal(summarizeOutcomeSignals(db,opts).bySubjectKind.person_whisper,0);
  assert.deepEqual(db.prepare("SELECT id FROM memory_outcomes ORDER BY id").all().map(row => row.id), ["other-agent", "other-run"]);
  assert.equal(purge().queries, 0);
});

test("Brightness seeks hits from one match window before the query cutoff, inclusively", t => {
  const { dbPath, db } = fixture(t);
  writeRecallBatch(dbPath, [query("run", base, [hit("edge"), hit("older", "emitted", 2)])]);
  const edge = base - DEFAULTS.steward.outcomeMatchWindowMs;
  db.prepare("UPDATE recall_hits SET hit_at_ms=? - (source_path='older')").run(edge);
  const subjects = JSON.stringify(["older", "edge"]);
  assert.equal(memorySignals(db, opts, subjects)?.length, 2);
  assert.deepEqual(memorySignals(db, { ...opts, sinceMs: base }, subjects)?.map(row => row.path), ["edge"]);
});
