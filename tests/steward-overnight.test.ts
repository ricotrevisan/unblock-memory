import { resolveConfig } from "../src/config.js";
import { ResponseTranscriptReader } from "../src/response-episodes.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { deepThoughtAudienceKey, DeepThoughtStore } from "../src/deep-thought-store.js";
import { ensureMemoryCrystalsSchema, listCoreMemories } from "../src/memory-crystals.js";
import { runStewardSkillsPass } from "../src/steward-skills.js";
import { grade, legacyOutcomes, memoryHit, openedSkill } from "./helpers/outcome-signals.js";
import { openRecallLedger, writeRecallBatch } from "../src/recall-ledger.js";
import {
  ensureOvernightThinkingSchema, formatVoltaireDailyLogNote, listShortfallPostmortems, listVoltaireShifts, OVERNIGHT_KIND,
  overnightLocalParts, upcomingSlots, type VoltaireShift,
  runOvernightThinkingPass, summarizeOvernightThinking, withinQuietHours, type OvernightInvestigateParams,
  type OvernightInvestigateResult, type OvernightThinkingPassOptions, type ShortfallDiagnosis, type VoltaireDiff,
} from "../src/steward-overnight.js";
import type { StewardCompleteRequest, StewardCompleteResult, StewardRunner } from "../src/steward-runner.js";
import { WorkStore } from "../src/work-store.js";
import { compiledModule, runPlainNode } from "./helpers/plain-node.js";

const MINUTE = 60_000;
const DAY = 86_400_000;
/** Wednesday 06:00 UTC. */
const START = Date.parse("2026-11-25T06:00:00Z");
const AGENT = "main";
const CHANNEL_SESSION = "agent:main:slack:channel:c0ffee";
const AUDIENCE = deepThoughtAudienceKey({ agentId: AGENT, sessionKey: CHANNEL_SESSION, provider: "slack", accountId: "default" })!;
const QUESTION = "What shoes does Bek wear?";

type Call = { purpose: string; payload: Record<string, unknown> };
type Responders = {
  voltaire?: (payload: Record<string, unknown>) => VoltaireDiff;
  postmortem?: (payload: Record<string, unknown>) => ShortfallDiagnosis;
};

function fakeRunner(responders: Responders) {
  const calls: Call[] = [];
  const runner: Pick<StewardRunner, "complete"> = {
    async complete<T>(req: StewardCompleteRequest<T>): Promise<StewardCompleteResult<T>> {
      const payload = JSON.parse(req.userPrompt) as Record<string, unknown>;
      calls.push({ purpose: req.purpose, payload });
      const respond = req.purpose === "overnight_voltaire" ? responders.voltaire : responders.postmortem;
      if (!respond) return { ok: false, code: "provider_error", error: "no responder", retryable: false, usage: { requests: 1 } };
      return { ok: true, data: respond(payload) as T, usage: { requests: 1, inputTokens: 10, outputTokens: 5 }, backend: "responses_api" };
    },
  };
  return { runner, calls };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "steward-overnight-"));
  const dbPath = join(root, "memory.sqlite");
  const workStore = new WorkStore(dbPath);
  const recallDb = openRecallLedger(dbPath);
  const deepThought = new DeepThoughtStore(workStore.db);
  let time = START;
  let eventSeq = 0;
  t.after(() => { recallDb.close(); workStore.close(); rmSync(root, { recursive: true, force: true }); });
  const recallQuery = (question: string, atMs: number, overrides: { sessionKey?: string; chatType?: string; senderId?: string;
    corpora?: string[] } = {}) => {
    recallDb.prepare(`INSERT INTO recall_queries (event_key, created_at_ms, agent_id, source, session_key, provider, account_id, sender_id,
      chat_type, vec_query, corpora_json, ranking_mode, outcome) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(`evt-${++eventSeq}`, atMs, AGENT, "whisperer", overrides.sessionKey ?? CHANNEL_SESSION, "slack", "default",
        overrides.senderId ?? "U1", overrides.chatType ?? "channel", question, JSON.stringify(overrides.corpora ?? ["notes"]),
        "decision", "emitted");
    recallDb.prepare("UPDATE recall_queries SET run_id=event_key,session_id=event_key WHERE event_key=?").run(`evt-${eventSeq}`);
    return `evt-${eventSeq}`;
  };
  const observe = (question: string, answer: string, generation: number, atMs = START - 10 * DAY, audienceKey = AUDIENCE) =>
    deepThought.saveDerivedObservation({ agentId: AGENT, question, audienceKey, corpora: ["notes"],
      collectionGenerations: { notes: generation }, answer, confidence: "high",
      citations: [{ source: "notes:people/bek.md", quote: answer }], nowMs: atMs });
  const options = (overrides: Partial<OvernightThinkingPassOptions> & Pick<OvernightThinkingPassOptions, "runner">): OvernightThinkingPassOptions => ({
    agentId: AGENT, responseCohort: "current", owner: "test-owner", workStore, timezone: "UTC", now: () => time, heartbeatMs: 60_000, ...overrides,
  });
  return {
    root, dbPath, workStore, recallQuery, observe, options,
    setTime: (value: number) => { time = value; },
    advance: (ms: number) => { time += ms; },
  };
}

function investigator(answerFor: (params: OvernightInvestigateParams) => Partial<OvernightInvestigateResult> & { answer: string }) {
  const calls: OvernightInvestigateParams[] = [];
  const investigate = async (params: OvernightInvestigateParams): Promise<OvernightInvestigateResult> => {
    calls.push(params);
    const value = answerFor(params);
    return { status: "complete", confidence: "high", citations: [{ corpus: "notes", path: "people/bek.md", quote: value.answer }], ...value };
  };
  return { investigate, calls };
}

/* ───────────────────────────── Schema & read-only helpers ───────────────────────────── */

test("plain Node loads the overnight steward without OpenClaw and registers STRICT schema v1", () => {
  // Compiled dist/ under plain Node (no tsx), with the OpenClaw SDK unresolvable, on a fresh in-memory database.
  runPlainNode(`
    const { DatabaseSync } = await import("node:sqlite");
    const { ensureOvernightThinkingSchema, OVERNIGHT_KIND } = await import(${JSON.stringify(compiledModule(new URL("../src/steward-overnight.ts", import.meta.url)))});
    if (OVERNIGHT_KIND !== "overnight_thinking") throw new Error("kind");
    const db = new DatabaseSync(":memory:");
    ensureOvernightThinkingSchema(db);
    db.close();
  `);
  const db = new DatabaseSync(":memory:");
  try {
    ensureOvernightThinkingSchema(db);
    ensureOvernightThinkingSchema(db); // idempotent
    db.exec("BEGIN IMMEDIATE");
    ensureOvernightThinkingSchema(db); // safe inside an open transaction
    db.exec("COMMIT");
    assert.equal(OVERNIGHT_KIND, "overnight_thinking");
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component='overnight_thinking'").get()?.version, 1);
    for (const table of ["voltaire_shifts", "shortfall_postmortems"]) {
      assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name=?").get(table)?.strict, 1, `${table} is STRICT`);
    }
    assert.deepEqual(db.prepare("PRAGMA table_info(voltaire_shifts)").all().map(row => row.name), ["id", "agent_id", "question",
      "question_hash", "audience_key", "prior_observation_id", "new_observation_id", "shift_type", "confidence", "prior_truth",
      "new_truth", "summary", "citations_json", "detected_at_ms"]);
    assert.deepEqual(db.prepare("PRAGMA table_info(shortfall_postmortems)").all().map(row => row.name), ["id", "agent_id", "outcome_id",
      "evidence_turn_id", "subject_kind", "subject_id", "root_cause", "diagnosis", "recommended_fix", "confidence", "analyzed_at_ms", "used_excerpts"]);
    assert.throws(() => db.exec(`INSERT INTO voltaire_shifts VALUES ('s','main','q','h','a',NULL,NULL,'vibes','high','p','n','s','[]',0)`),
      /CHECK constraint/);
    assert.throws(() => db.exec(`INSERT INTO voltaire_shifts VALUES ('s','main','q','h','a',NULL,NULL,'updated','high','p','n','s','nope',0)`),
      /CHECK constraint/);
    assert.throws(() => db.exec(`INSERT INTO shortfall_postmortems VALUES ('p','main','o','t','skill','s','gremlins','d','f','high',0,0)`),
      /CHECK constraint/);
    db.exec(`INSERT INTO shortfall_postmortems VALUES ('p','main','o','t','skill','s','other','d','f','high',0,0)`);
    assert.throws(() => db.exec(`INSERT INTO shortfall_postmortems VALUES ('p2','main','o','t','skill','s','other','d','f','high',0,0)`),
      /UNIQUE constraint/);
    db.exec("UPDATE memory_schema SET version=2 WHERE component='overnight_thinking'");
    assert.throws(() => ensureOvernightThinkingSchema(db), /Unsupported overnight_thinking schema version/);
  } finally { db.close(); }
});

test("read-only helpers never create or migrate a missing database", t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "steward-overnight-ro-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = join(root, "nope.sqlite");
  assert.deepEqual(listVoltaireShifts(missing), []);
  assert.deepEqual(listShortfallPostmortems(missing, { agentId: AGENT }), []);
  assert.deepEqual(summarizeOvernightThinking(missing), { shifts: 0, shiftsByType: {}, postmortems: 0, postmortemsByRootCause: {} });
  assert.equal(existsSync(missing), false, "missing database stays missing");

  const bare = join(root, "bare.sqlite");
  new DatabaseSync(bare).close();
  assert.deepEqual(listVoltaireShifts(bare), []);
  assert.deepEqual(summarizeOvernightThinking(bare).shifts, 0);
  const check = new DatabaseSync(bare, { readOnly: true });
  try { assert.equal(check.prepare("SELECT count(*) n FROM sqlite_schema").get()?.n, 0, "no tables were created"); }
  finally { check.close(); }
  assert.throws(() => listVoltaireShifts(bare, { limit: -1 }), /limit must be an integer/);
});

/* ───────────────────────────── Phase A: Voltaire Drift ───────────────────────────── */

test("Voltaire: unchanged collection generations skip re-investigation entirely", async t => {
  const f = fixture(t);
  f.observe(QUESTION, "Bek loves Adidas.", 3);
  f.recallQuery(QUESTION, START - 5 * DAY);
  f.recallQuery("what shoes does bek wear", START - 2 * DAY);
  const { runner, calls } = fakeRunner({});
  const probe = investigator(() => ({ answer: "unused" }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 3 }) }));
  assert.equal(result.status, "completed");
  assert.equal(result.voltaire.candidates, 1);
  assert.equal(result.voltaire.skippedUnchanged, 1);
  assert.equal(probe.calls.length, 0, "0 wasted investigations");
  assert.equal(calls.length, 0, "0 wasted model calls");
  assert.equal(result.nextDueAt, START + 720 * MINUTE, "re-armed on the 12h default interval");
});

test("Voltaire: a bumped generation re-investigates and an unchanged conclusion records no shift", async t => {
  const f = fixture(t);
  f.observe(QUESTION, "Bek loves Adidas.", 3);
  const { runner, calls } = fakeRunner({ voltaire: () => ({ shifted: false, shiftType: "none", confidence: "high",
    priorTruth: "Bek loves Adidas.", newTruth: "Bek loves Adidas.", summary: "Same conclusion, reworded." }) });
  const probe = investigator(() => ({ answer: "Bek is a big fan of Adidas sneakers.", derivedObservationId: "obs_new" }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(result.status, "completed");
  assert.equal(probe.calls.length, 1);
  assert.deepEqual(probe.calls[0], { question: QUESTION, corpora: ["notes"], audienceKey: AUDIENCE, signal: probe.calls[0]!.signal });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.purpose, "overnight_voltaire");
  assert.equal(calls[0]!.payload.priorAnswer, "Bek loves Adidas.");
  assert.equal(calls[0]!.payload.newAnswer, "Bek is a big fan of Adidas sneakers.");
  assert.equal(calls[0]!.payload.priorDate, new Date(START - 10 * DAY).toISOString());
  assert.equal(calls[0]!.payload.newDate, new Date(START).toISOString());
  assert.equal(result.voltaire.compared, 1);
  assert.equal(result.voltaire.shifts, 0);
  assert.deepEqual(listVoltaireShifts(f.dbPath), []);
});

test("Voltaire: a real truth shift records an immutable shift, a core_memories anchor and an append-only daily note", async t => {
  const f = fixture(t);
  const prior = f.observe(QUESTION, "Bek loves Adidas.", 3);
  f.workStore.db.exec(`CREATE TABLE core_memories (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, source_kind TEXT NOT NULL,
    source_ref TEXT, audience_key TEXT NOT NULL, content TEXT NOT NULL, source_path TEXT, quote TEXT, created_at_ms INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0) STRICT`);
  // Make the audience a known shared channel so the daily log may carry it.
  f.recallQuery(QUESTION, START - 3 * DAY);
  const dailyLogDir = join(f.root, "workspace", "memory");
  const hooked: string[] = [];
  const { runner, calls } = fakeRunner({ voltaire: () => ({ shifted: true, shiftType: "contradicted", confidence: "high",
    priorTruth: "Bek loves Adidas.", newTruth: "Bek only wears Yeezys.", summary: "The Nov 20 notes say Bek switched to Yeezys only." }) });
  const probe = investigator(() => ({ answer: "Bek only wears Yeezys now.", derivedObservationId: "obs_yeezy",
    citations: [{ corpus: "notes", path: "2026-11-20.md", quote: "Bek: only Yeezys from now on" }] }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), dailyLogDir, dailyLogCorpora: ["notes"],
    appendDailyLogNote: note => { hooked.push(note.markdown); } }));
  assert.equal(result.status, "completed");
  assert.equal(probe.calls.length, 1, "one candidate: generation-moved and recurring merge into one key");
  assert.equal(calls.length, 1);
  assert.equal(result.voltaire.shifts, 1);
  assert.equal(result.voltaire.anchors, 1);
  assert.equal(result.voltaire.dailyLogNotes, 1);
  const [shift] = listVoltaireShifts(f.dbPath, { agentId: AGENT });
  assert.ok(shift);
  assert.equal(shift.shiftType, "contradicted");
  assert.equal(shift.confidence, "high");
  assert.equal(shift.audienceKey, AUDIENCE);
  assert.equal(shift.priorObservationId, prior.id);
  assert.equal(shift.newObservationId, "obs_yeezy");
  assert.equal(shift.priorTruth, "Bek loves Adidas.");
  assert.equal(shift.newTruth, "Bek only wears Yeezys.");
  assert.equal(shift.detectedAtMs, START);
  assert.deepEqual(shift.citations, [{ corpus: "notes", path: "2026-11-20.md", quote: "Bek: only Yeezys from now on" }]);
  const anchor = f.workStore.db.prepare("SELECT * FROM core_memories").get();
  assert.equal(anchor?.source_kind, "voltaire_shift");
  assert.equal(anchor?.source_ref, shift.id);
  assert.equal(anchor?.audience_key, AUDIENCE);
  assert.equal(anchor?.source_path, "2026-11-20.md");
  assert.match(String(anchor?.content), /Yeezys.*was: Bek loves Adidas/u);
  const log = readFileSync(join(dailyLogDir, "2026-11-25.md"), "utf8");
  assert.match(log, /❔ As of 2026-11-15: Bek loves Adidas\./u);
  assert.match(log, /✅ As of 2026-11-25: Bek only wears Yeezys\./u);
  assert.equal(hooked.length, 1);
  // The prior observation itself is untouched history.
  assert.equal(new DeepThoughtStore(f.workStore.db).getDerivedObservation(prior.id)?.answer, "Bek loves Adidas.");
  const summary = summarizeOvernightThinking(f.dbPath, { agentId: AGENT });
  assert.equal(summary.shifts, 1);
  assert.deepEqual(summary.shiftsByType, { contradicted: 1 });
});

test("Voltaire: low-confidence shifts are skipped (and DM audiences never reach the shared daily log)", async t => {
  const f = fixture(t);
  const prior = f.observe(QUESTION, "Bek loves Adidas.", 3);
  const dailyLogDir = join(f.root, "daily");
  const { runner } = fakeRunner({ voltaire: () => ({ shifted: true, shiftType: "updated", confidence: "low",
    priorTruth: "Bek loves Adidas.", newTruth: "Bek maybe likes Nike?", summary: "Thin evidence." }) });
  const probe = investigator(() => ({ answer: "Bek might like Nike." }));
  const low = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), dailyLogDir }));
  assert.equal(low.voltaire.compared, 1);
  assert.equal(low.voltaire.lowConfidence, 1);
  assert.equal(low.voltaire.shifts, 0);
  assert.equal(low.savedObservations, 0);
  assert.equal(new DeepThoughtStore(f.workStore.db).getDerivedObservation(prior.id)?.status, "fresh");
  assert.deepEqual(listVoltaireShifts(f.dbPath), []);

  // Opting in to low confidence records it, but an audience never seen as a shared channel stays out of the daily log.
  f.advance(721 * MINUTE);
  const recorded = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), dailyLogDir, minConfidence: "low" }));
  assert.equal(recorded.voltaire.shifts, 1);
  assert.equal(recorded.savedObservations, 1);
  const [shift] = listVoltaireShifts(f.dbPath);
  assert.equal(new DeepThoughtStore(f.workStore.db).getDerivedObservation(shift!.newObservationId!)?.answer, "Bek might like Nike.",
    "the shift points at the observation the pass persisted");
  assert.equal(recorded.voltaire.dailyLogNotes, 0);
  assert.equal(existsSync(dailyLogDir), false);
});

test("Voltaire: a Deep Thought save during comparison fences both the replacement and the shift", async t => {
  const f = fixture(t);
  f.observe(QUESTION, "Bek loves Adidas.", 3);
  const concurrent = new DeepThoughtStore(f.dbPath);
  t.after(() => concurrent.close());
  let newerId: string | undefined;
  const { runner, calls } = fakeRunner({ voltaire: () => {
    newerId = concurrent.saveDerivedObservation({ agentId: AGENT, question: QUESTION, audienceKey: AUDIENCE,
      corpora: ["notes"], collectionGenerations: { notes: 5 }, answer: "Bek wears Asics now.", confidence: "high",
      citations: [{ source: "notes:people/bek.md", quote: "Bek wears Asics now." }], nowMs: START + 1 }).id;
    return SHIFTED;
  } });
  const probe = investigator(() => ({ answer: "Bek only wears Yeezys now.", collectionGenerations: { notes: 4 } }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(calls[0]?.payload.priorAnswer, "Bek loves Adidas.");
  assert.equal(result.status, "completed");
  assert.equal(result.voltaire.compared, 1);
  assert.equal(result.savedObservations, 0);
  assert.deepEqual(listVoltaireShifts(f.dbPath), []);
  assert.deepEqual(concurrent.listDerivedObservations({ agentId: AGENT, status: "fresh" }).map(row => row.id), [newerId]);
});

test("a throw at publication backs off paid investigations without saving an observation or shift", async t => {
  const f = fixture(t);
  const prior = f.observe(QUESTION, "Adidas.", 3);
  const { runner, calls } = fakeRunner({ voltaire: () => ({ shifted: true, shiftType: "contradicted", confidence: "high",
    priorTruth: "Adidas.", newTruth: "Nike.", summary: "Switched brands." }) });
  const probe = investigator(() => ({ answer: "Nike.", usage: { requests: 1 } }));
  let fail = true;
  const run = () => runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), getPublicationGenerations() {
      if (fail) throw new Error("publication read failed");
      return { notes: 4 };
    } }));
  for (const [strikes, dueMinutes] of [[1, 15], [2, 45]]) {
    const result = await run();
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "publication read failed");
    assert.equal(result.usage?.requests, 2);
    assert.equal(result.nextDueAt, START + dueMinutes * MINUTE);
    assert.equal(f.workStore.get(OVERNIGHT_KIND, AGENT)?.strikes, strikes);
    assert.deepEqual(listVoltaireShifts(f.dbPath), []);
    assert.deepEqual(new DeepThoughtStore(f.workStore.db).listDerivedObservations({ agentId: AGENT }).map(o => o.id), [prior.id]);
    f.setTime(result.nextDueAt! - 1);
    assert.equal((await run()).status, "not_due");
    assert.equal(probe.calls.length, strikes);
    assert.equal(calls.length, strikes);
    f.advance(1);
  }
  fail = false;
  const recovered = await run();
  assert.equal(recovered.savedObservations, 1);
  assert.equal(recovered.voltaire.shifts, 1);
  assert.equal(f.workStore.get(OVERNIGHT_KIND, AGENT)?.strikes, 0);

  // An unpaid early throw (0 model work) must NOT accumulate strikes.
  const fEarly = fixture(t);
  const earlyWorkStore = Object.assign(Object.create(Object.getPrototypeOf(fEarly.workStore)), fEarly.workStore, {
    commitWithDomain() { throw new Error("early transient commit error"); },
  });
  const early = await runOvernightThinkingPass(fEarly.options({
    workStore: earlyWorkStore, runner, investigate: probe.investigate, postmortemsEnabled: false, preAnswerEnabled: false,
  }));
  assert.equal(early.status, "failed");
  assert.equal(early.usage, undefined);
  assert.equal(fEarly.workStore.get(OVERNIGHT_KIND, AGENT)?.strikes, 0, "unpaid early throw adds 0 strikes");
});

test("refreshing the oldest terminal or retryable attempt survives the 200-entry window", async t => {
  for (const status of ["needs_decision", "timed_out"] as const) {
    const f = fixture(t);
    f.observe(QUESTION, "Adidas.", 3);
    const { runner } = fakeRunner({});
    const probe = investigator(() => ({ status, answer: "", citations: [] }));
    let generation = 4;
    const run = () => runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: generation }) }));
    const watermark = () => JSON.parse(f.workStore.get(OVERNIGHT_KIND, AGENT)!.artifactJson!).attempted;
    await run();
    const attempted = watermark();
    const [key] = Object.keys(attempted);
    assert.equal(probe.calls.length, 1);
    for (let i = 0; i < 200; i++) attempted[`other-${i}`] = attempted[key];
    f.workStore.db.prepare("UPDATE work_items SET artifact_json=? WHERE kind=? AND scope=?")
      .run(JSON.stringify({ attempted }), OVERNIGHT_KIND, AGENT);
    if (status === "needs_decision") generation++;
    f.advance(721 * MINUTE);
    await run();
    assert.equal(probe.calls.length, 2);
    const refreshed = watermark();
    assert.equal(Object.keys(refreshed).length, 200);
    assert.equal(Object.keys(refreshed).at(-1), key);
    assert.equal(refreshed["other-0"], undefined);
    assert.equal(refreshed[key].generations.notes, generation);
    assert.equal(refreshed[key].strikes, status === "timed_out" ? 2 : undefined);
    f.advance(721 * MINUTE);
    await run();
    assert.equal(probe.calls.length, 2);
  }
});

test("Voltaire: a failed comparison never publishes the replacement observation", async t => {
  const f = fixture(t);
  const prior = f.observe(QUESTION, "Bek loves Adidas.", 3);
  const { runner, calls } = fakeRunner({}); // No responder: the diff call fails.
  const probe = investigator(() => ({ answer: "Bek only wears Yeezys now." }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(calls.length, 1);
  assert.deepEqual(result.errors, ["overnight_voltaire:provider_error"]);
  assert.equal(result.voltaire.compared, 0);
  assert.equal(result.savedObservations, 0);
  assert.deepEqual(new DeepThoughtStore(f.workStore.db).listDerivedObservations({ agentId: AGENT, status: "fresh" }).map(obs => obs.id),
    [prior.id], "the prior conclusion stays current so the next pass can still catch the drift");
});

test("Voltaire: a symlinked daily-log directory is refused (checked no-follow append)", async t => {
  const f = fixture(t);
  f.observe(QUESTION, "Bek loves Adidas.", 3);
  f.recallQuery(QUESTION, START - 3 * DAY);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  const dailyLogDir = join(f.root, "linked-memory");
  symlinkSync(outside, dailyLogDir);
  const { runner } = fakeRunner({ voltaire: () => ({ shifted: true, shiftType: "contradicted", confidence: "high",
    priorTruth: "Bek loves Adidas.", newTruth: "Bek only wears Yeezys.", summary: "Switched." }) });
  const probe = investigator(() => ({ answer: "Bek only wears Yeezys now.", derivedObservationId: "obs_yeezy" }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), dailyLogDir, dailyLogCorpora: ["notes"] }));
  assert.equal(result.voltaire.shifts, 1);
  assert.equal(result.voltaire.dailyLogNotes, 0);
  assert.ok(result.errors.includes("voltaire:daily_log_failed"));
  assert.deepEqual(readdirSync(outside), []);
});

test("Voltaire: a first answer to a recurring question seeds a derived observation without a diff call", async t => {
  const f = fixture(t);
  f.recallQuery("Who owns the LMNT launch?", START - 4 * DAY);
  f.recallQuery("who owns the lmnt launch", START - DAY);
  f.recallQuery("Asked only once", START - DAY);
  const { runner, calls } = fakeRunner({});
  const probe = investigator(() => ({ answer: "Sage owns the LMNT launch." }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 7 }) }));
  assert.equal(result.voltaire.candidates, 1, "single-ask questions are not recurring");
  assert.equal(probe.calls.length, 1);
  assert.equal(calls.length, 0, "nothing to diff against yet");
  assert.equal(result.savedObservations, 1);
  const [saved] = new DeepThoughtStore(f.workStore.db).listDerivedObservations({ agentId: AGENT, status: "fresh" });
  assert.equal(saved?.answer, "Sage owns the LMNT launch.");
  assert.equal(saved?.audienceKey, AUDIENCE);
  assert.deepEqual(saved?.collectionGenerations, { notes: 7 });
});

test("Voltaire and Pre-Answer mine human questions, not legacy runtime or opted-in cron queries", async t => {
  const f = fixture(t);
  const wake = "OpenClaw: Continue the OpenClaw runtime event.";
  const task = "Run the daily report";
  const human = "Why is heartbeat failing on /api/accounts?";
  for (const daysAgo of [14, 7]) {
    const at = START - daysAgo * DAY + MINUTE;
    f.recallQuery(wake, at);
    f.recallQuery(`[cron:ab10 Daily report] ${task}`, at);
    f.recallQuery(human, at);
  }
  const { runner } = fakeRunner({});
  const assertHumanOnly = async (phase: "voltaire" | "preAnswers") => {
    const probe = investigator(() => ({ answer: "The route now requires authentication." }));
    const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate,
      voltaireEnabled: phase === "voltaire", preAnswerEnabled: phase === "preAnswers", postmortemsEnabled: false,
      saveDerivedObservations: false, ignoreDueAt: true }));
    assert.equal(result[phase].candidates, 1);
    assert.deepEqual(probe.calls.map(call => call.question), [human]);
  };
  await assertHumanOnly("voltaire"); // Only legacy text available.
  writeRecallBatch(f.dbPath, [14, 7].map(daysAgo => ({ kind: "query", record: {
    eventKey: `cron-${daysAgo}`, createdAtMs: START - daysAgo * DAY + MINUTE, agentId: AGENT, source: "whisperer",
    sessionKey: CHANNEL_SESSION, provider: "slack", accountId: "default", senderId: "U1", chatType: "channel",
    inputFamily: "cron_wrapper", vecQuery: task, queryFallback: false, corpora: ["notes"], rankingMode: "decision",
    outcome: "emitted", hits: [],
  } })));
  await assertHumanOnly("preAnswers"); // Also sees normalized cron payloads with durable provenance.
});

test("mixed human + internal-context turns feed only the human text to deep_thought", async t => {
  const f = fixture(t);
  const human = "Why is heartbeat failing on /api/accounts?";
  const internal = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\n[Internal task completion event]\nPRIVATE_CHILD_RESULT\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
  // Same human question across turns that carried different runtime context: one recurring group, never the internal block.
  f.recallQuery(`${human}\n\n${internal}`, START - 14 * DAY + MINUTE);
  f.recallQuery(`${internal}\n\n${human}`, START - 7 * DAY + MINUTE);
  const { runner } = fakeRunner({});
  const probe = investigator(() => ({ answer: "The route now requires authentication." }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, voltaireEnabled: false,
    preAnswerEnabled: true, postmortemsEnabled: false, saveDerivedObservations: false, ignoreDueAt: true }));
  assert.equal(result.preAnswers.candidates, 1, "normalized, hashed and grouped on the stripped text");
  assert.deepEqual(probe.calls.map(call => call.question), [human]);
  assert.doesNotMatch(JSON.stringify(probe.calls), /PRIVATE_CHILD_RESULT|OPENCLAW_INTERNAL_CONTEXT/u);
});

/* ───────────────────────────── Phase B: Shortfall Post-Mortems ───────────────────────────── */

test("post-mortems: each hurt outcome is diagnosed once and stored; re-runs are idempotent", async t => {
  const f = fixture(t);
  const evidence = f.recallQuery("When is the Perelel review?", START - DAY);
  const db = f.workStore.db;
  grade(db,"out-hurt",START - DAY,evidence,"correction",false);
  db.exec(`INSERT INTO recall_hits(query_id,hit_at_ms,raw_leaf_id,passage_id,corpus,source_path,start_line,end_line,retrieval_rank,disposition)
    SELECT id,created_at_ms,'a','b','memory','first',1,2,1,'emitted' FROM recall_queries
    UNION ALL SELECT id,created_at_ms,'a','b','memory','second',1,2,2,'emitted' FROM recall_queries`);
  grade(db,"out-helped",START - DAY,evidence,"success");
  grade(db,"out-unbound",START - DAY,"missing","correction",false);
  const { runner, calls } = fakeRunner({ postmortem: () => ({ rootCause: "stale_memory", confidence: "high",
    diagnosis: "An October daily note with the old review date was surfaced.",
    recommendedFix: "Annotate memory/2026-10-01.md as superseded by the November schedule." }) });
  const first = await runOvernightThinkingPass(f.options({ runner, voltaireEnabled: false, preAnswerEnabled: false }));
  assert.equal(first.status, "completed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.purpose, "overnight_postmortem");
  assert.equal(calls[0]!.payload.subjectKind, "response_episode");
  assert.equal(calls[0]!.payload.recallQuery, "When is the Perelel review?");
  assert.doesNotMatch(JSON.stringify(calls[0]!.payload), /abc123/u, "signals are redacted");
  assert.equal(first.postmortems.analyzed, 1);
  const [pm] = listShortfallPostmortems(f.dbPath, { agentId: AGENT });
  assert.equal(pm?.outcomeId, "episode:current:out-hurt");
  assert.equal(pm?.rootCause, "stale_memory");
  assert.equal(pm?.evidenceTurnId, "episode:current:out-hurt");
  assert.equal(pm?.subjectId, "out-hurt");
  assert.match(pm?.recommendedFix ?? "", /superseded/u);
  assert.equal(summarizeOvernightThinking(f.dbPath, { agentId: AGENT, responseCohort: "current" }).pendingHurtOutcomes, 0);

  f.advance(721 * MINUTE);
  const second = await runOvernightThinkingPass(f.options({ runner, voltaireEnabled: false, preAnswerEnabled: false }));
  assert.equal(second.status, "empty");
  assert.equal(calls.length, 1, "0 duplicate calls");
  assert.equal(listShortfallPostmortems(f.dbPath).length, 1);
});

test("post-mortems: recall query text from a chat type outside recallChatTypes never reaches the model", async t => {
  for (const recallChatTypes of [undefined, ["channel", "group", "direct"]]) {
    await t.test(recallChatTypes ? "direct opted in" : "default", async t => {
      const f = fixture(t);
      const evidence = f.recallQuery("What did my doctor say about the biopsy?", START - DAY,
        { sessionKey: "agent:main:slack:direct:u1", chatType: "direct" });
      grade(f.workStore.db,"out-dm",START - DAY,evidence);
      const { runner, calls } = fakeRunner({ postmortem: () => ({ rootCause: "other", confidence: "high", diagnosis: "d", recommendedFix: "f" }) });
      const result = await runOvernightThinkingPass(f.options({ runner, voltaireEnabled: false, preAnswerEnabled: false,
        ...(recallChatTypes ? { recallChatTypes } : {}) }));
      assert.equal(result.postmortems.analyzed, 1);
      assert.equal(calls[0]!.payload.recallQuery, recallChatTypes ? "What did my doctor say about the biopsy?" : undefined);
    });
  }
});

test("post-mortems use lexical fallback and send only configured human evidence", async t => {
  const f = fixture(t);
  const db = f.workStore.db;
  const queries = ["", "  ", "HEARTBEAT_OK", "[cron:job] automation task", "local control",
    "Real question sk-hidden123\nOpenClaw runtime context:\nHIDDEN\nEnd OpenClaw runtime context.", "stored automation"];
  for (const [i, query] of queries.entries()) {
    const key = f.recallQuery(query, START - DAY);
    db.prepare("UPDATE recall_queries SET lex_query=?, input_family=? WHERE event_key=?")
      .run(`fallback ${i}`, i === 6 ? "cron_wrapper" : null, key);
    grade(db,`out-${i}`,START - DAY,key);
  }
  const { runner, calls } = fakeRunner({ postmortem: () => ({ rootCause: "other", confidence: "high", diagnosis: "d", recommendedFix: "f" }) });
  const run = () => runOvernightThinkingPass(f.options({ runner, voltaireEnabled: false, preAnswerEnabled: false,
    syntheticInput: { extraExactAliases: ["local control"] }, maxPostmortemsPerRun: 0 }));
  assert.equal((await run()).postmortems.analyzed, queries.length);
  assert.deepEqual(calls.map(c => c.payload.recallQuery),
    ["fallback 0", "fallback 1", undefined, undefined, undefined, "Real question [redacted]", undefined]);
  f.advance(721 * MINUTE);
  assert.equal((await run()).postmortems.analyzed, 0);
  assert.equal(calls.length, queries.length);
});

test("post-mortems: a missing Response Audit table is skipped gracefully", async t => {
  const f = fixture(t);
  const { runner, calls } = fakeRunner({});
  const result = await runOvernightThinkingPass(f.options({ runner, voltaireEnabled: false, preAnswerEnabled: false }));
  assert.equal(result.status, "empty");
  assert.equal(calls.length, 0);
});

/* ───────────────────────────── Phase C: Anticipatory Pre-Answering ───────────────────────────── */

test("pre-answering: weekday/hour rhythms and upcoming topics are investigated ahead of time, skipping fresh answers", async t => {
  const f = fixture(t);
  assert.deepEqual(overnightLocalParts(START, "UTC"), { dateKey: "2026-11-25", weekday: 3, hour: 6 });
  const wed = (daysAgo: number, hour: number) => START - daysAgo * DAY + (hour - 6) * 60 * MINUTE;
  // Rhythm: Wednesday 09:xx on two distinct Wednesdays.
  f.recallQuery("What is on the FGA standup agenda?", wed(7, 9) + 5 * MINUTE);
  f.recallQuery("what is on the fga standup agenda", wed(14, 9) + 20 * MINUTE);
  // Same slot twice on ONE day is not a rhythm.
  f.recallQuery("Sakara inventory status?", wed(7, 10));
  f.recallQuery("Sakara inventory status", wed(7, 10) + 10 * MINUTE);
  // A rhythm outside the 12h lookahead (Wednesday 20:00) is not upcoming.
  f.recallQuery("Evening revenue recap?", wed(7, 20));
  f.recallQuery("Evening revenue recap?", wed(14, 20));
  // A rhythm whose answer is already fresh at the current generation is skipped.
  f.recallQuery("Who is on call?", wed(7, 11));
  f.recallQuery("Who is on call?", wed(14, 11));
  f.observe("Who is on call?", "Fred is on call.", 9);
  const otherAudience = "caller:dm-only";
  const topics: unknown[] = [];
  const { runner, calls } = fakeRunner({});
  const probe = investigator(params => ({ answer: `Prepared answer for ${params.question}` }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, voltaireEnabled: false,
    postmortemsEnabled: false, getCollectionGenerations: () => ({ notes: 9 }),
    upcomingTopics: async params => {
      topics.push(params);
      return [{ topic: "Thesis board prep", corpora: ["notes"], audienceKey: otherAudience }, { topic: "No audience anywhere" }];
    } }));
  assert.equal(result.status, "completed");
  assert.deepEqual(topics, [{ agentId: AGENT, nowMs: START, lookaheadMinutes: 720, signal: (topics[0] as { signal: unknown }).signal }]);
  assert.deepEqual(probe.calls.map(call => [call.question, call.audienceKey]).sort(), [
    ["Thesis board prep", otherAudience],
    ["What is on the FGA standup agenda?", AUDIENCE], // the most recent phrasing
  ]);
  assert.equal(result.preAnswers.skippedFresh, 1);
  assert.equal(result.preAnswers.answered, 2);
  assert.equal(calls.length, 0, "pre-answering needs no diff calls");
  const fresh = new DeepThoughtStore(f.workStore.db);
  const standup = fresh.findFreshDerivedObservation({ agentId: AGENT, question: "What is on the FGA standup agenda?",
    audienceKey: AUDIENCE, corpora: ["notes"], currentGenerations: { notes: 9 } });
  assert.match(standup?.answer ?? "", /Prepared answer/u, "the answer is already waiting for the whisperer");
  assert.equal(fresh.findFreshDerivedObservation({ agentId: AGENT, question: "Thesis board prep", audienceKey: AUDIENCE,
    corpora: ["notes"], currentGenerations: { notes: 9 } }), undefined, "never lands in another audience");

  // `maxPreAnswersPerRun` caps investigations (0 = unlimited).
  f.advance(721 * MINUTE);
  f.setTime(START + 7 * DAY);
  const capped = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, voltaireEnabled: false,
    postmortemsEnabled: false, getCollectionGenerations: () => ({ notes: 10 }), maxPreAnswersPerRun: 1 }));
  assert.equal(capped.preAnswers.investigated, 1);
});

/* ───────────────────────────── Gating & fencing ───────────────────────────── */

test("quiet hours gate the pass, including a midnight wrap 22..6", async t => {
  assert.equal(withinQuietHours(12, undefined, undefined), true);
  assert.equal(withinQuietHours(23, 22, 6), true);
  assert.equal(withinQuietHours(0, 22, 6), true);
  assert.equal(withinQuietHours(5, 22, 6), true);
  assert.equal(withinQuietHours(6, 22, 6), false);
  assert.equal(withinQuietHours(21, 22, 6), false);
  assert.equal(withinQuietHours(2, 1, 5), true);
  assert.equal(withinQuietHours(5, 1, 5), false);
  assert.throws(() => withinQuietHours(3, 22, undefined), /must be set together/);

  const f = fixture(t);
  const { runner } = fakeRunner({});
  f.setTime(Date.parse("2026-11-25T12:00:00Z"));
  const midday = await runOvernightThinkingPass(f.options({ runner, quietHoursStartHour: 22, quietHoursEndHour: 6 }));
  assert.equal(midday.status, "outside_quiet_hours");
  assert.equal(f.workStore.get(OVERNIGHT_KIND, AGENT), undefined, "never claimed outside the window");
  f.setTime(Date.parse("2026-11-25T23:30:00Z"));
  const night = await runOvernightThinkingPass(f.options({ runner, quietHoursStartHour: 22, quietHoursEndHour: 6 }));
  assert.equal(night.status, "empty");
  f.setTime(Date.parse("2026-11-26T03:00:00Z"));
  const early = await runOvernightThinkingPass(f.options({ runner, quietHoursStartHour: 22, quietHoursEndHour: 6 }));
  assert.equal(early.status, "not_due", "inside the window, but the 12h interval still applies");
  await assert.rejects(runOvernightThinkingPass(f.options({ runner, quietHoursStartHour: 24, quietHoursEndHour: 6 })), /0\.\.23/);
});

test("a lost fence publishes nothing", async t => {
  const f = fixture(t);
  f.observe(QUESTION, "Bek loves Adidas.", 3);
  grade(f.workStore.db,"o1",START - DAY);
  const { runner, calls } = fakeRunner({
    voltaire: () => ({ shifted: true, shiftType: "updated", confidence: "high", priorTruth: "Adidas", newTruth: "Yeezys", summary: "moved" }),
    postmortem: () => ({ rootCause: "wrong_skill", confidence: "medium", diagnosis: "d", recommendedFix: "f" }),
  });
  const probe = investigator(() => {
    // Another worker takes over mid-investigation.
    f.workStore.interruptOwner("test-owner", START);
    return { answer: "Bek only wears Yeezys." };
  });
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate,
    getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "fence_lost");
  assert.equal(result.voltaire.shifts, 0);
  assert.equal(result.postmortems.analyzed, 0);
  assert.ok(calls.length <= 2);
  assert.deepEqual(listVoltaireShifts(f.dbPath), []);
  assert.deepEqual(listShortfallPostmortems(f.dbPath), []);
  assert.equal(new DeepThoughtStore(f.workStore.db).listDerivedObservations({ agentId: AGENT }).length, 1, "no fallback save either");
  assert.equal(new DeepThoughtStore(f.workStore.db).listDerivedObservations({ agentId: AGENT })[0]?.status, "fresh",
    "a lost fence never supersedes the prior conclusion");
});

test("caps and options are validated, with 0 meaning unlimited", async t => {
  const f = fixture(t);
  const { runner } = fakeRunner({});
  for (const key of ["maxPassMinutes", "maxConsecutiveFailures"]) {
    for (const value of [NaN, Infinity, -1]) await assert.rejects(runOvernightThinkingPass(f.options({ runner, [key]: value })), RangeError);
  }
  await assert.rejects(runOvernightThinkingPass(f.options({ runner, maxVoltairePerRun: -1 })), /maxVoltairePerRun/);
  await assert.rejects(runOvernightThinkingPass(f.options({ runner, intervalMinutes: 0 })), /intervalMinutes/);
  const disabled = await runOvernightThinkingPass(f.options({ runner, voltaireEnabled: false, postmortemsEnabled: false,
    preAnswerEnabled: false }));
  assert.equal(disabled.status, "disabled");
  const unlimited = await runOvernightThinkingPass(f.options({ runner, maxVoltairePerRun: 0, maxPostmortemsPerRun: 0,
    maxPreAnswersPerRun: 0, lookbackDays: 0, lookaheadMinutes: 0, timeoutMs: 0, maxPassMinutes: 0, maxConsecutiveFailures: 0 }));
  assert.equal(unlimited.status, "empty");
});

test("Voltaire: on the Memory Crystals core_memories table, shared shifts anchor through recordCoreMemory; DMs never do", async t => {
  const f = fixture(t);
  ensureMemoryCrystalsSchema(f.workStore.db);
  f.observe(QUESTION, "Bek loves Adidas.", 3);
  f.recallQuery(QUESTION, START - 3 * DAY); // a shared channel audience
  const dmSession = "agent:main:slack:direct:u1";
  const dmAudience = deepThoughtAudienceKey({ agentId: AGENT, sessionKey: dmSession, provider: "slack", accountId: "default", senderId: "U1" })!;
  f.observe(QUESTION, "Bek loves Adidas.", 3, START - 10 * DAY, dmAudience);
  f.recallQuery(QUESTION, START - 3 * DAY, { sessionKey: dmSession, chatType: "direct" });
  const { runner } = fakeRunner({ voltaire: () => ({ shifted: true, shiftType: "updated", confidence: "high",
    priorTruth: "Bek loves Adidas.", newTruth: "Bek only wears Yeezys.", summary: "The Nov 20 notes say so." }) });
  const probe = investigator(() => ({ answer: "Bek only wears Yeezys now.",
    citations: [{ source: "qmd://source-abc123/2026-11-20.md", corpus: "notes", quote: "Bek: only Yeezys from now on" }] }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), recallChatTypes: ["channel", "direct"],
    dailyLogCorpora: ["notes"] }));
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.voltaire.shifts, 2, "both audiences shifted independently");
  assert.equal(result.voltaire.anchors, 1, "only the shared audience is anchored on the audience-less table");
  const shared = listVoltaireShifts(f.dbPath, { agentId: AGENT, audienceKey: AUDIENCE })[0]!;
  const anchors = listCoreMemories(f.workStore.db, { agentId: AGENT });
  assert.deepEqual(anchors.map(({ sourceKind, targetId, corpus, sourcePath, docHash, quoteExcerpt }) =>
    ({ sourceKind, targetId, corpus, sourcePath, docHash, quoteExcerpt })), [{
    sourceKind: "voltaire_shift", targetId: shared.id, corpus: "notes", sourcePath: "qmd://source-abc123/2026-11-20.md", docHash: null,
    quoteExcerpt: "Bek: only Yeezys from now on",
  }]);
  assert.match(anchors[0]!.reason, /^Voltaire updated: Bek only wears Yeezys\. \(was: Bek loves Adidas\.\)$/u);
});

/* ───────────────────────────── v0.21.0 regressions ───────────────────────────── */

const SHIFTED: VoltaireDiff = { shifted: true, shiftType: "updated", confidence: "high", priorTruth: "Bek loves Adidas.",
  newTruth: "Bek only wears Yeezys.", summary: "The Nov 20 notes say so." };

/** Six audience/corpora combinations that shift at once; the daily-log settings decide which reach the log. */
async function dailyLogMatrix(t: TestContext, overrides: Partial<OvernightThinkingPassOptions>) {
  const f = fixture(t);
  ensureMemoryCrystalsSchema(f.workStore.db);
  const store = new DeepThoughtStore(f.workStore.db);
  const audienceOf = (sessionKey: string) =>
    deepThoughtAudienceKey({ agentId: AGENT, sessionKey, provider: "slack", accountId: "default", senderId: "U1" })!;
  const sessions = { group: "agent:main:slack:group:g0mpdm", direct: "agent:main:slack:direct:u1",
    channel: "agent:main:slack:channel:c0public" };
  const audiences = { group: audienceOf(sessions.group), direct: audienceOf(sessions.direct), channel: audienceOf(sessions.channel),
    workspace: "workspace" };
  const seed = (kind: keyof typeof audiences, corpora: string[]) => {
    store.saveDerivedObservation({ agentId: AGENT, question: QUESTION, audienceKey: audiences[kind], corpora,
      collectionGenerations: Object.fromEntries(corpora.map(corpus => [corpus, 3])), answer: "Bek loves Adidas.", confidence: "high",
      citations: [{ source: `${corpora[0]}:people/bek.md`, quote: "Adidas" }], nowMs: START - 10 * DAY });
    // The `workspace` audience is recognized by its key; every other audience by the chat types it was recalled in.
    if (kind !== "workspace") f.recallQuery(QUESTION, START - 3 * DAY, { sessionKey: sessions[kind], chatType: kind, corpora });
  };
  seed("workspace", ["knowledge"]);
  seed("group", ["memory"]);
  seed("direct", ["memory"]);
  seed("channel", ["sessions"]);
  seed("channel", ["extracted", "memory"]);
  seed("channel", ["memory"]); // the shared channel over curated corpora: eligible under the safe defaults
  const dailyLogDir = join(f.root, "workspace", "memory");
  const logged: Array<{ audience: string; corpora: string }> = [];
  const { runner } = fakeRunner({ voltaire: () => SHIFTED });
  const probe = investigator(params => ({ answer: "Bek only wears Yeezys now.",
    citations: [{ corpus: params.corpora[0]!, path: "2026-11-20.md", quote: "only Yeezys" }] }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: corpora => Object.fromEntries(corpora.map(corpus => [corpus, 4])), dailyLogDir,
    recallChatTypes: ["channel", "group", "direct"], maxVoltairePerRun: 0,
    appendDailyLogNote: note => {
      const kind = Object.entries(audiences).find(([, key]) => key === note.shift.audienceKey)![0];
      logged.push({ audience: kind, corpora: note.shift.citations[0]!.corpus! });
    }, ...overrides }));
  const anchors = listCoreMemories(f.workStore.db, { agentId: AGENT }).map(anchor => anchor.corpus).sort();
  return { f, result, logged: logged.map(entry => `${entry.audience}:${entry.corpora}`).sort(), anchors, dailyLogDir };
}

test("Voltaire daily log, safe defaults: group (MPDM), direct and sessions/extracted-derived shifts reach neither the log nor audience-less core_memories", async t => {
  const { result, logged, anchors, dailyLogDir } = await dailyLogMatrix(t, {});
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.voltaire.shifts, 6, "every audience still records its own shift");
  assert.deepEqual(logged, ["channel:memory", "workspace:knowledge"], "only workspace/channel over memory/knowledge reach the log");
  assert.equal(result.voltaire.dailyLogNotes, 2);
  assert.deepEqual(anchors, ["knowledge", "memory"]);
  assert.equal(readFileSync(join(dailyLogDir, "2026-11-25.md"), "utf8").match(/Voltaire Shift/gu)?.length, 2);
});

test("Voltaire daily log, explicit opt-in: listed group/direct chat types and sessions/extracted corpora are honored (nothing is hardcoded)", async t => {
  const { result, logged, anchors } = await dailyLogMatrix(t, {
    dailyLogChatTypes: ["workspace", "channel", "group", "direct"], dailyLogCorpora: ["memory", "knowledge", "sessions", "extracted"] });
  assert.equal(result.voltaire.shifts, 6);
  assert.deepEqual(logged, ["channel:extracted", "channel:memory", "channel:sessions", "direct:memory", "group:memory",
    "workspace:knowledge"]);
  assert.equal(result.voltaire.dailyLogNotes, 6);
  assert.deepEqual(anchors, ["extracted", "knowledge", "memory", "memory", "memory", "sessions"]);

  // Each list gates independently: opting in a chat type does not opt in a corpus, and vice versa.
  const groupOnly = await dailyLogMatrix(t, { dailyLogChatTypes: ["workspace", "channel", "group"] });
  assert.deepEqual(groupOnly.logged, ["channel:memory", "group:memory", "workspace:knowledge"]);
  const sessionsOnly = await dailyLogMatrix(t, { dailyLogCorpora: ["memory", "knowledge", "sessions"] });
  assert.deepEqual(sessionsOnly.logged, ["channel:memory", "channel:sessions", "workspace:knowledge"]);
  const channelOnly = await dailyLogMatrix(t, { dailyLogChatTypes: ["channel"] });
  assert.deepEqual(channelOnly.logged, ["channel:memory"], "dropping \"workspace\" opts the workspace audience out");
  const nothing = await dailyLogMatrix(t, { dailyLogChatTypes: [] });
  assert.deepEqual(nothing.logged, [], "an empty list opts every audience out");
});

test("Voltaire: an answer with ANY unverified citation (or none at all) is never saved, diffed or published", async t => {
  const f = fixture(t);
  const prior = f.observe(QUESTION, "Bek loves Adidas.", 3);
  f.recallQuery(QUESTION, START - 3 * DAY);
  const { runner, calls } = fakeRunner({ voltaire: () => SHIFTED });
  const cases: Array<[string, Partial<OvernightInvestigateResult>]> = [
    ["dropped", { unverifiedCitationsDropped: 1 }],
    ["uncited", { citations: [] }],
  ];
  for (const [label, patch] of cases) {
    const probe = investigator(() => ({ answer: "Bek only wears Yeezys now.", ...patch }));
    const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), dailyLogCorpora: ["notes"], ignoreDueAt: true }));
    assert.equal(probe.calls.length, 1, label);
    assert.equal(result.voltaire.investigated, 0, label);
    assert.equal(result.voltaire.shifts, 0, label);
    assert.equal(result.savedObservations, 0, label);
    assert.ok(result.errors.includes("voltaire:unverified_citations"), `${label}: ${JSON.stringify(result.errors)}`);
  }
  assert.equal(calls.length, 0, "no diff call");
  assert.deepEqual(listVoltaireShifts(f.dbPath), []);
  assert.equal(new DeepThoughtStore(f.workStore.db).getDerivedObservation(prior.id)?.status, "fresh");
  assert.equal(new DeepThoughtStore(f.workStore.db).listDerivedObservations({ agentId: AGENT }).length, 1);
});

test("Voltaire: the new observation supersedes the prior one only inside the fenced commit", async t => {
  const f = fixture(t);
  const prior = f.observe(QUESTION, "Bek loves Adidas.", 3);
  f.recallQuery(QUESTION, START - 3 * DAY);
  const { runner } = fakeRunner({ voltaire: () => SHIFTED });
  const store = new DeepThoughtStore(f.workStore.db);
  const statuses: string[] = [];
  const probe = investigator(() => {
    statuses.push(store.getDerivedObservation(prior.id)!.status);
    return { answer: "Bek only wears Yeezys now.", collectionGenerations: { notes: 4 } };
  });
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }), dailyLogCorpora: ["notes"] }));
  assert.equal(result.voltaire.shifts, 1);
  assert.equal(result.savedObservations, 1);
  assert.deepEqual(statuses, ["fresh"]);
  assert.equal(store.getDerivedObservation(prior.id)?.status, "superseded");
  const [shift] = listVoltaireShifts(f.dbPath);
  const saved = store.getDerivedObservation(shift!.newObservationId!)!;
  assert.equal(saved.status, "fresh");
  assert.deepEqual(saved.collectionGenerations, { notes: 4 }, "the investigation's own pre-run snapshot keys the saved answer");
});

test("Voltaire: dependency changes during comparison drop the replacement, shift and anchors together", async t => {
  const f = fixture(t);
  ensureMemoryCrystalsSchema(f.workStore.db);
  const prior = f.observe(QUESTION, "Bek loves Adidas.", 3);
  f.recallQuery(QUESTION, START - 3 * DAY);
  let generation = 4;
  const { runner } = fakeRunner({ voltaire: () => { generation++; return SHIFTED; } });
  const probe = investigator(() => ({ answer: "Bek only wears Yeezys now.", collectionGenerations: { notes: generation } }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: async () => ({ notes: generation }), dailyLogCorpora: ["notes"] }));
  assert.equal(result.voltaire.compared, 1);
  assert.equal(result.savedObservations, 0);
  assert.equal(result.voltaire.anchors, 0);
  assert.deepEqual(listVoltaireShifts(f.dbPath), []);
  const observations = new DeepThoughtStore(f.workStore.db).listDerivedObservations({ agentId: AGENT });
  assert.deepEqual(observations.map(item => [item.id, item.status]), [[prior.id, "fresh"]]);
  assert.equal(f.workStore.db.prepare("SELECT count(*) AS n FROM core_memories").get()?.n, 0);
});

test("Voltaire: focused derived_observations are skipped, so a focus never produces a repeated false shift", async t => {
  const f = fixture(t);
  new DeepThoughtStore(f.workStore.db).saveDerivedObservation({ agentId: AGENT, question: QUESTION, focus: "running shoes only",
    audienceKey: AUDIENCE, corpora: ["notes"], collectionGenerations: { notes: 3 }, answer: "Bek runs in Asics.", confidence: "high",
    citations: [{ source: "notes:people/bek.md", quote: "Asics" }], nowMs: START - 10 * DAY });
  const { runner, calls } = fakeRunner({ voltaire: () => SHIFTED });
  const probe = investigator(() => ({ answer: "Bek only wears Yeezys now." }));
  const result = await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(result.voltaire.candidates, 0);
  assert.equal(probe.calls.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(listVoltaireShifts(f.dbPath), []);
});

test("recall rows stored without a chat_type infer it from the session key (agent:<id>:main = direct; cron stays skipped)", async t => {
  const f = fixture(t);
  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  const insert = db.prepare(`INSERT INTO recall_queries (event_key, created_at_ms, agent_id, source, session_key, provider, account_id,
    sender_id, chat_type, vec_query, corpora_json, ranking_mode, outcome) VALUES (?,?,?,?,?,?,?,?,NULL,?,?,?,?)`);
  let seq = 0;
  for (const sessionKey of ["agent:main:main", "agent:main:cron:nightly"]) {
    for (const at of [START - 3 * DAY, START - DAY]) {
      insert.run(`legacy-${++seq}`, at, AGENT, "whisperer", sessionKey, "slack", "default", "U1", "Who owns the LMNT launch?",
        JSON.stringify(["notes"]), "decision", "emitted");
    }
  }
  const { runner } = fakeRunner({});
  const probe = investigator(() => ({ answer: "Sage owns the LMNT launch." }));
  const run = (recallChatTypes: string[]) => runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate,
    postmortemsEnabled: false, preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 7 }), recallChatTypes, ignoreDueAt: true }));
  const channelOnly = await run(["channel", "group"]);
  assert.equal(channelOnly.voltaire.candidates, 0, "inferred DMs are still excluded by the default recallChatTypes");
  const withDirect = await run(["channel", "group", "direct"]);
  assert.equal(withDirect.voltaire.candidates, 1, "historical agent:main:main rows are no longer silently dropped");
  assert.equal(probe.calls.length, 1);
  assert.equal(probe.calls[0]!.audienceKey, deepThoughtAudienceKey({ agentId: AGENT, sessionKey: "agent:main:main", provider: "slack",
    accountId: "default", senderId: "U1" }), "the inferred DM keeps its own per-sender audience");
});

test("only an unlimited (0) pre-answer scan covers all 168 weekday/hour slots across a spring-forward DST gap", () => {
  // Wednesday before the 2027-03-14 US spring-forward: Sunday 02:00 local does not exist that week.
  const wednesday = Date.parse("2027-03-10T15:00:00Z");
  for (const lookahead of [0, 30 * 24 * 60]) {
    const slots = upcomingSlots(wednesday, lookahead, "America/New_York");
    assert.equal(slots.size, 168, `lookahead ${lookahead}`);
    assert.ok(slots.has("0:2"), "Sunday 02:00 is still a pre-answer slot");
    assert.ok(slots.get("0:2")! > 7 * DAY, "the skipped hour's next real occurrence lies beyond this week");
  }
  assert.equal(upcomingSlots(wednesday, 0, "UTC").size, 168);
  assert.ok(upcomingSlots(wednesday, 120, "UTC").size <= 3, "a finite window stays bounded");
});

test("every finite positive lookahead honors its exact elapsed deadline, even a full week across DST", () => {
  const wednesday = Date.parse("2027-03-10T15:00:00Z");
  const week = 7 * 24 * 60;
  const slots = upcomingSlots(wednesday, week, "America/New_York");
  assert.equal(slots.has("0:2"), false, "the skipped Sunday 02:00 recurs only after the 7-day deadline");
  assert.equal(slots.size, 167);
  for (const lookahead of [1, 59, 61, 90, week, week + 30, 10 * 24 * 60]) {
    for (const [key, offset] of upcomingSlots(wednesday, lookahead, "America/New_York")) {
      assert.ok(offset <= lookahead * MINUTE, `lookahead ${lookahead}: ${key} at ${offset}ms is past the deadline`);
    }
  }
  assert.deepEqual([...upcomingSlots(wednesday + 30 * MINUTE, 90, "UTC").values()], [0, 30 * MINUTE, 90 * MINUTE],
    "each slot carries its earliest probed offset; the last is clamped to the exact deadline");
});

test("a finite lookahead catches local hours shortened by a sub-hour DST shift (Australia/Lord_Howe)", () => {
  // Lord Howe springs forward 30 minutes at 2026-10-03T15:30Z: Sunday 02:00–02:29 local is skipped, 02:30–02:59 exists.
  const before = Date.parse("2026-10-03T15:15:00Z"); // Sunday 01:45 +10:30
  const slots = upcomingSlots(before, 120, "Australia/Lord_Howe");
  assert.equal(slots.get("0:2"), 15 * MINUTE, "Sunday 02:30 local is probed instead of being stepped over");
  assert.deepEqual([...slots.keys()], ["0:1", "0:2", "0:3", "0:4"], "01:45 + 2h elapsed = 04:15 local");
  for (const offset of slots.values()) assert.ok(offset <= 120 * MINUTE);
  // :45 offsets resolve every local hour too (24h inclusive of the deadline = 25 weekday/hour slots).
  for (const zone of ["Asia/Kathmandu", "Pacific/Chatham"]) {
    const day = upcomingSlots(Date.parse("2027-01-06T00:00:00Z"), 24 * 60, zone);
    assert.equal(day.size, 25, zone);
    assert.equal(new Set([...day.keys()].map(key => key.split(":")[1])).size, 24, zone);
  }
});

test("daily-log notes list a configurable number of distinct sources (0 = unlimited)", () => {
  const citations = ["a.md", "b.md", "c.md", "d.md", "a.md"].map(path => ({ corpus: "memory", path, quote: "q" }));
  const shift = { id: "s", agentId: AGENT, question: "Who owns billing?", questionHash: "h", audienceKey: "workspace",
    priorObservationId: null, newObservationId: null, shiftType: "updated", confidence: "high", priorTruth: "Ann",
    newTruth: "Bo", summary: "Handover", citations, detectedAtMs: START } as unknown as VoltaireShift;
  const sources = (note: string) => /\(sources: ([^)]*)\)/u.exec(note)?.[1]?.split(", ") ?? [];
  assert.deepEqual(sources(formatVoltaireDailyLogNote(shift, "2026-11-01T00:00:00Z")), ["memory:a.md", "memory:b.md", "memory:c.md"]);
  assert.equal(sources(formatVoltaireDailyLogNote(shift, "2026-11-01T00:00:00Z", 0)).length, 4);
  assert.deepEqual(sources(formatVoltaireDailyLogNote(shift, "2026-11-01T00:00:00Z", 1)), ["memory:a.md"]);
});

test("Voltaire propagates investigation usage, skips repeated failed attempts at identical generations, and honors minReinvestigateMinutes", async t => {
  const f = fixture(t);
  f.observe(QUESTION, "Bek loves Adidas.", 3);
  const { runner } = fakeRunner({ voltaire: () => SHIFTED });
  const incompleteProbe = investigator(() => ({ status: "incomplete", answer: "", citations: [], usage: { requests: 3, inputTokens: 1200, outputTokens: 200 } }));
  const r1 = await runOvernightThinkingPass(f.options({ runner, investigate: incompleteProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(incompleteProbe.calls.length, 1);
  assert.equal(r1.usage?.requests, 3, "investigation usage is billed even when incomplete");
  assert.equal(r1.usage?.inputTokens, 1200);

  // Scheduled pass at the exact same generations skips the previously failed candidate.
  f.advance(721 * MINUTE);
  const r2 = await runOvernightThinkingPass(f.options({ runner, investigate: incompleteProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(incompleteProbe.calls.length, 1, "same generation + confidence skips re-investigating failed candidate");
  assert.equal(r2.voltaire.skippedUnchanged, 1);

  // 1) When Voltaire is enabled and hits its quota, Phase C must NOT supersede a Voltaire-owned
  // observation even after minReinvestigateMinutes has expired (independently pins the Voltaire ownership guard).
  const f2 = fixture(t);
  const BLOCKER = "What is our Q4 revenue target?";
  const CONTROL = "What is our shipping SLA?";
  // Give BLOCKER a higher hit_count so it consumes the single Voltaire slot before QUESTION.
  f2.observe(BLOCKER, "Target is $10M.", 3, START - 10 * DAY);
  f2.workStore.db.prepare("UPDATE derived_observations SET hit_count = 10 WHERE question = ?").run(BLOCKER);
  const protectedPrior = f2.observe(QUESTION, "Bek loves Adidas.", 3, START - 2 * DAY);
  // Seed genuine weekly rhythms (7d & 14d ago, same weekday/hour) so Pre-Answer would otherwise select both.
  f2.recallQuery(QUESTION, START - 7 * DAY + 60 * MINUTE);
  f2.recallQuery(QUESTION, START - 14 * DAY + 60 * MINUTE);
  f2.recallQuery(CONTROL, START - 7 * DAY + 120 * MINUTE);
  f2.recallQuery(CONTROL, START - 14 * DAY + 120 * MINUTE);
  const cappedProbe = investigator(req => ({
    answer: req.question === BLOCKER ? "Target is $10M." : req.question === CONTROL ? "SLA is 24h." : "Bek wears Nike.",
    usage: { requests: 1, inputTokens: 400 },
  }));
  const r3 = await runOvernightThinkingPass(f2.options({
    runner, investigate: cappedProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: true, maxVoltairePerRun: 1, maxPreAnswersPerRun: 1,
    getCollectionGenerations: () => ({ notes: 4 }), minReinvestigateMinutes: 1440,
  }));
  assert.deepEqual(cappedProbe.calls.map(c => c.question), [BLOCKER, CONTROL],
    "Pre-Answer must skip Voltaire-owned observation behind quota even after cooldown expires");
  assert.equal(r3.voltaire.investigated, 1);
  assert.equal(r3.preAnswers.answered, 1);
  const priorRow = f2.workStore.db.prepare("SELECT status, answer FROM derived_observations WHERE id = ?")
    .get(protectedPrior.id) as { status?: string; answer?: string } | undefined;
  assert.equal(priorRow?.status, "fresh");
  assert.equal(priorRow?.answer, "Bek loves Adidas.");

  // 2) Standalone Phase C (Voltaire disabled) must independently honor minReinvestigateMinutes cooldown.
  const fCooldown = fixture(t);
  fCooldown.observe(QUESTION, "Bek loves Adidas.", 3, START - 60 * MINUTE);
  fCooldown.recallQuery(QUESTION, START - 7 * DAY + 60 * MINUTE);
  fCooldown.recallQuery(QUESTION, START - 14 * DAY + 60 * MINUTE);
  const cooldownProbe = investigator(() => ({ answer: "Should not run.", usage: { requests: 1, inputTokens: 200 } }));
  const rCooldown = await runOvernightThinkingPass(fCooldown.options({
    runner, investigate: cooldownProbe.investigate, voltaireEnabled: false, postmortemsEnabled: false,
    preAnswerEnabled: true, getCollectionGenerations: () => ({ notes: 4 }), minReinvestigateMinutes: 1440,
  }));
  assert.equal(cooldownProbe.calls.length, 0, "standalone Pre-Answer must honor minReinvestigateMinutes");
  assert.equal(rCooldown.preAnswers.answered, 0);

  // Standalone Phase C (Voltaire disabled) must also converge on substantive incomplete failures.
  const fStandalone = fixture(t);
  fStandalone.recallQuery(CONTROL, START - 7 * DAY + 60 * MINUTE);
  fStandalone.recallQuery(CONTROL, START - 14 * DAY + 60 * MINUTE);
  const standaloneIncomplete = investigator(() => ({ status: "incomplete", answer: "", citations: [] }));
  await runOvernightThinkingPass(fStandalone.options({
    runner, investigate: standaloneIncomplete.investigate, voltaireEnabled: false, postmortemsEnabled: false,
    preAnswerEnabled: true, getCollectionGenerations: () => ({ notes: 4 }),
  }));
  assert.equal(standaloneIncomplete.calls.length, 1);
  fStandalone.advance(7 * DAY);
  await runOvernightThinkingPass(fStandalone.options({
    runner, investigate: standaloneIncomplete.investigate, voltaireEnabled: false, postmortemsEnabled: false,
    preAnswerEnabled: true, getCollectionGenerations: () => ({ notes: 4 }),
  }));
  assert.equal(standaloneIncomplete.calls.length, 1, "standalone Pre-Answer caches incomplete attempt at unchanged generations");

  // Transient failures (e.g. timed_out) must NOT suppress retries on the next scheduled pass.
  const f3 = fixture(t);
  f3.observe(QUESTION, "Bek loves Adidas.", 3);
  let attemptCount = 0;
  const flakyProbe = investigator(() => {
    attemptCount++;
    return attemptCount === 1
      ? { status: "timed_out", answer: "", citations: [] }
      : { answer: "Bek wears Puma." };
  });
  await runOvernightThinkingPass(f3.options({ runner, investigate: flakyProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(attemptCount, 1);
  f3.advance(721 * MINUTE);
  const r4 = await runOvernightThinkingPass(f3.options({ runner, investigate: flakyProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(attemptCount, 2, "transient timed_out failure is retried on next scheduled pass");
  assert.equal(r4.voltaire.shifts, 1);
});

test("Overnight converges on all terminal outcomes, unsaved successes, and repeated retryable failures", async t => {
  const { runner } = fakeRunner({
    voltaire: () => ({ shifted: false, shiftType: "none", summary: "Same.", confidence: "high", priorTruth: "A", newTruth: "A" }),
  });

  // 1) Non-transient terminal outcomes converge on Pass 2 with 0 investigate calls, and re-run once generations advance.
  const terminalCases: Array<[string, Partial<OvernightInvestigateResult> & { answer: string }]> = [
    ["needs_decision", { status: "needs_decision", answer: "", citations: [] }],
    ["invalid_request", { status: "invalid_request", answer: "", citations: [] }],
    ["blank complete", { status: "complete", answer: "   ", citations: [] }],
  ];
  for (const [label, reply] of terminalCases) {
    const f = fixture(t);
    f.observe(QUESTION, "Bek loves Adidas.", 3);
    const probe = investigator(() => reply);
    await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
    assert.equal(probe.calls.length, 1, `${label}: pass 1 calls investigate once`);
    f.advance(721 * MINUTE);
    await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
    assert.equal(probe.calls.length, 1, `${label}: pass 2 at unchanged generations makes 0 calls`);
    f.advance(721 * MINUTE);
    await runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 5 }) }));
    assert.equal(probe.calls.length, 2, `${label}: generation bump re-investigates`);
  }

  // 2) Unsaved complete investigation (saveDerivedObservations: false) records attempt instead of looping forever.
  const fUnsaved = fixture(t);
  fUnsaved.observe(QUESTION, "Bek loves Adidas.", 3);
  const unsavedProbe = investigator(() => ({ answer: "Bek loves Adidas.", confidence: "high" }));
  await runOvernightThinkingPass(fUnsaved.options({ runner, investigate: unsavedProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, saveDerivedObservations: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(unsavedProbe.calls.length, 1);
  fUnsaved.advance(721 * MINUTE);
  await runOvernightThinkingPass(fUnsaved.options({ runner, investigate: unsavedProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, saveDerivedObservations: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(unsavedProbe.calls.length, 1, "unsaved success converges at unchanged generations");

  // 3) Repeated retryable failures (timed_out/failed) cap at 2 attempts per generation AND trip the in-pass breaker.
  const fRetryCap = fixture(t);
  fRetryCap.observe(QUESTION, "Bek loves Adidas.", 3);
  const alwaysTimeout = investigator(() => ({ status: "timed_out", answer: "", citations: [] }));
  for (let i = 0; i < 3; i++) {
    if (i > 0) fRetryCap.advance(721 * MINUTE);
    await runOvernightThinkingPass(fRetryCap.options({ runner, investigate: alwaysTimeout.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
  }
  assert.equal(alwaysTimeout.calls.length, 2, "persistent timed_out caps at 2 attempts per unchanged generation");

  const fBreaker = fixture(t);
  fBreaker.observe("Q1?", "A1", 3);
  fBreaker.observe("Q2?", "A2", 3);
  fBreaker.observe("Q3?", "A3", 3);
  const failProbe = investigator(() => ({ status: "failed", answer: "", citations: [] }));
  await runOvernightThinkingPass(fBreaker.options({ runner, investigate: failProbe.investigate, postmortemsEnabled: false,
    preAnswerEnabled: false, maxConsecutiveFailures: 2, getCollectionGenerations: () => ({ notes: 4 }) }));
  assert.equal(failProbe.calls.length, 2, "consecutive failed investigations trip maxConsecutiveFailures breaker");

  // 4) Transient stop statuses (busy, cancelled, unavailable) stop the pass immediately without striking or suppressing retries.
  for (const stopStatus of ["busy", "cancelled", "unavailable"] as const) {
    const fStop = fixture(t);
    fStop.observe("Q1?", "A1", 3);
    fStop.observe("Q2?", "A2", 3);
    let pass = 1;
    const stopProbe = investigator(() => pass <= 2
      ? { status: stopStatus, answer: "", citations: [] }
      : { answer: "Fresh updated answer." });
    await runOvernightThinkingPass(fStop.options({ runner, investigate: stopProbe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
    assert.equal(stopProbe.calls.length, 1, `${stopStatus}: stops pass immediately after first candidate`);
    pass = 2;
    fStop.advance(721 * MINUTE);
    await runOvernightThinkingPass(fStop.options({ runner, investigate: stopProbe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
    assert.equal(stopProbe.calls.length, 2, `${stopStatus}: second outage still does not strike`);
    pass = 3;
    fStop.advance(721 * MINUTE);
    await runOvernightThinkingPass(fStop.options({ runner, investigate: stopProbe.investigate, postmortemsEnabled: false,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 4 }) }));
    assert.equal(stopProbe.calls.length, 4, `${stopStatus}: both candidates recover once service is back`);
  }

  // 5) Signal-less aborted from runner.complete stops the pass without striking, and Voltaire diff finishes after wall-clock budget.
  const fBudget = fixture(t);
  fBudget.observe(QUESTION, "Bek loves Adidas.", 3);
  let diffCalls = 0;
  const shiftRunner = {
    async complete<T>() {
      diffCalls += 1;
      return {
        ok: true as const,
        data: { shifted: true, shiftType: "updated", summary: "Changed", confidence: "high", priorTruth: "Adidas", newTruth: "Nike" } as T,
        usage: { requests: 1 },
        backend: "host_llm" as const,
      };
    },
  };
  const slowInvestigate = investigator(() => {
    fBudget.advance(10 * MINUTE); // Exceeds maxPassMinutes: 1 during the paid investigation.
    return { answer: "Bek wears Nike.", confidence: "high" };
  });
  const rBudget = await runOvernightThinkingPass(fBudget.options({
    runner: shiftRunner, investigate: slowInvestigate.investigate, postmortemsEnabled: false, preAnswerEnabled: false,
    maxPassMinutes: 1, getCollectionGenerations: () => ({ notes: 4 }),
  }));
  assert.equal(diffCalls, 1, "Voltaire diff still runs for an already-paid investigation past maxPassMinutes");
  assert.equal(rBudget.voltaire.shifts, 1);

  // 6) Postmortem strikes only on item faults (not transient/aborted), and struck-out outcomes never starve older ones behind LIMIT.
  const fPm = fixture(t);
  const insertHurt = (id: string, measuredAt: number) => grade(fPm.workStore.db,id,measuredAt);
  insertHurt("new-poison", START - 1000);
  insertHurt("old-good", START - 2000);
  // Two transient/aborted passes must NOT strike out new-poison before it gets a fair shot.
  const abortedRunner = { async complete() { return { ok: false as const, code: "aborted" as const, error: "host stop", retryable: true, usage: { requests: 1 } }; } };
  await runOvernightThinkingPass(fPm.options({ runner: abortedRunner, voltaireEnabled: false, preAnswerEnabled: false, maxPostmortemsPerRun: 1 }));
  fPm.advance(721 * MINUTE);
  await runOvernightThinkingPass(fPm.options({ runner: abortedRunner, voltaireEnabled: false, preAnswerEnabled: false, maxPostmortemsPerRun: 1 }));
  fPm.advance(721 * MINUTE);
  let pmCalls = 0;
  const pmRunner = {
    async complete<T>(req: { userPrompt: string }) {
      pmCalls += 1;
      if (req.userPrompt.includes("new-poison")) {
        return { ok: false as const, code: "invalid_output" as const, error: "bad json", retryable: false, usage: { requests: 1 } };
      }
      return {
        ok: true as const,
        data: { rootCause: "wrong_skill", diagnosis: "Mismatch", recommendedFix: "Tighten description", confidence: "high" } as T,
        usage: { requests: 1 },
        backend: "host_llm" as const,
      };
    },
  };
  // A terminal invalid output must be skipped before LIMIT on the next pass.
  await runOvernightThinkingPass(fPm.options({ runner: pmRunner, voltaireEnabled: false, preAnswerEnabled: false, maxPostmortemsPerRun: 1 }));
  fPm.advance(721 * MINUTE);
  const rPm3 = await runOvernightThinkingPass(fPm.options({ runner: pmRunner, voltaireEnabled: false, preAnswerEnabled: false, maxPostmortemsPerRun: 1 }));
  assert.equal(rPm3.postmortems.analyzed, 1, "older undiagnosed outcome is not starved by struck-out newer outcome");
  fPm.advance(721 * MINUTE);
  const beforePm4 = pmCalls;
  await runOvernightThinkingPass(fPm.options({ runner: pmRunner, voltaireEnabled: false, preAnswerEnabled: false, maxPostmortemsPerRun: 1 }));
  assert.equal(pmCalls, beforePm4, "pass 4 converges to 0 postmortem calls");

  // 7) Transient provider outage during Voltaire diff never burns item retries: Pass 3 recovers the shift at unchanged generations.
  const fVoltaireOutage = fixture(t);
  fVoltaireOutage.observe(QUESTION, "Bek loves Adidas.", 3);
  let vPass = 1;
  const outageDiffRunner = {
    async complete<T>() {
      if (vPass <= 2) {
        return { ok: false as const, code: "transient_provider" as const, error: "503", retryable: true, usage: { requests: 1 } };
      }
      return {
        ok: true as const,
        data: { shifted: true, shiftType: "updated", summary: "Recovered shift", confidence: "high", priorTruth: "Adidas", newTruth: "Nike" } as T,
        usage: { requests: 1 },
        backend: "host_llm" as const,
      };
    },
  };
  const vProbe = investigator(() => ({ answer: "Bek wears Nike.", confidence: "high" }));
  await runOvernightThinkingPass(fVoltaireOutage.options({
    runner: outageDiffRunner, investigate: vProbe.investigate, postmortemsEnabled: false, preAnswerEnabled: false,
    getCollectionGenerations: () => ({ notes: 4 }),
  }));
  vPass = 2;
  fVoltaireOutage.advance(721 * MINUTE);
  await runOvernightThinkingPass(fVoltaireOutage.options({
    runner: outageDiffRunner, investigate: vProbe.investigate, postmortemsEnabled: false, preAnswerEnabled: false,
    getCollectionGenerations: () => ({ notes: 4 }),
  }));
  vPass = 3;
  fVoltaireOutage.advance(721 * MINUTE);
  const rVoltaireRecovered = await runOvernightThinkingPass(fVoltaireOutage.options({
    runner: outageDiffRunner, investigate: vProbe.investigate, postmortemsEnabled: false, preAnswerEnabled: false,
    getCollectionGenerations: () => ({ notes: 4 }),
  }));
  assert.equal(rVoltaireRecovered.voltaire.shifts, 1, "Voltaire recovers missed shift after 2 transient_provider comparison outages");

  // 8) Deep Thought `busy` stops Voltaire/Pre-Answer without blocking Postmortems in the same pass,
  //    and postmortem `provider_error` advances both the breaker and bounded item retries.
  const fBusyPm = fixture(t);
  fBusyPm.observe(QUESTION, "Bek loves Adidas.", 3);
  grade(fBusyPm.workStore.db,"pm",START - 1000);
  const busyProbe = investigator(() => ({ status: "busy", answer: "", citations: [] }));
  const rBusyPm = await runOvernightThinkingPass(fBusyPm.options({
    runner: pmRunner, investigate: busyProbe.investigate, preAnswerEnabled: false,
    getCollectionGenerations: () => ({ notes: 4 }),
  }));
  assert.equal(rBusyPm.postmortems.analyzed, 1, "Deep Thought busy does not block postmortems");

  const fPmErr = fixture(t);
  grade(fPmErr.workStore.db,"pm",START - 1000);
  let pmErrCalls = 0;
  const pmErrRunner = { async complete() { pmErrCalls += 1; return { ok: false as const, code: "provider_error" as const, error: "400", retryable: false, usage: { requests: 1 } }; } };
  for (let i = 0; i < 3; i++) {
    if (i > 0) fPmErr.advance(721 * MINUTE);
    await runOvernightThinkingPass(fPmErr.options({ runner: pmErrRunner, voltaireEnabled: false, preAnswerEnabled: false }));
    assert.equal(pmErrCalls, Math.min(i + 1, 2));
    assert.equal(summarizeOvernightThinking(fPmErr.dbPath, { agentId: AGENT, responseCohort: "current" }).pendingHurtOutcomes,
      i === 0 ? 1 : 0);
  }
  assert.equal(pmErrCalls, 2, "an ambiguous provider error exhausts its single retry");
});

test("recall-mined Pre-Answers use the host's audience and converge on the saved answer", async t => {
  for (const audience of ["ooda:main", AUDIENCE, undefined]) {
    const f = fixture(t);
    for (const days of [7, 14]) f.recallQuery(QUESTION, START - days * DAY + 60 * MINUTE);
    const probe = investigator(() => ({ answer: "Prepared." }));
    const run = () => runOvernightThinkingPass(f.options({ runner: fakeRunner({}).runner, investigate: probe.investigate,
      voltaireEnabled: false, postmortemsEnabled: false, getCollectionGenerations: () => ({ notes: 9 }),
      resolveRecallAudience: identity => identity.sessionKey === CHANNEL_SESSION ? audience : undefined }));
    assert.equal((await run()).preAnswers.answered, audience ? 1 : 0);
    assert.deepEqual(probe.calls.map(call => call.audienceKey), audience ? [audience] : []);
    f.advance(7 * DAY);
    const second = await run();
    assert.equal(second.preAnswers.skippedFresh, audience ? 1 : 0);
    assert.equal(probe.calls.length, audience ? 1 : 0);
  }
});

test("Voltaire preserves symbols and case while collapsing whitespace", async t => {
  for (const [prior, next, comparisons] of [["-5", "5", 1], ["$5", "€5", 1], ["C++", "C", 1], ["US", "us", 1],
    ["New   York", "New York", 0]] as const) {
    const f = fixture(t);
    f.observe(QUESTION, prior, 1);
    const { runner, calls } = fakeRunner({ voltaire: () => ({ shifted: false, shiftType: "none", confidence: "high", summary: "same", priorTruth: prior, newTruth: next }) });
    const probe = investigator(() => ({ answer: next }));
    const run = () => runOvernightThinkingPass(f.options({ runner, investigate: probe.investigate,
      preAnswerEnabled: false, getCollectionGenerations: () => ({ notes: 2 }) }));
    assert.equal((await run()).voltaire.compared, comparisons, prior);
    f.advance(721 * MINUTE);
    await run();
    assert.equal(probe.calls.length, 1);
    assert.equal(calls.length, comparisons);
  }
});

test("investigation provider outages trip the breaker without spending either item strike", async t => {
  const f = fixture(t);
  f.observe("What is the limit?", "Five", 1);
  f.observe("What is the price?", "Five", 1);
  const codes = ["gateway_timeout", "transient_provider", "lifecycle_reload"] as const;
  let calls = 0;
  const run = () => runOvernightThinkingPass(f.options({ runner: fakeRunner({}).runner,
    investigate: async () => {
      const errorCode = codes[calls++];
      return errorCode ? { status: "failed", errorCode, citations: [] }
        : { status: "complete", answer: "Five", confidence: "high", citations: [{ corpus: "notes", path: "prices", quote: "Five" }] };
    }, maxConsecutiveFailures: 1, getCollectionGenerations: () => ({ notes: 2 }) }));
  for (const code of codes) {
    assert.deepEqual((await run()).errors, ["voltaire:" + code]);
    f.advance(721 * MINUTE);
  }
  assert.equal((await run()).voltaire.investigated, 2);
  f.advance(721 * MINUTE);
  await run();
  assert.equal(calls, 5);
});

test("a channel-only recall window cannot make an older pooled OODA DM observation public", async t => {
  for (const dailyLogChatTypes of [["channel"], ["channel", "direct"], ["channel", "direct", "group"]] as const) {
    const f = fixture(t);
    ensureMemoryCrystalsSchema(f.workStore.db);
    f.recallQuery(QUESTION, START - 10 * DAY, { chatType: "direct", sessionKey: "agent:main:slack:direct:u1" });
    f.observe(QUESTION, SHIFTED.priorTruth, 1, START - 10 * DAY, "ooda:main");
    f.recallQuery(QUESTION, START - DAY);
    const dailyLogDir = join(f.root, "memory");
    const result = await runOvernightThinkingPass(f.options({
      runner: fakeRunner({ voltaire: () => SHIFTED }).runner, lookbackDays: 3,
      investigate: investigator(() => ({ answer: SHIFTED.newTruth })).investigate, getCollectionGenerations: () => ({ notes: 2 }),
      resolveRecallAudience: () => "ooda:main", dailyLogDir, dailyLogChatTypes, dailyLogCorpora: ["notes"],
      postmortemsEnabled: false, preAnswerEnabled: false,
    }));
    const shared = dailyLogChatTypes.length === 3;
    assert.partialDeepStrictEqual(result.voltaire, { shifts: 1, dailyLogNotes: Number(shared), anchors: Number(shared) });
    assert.equal(existsSync(join(dailyLogDir, "2026-11-25.md")), shared);
  }
});

test("publishing postmortems preserves index startup backoff until recovery", async t => {
  const f = fixture(t);
  const { runner, calls } = fakeRunner({ postmortem: () => ({ rootCause: "other", confidence: "high",
    diagnosis: "Bad route.", recommendedFix: "Review the rule." }) });
  const run = (indexUnavailable: boolean) => runOvernightThinkingPass(f.options({ runner, indexUnavailable, ignoreDueAt: true }));
  for (const delay of [15, 30]) {
    grade(f.workStore.db,"hurt-" + delay, START - DAY);
    assert.partialDeepStrictEqual(await run(true), { postmortems: { analyzed: 1 }, nextDueAt: START + delay * MINUTE });
  }
  assert.equal((await run(false)).status, "empty");
  assert.equal((await run(true)).nextDueAt, START + 15 * MINUTE);
  assert.equal(calls.length, 2);
});

test("postmortem attempts survive 200+ terminal inputs, forced reruns and one changed incident", async t => {
  const f = fixture(t), db = f.workStore.db;
  for (let i = 0; i < 210; i++) grade(db,"episode-"+i,START - DAY);
  grade(db,"late",START - 40*DAY);
  db.prepare("UPDATE response_results SET assessed_at=? WHERE id='late'").run(START-100);
  grade(db,"expired",START - 45*DAY);
  grade(db,"legacy",START-DAY);
  ensureOvernightThinkingSchema(db);
  legacyOutcomes(db);
  db.exec(`INSERT INTO memory_outcomes(id,agent_id,signals_json) VALUES ('outcome','main','{"responseEpisodeId":"legacy"}');
    INSERT INTO shortfall_postmortems VALUES ('pm','main','outcome','t','skill','file','other','d','f','high',1,0)`);
  const { runner, calls } = fakeRunner({ postmortem: payload => {
    if (payload.subjectId === "episode-0") return {rootCause:"other",confidence:"high",diagnosis:"ok",recommendedFix:"fix"};
    if (payload.subjectId === "episode-1") return {rootCause:"other",confidence:"high",diagnosis:"",recommendedFix:""};
    return { rootCause:"other",confidence:"low",diagnosis:"uncertain",recommendedFix:"unknown" };
  } });
  const run = (lookbackDays=30) => runOvernightThinkingPass(f.options({ runner, voltaireEnabled:false,preAnswerEnabled:false,
    maxPostmortemsPerRun:0,ignoreDueAt:true,lookbackDays }));
  assert.deepEqual((await run()).postmortems,{ candidates:211, analyzed:1 });
  assert.equal((await run()).postmortems.candidates,0);
  assert.equal(calls.length,211);
  const pending = () => summarizeOvernightThinking(db, { agentId: AGENT, responseCohort: "current" }).pendingHurtOutcomes;
  assert.equal(pending(), 1, "only the expired incident has no terminal attempt");
  db.exec("UPDATE response_results SET input_hash='changed' WHERE id='episode-0'");
  assert.equal(pending(), 2);
  assert.deepEqual((await run()).postmortems,{ candidates:1, analyzed:1 });
  assert.equal(calls.at(-1)?.payload.subjectId,"episode-0");
  assert.equal((await run(0)).postmortems.candidates,1);
  assert.equal(calls.at(-1)?.payload.subjectId,"expired");
  assert.equal((await run(0)).postmortems.candidates,0);
  assert.equal(listShortfallPostmortems(db).length,2);
});

test("postmortems recheck active eligibility after inference and do not cache a stale attempt", async t => {
  const f = fixture(t), db = f.workStore.db;
  memoryHit(db,"run","guide",START-DAY,true);
  grade(db,"failure",START-DAY,"run","correction",false);
  const { runner, calls } = fakeRunner({ postmortem: () => {
    if (calls.length === 1) db.exec("UPDATE response_results SET active=0");
    return {rootCause:"other",confidence:"high",diagnosis:"ok",recommendedFix:"fix"};
  } });
  const run = () => runOvernightThinkingPass(f.options({ runner,voltaireEnabled:false,preAnswerEnabled:false,ignoreDueAt:true }));
  assert.equal((await run()).postmortems.analyzed,0);
  db.exec("UPDATE response_results SET active=1");
  assert.equal((await run()).postmortems.analyzed,1);
  assert.equal((await run()).postmortems.candidates,0);
  assert.equal(calls.length,2);
});

for (const senderKind of ["human", "unknown"]) test(`opt-in response excerpts match visible evidence and recheck freshness (${senderKind})`, async t => {
  const f = fixture(t), db = f.workStore.db;
  const databasePath = join(f.root,"agent.sqlite");
  using transcript = createAgentDatabase(databasePath);
  insertSession(transcript,{ sessionId:"s", chatType:"direct" });
  if (senderKind === "unknown") db.exec(`CREATE TABLE people(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE person_identities(person_id TEXT,provider TEXT,account_scope TEXT,external_id TEXT,is_bot INTEGER);
    INSERT INTO people VALUES('p','active');
    INSERT INTO person_identities VALUES('p','slack','workspace','owner',0)`);
  const user = (content:string) => ({ role:"user",content,__openclaw:{ senderId:"owner",senderIsOwner:false,senderIdentity:{ senderKind },
    transport:{channel:"slack",conversationRef:"conversation-s"} } });
  const messages = [user("Original question"),{role:"assistant",content:"SECRET_DRAFT",openclawDisplayContent:"Visible sk-secretexcerpt123456789",stopReason:"stop"},
    user("No, use Thursday"),{role:"assistant",content:"FOLLOWUP_REPLY",stopReason:"stop"}];
  for (const [i,message] of messages.entries()) {
    transcript.prepare("INSERT INTO transcript_events VALUES(?,?,?,?)").run("s",i+1,JSON.stringify({type:"message",message}),START-DAY+i);
    transcript.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?)").run("s",i,i+1,i);
  }
  const { responseAudit } = resolveConfig({ responseAudit:{enabled:true,senderIds:["owner"]} });
  const reader = new ResponseTranscriptReader(databasePath,AGENT,
    senderKind === "unknown" ? new Set([JSON.stringify(["slack","workspace","owner"])]) : undefined);
  const episode = reader.read("s",responseAudit)!.episodes[0]!;
  reader.close();
  grade(db,episode.id,episode.timestamp,"s","correction",true,"current",episode.inputHash);
  const path = join(f.root, "SKILL.md");
  writeFileSync(path, "---\nname: deploy\ndescription: Deploy services\n---\nDeploy carefully.\n");
  openedSkill(db, path, "s", episode.timestamp);
  db.exec("UPDATE recall_queries SET chat_type='direct'");
  let rewrite = false;
  const { runner, calls } = fakeRunner({ postmortem: payload => {
    if (rewrite) transcript.exec("DELETE FROM session_transcript_active_events WHERE event_seq=3");
    return {rootCause:"other",confidence:"high",diagnosis:payload.feedback ? "Use Thursday" : "ok",recommendedFix:"fix"};
  } });
  const run = (extra:Partial<OvernightThinkingPassOptions>) => runOvernightThinkingPass(f.options({ runner, responseAudit,databasePath,
    ignoreDueAt:true,voltaireEnabled:false,preAnswerEnabled:false,recallChatTypes:["direct"],...extra }));
  await run({});
  await run({includeResponseExcerpts:true,recallChatTypes:["group"]});
  db.exec("UPDATE response_results SET input_hash='stale'");
  await run({includeResponseExcerpts:true});
  assert.equal(calls.length,3);
  for (const call of calls) assert.equal(call.payload.answer,undefined);
  db.prepare("UPDATE response_results SET input_hash=?").run(episode.inputHash);
  if (senderKind === "unknown") {
    db.exec("UPDATE person_identities SET is_bot=NULL");
    await run({includeResponseExcerpts:true,maxExcerptChars:100});
    assert.equal(calls.length, 4);
    assert.equal(calls.at(-1)?.payload.answer, undefined);
    assert.equal(calls.at(-1)?.payload.feedback, undefined);
    db.exec("UPDATE person_identities SET is_bot=0");
  }
  await run({includeResponseExcerpts:true,maxExcerptChars:0});
  assert.equal(calls.at(-1)?.payload.answer,"Visible [redacted]");
  assert.equal(calls.at(-1)?.payload.feedback,"No, use Thursday");
  assert.doesNotMatch(JSON.stringify(calls),/SECRET_DRAFT|secretexcerpt|FOLLOWUP_REPLY/);
  assert.doesNotMatch(JSON.stringify(listShortfallPostmortems(db)),/Visible|No, use Thursday/);
  assert.equal(listShortfallPostmortems(db)[0]?.diagnosis, "Use Thursday");
  assert.equal(db.prepare("SELECT used_excerpts FROM shortfall_postmortems").get()?.used_excerpts, 1);
  const drafts: string[] = [];
  await runStewardSkillsPass({ agentId: AGENT, owner: "test", workStore: f.workStore, now: () => START,
    catalog: [{ name: "deploy", description: "Deploy services", path }], responseCohort: "current",
    allowedChatTypes: ["direct"], enableDescriptionOptimizer: false, enableNewSkills: false, enablePitfallPatches: true,
    minPitfallEvidence: 1, runner: { async complete(req) {
      drafts.push(req.userPrompt);
      return { ok: false, code: "invalid_output", error: "no draft", retryable: false, usage: { requests: 1 } };
    } } });
  assert.equal(drafts.length, 1);
  assert.match(drafts[0]!, /root_cause/);
  assert.doesNotMatch(drafts[0]!, /Thursday/);
  rewrite=true;
  const stale = await run({includeResponseExcerpts:true,maxExcerptChars:22});
  assert.equal(stale.status,"completed",JSON.stringify(stale));
  assert.equal(stale.postmortems.analyzed,0);
  assert.equal(calls.at(-1)?.payload.answer,"Visible [re");
});

test("postmortems retry a timeout once, then converge with declined and low-confidence inputs", async t => {
  const f = fixture(t), db = f.workStore.db;
  for (const id of ["recover", "decline", "low"]) grade(db, id, START - DAY);
  const pending = () => summarizeOvernightThinking(db, { agentId: AGENT, responseCohort: "current" }).pendingHurtOutcomes;
  const calls: string[] = [];
  const runner: Pick<StewardRunner, "complete"> = {
    async complete<T>(req: StewardCompleteRequest<T>) {
      const id = JSON.parse(req.userPrompt).subjectId;
      calls.push(id);
      if (id === "recover" && calls.indexOf(id) === calls.length - 1) {
        return { ok: false, code: "timeout", error: "timed out", retryable: true, usage: { requests: 1 } };
      }
      return { ok: true, data: { rootCause: "other", confidence: id === "low" ? "low" : "high",
        diagnosis: id === "decline" ? "" : "diagnosis", recommendedFix: "fix" } as T, usage: { requests: 1 }, backend: "responses_api" };
    },
  };
  const run = () => runOvernightThinkingPass(f.options({ runner, voltaireEnabled: false, preAnswerEnabled: false, ignoreDueAt: true }));
  assert.equal((await run()).postmortems.candidates, 3);
  assert.equal(pending(), 1);
  assert.deepEqual((await run()).postmortems, { candidates: 1, analyzed: 1 });
  assert.equal(pending(), 0);
  assert.equal((await run()).postmortems.candidates, 0);
  assert.deepEqual(calls.slice(3), ["recover"]);
  db.exec("UPDATE response_results SET input_hash='changed' WHERE id='low'");
  assert.equal(pending(), 1);
  await run();
  assert.equal(calls.length, 5);
  assert.equal(pending(), 0);
});

test("upgrading existing Overnight tables preserves old terminal attempts and defaults excerpt use to off", () => {
  using db = new DatabaseSync(":memory:");
  ensureOvernightThinkingSchema(db);
  db.exec(`ALTER TABLE shortfall_postmortems DROP COLUMN used_excerpts;
    ALTER TABLE shortfall_attempts DROP COLUMN attempts;
    ALTER TABLE shortfall_attempts DROP COLUMN terminal;
    INSERT INTO shortfall_postmortems VALUES ('pm','main','o','t','skill','file','other','d','f','high',1);
    INSERT INTO shortfall_attempts VALUES ('main','o','digest','hash')`);
  ensureOvernightThinkingSchema(db);
  ensureOvernightThinkingSchema(db);
  assert.equal(db.prepare("SELECT used_excerpts FROM shortfall_postmortems").get()?.used_excerpts, 0);
  assert.deepEqual({ ...db.prepare("SELECT attempts,terminal FROM shortfall_attempts").get() }, { attempts: 1, terminal: 1 });
});
