import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { QMDStore } from "@unblocklabs/qmd";
import { DeepThoughtStore } from "../src/deep-thought-store.js";
import { ExpectationsStore } from "../src/expectations-store.js";
import { readFleetCommonsEntries, resolveFleetCommonsConfig, syncFleetCommons, type FleetCommonsEntry } from "../src/fleet-commons.js";
import { createFleetOrganismHub } from "../src/fleet-organism-hub.js";
import {
  aggregateAbLeaderboard, buildNodeBriefSnapshot, buildNodeTelemetrySnapshot, formatPrometheusMetrics,
  pushNodeSnapshot, renderFleetMorningBrief,
} from "../src/fleet-organism.js";
import { openInsideOutStore } from "../src/inside-out-store.js";
import { MemoryCrystalsStore } from "../src/memory-crystals.js";
import { openRecallLedger } from "../src/recall-ledger.js";
import { grade, memoryHit, signalDatabase } from "./helpers/outcome-signals.js";
import { PeopleStore } from "../src/people-store.js";
import { writeRecallBatch, type FallbackSearchEventRecord, type RecallLedgerEvent, type RecallTurnRecord } from "../src/recall-ledger.js";
import { reviewSkillProposal, sha256, upsertSkillProposal } from "../src/skill-proposals-store.js";
import { WorkStore } from "../src/work-store.js";
import { purgeCapable } from "./helpers/purge-capable.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 27);
const IDS = { nodeId: "charizard", agentId: "main", nowMs: NOW, responseCohort: "current" };
const CLIENT = "Acme Confidential";
const PERSON = "Morgan Secretname";
const CHANNEL = "C0123456789";
const PATH = "/home/alice/acme-private.md";
const MESSAGE = "Renewal call was postponed";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "fleet-organism-"));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}

type Exposure = {
  kind: "memory_hit" | "skill" | "person_whisper"; verdict: "helped" | "hurt" | "ignored"; turn?: string;
  delivered?: boolean; opened?: boolean; shortfall?: boolean; at?: number; agentId?: string;
};
function exposures(db: DatabaseSync, recipe: string, rows: readonly Exposure[]) {
  const graded = new Set<string>();
  for (const [index,row] of rows.entries()) {
    const run = recipe + (row.turn ?? String(index)), at = row.at ?? NOW - HOUR + 100;
    const agent = row.agentId ?? "main";
    if (row.kind === "memory_hit") memoryHit(db,run,PATH,at,row.verdict === "helped",agent,recipe);
    if (row.kind === "skill") {
      db.prepare(`INSERT INTO skill_routing_events(event_key,created_at_ms,agent_id,session_id,run_id,mode,candidate_count,
        emitted_json,fresh_json,scores_json,outcome,recipe_hash) VALUES (?,?,?,?,?,'direct',1,?,?,'[]','emitted',?)`)
        .run(run,at,agent,run,run,JSON.stringify([PATH]),JSON.stringify([PATH]),recipe);
      if (row.opened) db.prepare(`INSERT INTO skill_open_events(created_at_ms,agent_id,session_id,run_id,skill_path,tool_name,was_whispered,was_pinned)
        VALUES (?,?,?,?,?,'read',1,1)`).run(at,agent,run,run,PATH);
    }
    if (row.kind === "person_whisper") {
      db.exec("CREATE TABLE IF NOT EXISTS person_whisper_receipts(run_id TEXT,person_id TEXT,injected_at TEXT,recipe_hash TEXT)");
      db.prepare("INSERT INTO person_whisper_receipts VALUES (?,?,?,?)").run(run,PERSON,new Date(at).toISOString(),recipe);
    }
    if (!graded.has(run) && agent === "main") grade(db,run,at,run,row.shortfall || row.verdict === "hurt" ? "correction" : "unknown");
    graded.add(run);
  }
}

const SKILL_PATH = "/home/alice/skills/acme-renewals/SKILL.md";
const replay = (recallGainPp: number) => ({ baselineRecall: 0.5, candidateRecall: 0.5 + recallGainPp / 100, recallGainPp,
  baselineFalseActivation: 0, candidateFalseActivation: 0, falseActivationDeltaPp: 0, criticalRegressions: 0, samplesEvaluated: 10 });

/** Real `skill_proposals` rows written through the Step 4A store, with private text in every free-text column. */
function seedSkillProposals(db: DatabaseSync) {
  const live = (skillName: string, title: string, recallGainPp: number) => ({ agentId: "main", kind: "description_update" as const,
    skillName, skillPath: SKILL_PATH, title, rationale: `${PERSON} asked in ${CHANNEL}`, baseSha256: sha256(MESSAGE),
    proposedDescription: `${CLIENT}: ${MESSAGE}`, proposedContent: `---\ndescription: ${MESSAGE}\n---\n`, replayMetrics: replay(recallGainPp),
    evidence: { sourcePath: PATH }, nowMs: NOW - HOUR });
  upsertSkillProposal(db, live("acme-renewals", `${CLIENT} renewal routing`, 12.4));
  upsertSkillProposal(db, { agentId: "main", kind: "new_skill", skillName: "renewal-playbook", skillPath: "renewal-playbook/SKILL.md",
    title: "Write a renewal playbook", rationale: MESSAGE, proposedContent: `# ${CLIENT} playbook\n`, nowMs: NOW - HOUR });
  const approved = upsertSkillProposal(db, { ...live("acme-pitfalls", "Already approved proposal", 5), kind: "pitfall_patch" }).proposal;
  reviewSkillProposal(db, { id: approved.id, agentId: "main", decision: "approved", reviewedBy: PERSON, nowMs: NOW });
  upsertSkillProposal(db, { ...live("other-agent-skill", "Other agent proposal", 50), agentId: "other-agent" });
}

function richDb(t: TestContext) {
  const path = join(temp(t), "memory.sqlite");
  const people = new PeopleStore(path, { maxOpenTodos: 10, maxBlurbChars: 1_000 });
  const { person: { id: personId } } = people.upsertIdentity({
    provider: "slack", accountScope: CLIENT, externalId: "U0987654321", displayName: PERSON,
  });
  people.close();
  const db = openInsideOutStore(path);
  try {
    openRecallLedger(path).close();
    new MemoryCrystalsStore(db).close();
    new DeepThoughtStore(db).close();
    new WorkStore(db).close();
    const expectations = new ExpectationsStore(db);
    for (const [dedupKey, summary, dueAtMs] of [
      ["late", `${CLIENT}: Review the renewal`, NOW - 1],
      ["soon", "Ship the revised plan", NOW + 2 * HOUR],
      ["tomorrow", "Check the handoff", NOW + 20 * HOUR],
      ["later", "Book the next review", NOW + 26 * HOUR],
      ["kept", "Resolved access request", NOW - HOUR],
      ["broken", "Missed the check-in", NOW - HOUR],
    ] as const) {
      const row = expectations.upsertExpectation({
        agentId: "main", kind: "commitment", sourceKind: "manual", sourceRef: PATH, audienceKey: "workspace",
        chatType: "workspace", summary, expectedState: MESSAGE, subjectPersonId: personId, subjectLabel: PERSON,
        channel: CHANNEL, dueAtMs, nowMs: NOW - 2 * HOUR, dedupKey,
      }).expectation;
      if (dedupKey === "kept" || dedupKey === "broken") {
        expectations.resolveExpectation({ id: row.id, agentId: "main", status: dedupKey, resolvedAtMs: NOW });
      }
    }
    expectations.upsertExpectation({
      agentId: "main", kind: "blocker", sourceKind: "session_steward", sourceRef: PATH, audienceKey: "workspace",
      chatType: "workspace", summary: `${CLIENT} approval`, expectedState: MESSAGE, nowMs: NOW - 1, dedupKey: "blocker:open",
    });
    const closedBlocker = expectations.upsertExpectation({
      agentId: "main", kind: "blocker", sourceKind: "session_steward", sourceRef: PATH, audienceKey: "workspace",
      chatType: "workspace", summary: "Already fixed blocker", expectedState: MESSAGE, nowMs: NOW - 2, dedupKey: "blocker:closed",
    }).expectation;
    expectations.resolveExpectation({ id: closedBlocker.id, agentId: "main", status: "kept", resolvedAtMs: NOW });
    const grade = db.prepare(`INSERT INTO inside_out
      (interaction_id,rubric,session_id,message_id,assistant_id,human_key,sender_id,channel,source,
       target_at,reviewed_at,model,context_trimmed,joy,sadness,fear,anger,disgust,surprise,person_id)
      VALUES (?,'presence','session',?,'main',?,'U0987654321',?,?,?,?,'model',0,0.2,0.1,0.1,0.8,0.1,0.1,?)`);
    for (let i = 1; i <= 3; i++) grade.run(`interaction-${i}`, MESSAGE, PERSON, CHANNEL, PATH, NOW - i, NOW - i, personId);
    db.exec(`CREATE TABLE captains_log_entries (
      id TEXT PRIMARY KEY, agent_id TEXT, captured_at_ms INTEGER, section_hash TEXT, ordinal INTEGER,
      topic TEXT, summary TEXT, blocked INTEGER, resolved_at_ms INTEGER);`);
    const blocker = db.prepare("INSERT INTO captains_log_entries VALUES (?, 'main', ?, 'section', 0, ?, ?, 1, ?)");
    blocker.run("open", NOW - 1, `${CLIENT} approval`, MESSAGE, null);
    blocker.run("closed", NOW - 2, "Already fixed blocker", MESSAGE, NOW);
    seedSkillProposals(db);
    db.prepare(`INSERT INTO work_items (kind,scope,mode,status,strikes,last_error,updated_at)
      VALUES ('crystals',?,'item','quarantined',3,?,?)`).run(PATH, MESSAGE, NOW);
    db.exec("INSERT INTO work_items(kind,scope,mode,status,strikes,updated_at) VALUES ('outcome_ledger','old','run','quarantined',3,1)");
    db.prepare(`INSERT INTO memory_crystals (id,agent_id,tier,title,summary,audience_key,corpora_json,status,input_digest,created_ms,verified_ms)
      VALUES ('one','main','stm',?,?,?,'[]','active','digest',?,?), ('two','main','ltm',?,?,?,'[]','active','digest',?,?)`)
      .run(CLIENT, MESSAGE, CHANNEL, NOW, NOW, PERSON, MESSAGE, CHANNEL, NOW, NOW);
    db.prepare(`INSERT INTO core_memories VALUES ('core','main','crystal_revision','one','memory',?,NULL,?, ?,?)`)
      .run(PATH, MESSAGE, CLIENT, NOW);
    const derived = db.prepare(`INSERT INTO derived_observations
      (id,agent_id,question,question_hash,audience_key,corpora_json,collection_generations_json,answer,confidence,citations_json,
       open_questions_json,status,hit_count,created_at) VALUES (?,'main',?, 'hash',?,'[]','{}',?,'high',?,'[]',?,?,?)`);
    for (const [status, hits] of [["fresh", 3], ["stale", 5]] as const) {
      derived.run(status, CLIENT, CHANNEL, MESSAGE, JSON.stringify([{ source: PATH, quote: MESSAGE }]), status, hits, NOW);
    }
    exposures(db, "actr_v1", [
      { kind: "memory_hit", verdict: "helped", delivered: true },
      { kind: "skill", verdict: "hurt", opened: true, shortfall: true },
      { kind: "memory_hit", verdict: "ignored", at: NOW - 2 * HOUR },
      { kind: "skill", verdict: "helped", agentId: "other-agent" },
      { kind: "skill", verdict: "helped", at: NOW },
    ]);
    exposures(db, `Recipe copied from ${PATH}`, [{ kind: "memory_hit", verdict: "ignored" }]);
  } finally {
    db.close();
  }
  return { path, personId };
}

test("snapshot creation rejects aliases shaped like phone numbers, tokens or Slack IDs", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const snapshot = buildNodeTelemetrySnapshot(db, { ...IDS, nodeId: "node-2026", agentId: "build.main:2" });
    assert.equal(snapshot.nodeId, "node-2026");
    const nodeId = "build-" + "worker".repeat(12);
    assert.throws(() => buildNodeTelemetrySnapshot(db, { ...IDS, nodeId }), /fleet node and agent aliases/u);
    assert.equal(buildNodeTelemetrySnapshot(db, { ...IDS, nodeId, maxAliasLength: 0 }).nodeId, nodeId);
    assert.throws(() => buildNodeTelemetrySnapshot(db, { ...IDS, maxAliasLength: 3 }), /fleet node and agent aliases/u);
    for (const alias of ["2025550123", "202-555-0123", "1.202.555.0123", "sk-fakekey",
      "xoxb-fake-token", "ghp_fakekey", "c0ak9plcpqf", "u0aav2lb402", "d0aav2lb402"]) {
      assert.throws(() => buildNodeTelemetrySnapshot(db, { ...IDS, nodeId: alias }), /fleet node and agent aliases/u, alias);
      assert.throws(() => buildNodeTelemetrySnapshot(db, { ...IDS, agentId: alias }), /fleet node and agent aliases/u, alias);
      assert.throws(() => buildNodeTelemetrySnapshot(db, { ...IDS, maxAliasLength: 0, nodeId: alias }), /fleet node and agent aliases/u, alias);
    }
  } finally { db.close(); }
});

test("telemetry exports only anonymous aggregates from a rich read-only DB", t => {
  const { path, personId } = richDb(t);
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  const telemetry = buildNodeTelemetrySnapshot(db, { ...IDS, sinceHours: 1 });
  assert.deepEqual(telemetry.crystals, { stm: 1, ltm: 1, coreMemories: 1 });
  assert.deepEqual(telemetry.expectations, { open: 5, kept: 2, broken: 1, overdue: 1 });
  assert.deepEqual(telemetry.derivedObservations, { fresh: 1, stale: 1, totalHits: 8 });
  // Pending only, this agent only, labelled by the store's own kinds.
  assert.deepEqual(telemetry.skillProposals, { pending: 2, byKind: { description_update: 1, new_skill: 1 } });
  assert.equal(telemetry.sentimentDriftFlaggedCount, 2);
  assert.equal(telemetry.quarantinedWorkItems, 1);
  assert.equal(telemetry.outcomes.total, 3);
  const actr = telemetry.outcomes.byRecipe.actr_v1;
  assert.deepEqual([actr.total, actr.helped, actr.ignored, actr.hurt, actr.whisperUsedRate, actr.skillOpenRate, actr.shortfallsPer100Turns],
    [2, 1, 0, 1, 1, 1, 50]);
  assert.ok(Object.keys(telemetry.outcomes.byRecipe).some(key => /^[a-f0-9]{64}$/u.test(key)));
  assert.equal(buildNodeTelemetrySnapshot(path, { ...IDS, sinceHours: 0 }).outcomes.total, 4);
  for (const value of [JSON.stringify(telemetry), formatPrometheusMetrics([telemetry])]) {
    for (const secret of [CLIENT, PERSON, personId, CHANNEL, PATH, SKILL_PATH, MESSAGE, "acme-renewals", "renewal-playbook",
      "sourcePath", "citations", "summary"]) {
      assert.ok(!value.includes(secret), `leaked ${secret}`);
    }
  }
  assert.ok(!formatPrometheusMetrics([{ ...telemetry, agentId: personId }, { ...telemetry, nodeId: PATH }]).includes("node="));
});

test("missing files and tables never create or migrate a source DB", t => {
  const path = join(temp(t), "missing.sqlite");
  const empty = buildNodeTelemetrySnapshot(path, IDS);
  const emptyBrief = buildNodeBriefSnapshot(path, IDS);
  assert.equal(empty.outcomes.total, 0);
  assert.equal(emptyBrief.operatorOnly, true);
  assert.equal(emptyBrief.blockers.length, 0);
  assert.equal(existsSync(path), false);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA query_only=ON");
  assert.deepEqual(buildNodeTelemetrySnapshot(db, IDS), empty);
  assert.deepEqual(buildNodeBriefSnapshot(db, IDS), emptyBrief);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema").all(), []);
});

test("Prometheus groups each family once and escapes quotes, slashes and newlines", t => {
  const { path } = richDb(t);
  const first = buildNodeTelemetrySnapshot(path, IDS);
  const second = { ...first, nodeId: 'two"\\\nthree', agentId: "another" };
  const output = formatPrometheusMetrics([first, second]);
  assert.match(output, /\{node="two\\"\\\\\\nthree",agent="another",tier="stm"\} 1\n/u);
  assert.ok(output.endsWith("\n"));
  const helps = new Set<string>(), types = new Set<string>(), closed = new Set<string>();
  let family = "";
  for (const line of output.trimEnd().split("\n")) {
    const help = /^# HELP (\w+) (.+)$/u.exec(line);
    if (help) {
      assert.ok(!helps.has(help[1]));
      helps.add(help[1]);
      continue;
    }
    const type = /^# TYPE (\w+) gauge$/u.exec(line);
    if (type) {
      assert.ok(helps.has(type[1]) && !types.has(type[1]));
      types.add(type[1]);
      continue;
    }
    const sample = /^(\w+)\{[a-z]+="(?:[^"\\\n]|\\["\\n])*"(?:,[a-z]+="(?:[^"\\\n]|\\["\\n])*")*\} \d+(?:\.\d+)?$/u.exec(line);
    assert.ok(sample, line);
    assert.ok(types.has(sample[1]) && !closed.has(sample[1]), line);
    if (sample[1] !== family) { closed.add(family); family = sample[1]; }
  }
  assert.deepEqual(types, helps, "each metric family has both headers");
});

test("three reporting nodes roll up A/B arms using KPI-specific populations", () => {
  const node = (nodeId: string, recipes: Record<string, Exposure[]>) => {
    const db = signalDatabase();
    try {
      for (const [recipe, rows] of Object.entries(recipes)) exposures(db, recipe, rows);
      return buildNodeTelemetrySnapshot(db, { ...IDS, nodeId });
    } finally {
      db.close();
    }
  };
  const snapshots = [
    node("charizard", { actr_v1: [
      { kind: "memory_hit", verdict: "helped", delivered: true, turn: "a", shortfall: true },
      { kind: "skill", verdict: "helped", opened: true, turn: "a" },
      { kind: "person_whisper", verdict: "ignored", turn: "a" },
    ] }),
    node("blastoise", { actr_v1: [
      { kind: "memory_hit", verdict: "ignored", delivered: true },
      { kind: "memory_hit", verdict: "ignored", delivered: true },
      { kind: "memory_hit", verdict: "ignored", delivered: true },
      { kind: "skill", verdict: "ignored", opened: false },
    ], outcome_v1: [{ kind: "skill", verdict: "hurt", opened: true }] }),
    node("venusaur", { emotion_v1: [{ kind: "memory_hit", verdict: "helped", delivered: true }] }),
  ];
  const [actr, emotion, outcome] = aggregateAbLeaderboard(snapshots);
  assert.deepEqual(actr, {
    sinceHours: 24, recipeHash: "actr_v1", total: 7, helped: 0, ignored: 4, hurt: 3,
    whisperUsedRate: 0.25, skillOpenRate: 0.5, shortfallsPer100Turns: 20, interactiveFallbackPer100Turns: null,
    nodeCount: 2, nodes: ["blastoise", "charizard"],
    coverageFromMs: NOW - 24 * HOUR, coverageToMs: NOW,
  });
  assert.deepEqual([emotion.recipeHash, emotion.whisperUsedRate, emotion.skillOpenRate, emotion.nodeCount], ["emotion_v1", 1, null, 1]);
  assert.deepEqual([outcome.recipeHash, outcome.whisperUsedRate, outcome.skillOpenRate, outcome.nodeCount], ["outcome_v1", null, 1, 1]);
});

test("operator brief surfaces only active items, honors due window and limits, and renders all sections", t => {
  const { path, personId } = richDb(t);
  const brief = buildNodeBriefSnapshot(path, { ...IDS, dueSoonHours: 3 });
  assert.equal(brief.operatorOnly, true);
  assert.equal(brief.blockers.length, 1);
  assert.equal(brief.overdueExpectations.length, 1);
  assert.deepEqual(brief.dueSoonExpectations.map(item => item.summary), ["Ship the revised plan"]);
  assert.equal(brief.sentimentDrift.length, 2);
  assert.ok(brief.sentimentDrift.every(item => item.personId === personId));
  // Replay-validated first (recall gain from replay_metrics_json), then unmeasured; approved and other-agent rows never appear.
  assert.deepEqual(brief.skillProposals, [
    { kind: "description_update", skillName: "acme-renewals", title: `${CLIENT} renewal routing`, recallGainPp: 12.4 },
    { kind: "new_skill", skillName: "renewal-playbook", title: "Write a renewal playbook", recallGainPp: null },
  ]);
  assert.deepEqual(brief.quarantinedWorkItems[0], { kind: "crystals", scope: PATH, strikes: 3, lastError: MESSAGE });
  assert.equal(buildNodeBriefSnapshot(path, IDS).dueSoonExpectations.length, 2);
  assert.equal(buildNodeBriefSnapshot(path, { ...IDS, limit: 1 }).skillProposals.length, 1);
  const output = renderFleetMorningBrief([brief], [buildNodeTelemetrySnapshot(path, IDS)]);
  assert.match(output, /1 node reporting.*1 blocker.*1 overdue.*2 drift alerts.*1 quarantined.*2 pending skill approvals/u);
  assert.deepEqual(output.match(/^## .+$/gmu), [
    "## Red Flags", "## Active [BLOCKED] Items by Node", "## Pending Self-Writing Skill Proposals", "## Brightness A/B Lab Leaderboard",
  ]);
  assert.match(output, /Internal · operator only/u);
  assert.match(output, /Quarantined.*3 strikes/u);
  assert.match(output, /Overdue.*Review the renewal/u);
  assert.match(output, /Drift.*recent anger 0\.8/u);
  assert.match(output, /\*\*Acme Confidential approval:/u);
  assert.match(output, /Acme Confidential renewal routing \(description\\_update · acme-renewals\) — 12\.4 pp recall/u);
  assert.match(output, /Write a renewal playbook \(new\\_skill · renewal-playbook\)\n/u);
  assert.match(output, /\| 24h \| actr\\_v1 \| 1 \| 3 \|/u);
  assert.doesNotMatch(output, /Already (fixed|approved)|Other agent proposal|Check the handoff|Book the next review/u);
});

test("real hub authenticates, validates and persists telemetry, Commons, and the separate operator brief", async t => {
  const { path } = richDb(t);
  const telemetry = buildNodeTelemetrySnapshot(path, IDS), brief = buildNodeBriefSnapshot(path, IDS);
  const root = temp(t);
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, "test-hub-token\n");
  const hub = createFleetOrganismHub({ dbPath: join(root, "hub.sqlite"), tokenFile, now: () => NOW });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(async () => { await new Promise<void>((resolve, reject) => hub.close(error => error ? reject(error) : resolve())); });
  const address = hub.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, telemetryUrl = `${base}/api/v1/telemetry`;
  const auth = { Authorization: "Bearer test-hub-token" };
  const post = (route: string, body: unknown, headers: Record<string, string> = auth) => fetch(base + route, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const get = (route: string, headers = auth) => fetch(base + route, { headers });
  assert.deepEqual(await (await fetch(base + "/healthz")).json(), { ok: true, nodes: 0, commonsEntries: 0 });
  assert.equal((await post("/api/v1/telemetry", telemetry, {})).status, 401);
  assert.equal((await get("/api/v1/ab-leaderboard", { Authorization: "Bearer same-lengthxx" })).status, 401);
  await pushNodeSnapshot(telemetry, { endpoint: telemetryUrl, apiKeyFile: tokenFile });
  for (const invalid of [
    { ...telemetry, personId: "forbidden" },
    { ...telemetry, nodeId: "/home/alice/node" },
    { ...telemetry, outcomes: { ...telemetry.outcomes, byRecipe: { [CLIENT]: telemetry.outcomes.byRecipe.actr_v1 } } },
    { ...telemetry, crystals: { ...telemetry.crystals, summary: MESSAGE } },
    { ...telemetry, skillProposals: { pending: 1, byKind: { [CHANNEL]: 1 } } },
    brief,
  ]) assert.equal((await post("/api/v1/telemetry", invalid)).status, 400);
  await pushNodeSnapshot({ ...telemetry, collectedAtMs: NOW + 1, quarantinedWorkItems: 2 }, { endpoint: telemetryUrl, apiKey: "test-hub-token" });
  await assert.rejects(pushNodeSnapshot(telemetry, { endpoint: telemetryUrl, apiKeyFile: tokenFile }), /HTTP 409/u,
    "an older snapshot never overwrites a newer one, and says so");
  const metrics = await fetch(base + "/metrics");
  assert.equal(metrics.status, 200);
  assert.match(metrics.headers.get("content-type") ?? "", /text\/plain; version=0\.0\.4/u);
  const scrape = await metrics.text();
  assert.match(scrape, /unblock_memory_quarantined_work_items\{node="charizard",agent="main"\} 2/u);
  const leaderboard = await get("/api/v1/ab-leaderboard");
  assert.equal(leaderboard.status, 200);
  assert.partialDeepStrictEqual(await leaderboard.json(), [{ recipeHash: "actr_v1", nodes: ["charizard"] }]);

  // Commons speaks the Step 4B FleetCommonsEntry contract, hygiene-checked by validateFleetCommonsEntry.
  const entry: FleetCommonsEntry = { id: "recall-practice", revision: 2, category: "procedure", title: "Recall practice",
    body: "Deduplicate before reranking.", tags: ["retrieval"], severity: "info", updatedAt: NOW };
  assert.equal((await post("/api/v1/commons", entry)).status, 200);
  for (const body of ["token = 'synthetic-secret'", "Do not include <@U0123456789>", "reader@example.test", "/Users/alice/workspace"]) {
    const rejected = await post("/api/v1/commons", { ...entry, body });
    assert.equal(rejected.status, 400, body);
    assert.ok(((await rejected.json()) as { reasons: string[] }).reasons.every(reason => reason.startsWith("body: ")), body);
  }
  for (const invalid of [{ ...entry, kind: "practice" }, { ...entry, category: "gossip" }, { ...entry, status: "deleted" }, { ...entry, revision: 0 }]) {
    assert.equal((await post("/api/v1/commons", invalid)).status, 400, JSON.stringify(invalid));
  }
  assert.equal((await post("/api/v1/commons", { ...entry, revision: 1, body: "Older advice." })).status, 409, "revisions never go backwards");
  const commons = await get("/api/v1/commons");
  assert.equal(commons.status, 200);
  assert.deepEqual(await commons.json(), { entries: [entry] });
  const tag = commons.headers.get("etag");
  assert.ok(tag);
  const cached = await fetch(base + "/api/v1/commons", { headers: { ...auth, "If-None-Match": `"old-value", W/${tag}` } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), "");

  // End to end: a node's syncFleetCommons consumes the hub feed verbatim (bearer auth + ETag) into its cache and projection.
  const nodeCache = join(root, "node.sqlite");
  const projections: string[][] = [];
  const store = await purgeCapable({ async syncProjectedCollection(_collection: string, docs: Iterable<{ path: string }>) {
    projections.push([...docs].map(doc => doc.path));
    return { upserted: 1, unchanged: 0, retracted: 0, embedded: 0, generation: 1 };
  } } as Pick<QMDStore, "syncProjectedCollection">);
  const nodeConfig = { ...resolveFleetCommonsConfig(undefined), enabled: true, endpoint: `${base}/api/v1/commons`, apiKeyFile: tokenFile };
  assert.partialDeepStrictEqual(await syncFleetCommons({ config: nodeConfig, storePath: nodeCache, store }),
    { status: "synced", count: 1, changed: true, rejected: [] });
  assert.deepEqual(readFleetCommonsEntries(nodeCache), [entry]);
  assert.deepEqual(projections, [["recall-practice/2"]]);
  assert.partialDeepStrictEqual(await syncFleetCommons({ config: nodeConfig, storePath: nodeCache, store }),
    { status: "not_modified", changed: false });

  assert.equal((await post("/api/v1/commons", { ...entry, status: "retired" })).status, 200);
  const updated = await fetch(base + "/api/v1/commons", { headers: { ...auth, "If-None-Match": tag } });
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { entries: [] });
  assert.partialDeepStrictEqual(await syncFleetCommons({ config: nodeConfig, storePath: nodeCache, store }),
    { status: "synced", count: 0, changed: true });
  assert.deepEqual(readFleetCommonsEntries(nodeCache), [], "a retired hub entry leaves every node on its next sync");

  const briefUrl = `${base}/api/v1/brief`;
  const abort = new AbortController();
  abort.abort(new Error("cancel before POST"));
  await assert.rejects(pushNodeSnapshot(brief, { endpoint: briefUrl, apiKeyFile: tokenFile, signal: abort.signal }), /cancel before POST/u);
  await pushNodeSnapshot(brief, { endpoint: briefUrl, apiKeyFile: tokenFile });
  assert.equal((await fetch(briefUrl)).status, 401);
  const markdown = await get("/api/v1/brief?format=markdown");
  assert.equal(markdown.status, 200);
  assert.equal(markdown.headers.get("cache-control"), "no-store");
  assert.match(await markdown.text(), /Fleet Morning Brief[\s\S]*Acme Confidential approval[\s\S]*Brightness A\/B Lab Leaderboard/u);
  assert.partialDeepStrictEqual(await (await get("/api/v1/brief")).json(), { operatorOnly: true, briefs: [brief] });
  assert.deepEqual(await (await fetch(base + "/healthz")).json(), { ok: true, nodes: 1, commonsEntries: 0 });
  const publicScrape = await (await fetch(base + "/metrics")).text();
  for (const secret of [CLIENT, MESSAGE, PATH]) assert.ok(!publicScrape.includes(secret));
});


/* ───────────── Fallback-search telemetry: snapshot, Prometheus and leaderboard ───────────── */

type TurnSpec = Partial<RecallTurnRecord> & { count?: number };
type SearchSpec = Partial<FallbackSearchEventRecord> & { count?: number };
/** A node ledger whose local rows deliberately carry private text: previews, paths and session keys. */
function fallbackLedger(t: TestContext, turns: readonly TurnSpec[], searches: readonly SearchSpec[] = []) {
  const path = join(temp(t), "unblock-memory.sqlite");
  let n = 0;
  const scope = { agentId: IDS.agentId, sessionKey: `agent:main:slack:channel:${CHANNEL}`, sessionId: "s-private", runId: "run-private",
    createdAtMs: NOW - HOUR, turnSource: "interactive", whispererState: "injected", recipeHash: "brightness:actr_v1" } as const;
  writeRecallBatch(path, [
    ...turns.flatMap(({ count = 1, ...spec }) => Array.from({ length: count }, (): RecallLedgerEvent => ({ kind: "turn",
      record: { ...scope, eventKey: `turn-${n++}`, injectedPaths: [PATH], ...spec } }))),
    ...searches.flatMap(({ count = 1, ...spec }) => Array.from({ length: count }, (): RecallLedgerEvent => ({ kind: "fallback_search",
      record: { ...scope, eventKey: `search-${n++}`, tool: "memory_search", resultCount: 1,
        queryPreview: `What did ${PERSON} say about the ${CLIENT} renewal?`, whispererPaths: [PATH], resultPaths: [PATH], ...spec } }))),
  ], { nowMs: NOW });
  return path;
}

test("fallback-search telemetry exports enum-labelled counts only: no query text, paths, session keys or private recipes", t => {
  const path = fallbackLedger(t, [
    { count: 3 }, { count: 1, whispererState: "skipped" }, { count: 2, turnSource: "cron", whispererState: "not_run" },
    { count: 4, recipeHash: `${CLIENT} arm` }, { count: 9, createdAtMs: NOW - 48 * HOUR },
  ], [
    { count: 2 }, { tool: "memory_get" }, { turnSource: "cron", whispererState: "not_run", count: 3 },
    { recipeHash: `${CLIENT} arm`, whispererState: "skipped" },
  ]);
  const snapshot = buildNodeTelemetrySnapshot(path, IDS);
  const fallback = snapshot.fallbackSearch!;
  assert.deepEqual(fallback.turnsBySource, { interactive: 8, cron: 2, subagent: 0 }, "the 48h-old turns sit outside the 24h window");
  assert.deepEqual(fallback.turnsBySourceAndState?.interactive, { injected: 7, skipped: 1, not_run: 0 });
  assert.deepEqual(fallback.fallbackPer100TurnsBySourceAndState?.cron, { injected: null, skipped: null, not_run: 150 });
  assert.deepEqual(fallback.searches.interactive.memory_search, { injected: 2, skipped: 1, not_run: 0 });
  assert.deepEqual(fallback.searches.interactive.memory_get, { injected: 1, skipped: 0, not_run: 0 });
  assert.deepEqual(fallback.searches.cron.memory_search, { injected: 0, skipped: 0, not_run: 3 });
  assert.deepEqual(fallback.fallbackPer100TurnsBySource, { interactive: 37.5, cron: 150, subagent: null });
  const hashed = createHash("sha256").update(`${CLIENT} arm`).digest("hex");
  assert.deepEqual(Object.keys(fallback.byRecipe).sort(), ["brightness:actr_v1", hashed].sort());
  assert.deepEqual(fallback.byRecipe["brightness:actr_v1"]!.fallbackPer100TurnsBySource, { interactive: 50, cron: 150, subagent: null });
  assert.deepEqual(fallback.byRecipe[hashed]!.turnsBySource, { interactive: 4, cron: 0, subagent: 0 });

  const metrics = formatPrometheusMetrics([snapshot]);
  const node = 'node="charizard",agent="main"';
  for (const name of ["turns_total", "fallback_searches_total", "fallback_searches_per_100_turns", "turns_by_state_total",
    "fallback_searches_per_100_turns_by_state"]) {
    assert.match(metrics, new RegExp(`^# HELP unblock_memory_${name} .*rolling collection window\\.$`, "mu"));
    assert.ok(metrics.includes(`# TYPE unblock_memory_${name} gauge\n`));
  }
  for (const line of [
    `unblock_memory_turns_total{${node},recipe="brightness:actr_v1",turn_source="interactive"} 4`,
    `unblock_memory_turns_total{${node},recipe="brightness:actr_v1",turn_source="cron"} 2`,
    `unblock_memory_turns_total{${node},recipe="${hashed}",turn_source="interactive"} 4`,
    `unblock_memory_fallback_searches_total{${node},recipe="brightness:actr_v1",turn_source="interactive",tool="memory_search",whisperer_state="injected"} 2`,
    `unblock_memory_fallback_searches_total{${node},recipe="brightness:actr_v1",turn_source="interactive",tool="memory_get",whisperer_state="injected"} 1`,
    `unblock_memory_fallback_searches_total{${node},recipe="brightness:actr_v1",turn_source="cron",tool="memory_search",whisperer_state="not_run"} 3`,
    `unblock_memory_fallback_searches_per_100_turns{${node},recipe="brightness:actr_v1",turn_source="interactive"} 50`,
    `unblock_memory_fallback_searches_per_100_turns{${node},recipe="${hashed}",turn_source="interactive"} 25`,
    `unblock_memory_turns_by_state_total{${node},recipe="brightness:actr_v1",turn_source="interactive",whisperer_state="injected"} 3`,
    `unblock_memory_turns_by_state_total{${node},recipe="brightness:actr_v1",turn_source="interactive",whisperer_state="skipped"} 1`,
    `unblock_memory_turns_by_state_total{${node},recipe="${hashed}",turn_source="interactive",whisperer_state="skipped"} 0`,
    `unblock_memory_fallback_searches_per_100_turns_by_state{${node},recipe="brightness:actr_v1",turn_source="cron",whisperer_state="not_run"} 150`,
    `unblock_memory_fallback_searches_per_100_turns_by_state{${node},recipe="brightness:actr_v1",turn_source="interactive",whisperer_state="skipped"} 0`,
  ]) assert.ok(metrics.includes(`${line}\n`), line);
  assert.doesNotMatch(metrics, /fallback_searches_per_100_turns\{[^}]*turn_source="subagent"\}/u, "no turns: no rate sample");
  assert.doesNotMatch(metrics, new RegExp(`fallback_searches_per_100_turns_by_state\\{[^}]*recipe="${hashed}"[^}]*whisperer_state="skipped"`, "u"));
  for (const leaked of [CLIENT, PERSON, PATH, CHANNEL, "qmd://", "s-private", "run-private", "renewal"]) {
    assert.ok(!JSON.stringify(snapshot).includes(leaked), `snapshot leaks ${leaked}`);
    assert.ok(!metrics.includes(leaked), `metrics leak ${leaked}`);
  }
  // The leaderboard weights interactive searches by interactive turns.
  const actr = aggregateAbLeaderboard([snapshot]).find(row => row.recipeHash === "brightness:actr_v1")!;
  assert.equal(actr.interactiveFallbackPer100Turns, 50);
});

test("fallbackSearch stays optional: older ledgers omit it and hand-built off-enum rows never become labels", t => {
  const path = join(temp(t), "unblock-memory.sqlite");
  writeRecallBatch(path, [], { nowMs: NOW, prune: true }); // a current ledger (tables exist) with no rows
  const current = buildNodeTelemetrySnapshot(path, IDS);
  assert.deepEqual(current.fallbackSearch?.turnsBySource, { interactive: 0, cron: 0, subagent: 0 });
  const legacy = new DatabaseSync(path);
  try { legacy.exec("DROP TABLE recall_turns; DROP TABLE fallback_search_events"); } finally { legacy.close(); }
  assert.equal("fallbackSearch" in buildNodeTelemetrySnapshot(path, IDS), false, "a pre-telemetry ledger posts the 0.23.6 shape");
  assert.equal("fallbackSearch" in buildNodeTelemetrySnapshot(join(temp(t), "missing.sqlite"), IDS), false);

  const forged = structuredClone(current) as unknown as { fallbackSearch: { byRecipe: Record<string, unknown> } };
  const row = (extra: Record<string, unknown>) => ({ ...structuredClone(current.fallbackSearch!), byRecipe: undefined, ...extra });
  forged.fallbackSearch.byRecipe = {
    [PATH]: row({}), // a private recipe label
    "brightness:actr_v1": row({ turnsBySource: { interactive: 1, [PERSON]: 7 }, searches: { [CHANNEL]: { memory_search: { injected: 3 } } } }),
  };
  const metrics = formatPrometheusMetrics([forged as unknown as typeof current]);
  assert.ok(metrics.includes('unblock_memory_turns_total{node="charizard",agent="main",recipe="brightness:actr_v1",turn_source="interactive"} 1\n'));
  for (const leaked of [PATH, PERSON, CHANNEL]) assert.ok(!metrics.includes(leaked), leaked);
});

test("the leaderboard weights interactive fallback rates by interactive turns and ignores automated turns", t => {
  const node = (nodeId: string, turns: number, searches: number, cron = 0) => {
    const path = fallbackLedger(t, [{ count: turns }, { count: cron, turnSource: "cron" }],
      [{ count: searches }, { count: 50, turnSource: "cron" }]);
    return buildNodeTelemetrySnapshot(path, { ...IDS, nodeId });
  };
  // 1 / 10 and 9 / 30: the pooled rate is 10 / 40 = 25 per 100, not the unweighted mean (20).
  const [row] = aggregateAbLeaderboard([node("charizard", 10, 1, 100), node("blastoise", 30, 9)]);
  assert.deepEqual([row!.recipeHash, row!.interactiveFallbackPer100Turns, row!.nodes, row!.total],
    ["brightness:actr_v1", 25, ["blastoise", "charizard"], 0]);
  // Outcomes-only snapshots (0.23.6 nodes) keep null.
  const db = signalDatabase();
  try {
    exposures(db, "actr_v1", [{ kind: "memory_hit", verdict: "helped", delivered: true }]);
    assert.equal(aggregateAbLeaderboard([buildNodeTelemetrySnapshot(db, IDS)])[0]!.interactiveFallbackPer100Turns, null);
  } finally { db.close(); }
});

test("rolling upgrade: a strict v0.23.6-style hub rejecting fallbackSearch gets ONE retry without it; real 400s still fail", async t => {
  const path = join(temp(t), "unblock-memory.sqlite");
  writeRecallBatch(path, [], { nowMs: NOW, prune: true });
  const upgraded = buildNodeTelemetrySnapshot(path, IDS);
  assert.ok(upgraded.fallbackSearch, "a 0.23.7 node posts fallbackSearch");
  const { fallbackSearch: _omitted, ...legacyShape } = upgraded;
  const bodies: Record<string, unknown>[] = [];
  let respond: (body: Record<string, unknown>) => number = () => 200;
  const hub = createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      response.writeHead(respond(body)).end();
    });
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(async () => { await new Promise<void>((resolve, reject) => hub.close(error => error ? reject(error) : resolve())); });
  const address = hub.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/api/v1/telemetry`;
  const push = async (snapshot: typeof upgraded, status: (body: Record<string, unknown>) => number) => {
    bodies.length = 0;
    respond = status;
    return pushNodeSnapshot(snapshot, { endpoint, apiKey: "test-hub-token" });
  };

  // v0.23.6 hub: unknown fields are a 400; the retry carries every other metric, unchanged.
  await push(upgraded, body => "fallbackSearch" in body ? 400 : 200);
  assert.equal(bodies.length, 2, "exactly one retry");
  assert.ok("fallbackSearch" in bodies[0]!);
  assert.deepEqual(bodies[1], JSON.parse(JSON.stringify(legacyShape)), "the retry is the snapshot minus fallbackSearch");
  assert.ok(upgraded.fallbackSearch, "the caller's snapshot is not mutated");
  // An upgraded hub accepts the first post: no retry.
  await push(upgraded, () => 200);
  assert.equal(bodies.length, 1);
  // A real 400 without fallbackSearch is never retried.
  await assert.rejects(push(legacyShape, () => 400), /HTTP 400/u);
  assert.equal(bodies.length, 1);
  // A 400 the retry cannot fix still fails, after exactly one retry.
  await assert.rejects(push(upgraded, () => 400), /HTTP 400/u);
  assert.equal(bodies.length, 2);
  // Non-400 rejections (stale snapshot, auth) are never retried.
  await assert.rejects(push(upgraded, () => 409), /HTTP 409/u);
  assert.equal(bodies.length, 1);
});
