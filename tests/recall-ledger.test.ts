import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, mkdtempDisposable, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { DiscoveryCandidate, QMDStore } from "@unblocklabs/qmd";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "../src/config.js";
import { DEFAULTS } from "../src/defaults.js";
import { MEMORY_DATABASE, openMemoryDatabase } from "../src/memory-database.js";
import { QmdMemoryManager } from "../src/manager.js";
import { memoryPassageId, searchMemory, type RecallCandidateTrace } from "../src/memory-search.js";
import { registerMemoryWhisperer } from "../src/memory-whisperer.js";
import type { WhispererContribution } from "../src/whisperer-prompt.js";
import { registerUnblockMemory } from "../src/plugin.js";
import { runSqliteWrite } from "../src/sqlite-write-lane.js";
import {
  createRecallWorkerHandler,
  openRecallLedger,
  parseDailyFilenameDateMs,
  purgeRecallPerson,
  RECALL_LEDGER_SCHEMA_VERSION,
  RecallLedgerWriter,
  summarizeFallbackSearchMetrics,
  writeRecallBatch,
  type FallbackSearchEventRecord,
  type RecallLedgerEvent,
  type RecallQueryRecord,
  type RecallTurnRecord,
} from "../src/recall-ledger.js";
import { projectSessionDocument, sessionContextSpans } from "../src/session-projector.js";
import type { QmdMemoryRuntime } from "../src/runtime.js";
import { resolveSources } from "../src/sources.js";
import type { CorpusMemorySearchResult } from "../src/contracts.js";

const tempDir = () => mkdtemp(join(tmpdir(), "recall-ledger-"));

function sampleQuery(overrides: Partial<RecallQueryRecord> = {}): RecallQueryRecord {
  const leaf = "Bek only wears Yeezys now.";
  const now = Date.now();
  return {
    eventKey: "whisperer:sess-1:msg-1",
    createdAtMs: now,
    agentId: "bill",
    source: "whisperer",
    sessionId: "sess-1",
    sessionKey: "agent:bill:slack:channel:c1",
    runId: "run-1",
    provider: "slack",
    accountId: "default",
    senderId: "U123",
    channelId: "c1",
    threadId: "1712.01",
    chatType: "channel",
    lexQuery: "Bek shoes Yeezys",
    vecQuery: "What shoes does Bek wear?",
    queryFallback: false,
    corpora: ["memory", "sessions"],
    rankingMode: "decision",
    decisionModel: "liquid/d1.2-ultra",
    minUsefulness: 0.7,
    outcome: "emitted",
    hits: [
      {
        rawLeafId: memoryPassageId(leaf),
        passageId: memoryPassageId(leaf),
        docHash: createHash("sha256").update(`# Daily\n${leaf}`).digest("hex"),
        qmdSeq: 2,
        chunkPos: 8,
        chunkLen: leaf.length,
        corpus: "memory",
        sourcePath: "qmd://source-1/2026-11-20.md",
        startLine: 2,
        endLine: 2,
        observedAtMs: Date.UTC(2026, 10, 20),
        observedAtBasis: "filename_date",
        retrievalRank: 1,
        retrievalScore: 0.082,
        usefulnessScore: 0.94,
        disposition: "emitted",
        finalRank: 1,
      },
    ],
    ...overrides,
  };
}

test("resolveConfig and openclaw.plugin.json manifest declare recallLedger with defaults.json alignment", async () => {
  const defaults = resolveConfig({});
  const fallback = {
    fallbackPreviewMaxChars: DEFAULTS.recallLedger.defaultFallbackPreviewMaxChars,
    turnContextTtlMs: DEFAULTS.recallLedger.defaultTurnContextTtlMs, maxTurnContexts: DEFAULTS.recallLedger.defaultMaxTurnContexts,
    maxBusyRetries: DEFAULTS.recallLedger.maxBusyRetries,
  };
  const queue = { maxQueueSize: DEFAULTS.recallLedger.maxQueueSize, shutdownTimeoutMs: DEFAULTS.recallLedger.shutdownTimeoutMs, ...fallback };
  assert.deepEqual(defaults.recallLedger, { enabled: false, retentionDays: DEFAULTS.recallLedger.defaultRetentionDays, ...queue });

  const enabled = resolveConfig({ recallLedger: { enabled: true, retentionDays: 30 } });
  assert.deepEqual(enabled.recallLedger, { enabled: true, retentionDays: 30, ...queue });
  // `0` = unbounded queue / drain-all shutdown, forwarded to the writer as-is.
  assert.deepEqual(resolveConfig({ recallLedger: { maxQueueSize: 0, shutdownTimeoutMs: 0 } }).recallLedger,
    { enabled: false, retentionDays: DEFAULTS.recallLedger.defaultRetentionDays, maxQueueSize: 0, shutdownTimeoutMs: 0, ...fallback });
  // `0` = unlimited preview / never-expiring turn contexts / unlimited turn contexts / unlimited busy retries.
  assert.deepEqual(resolveConfig({ recallLedger: { fallbackPreviewMaxChars: 0, turnContextTtlMs: 0, maxTurnContexts: 0, maxBusyRetries: 0 } }).recallLedger,
    { enabled: false, retentionDays: DEFAULTS.recallLedger.defaultRetentionDays, maxQueueSize: DEFAULTS.recallLedger.maxQueueSize,
      shutdownTimeoutMs: DEFAULTS.recallLedger.shutdownTimeoutMs, fallbackPreviewMaxChars: 0, turnContextTtlMs: 0, maxTurnContexts: 0, maxBusyRetries: 0 });
  for (const field of ["fallbackPreviewMaxChars", "turnContextTtlMs", "maxTurnContexts", "maxBusyRetries"]) {
    for (const bad of [-1, 1.5, "10", null]) {
      assert.throws(() => resolveConfig({ recallLedger: { [field]: bad } }), new RegExp(`recallLedger\\.${field}`));
    }
  }

  assert.throws(() => resolveConfig({ recallLedger: { enabled: "yes" } }), /boolean/);
  assert.throws(() => resolveConfig({ recallLedger: { enabled: null } }), /boolean/);
  // `0` = never auto-prune (matches the manifest's `minimum: 0`); the old 3650-day ceiling is gone.
  assert.deepEqual(resolveConfig({ recallLedger: { retentionDays: 0 } }).recallLedger, { enabled: false, retentionDays: 0, ...queue });
  assert.equal(resolveConfig({ recallLedger: { retentionDays: 10_000 } }).recallLedger.retentionDays, 10_000);
  for (const retentionDays of [null, -1, 1.5, "30"]) {
    assert.throws(() => resolveConfig({ recallLedger: { retentionDays } }), /recallLedger\.retentionDays/);
  }
  assert.throws(() => resolveConfig({ recallLedger: { bogus: true } }), /recallLedger has unknown property: bogus/);

  const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8")) as {
    configSchema: { properties: { recallLedger?: { additionalProperties: boolean; properties: Record<string, unknown> } } };
  };
  assert.ok(manifest.configSchema.properties.recallLedger);
  assert.equal(manifest.configSchema.properties.recallLedger.additionalProperties, false);
  assert.ok("enabled" in manifest.configSchema.properties.recallLedger.properties);
  assert.ok("retentionDays" in manifest.configSchema.properties.recallLedger.properties);
  assert.ok("maxQueueSize" in manifest.configSchema.properties.recallLedger.properties);
  assert.ok("shutdownTimeoutMs" in manifest.configSchema.properties.recallLedger.properties);
  for (const field of ["fallbackPreviewMaxChars", "turnContextTtlMs", "maxTurnContexts"]) {
    assert.deepEqual((manifest.configSchema.properties.recallLedger.properties[field] as { minimum?: number }).minimum, 0, field);
  }
});

test("an existing v1 ledger self-heals the additive Brightness and retention indexes on open", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const indexes = ["idx_recall_hits_path_time", "idx_skill_routing_time", "idx_skill_open_time"];
    openRecallLedger(dbPath).close();
    const legacy = new DatabaseSync(dbPath);
    try { for (const name of indexes) legacy.exec(`DROP INDEX ${name}`); } finally { legacy.close(); }
    const db = openRecallLedger(dbPath);
    try {
      for (const name of indexes) assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name), name);
      const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)).join("\n");
      assert.match(plan("SELECT hit_at_ms FROM recall_hits WHERE source_path='a' AND hit_at_ms BETWEEN 1 AND 2"), /idx_recall_hits_path_time/);
      assert.match(plan("DELETE FROM skill_routing_events WHERE created_at_ms < 5"), /idx_skill_routing_time/);
      assert.match(plan("DELETE FROM skill_open_events WHERE created_at_ms < 5"), /idx_skill_open_time/);
    } finally { db.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("openRecallLedger migrates a populated v1 database without losing hits and rejects unknown versions", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    writeRecallBatch(dbPath, [{ kind: "query", record: sampleQuery({ eventKey: "legacy" }) }]);
    const legacy = new DatabaseSync(dbPath);
    try {
      const { sql } = legacy.prepare("SELECT sql FROM sqlite_schema WHERE name='recall_hits'").get()!;
      legacy.exec(`ALTER TABLE recall_hits RENAME TO old_recall_hits;
        ${String(sql).replace("'unjudged_deadline', ", "")};
        INSERT INTO recall_hits SELECT * FROM old_recall_hits; DROP TABLE old_recall_hits;`);
      legacy.exec(`ALTER TABLE recall_queries DROP COLUMN input_tokens;
        ALTER TABLE recall_queries DROP COLUMN output_tokens;
        ALTER TABLE recall_hits DROP COLUMN pre_brightness_rank;
        ALTER TABLE recall_hits DROP COLUMN brightness_score;
        ALTER TABLE recall_hits DROP COLUMN brightness_boost;
        ALTER TABLE recall_hits DROP COLUMN emotion_salience;
        ALTER TABLE recall_hits DROP COLUMN emotion_bonus;
        DROP TABLE skill_routing_events; DROP TABLE skill_open_events;
        UPDATE memory_schema SET version = 1 WHERE component = 'recall_ledger'`);
    } finally { legacy.close(); }
    const record = sampleQuery({ eventKey: "new", inputTokens: 80, outputTokens: 0 });
    record.hits = [{ ...record.hits[0]!, disposition: "unjudged_deadline", preBrightnessRank: 2, brightnessScore: 0.25, brightnessBoost: 0.03,
      emotionSalience: 0.8, emotionBonus: -0.04 }];
    writeRecallBatch(dbPath, [{ kind: "query", record }]);
    const db = openRecallLedger(dbPath);
    try {
      const storage = db.prepare("SELECT version FROM memory_schema WHERE component = 'storage'").get();
      const ledger = db.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'").get();
      assert.equal(storage?.version, 1);
      assert.equal(RECALL_LEDGER_SCHEMA_VERSION, 1, "additive-only changes keep v1 so a v0.16.0 rollback still opens the ledger");
      assert.equal(ledger?.version, 1);
      for (const table of ["skill_routing_events", "skill_open_events"]) {
        assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table), `${table} healed on open`);
      }
      assert.deepEqual(db.prepare(`SELECT event_key, input_tokens, output_tokens, disposition FROM recall_queries q
        JOIN recall_hits h ON h.query_id = q.id ORDER BY q.id`).all().map(Object.values),
        [["legacy", null, null, "emitted"], ["new", 80, 0, "unjudged_deadline"]]);
      assert.deepEqual(db.prepare(`SELECT event_key, pre_brightness_rank, brightness_score, brightness_boost, emotion_salience,
        emotion_bonus FROM recall_hits h JOIN recall_queries q ON q.id = h.query_id ORDER BY q.id`).all().map(Object.values),
        [["legacy", null, null, null, null, null], ["new", 2, 0.25, 0.03, 0.8, -0.04]]);
      db.prepare("UPDATE memory_schema SET version = 99 WHERE component = 'recall_ledger'").run();
    } finally {
      db.close();
    }
    assert.throws(() => openRecallLedger(dbPath), /Unsupported recall_ledger schema version: 99/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the writer upgrades unstamped v1 exposure tables and preserves historical recipes on reopen", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-recipes-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const now = Date.now();
  const events = (eventKey: string, recipeHash?: string) => [
    { kind: "query", record: sampleQuery({ eventKey, createdAtMs: now, recipeHash }) },
    { kind: "skill_routing", record: { eventKey, createdAtMs: now, agentId: "bill", mode: "direct",
      candidateCount: 1, emitted: ["/skills/a/SKILL.md"], fresh: ["/skills/a/SKILL.md"], scores: [], outcome: "emitted", recipeHash } },
  ] as const;
  const tables = ["recall_queries", "skill_routing_events"];
  writeRecallBatch(dbPath, events("legacy"));
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec("ALTER TABLE skill_routing_events DROP COLUMN fresh_json");
    const hasRecipe = legacy.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='recipe_hash'");
    for (const table of tables) {
      if (hasRecipe.get(table)) legacy.exec(`ALTER TABLE ${table} DROP COLUMN recipe_hash`);
    }
  } finally { legacy.close(); }

  const writer = new RecallLedgerWriter();
  for (const event of [...events("a", "recipe-a"), ...events("b", "recipe-b"), ...events("blank", " \t ")]) {
    writer.enqueue(dbPath, event);
  }
  await writer.close();

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const freshness = db.prepare("SELECT fresh_json FROM skill_routing_events ORDER BY id").all();
    assert.deepEqual(freshness.map(row => row.fresh_json), [null, ...Array(3).fill('["/skills/a/SKILL.md"]')]);
    for (const table of tables) {
      const rows = db.prepare(`SELECT event_key, recipe_hash FROM ${table} ORDER BY id`).all();
      assert.deepEqual(rows.map(row => [row.event_key, row.recipe_hash]),
        [["legacy", "default"], ["a", "recipe-a"], ["b", "recipe-b"], ["blank", "default"]]);
    }
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'").get()?.version, 1);
  } finally { db.close(); }
  openRecallLedger(dbPath).close();
});

test("writeRecallBatch is idempotent on event_key, surfaces CHECK violations, and prunes expired parents cleanly", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const freshMs = Date.now();
    const oldMs = freshMs - 120 * 86_400_000;
    const skillEvents = (createdAtMs: number) => [
      { kind: "skill_routing", record: { eventKey: String(createdAtMs), createdAtMs, agentId: "bill", mode: "direct",
        candidateCount: 0, emitted: [], scores: [], outcome: "no_candidates" } },
      { kind: "skill_open", record: { createdAtMs, agentId: "bill", skillPath: "/skills/a/SKILL.md", toolName: "read",
        wasWhispered: false, wasPinned: false } },
    ] as const;

    const first = writeRecallBatch(dbPath, [
      { kind: "query", record: sampleQuery({ eventKey: "whisperer:s1:m1", createdAtMs: oldMs }) },
      // Duplicate event_key in the same batch is ignored cleanly via ON CONFLICT(event_key) DO NOTHING.
      { kind: "query", record: sampleQuery({ eventKey: "whisperer:s1:m1", createdAtMs: oldMs }) },
    ]);
    assert.equal(first.written, 1);

    // Invalid CHECK constraint values must throw rather than being silently ignored.
    assert.throws(
      () => writeRecallBatch(dbPath, [{
        kind: "query",
        record: sampleQuery({ eventKey: "bad-outcome", outcome: "not_a_real_outcome" as never }),
      }]),
      /CHECK constraint failed/,
    );

    const dbRead = openRecallLedger(dbPath);
    const parentId = Number(dbRead.prepare("SELECT id FROM recall_queries WHERE event_key = 'whisperer:s1:m1'").get()?.id);
    dbRead.close();
    assert.ok(parentId > 0);

    const second = writeRecallBatch(
      dbPath,
      [
        ...skillEvents(oldMs), ...skillEvents(freshMs),
        {
          kind: "query",
          record: sampleQuery({
            eventKey: "drift:parent-1:fresh",
            source: "drift_rerun",
            createdAtMs: freshMs,
            parentQueryId: parentId,
          }),
        },
        {
          kind: "read",
          record: {
            eventKey: "get:tc-old",
            readAtMs: oldMs,
            agentId: "bill",
            sourcePath: "qmd://source-1/2026-01-01.md",
            status: "ok",
          },
        },
        {
          kind: "read",
          record: {
            eventKey: "get:tc-fresh",
            readAtMs: freshMs,
            agentId: "bill",
            sourcePath: "qmd://source-1/2026-11-20.md",
            startLine: 1,
            lineCount: 20,
            status: "ok",
          },
        },
      ],
      { retentionDays: 90, nowMs: freshMs, prune: true },
    );
    assert.equal(second.written, 7);
    assert.equal(second.pruned, 4);
    // `retentionDays: 0` = never auto-prune, even when the writer asks for a prune pass far in the future.
    assert.deepEqual(writeRecallBatch(dbPath, [], { retentionDays: 0, nowMs: freshMs + 10_000 * 86_400_000, prune: true }),
      { written: 0, pruned: 0 });

    const verify = openRecallLedger(dbPath);
    try {
      const queries = verify.prepare("SELECT event_key, parent_query_id FROM recall_queries").all();
      assert.equal(queries.length, 1);
      assert.equal(queries[0]?.event_key, "drift:parent-1:fresh");
      assert.equal(queries[0]?.parent_query_id, null);
      const reads = verify.prepare("SELECT event_key, status FROM recall_reads").all();
      assert.equal(reads.length, 1);
      assert.equal(reads[0]?.event_key, "get:tc-fresh");
      for (const table of ["skill_routing_events", "skill_open_events"]) {
        assert.deepEqual(verify.prepare(`SELECT created_at_ms FROM ${table}`).all().map(row => row.created_at_ms), [freshMs]);
      }
    } finally {
      verify.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("RecallLedgerWriter reuses a persistent worker, orders purge behind queued writes, enforces global queue cap, and never blocks on SQLite locks", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const blocker = openRecallLedger(dbPath);
    blocker.exec("BEGIN IMMEDIATE");

    let drops = 0;
    const writer = new RecallLedgerWriter({
      retentionDays: 90,
      maxQueueSize: 3,
      onDrop: () => { drops++; },
    });

    const started = performance.now();
    assert.equal(writer.enqueue(dbPath, { kind: "query", record: sampleQuery({ eventKey: "w:1", senderId: "U-PURGE" }) }), true);
    assert.equal(writer.enqueue(dbPath, { kind: "query", record: sampleQuery({ eventKey: "w:2", senderId: "U-KEEP" }) }), true);
    assert.equal(writer.enqueue(dbPath, {
      kind: "read",
      record: { eventKey: "get:1", readAtMs: Date.now(), agentId: "bill", sourcePath: "qmd://s/MEMORY.md", status: "ok" },
    }), true);
    // 4th synchronous enqueue exceeds global maxQueueSize=3 and must drop cleanly.
    assert.equal(writer.enqueue(dbPath, { kind: "query", record: sampleQuery({ eventKey: "w:overflow" }) }), false);
    assert.ok(performance.now() - started < 200, "enqueue must be non-blocking");
    assert.equal(drops, 1);

    // Queue an ordered person purge behind the pending batch before releasing the DB lock.
    const purgePromise = writer.purgePerson(dbPath, { provider: "slack", accountId: "default", senderId: "U-PURGE" });

    await new Promise((resolve) => setTimeout(resolve, 120));
    blocker.exec("COMMIT");
    blocker.close();

    const purged = await purgePromise;
    assert.equal(purged.queries, 1);

    await writer.close();
    assert.equal(writer.enqueue(dbPath, { kind: "query", record: sampleQuery({ eventKey: "after-close" }) }), false);
    assert.equal(writer.stats().written, 3);
    assert.equal(writer.stats().errors, 0);

    const db = openRecallLedger(dbPath);
    try {
      const keys = db.prepare("SELECT event_key FROM recall_queries ORDER BY event_key").all().map((r) => r.event_key);
      assert.deepEqual(keys, ["w:2"]);
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM recall_reads").get()?.n), 1);
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SQLITE_BUSY preserves batch and purge order without blocking another agent database", async t => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, MEMORY_DATABASE);
  const defaults = join(root, "defaults.json");
  await writeFile(defaults, JSON.stringify({ sqlite: { mainBusyTimeoutMs: 25 } }));
  const previous = process.env.UNBLOCK_MEMORY_DEFAULTS_FILE;
  process.env.UNBLOCK_MEMORY_DEFAULTS_FILE = defaults;
  t.after(() => {
    if (previous === undefined) delete process.env.UNBLOCK_MEMORY_DEFAULTS_FILE;
    else process.env.UNBLOCK_MEMORY_DEFAULTS_FILE = previous;
  });
  const db = openRecallLedger(path);
  const otherPath = join(root, "agent-b", MEMORY_DATABASE);
  const other = openRecallLedger(otherPath);
  const writer = new RecallLedgerWriter({ shutdownTimeoutMs: 0 });
  const agentB = async (key: string) => {
    writer.enqueue(otherPath, { kind: "query", record: sampleQuery({ eventKey: key, agentId: "agent-b" }) });
    const barrier = writer.purgePerson(otherPath, { provider: "slack", accountId: "default", senderId: "unrelated" });
    const result = await Promise.race([barrier, new Promise<"blocked">(resolve => setTimeout(() => resolve("blocked"), 400))]);
    assert.notEqual(result, "blocked", "agent B must finish while agent A still owns its write lock");
    assert.equal(other.prepare("SELECT event_key FROM recall_queries WHERE event_key=?").get(key)?.event_key, key);
  };
  try {
    writer.enqueue(path, { kind: "query", record: sampleQuery({ eventKey: "warm" }) });
    await writer.flush();
    db.exec("BEGIN IMMEDIATE");
    writer.enqueue(path, { kind: "query", record: sampleQuery({ eventKey: "first", senderId: "U-ERASE" }) });
    await new Promise(resolve => setTimeout(resolve, 150)); // Several unsuccessful busy waits on the already-warm worker.
    writer.enqueue(path, { kind: "query", record: sampleQuery({ eventKey: "later", senderId: "U-KEEP" }) });
    const purge = writer.purgePerson(path, { provider: "slack", accountId: "default", senderId: "U-ERASE" });
    await agentB("b-during-batch");
    await new Promise(resolve => setTimeout(resolve, 1_150));
    db.exec("ROLLBACK");
    assert.equal((await purge).queries, 1, "the first write must not be lost or moved behind erasure");
    await writer.flush();
    assert.deepEqual(db.prepare("SELECT id,event_key FROM recall_queries ORDER BY id").all().map(r => [r.id, r.event_key]),
      [[1, "warm"], [3, "later"]], "the later write publishes after the first, not just before erasure");
    db.exec("BEGIN IMMEDIATE");
    const busyPurge = writer.purgePerson(path, { provider: "slack", accountId: "default", senderId: "U-KEEP" });
    void busyPurge.catch(() => {});
    writer.enqueue(path, { kind: "query", record: sampleQuery({ eventKey: "after-purge", senderId: "U-KEEP" }) });
    await agentB("b-during-purge");
    await new Promise(resolve => setTimeout(resolve, 1_150));
    db.exec("ROLLBACK");
    assert.equal((await busyPurge).queries, 1, "the purge itself retries SQLITE_BUSY");
    await writer.flush();
    assert.deepEqual(db.prepare("SELECT event_key FROM recall_queries ORDER BY id").all().map(r => r.event_key),
      ["warm", "after-purge"], "a later batch cannot overtake the purge barrier");
    for (const table of ["recall_queries", "recall_turns", "fallback_search_events", "skill_open_events", "skill_routing_events"]) {
      assert.ok(db.prepare("SELECT name FROM pragma_index_list(?)").all(table).some(({ name }) => {
        const columns = db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno LIMIT 2").all(name);
        return columns[0]?.name === "agent_id" && columns[1]?.name === "run_id";
      }), `${table} must support an agent/run seek`);
    }
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    await writer.close();
    db.close();
    other.close();
  }
});

test("crystal increments coalesce by agent and ID on each side of a purge, never through it", async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "crystal-barrier-"));
  const path = join(dir.path, "ledger");
  writeRecallBatch(path, [{ kind: "query", record: sampleQuery() }]);
  using db = new DatabaseSync(path);
  db.exec(`CREATE TABLE memory_crystals(agent_id TEXT, id TEXT, hit_count INTEGER);
    INSERT INTO memory_crystals VALUES ('a','x',0),('b','x',0);
    CREATE TABLE audit(entry);
    CREATE TRIGGER hit AFTER UPDATE ON memory_crystals BEGIN INSERT INTO audit VALUES(new.agent_id || ':' || new.hit_count); END;
    CREATE TRIGGER erased AFTER DELETE ON recall_queries BEGIN INSERT INTO audit VALUES('purge'); END;`);
  const writer = new RecallLedgerWriter();
  try {
    db.exec("BEGIN IMMEDIATE");
    writer.incrementCrystalHits(path, "a", ["x", "x", "missing"]);
    writer.incrementCrystalHits(path, "b", ["x"]);
    writer.incrementCrystalHits(path, "a", ["x"]);
    const barrier = writer.purgePerson(path, { provider: "slack", accountId: "default", senderId: "U123" });
    writer.incrementCrystalHits(path, "a", ["x"]);
    // This later RPC on the same worker completes while our first crystal transaction is still locked.
    await writer.purgePerson(join(dir.path, "other"), { provider: "slack", senderId: "unrelated" });
    db.exec("ROLLBACK");
    assert.equal((await barrier).queries, 1);
    await writer.flush();
    assert.deepEqual(db.prepare("SELECT entry FROM audit ORDER BY rowid").all().map(r => r.entry), ["a:2", "b:1", "purge", "a:3"]);
  } finally { await writer.close(); }
});

test("crystal-only worker leaves absent stores alone and reports numeric contention, overflow and constraint drops", async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "crystal-write-"));
  const path = join(dir.path, "existing");
  using db = new DatabaseSync(path);
  const drops: { reason: string; operation: string; count: number; errcode?: number; primaryErrcode?: number }[] = [];
  const writer = new RecallLedgerWriter({ maxBusyRetries: 1, maxQueueSize: 2, onCrystalDrop: drop => drops.push(drop) });
  try {
    writer.incrementCrystalHits(path, "a", ["x"]);
    writer.incrementCrystalHits(join(dir.path, "missing"), "a", ["x"]);
    await writer.flush();
    assert.deepEqual(await readdir(dir.path), ["existing"]);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema").all(), []);
    db.exec("CREATE TABLE memory_crystals(agent_id,id,hit_count UNIQUE); INSERT INTO memory_crystals VALUES('a','x',0),('a','y',1)");
    db.exec("BEGIN IMMEDIATE");
    writer.incrementCrystalHits(path, "a", ["x", "y"]);
    writer.incrementCrystalHits(path, "a", ["x"]);
    await writer.flush();
    db.exec("ROLLBACK");
    writer.incrementCrystalHits(path, "a", ["x"]);
    await writer.flush();
    assert.deepEqual(drops.map(d => [d.operation, d.reason, d.count, d.errcode, d.primaryErrcode]), [
      ["crystal_hits", "overflow", 1, undefined, undefined], ["crystal_hits", "contention_exhausted", 2, 5, 5],
      ["crystal_hits", "write_failed", 1, 2067, 19],
    ]);
    assert.equal(db.prepare("SELECT hit_count FROM memory_crystals WHERE id='x'").get()?.hit_count, 0);
  } finally { await writer.close(); }
});

test("crystal commit retries SQLITE_LOCKED only after rollback; an ambiguous commit is never replayed", async t => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "crystal-outcome-"));
  const path = join(dir.path, "db");
  using db = new DatabaseSync(path);
  db.exec("CREATE TABLE memory_crystals(agent_id,id,hit_count); INSERT INTO memory_crystals VALUES('a','x',0)");
  const handler = createRecallWorkerHandler();
  const request = { id: 1, kind: "crystal_hits", path, counts: new Map([["a", new Map([["x", 1]])]]) } as const;
  const send = async () => handler.handle(request);
  const exec = DatabaseSync.prototype.exec;
  let fail: "before_commit" | "after_commit" | undefined = "before_commit";
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && fail) {
      if (fail === "after_commit") exec.call(this, sql);
      fail = undefined;
      throw Object.assign(new Error("locked"), { code: "ERR_SQLITE_ERROR", errcode: 6 });
    }
    exec.call(this, sql);
  });
  const signal = new AbortController().signal;
  await runSqliteWrite(send, 0, signal);
  assert.equal(db.prepare("SELECT hit_count FROM memory_crystals").get()?.hit_count, 1);
  fail = "after_commit";
  await assert.rejects(runSqliteWrite(send, 0, signal), { reason: "unknown_outcome" });
  assert.equal(db.prepare("SELECT hit_count FROM memory_crystals").get()?.hit_count, 2);
});

test("purgeRecallPerson never creates tables in an uninitialized DB", async () => {
  const root = await tempDir();
  try {
    const emptyDb = join(root, "empty.sqlite");
    const dbInit = openMemoryDatabase(emptyDb);
    const beforeSchema = dbInit.prepare("SELECT type, name FROM sqlite_schema ORDER BY type, name").all();
    dbInit.close();
    assert.deepEqual(purgeRecallPerson(emptyDb, { provider: "slack", senderId: "U123" }), { queries: 0, skillEvents: 0, turns: 0, fallbackSearches: 0 });
    const dbAfter = openMemoryDatabase(emptyDb);
    const afterSchema = dbAfter.prepare("SELECT type, name FROM sqlite_schema ORDER BY type, name").all();
    dbAfter.close();
    assert.deepEqual(afterSchema, beforeSchema, "purgeRecallPerson must never create tables or indexes on an uninitialized DB");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("searchMemory onTrace distinguishes rank_limit, below_threshold, judge_failed, and cooldown", async () => {
  const hits: CorpusMemorySearchResult[] = [
    { path: "qmd://s/2026-11-20.md", startLine: 1, endLine: 2, score: 0.09, snippet: "Hit A high score", corpus: "memory", source: "memory",
      locator: { rawLeafId: "leaf-a", docHash: "hash-a", qmdSeq: 4, chunkPos: 0, chunkLen: 16,
        observedAtMs: Date.UTC(2026, 10, 20), observedAtBasis: "filename_date" } },
    { path: "qmd://s/2026-11-19.md", startLine: 1, endLine: 2, score: 0.08, snippet: "Hit B also high score", corpus: "memory", source: "memory" },
    { path: "qmd://s/2026-11-18.md", startLine: 1, endLine: 2, score: 0.07, snippet: "Hit C low score", corpus: "memory", source: "memory" },
    { path: "qmd://s/2026-11-17.md", startLine: 1, endLine: 2, score: 0.065, snippet: "Hit E fails judge", corpus: "memory", source: "memory" },
    { path: "qmd://s/2026-11-16.md", startLine: 1, endLine: 2, score: 0.06, snippet: "Hit D cooled down", corpus: "memory", source: "memory" },
  ];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      if (body.includes("Hit E")) {
        res.statusCode = 500;
        res.end("boom");
        return;
      }
      const prob = body.includes("Hit A") ? 0.95 : body.includes("Hit B") ? 0.88 : 0.25;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "liquid/d1.2-ultra", answers: { memory_0: { type: "noul", noul: prob } },
        usage: { input_tokens: body.includes("Hit A") ? 100 : 10, output_tokens: 3 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1/decisions`;

  try {
    const cooldown = new Map([[memoryPassageId(hits[4]!.snippet), 1]]);
    let traced: RecallCandidateTrace[] = [];
    const res = await searchMemory(
      { async searchCandidates() { return hits; } },
      { lex: "shoes", vec: "What shoes?" },
      {
        corpora: ["memory"],
        apiKey: "test-key",
        endpoint,
        model: "liquid/d1.2-ultra",
        timeoutMs: 2000,
        minUsefulness: 0.7,
        maxResults: 1,
        conversation: { currentRequest: "What shoes?", history: [] },
        excludedPassages: cooldown,
        onTrace: (items) => { traced = items; },
      },
    );
    assert.equal(res.rankingMode, "decision");
    assert.equal(res.results.length, 1);
    // Judged A, B, C report usage; E failed and D was cooled down (never judged).
    assert.equal(res.inputTokens, 120, "decision input tokens are summed across judged candidates");
    assert.equal(res.outputTokens, 9);

    assert.equal(traced.length, 5);
    assert.equal(traced[0]?.disposition, "passed");
    assert.equal(traced[0]?.finalRank, 1);
    assert.equal(traced[0]?.locator.qmdSeq, 4);
    // Hit B scored 0.88 >= 0.7 but exceeded maxResults=1 -> rank_limit, NOT below_threshold.
    assert.equal(traced[1]?.disposition, "rank_limit");
    assert.equal(traced[1]?.usefulnessScore, 0.88);
    assert.equal(traced[2]?.disposition, "below_threshold");
    assert.equal(traced[3]?.disposition, "judge_failed");
    assert.equal(traced[4]?.disposition, "cooldown");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("memory_search records canonical vector and lexical locators without exposing them or querying QMD's database", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-tool-"));
  const workspace = directory.path;
  await mkdir(join(workspace, "memory"));
  const sources = resolveSources(workspace, [{ name: "memory", kind: "files", paths: ["memory/**/*.md"] }]);
  const { collection } = sources[0]!;
  const dbPath = join(workspace, MEMORY_DATABASE);
  const candidate = (path: string, bestChunk: string, docHash: string, seq: number | null): DiscoveryCandidate => {
    const heading = "# Daily\n\n";
    return {
      file: `qmd://${collection}/${path}`, displayPath: `${collection}/${path}`, title: "Daily", context: null,
      docid: docHash.slice(0, 6), body: `${heading}${bestChunk}\n`, bestChunk, bestChunkPos: heading.length,
      method: seq === null ? "bm25" : "vector", rank: 0, score: 0.91,
      ref: { collection, path, docHash, chunkPos: heading.length, chunkLen: bestChunk.length,
        seq, embedFingerprint: seq === null ? null : "test-fingerprint" },
    };
  };
  const lexical = candidate("2026-11-19.md", "Shoes are stored by the door.", "canonical-lexical-hash", null);
  const vector = candidate("2026-11-20.md", "Bek only wears Yeezys now.", "canonical-vector-hash", 7);
  const qmdDb = new DatabaseSync(":memory:");
  const prepare = t.mock.method(qmdDb, "prepare");
  const mockStore = {
    dbPath: join(workspace, "index.sqlite"),
    internal: { db: qmdDb },
    async discoverCandidates({ lane }) { return [lane === "lex" ? lexical : vector]; },
    async close() { qmdDb.close(); },
  } satisfies Pick<QMDStore, "dbPath" | "discoverCandidates" | "close"> & { internal: object };
  const manager = new QmdMemoryManager({
    dbPath: mockStore.dbPath, workspaceDir: workspace, sources,
    storeFactory: async () => mockStore as unknown as QMDStore, trackRecallLocators: true,
  });
  type Payload = { details: { results: unknown[] }; content: { text: string }[] };
  type ToolFactory = (ctx: OpenClawPluginToolContext) => { execute(id: string, params: unknown): Promise<Payload> };
  let createSearch: ToolFactory | undefined;
  const stop: (() => unknown)[] = [];
  const warnings: string[] = [];
  registerUnblockMemory({
    pluginConfig: { recallLedger: { enabled: true }, decisionModel: { enabled: false } },
    logger: { warn(message: string) { warnings.push(message); } },
    registerCli() {}, registerService() {}, registerGatewayMethod() {},
    on(event: string, handler: () => unknown) { if (event === "gateway_stop") stop.push(handler); },
    registerMemoryCapability({ runtime }: { runtime: QmdMemoryRuntime }) {
      t.mock.method(runtime, "getMemorySearchManager", async () => ({ manager }));
      t.mock.method(runtime, "memoryDatabasePath", () => dbPath);
    },
    registerTool(factory: ToolFactory, { names }: { names: string[] }) {
      if (names.includes("memory_search")) createSearch = factory;
    },
  } as unknown as OpenClawPluginApi);
  let response: Payload;
  try {
    assert.ok(createSearch);
    response = await createSearch({ agentId: "bill", config: {} })
      .execute("search", { bm25Query: "Shoes", vectorQuery: "What shoes?" });
  } finally {
    await Promise.all([...stop.map(handler => handler()), manager.close()]);
  }
  assert.deepEqual(prepare.mock.calls.filter(({ arguments: [sql] }) => /\bcontent_vectors\b/i.test(sql)), []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(JSON.parse(response.content[0]!.text), response.details);
  assert.deepEqual(response.details.results, [lexical, vector].map(hit => ({
    path: hit.file, startLine: 3, endLine: 3, score: 1 / 61 + 0.05, snippet: hit.bestChunk, corpus: "memory",
  })));

  const db = openRecallLedger(dbPath);
  try {
    const rows = db.prepare(`SELECT doc_hash, qmd_seq, chunk_pos, chunk_len, raw_leaf_id, observed_at_ms, observed_at_basis
      FROM recall_hits ORDER BY retrieval_rank`).all();
    assert.deepEqual(rows.map(row => ({ ...row })), [lexical, vector].map(hit => ({
      doc_hash: hit.ref!.docHash, qmd_seq: hit.ref!.seq, chunk_pos: hit.bestChunkPos, chunk_len: hit.bestChunk.length,
      raw_leaf_id: memoryPassageId(hit.bestChunk), observed_at_ms: Date.parse(hit.ref!.path.replace(".md", "")),
      observed_at_basis: "filename_date",
    })));
  } finally { db.close(); }
});

test("registerMemoryWhisperer writes emitted, rank_limit (when complementaryHints=false), and thread origin to RecallLedgerWriter", async () => {
  const root = await tempDir();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const prob = body.includes("First memory") ? 0.96 : 0.89;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "liquid/d1.2-ultra", answers: { memory_0: { type: "noul", noul: prob } },
        ...(body.includes("memory excerpt") ? { usage: { input_tokens: 40, output_tokens: 2 } } : {}) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1/decisions`;

  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const writer = new RecallLedgerWriter({ retentionDays: 90 });
    const hits: CorpusMemorySearchResult[] = [
      { path: "qmd://s/2026-11-20.md", startLine: 1, endLine: 2, score: 0.09, snippet: "First memory excerpt", corpus: "memory", source: "memory" },
      { path: "qmd://s/2026-11-19.md", startLine: 1, endLine: 2, score: 0.08, snippet: "Second memory excerpt", corpus: "memory", source: "memory" },
    ];
    const api = {
      config: {},
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      on() {},
    };
    const runtime = {
      async getMemorySearchManager() {
        return { manager: { async searchCandidates() { return hits; } } };
      },
    };
    const hook = registerMemoryWhisperer(
      api as never,
      runtime,
      {
        enabled: true,
        complementaryHints: false,
        corpora: ["memory"],
        minUsefulness: 0.7,
        maxHints: 1,
        cooldownTurns: 10,
        timeoutMs: 3000,
        api: { endpoint: "" },
      },
      { enabled: true, endpoint, model: "liquid/d1.2-ultra", apiKey: "k", timeoutMs: 2000 },
      undefined,
      { writer, dbPathForAgent: () => dbPath },
    );
    assert.ok(hook);
    const res = await hook(
      { prompt: "What shoes do I wear?", messages: [] } as never,
      {
        trigger: "user",
        agentId: "bill",
        runId: "run-w-1",
        sessionId: "sess-w-1",
        sessionKey: "agent:bill:slack:channel:c123",
        messageProvider: "slack",
        accountId: "default",
        senderId: "U123",
        channelId: "C123:thread:1700.01",
      } as never,
    );
    assert.ok((res as WhispererContribution | undefined)?.finalize?.());
    await writer.close();

    const db = openRecallLedger(dbPath);
    try {
      const q = db.prepare("SELECT * FROM recall_queries").get() as Record<string, unknown>;
      assert.equal(q.outcome, "emitted");
      assert.equal(q.input_tokens, 80, "both judged passages' decision tokens reach recall_queries");
      assert.equal(q.output_tokens, 4);
      assert.equal(q.provider, "slack");
      assert.equal(q.channel_id, "c123");
      assert.equal(q.thread_id, "1700.01");
      assert.equal(q.chat_type, "channel");
      const h = db.prepare("SELECT disposition, final_rank FROM recall_hits ORDER BY retrieval_rank").all() as Array<{
        disposition: string;
        final_rank: number | null;
      }>;
      assert.deepEqual(h.map((row) => ({ ...row })), [
        { disposition: "emitted", final_rank: 1 },
        // Dropped by maxHints=1 with complementaryHints=false -> rank_limit, NOT redundant!
        { disposition: "rank_limit", final_rank: null },
      ]);
    } finally {
      db.close();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("parseDailyFilenameDateMs handles both rooted and prefixed paths and SessionMessageSpan stores timestampMs", () => {
  assert.equal(parseDailyFilenameDateMs("2026-09-14.md"), Date.UTC(2026, 8, 14));
  assert.equal(parseDailyFilenameDateMs("memory/2026-09-14.md"), Date.UTC(2026, 8, 14));
  assert.equal(parseDailyFilenameDateMs("qmd://src/2026-09-14.md"), Date.UTC(2026, 8, 14));
  assert.equal(parseDailyFilenameDateMs("2026-02-30.md"), undefined);
  assert.equal(parseDailyFilenameDateMs("MEMORY.md"), undefined);

  const ts = Date.UTC(2026, 7, 25, 18, 33, 2);
  const projected = projectSessionDocument({
    sessionId: "s-1",
    chatType: "channel",
    startedAt: ts,
    agentName: "Bill",
    timezone: "America/New_York",
    events: [
      {
        createdAt: ts,
        eventJson: JSON.stringify({
          type: "message",
          message: { role: "user", content: "I only wear Yeezys now." },
          timestamp: ts,
        }),
      },
    ],
  });
  assert.ok(projected);
  assert.equal(projected.messages[0]?.timestampMs, ts);
  const span = sessionContextSpans(projected.content, projected.messages[0]!.bodyStart, projected.messages);
  assert.equal(span?.message.timestampMs, ts);
});

test("registerMemoryWhisperer with complementaryHints=true labels redundant hits vs maxHints rank_limit accurately", async () => {
  const root = await tempDir();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const { questions = {} } = JSON.parse(body) as { questions?: Record<string, unknown> };
      if (req.url?.endsWith("/v1/extractions")) {
        res.end(JSON.stringify({ model: "liquid/d1.2-ultra", answers: { topics: { type: "list", value: [] } } }));
        return;
      }
      if (questions.pair_0_1) {
        // Only Hit 2 is redundant with Hit 1; Hit 3 and Hit 4 are distinct.
        const answers = Object.fromEntries(Object.keys(questions).map(key =>
          [key, { type: "noul", noul: key === "pair_0_1" ? 0.96 : 0.1 }]));
        res.end(JSON.stringify({ model: "liquid/d1.2-ultra", answers }));
        return;
      }
      const prob = body.includes("Hit 1") ? 0.98 : body.includes("Hit 2") ? 0.94 : body.includes("Hit 3") ? 0.90 : 0.86;
      res.end(JSON.stringify({ model: "liquid/d1.2-ultra", answers: { memory_0: { type: "noul", noul: prob } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1/decisions`;

  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const writer = new RecallLedgerWriter({ retentionDays: 90 });
    const hits: CorpusMemorySearchResult[] = [
      { path: "qmd://s/1.md", startLine: 1, endLine: 2, score: 0.09, snippet: "Hit 1 primary", corpus: "memory", source: "memory" },
      { path: "qmd://s/2.md", startLine: 1, endLine: 2, score: 0.08, snippet: "Hit 2 paraphrase", corpus: "memory", source: "memory" },
      { path: "qmd://s/3.md", startLine: 1, endLine: 2, score: 0.07, snippet: "Hit 3 distinct", corpus: "memory", source: "memory" },
      { path: "qmd://s/4.md", startLine: 1, endLine: 2, score: 0.06, snippet: "Hit 4 overflow", corpus: "memory", source: "memory" },
    ];
    const api = { config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, on() {} };
    const runtime = { async getMemorySearchManager() { return { manager: { async searchCandidates() { return hits; } } }; } };
    const hook = registerMemoryWhisperer(
      api as never,
      runtime,
      {
        enabled: true,
        complementaryHints: true,
        corpora: ["memory"],
        minUsefulness: 0.7,
        maxHints: 2,
        cooldownTurns: 10,
        timeoutMs: 3000,
        api: { endpoint: "" },
      },
      { enabled: true, endpoint, model: "liquid/d1.2-ultra", apiKey: "k", timeoutMs: 2000 },
      undefined,
      { writer, dbPathForAgent: () => dbPath },
    );
    assert.ok(hook);
    const res = await hook(
      { prompt: "Tell me everything", messages: [] } as never,
      { trigger: "user", agentId: "bill", runId: "run-c-1", sessionId: "sess-c-1" } as never,
    );
    assert.ok((res as WhispererContribution | undefined)?.finalize?.());
    await writer.close();

    const db = openRecallLedger(dbPath);
    try {
      const rows = db.prepare("SELECT disposition, final_rank FROM recall_hits ORDER BY retrieval_rank").all()
        .map((row) => ({ ...row }));
      assert.deepEqual(rows, [
        { disposition: "emitted", final_rank: 1 },
        { disposition: "redundant", final_rank: null },
        { disposition: "emitted", final_rank: 2 },
        { disposition: "rank_limit", final_rank: null },
      ]);
    } finally {
      db.close();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("RecallLedgerWriter close(timeoutMs) coalesces concurrent calls, rejects queued purges, counts drops, and safely bounds extreme ints", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    // Extreme unsafe integer (e.g. 1e20) must not fail SQLite STRICT INTEGER or roll back neighbor rows.
    const safeBatch = writeRecallBatch(dbPath, [
      {
        kind: "read",
        record: {
          eventKey: "get:huge",
          readAtMs: Date.now(),
          agentId: "bill",
          sourcePath: "qmd://s/MEMORY.md",
          startLine: 1e20,
          lineCount: 1e20,
          status: "ok",
        },
      },
      { kind: "query", record: sampleQuery({ eventKey: "q:neighbor" }) },
    ]);
    assert.equal(safeBatch.written, 2);

    // Hold a write lock so the worker stalls past a short 150ms shutdown budget.
    const blocker = openRecallLedger(dbPath);
    blocker.exec("BEGIN IMMEDIATE");
    const writer = new RecallLedgerWriter({ retentionDays: 90, maxBusyRetries: 0 });
    writer.enqueue(dbPath, { kind: "query", record: sampleQuery({ eventKey: "q:blocked-1" }) });
    const queuedPurge = writer.purgePerson(dbPath, { provider: "slack", senderId: "U123" });
    writer.enqueue(dbPath, { kind: "query", record: sampleQuery({ eventKey: "q:blocked-2" }) });

    // Coalesce concurrent close() calls.
    const c1 = writer.close(150);
    const c2 = writer.close(150);
    assert.equal(c1, c2);
    await Promise.all([
      c1,
      assert.rejects(queuedPurge, /timed out/u),
    ]);
    blocker.exec("COMMIT");
    blocker.close();
    assert.ok(writer.stats().dropped >= 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("zero queue and shutdown limits accept a burst and drain it on close", async () => {
  const root = await tempDir();
  const writer = new RecallLedgerWriter({ maxQueueSize: 0, shutdownTimeoutMs: 0 });
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    for (let i = 0; i < 3; i++) {
      assert.equal(writer.enqueue(dbPath, { kind: "query", record: sampleQuery({ eventKey: `burst:${i}` }) }), true);
    }
    await writer.close();
    assert.equal(writer.stats().written, 3);
    assert.equal(writer.stats().dropped, 0);
  } finally {
    await writer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("compiled dist/src/recall-ledger.js worker commits in plain Node even under --input-type=module", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const distUrl = new URL("../dist/src/recall-ledger.js", import.meta.url).href;
    const run = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { RecallLedgerWriter, openRecallLedger } from ${JSON.stringify(distUrl)};
        const writer = new RecallLedgerWriter({ retentionDays: 90 });
        writer.enqueue(${JSON.stringify(dbPath)}, {
          kind: "read",
          record: { eventKey: "get:compiled-1", readAtMs: Date.now(), agentId: "bill", sourcePath: "qmd://s/MEMORY.md", status: "ok" }
        });
        await writer.close();
        const db = openRecallLedger(${JSON.stringify(dbPath)});
        const count = Number(db.prepare("SELECT count(*) AS n FROM recall_reads").get().n);
        db.close();
        console.log(JSON.stringify({ count, stats: writer.stats() }));
        `,
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout.trim()) as { count: number; stats: { written: number; errors: number } };
    assert.equal(parsed.count, 1);
    assert.equal(parsed.stats.written, 1);
    assert.equal(parsed.stats.errors, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a pre-release v2 ledger heals back to v1 and a v1 ledger missing additive objects self-heals on open", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    writeRecallBatch(dbPath, [{ kind: "query", record: sampleQuery({ eventKey: "pre" }) }]);
    const raw = new DatabaseSync(dbPath);
    try { raw.exec("UPDATE memory_schema SET version = 2 WHERE component = 'recall_ledger'"); } finally { raw.close(); }
    let db = openRecallLedger(dbPath);
    try {
      assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'").get()?.version, 1);
      assert.equal(Number(db.prepare("SELECT count(*) n FROM recall_queries").get()?.n), 1, "healing keeps rows");
      // A v1 stamp whose additive table vanished (rollback, then roll forward) is not trusted by the fast path.
      db.exec("DROP TABLE skill_open_events");
    } finally { db.close(); }
    db = openRecallLedger(dbPath);
    try {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='skill_open_events'").get());
      assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'").get()?.version, 1);
    } finally { db.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recall_queries carries the (agent_id, run_id, created_at_ms) index the Skills pass reads by, also on an existing v1 ledger", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    writeRecallBatch(dbPath, [{ kind: "query", record: sampleQuery({ eventKey: "indexed" }) }]);
    const indexColumns = (db: DatabaseSync) => db.prepare("SELECT name FROM pragma_index_info('recall_queries_agent_run') ORDER BY seqno")
      .all().map(row => row.name);
    let db = openRecallLedger(dbPath);
    try {
      assert.deepEqual(indexColumns(db), ["agent_id", "run_id", "created_at_ms"]);
      db.exec("DROP INDEX recall_queries_agent_run"); // a v1 ledger written before the index shipped
    } finally { db.close(); }
    db = openRecallLedger(dbPath);
    try {
      assert.deepEqual(indexColumns(db), ["agent_id", "run_id", "created_at_ms"], "the fast path does not skip the missing index");
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT run_id FROM recall_queries WHERE agent_id=? AND run_id=? AND created_at_ms>=?`)
        .all("main", "r", 0).map(row => String(row.detail)).join("\n");
      assert.match(plan, /recall_queries_agent_run/u);
    } finally { db.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("purging a person also erases skill routing and open events bound to their sessions and runs", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const now = Date.now();
    const routing = (eventKey: string, ctx: { agentId?: string; sessionId?: string; sessionKey?: string; runId?: string }) => ({
      kind: "skill_routing" as const, record: { eventKey, createdAtMs: now, agentId: ctx.agentId ?? "bill", sessionId: ctx.sessionId,
        sessionKey: ctx.sessionKey, runId: ctx.runId, mode: "direct" as const, candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } });
    const open = (ctx: { agentId?: string; sessionId?: string; sessionKey?: string; runId?: string }) => ({
      kind: "skill_open" as const, record: { createdAtMs: now, agentId: ctx.agentId ?? "bill", sessionId: ctx.sessionId,
        sessionKey: ctx.sessionKey, runId: ctx.runId, skillPath: "/skills/a/SKILL.md", toolName: "read" as const,
        wasWhispered: true, wasPinned: true } });
    writeRecallBatch(dbPath, [
      { kind: "query", record: sampleQuery({ eventKey: "purged-1", sessionId: "s-purge", sessionKey: "k-purge", runId: "r-purge" }) },
      { kind: "query", record: sampleQuery({ eventKey: "kept-1", senderId: "U-OTHER", sessionId: "s-keep", sessionKey: "k-keep", runId: "r-keep" }) },
      routing("route-by-session", { sessionId: "s-purge" }),
      routing("route-by-key", { sessionKey: "k-purge" }),
      routing("route-by-run", { runId: "r-purge" }),
      routing("route-other-agent", { agentId: "other", sessionId: "s-purge" }),
      routing("route-kept", { sessionId: "s-keep", sessionKey: "k-keep", runId: "r-keep" }),
      open({ sessionId: "s-purge" }),
      open({ runId: "r-purge" }),
      open({ sessionId: "s-keep" }),
    ]);
    assert.deepEqual(purgeRecallPerson(dbPath, { provider: "slack", accountId: "default", senderId: "U123" }), { queries: 1, skillEvents: 5, turns: 0, fallbackSearches: 0 });
    const db = openRecallLedger(dbPath);
    try {
      assert.deepEqual(db.prepare("SELECT event_key FROM recall_queries").all().map(r => r.event_key), ["kept-1"]);
      assert.deepEqual(db.prepare("SELECT event_key FROM skill_routing_events ORDER BY event_key").all().map(r => r.event_key),
        ["route-kept", "route-other-agent"], "other sessions and other agents keep their routing events");
      assert.deepEqual(db.prepare("SELECT session_id FROM skill_open_events").all().map(r => r.session_id), ["s-keep"]);
    } finally { db.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("purging one sender in a shared session never erases another sender's routing or open events", async () => {
  const root = await tempDir();
  try {
    const dbPath = join(root, MEMORY_DATABASE);
    const now = Date.now();
    // Memory Whisperer off: no recall_queries at all, only Skill Whisperer's attributed routing rows + open events.
    const shared = { agentId: "main", sessionId: "main-session", sessionKey: "agent:main:main" };
    const routing = (senderId: string, runId: string) => ({
      kind: "skill_routing" as const, record: { ...shared, eventKey: `route-${senderId}`, createdAtMs: now, runId,
        provider: "slack", accountId: "default", senderId, requestText: `request from ${senderId}`, chatType: "direct",
        mode: "direct" as const, candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } });
    const open = (runId: string | undefined) => ({
      kind: "skill_open" as const, record: { ...shared, createdAtMs: now, runId, skillPath: "/skills/a/SKILL.md",
        toolName: "read" as const, wasWhispered: true, wasPinned: true } });
    writeRecallBatch(dbPath, [routing("UA", "run-a"), open("run-a"), routing("UB", "run-b"), open("run-b"), open(undefined)]);
    assert.deepEqual(purgeRecallPerson(dbPath, { provider: "slack", accountId: "default", senderId: "UA" }),
      { queries: 0, skillEvents: 2, turns: 0, fallbackSearches: 0 }, "exactly sender A's routing row and open event");
    const db = openRecallLedger(dbPath);
    try {
      assert.deepEqual(db.prepare("SELECT sender_id, request_text FROM skill_routing_events").all().map(r => ({ ...r })),
        [{ sender_id: "UB", request_text: "request from UB" }], "sender B's routing row survives the shared session key");
      assert.deepEqual(db.prepare("SELECT run_id FROM skill_open_events ORDER BY id").all().map(r => r.run_id), ["run-b", null],
        "B's open event and the run-less event of a session B also uses both survive");
    } finally { db.close(); }
    assert.deepEqual(purgeRecallPerson(dbPath, { provider: "slack", accountId: "default", senderId: "UB" }),
      { queries: 0, skillEvents: 3, turns: 0, fallbackSearches: 0 }, "once no other sender shares the session, its run-less open event goes too");
    // Shared session where B's recall query identifies B, but B's routing row is senderless (legacy):
    // purging A must preserve B's query, B's senderless routing row, AND B's run-bound open event!
    writeRecallBatch(dbPath, [
      { kind: "query", record: { ...shared, eventKey: "q-b", createdAtMs: now, runId: "run-b2", source: "whisperer",
        provider: "slack", accountId: "default", senderId: "UB", chatType: "direct", queryFallback: false,
        corpora: ["memory"], rankingMode: "retrieval", outcome: "emitted", hits: [] } },
      { kind: "skill_routing", record: { ...shared, eventKey: "route-b2-legacy", createdAtMs: now, runId: "run-b2",
        mode: "direct", candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
      open("run-b2"),
      routing("UA", "run-a2"),
      open("run-a2"),
    ]);
    assert.deepEqual(purgeRecallPerson(dbPath, { provider: "slack", accountId: "default", senderId: "UA" }),
      { queries: 0, skillEvents: 2, turns: 0, fallbackSearches: 0 }, "purging A deletes only A's attributed routing + open event, never B's");
    const db2 = openRecallLedger(dbPath);
    try {
      assert.deepEqual(db2.prepare("SELECT run_id FROM skill_open_events").all().map(r => r.run_id), ["run-b2"],
        "B's run-bound open event survives even when B's routing row was senderless");
      assert.deepEqual(db2.prepare("SELECT run_id FROM skill_routing_events").all().map(r => r.run_id), ["run-b2"],
        "B's senderless routing row survives in a shared session");
    } finally { db2.close(); }
    // Shared session with Memory Whisperer OFF: B has ONLY a pre-upgrade senderless route + open event (no attributed
    // row for B at all). Purging A must preserve B's senderless route, B's run-bound open event, AND run-less open!
    writeRecallBatch(dbPath, [
      { kind: "skill_routing", record: { ...shared, agentId: "solo-off", eventKey: "route-b3-legacy", createdAtMs: now,
        runId: "run-b3", mode: "direct", candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
      { kind: "skill_open", record: { ...shared, agentId: "solo-off", createdAtMs: now, runId: "run-b3",
        skillPath: "/skills/a/SKILL.md", toolName: "read", wasWhispered: true, wasPinned: true } },
      { kind: "skill_open", record: { ...shared, agentId: "solo-off", createdAtMs: now,
        skillPath: "/skills/a/SKILL.md", toolName: "read", wasWhispered: true, wasPinned: true } },
      { kind: "skill_routing", record: { ...shared, agentId: "solo-off", eventKey: "route-a3", createdAtMs: now,
        runId: "run-a3", provider: "slack", accountId: "default", senderId: "UA", requestText: "private A3",
        chatType: "direct", mode: "direct", candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
      { kind: "skill_open", record: { ...shared, agentId: "solo-off", createdAtMs: now, runId: "run-a3",
        skillPath: "/skills/a/SKILL.md", toolName: "read", wasWhispered: true, wasPinned: true } },
    ]);
    assert.deepEqual(purgeRecallPerson(dbPath, { provider: "slack", accountId: "default", senderId: "UA" }),
      { queries: 0, skillEvents: 2, turns: 0, fallbackSearches: 0 }, "purging A deletes only A's 2 events even when B has no attributed rows");
    const db3 = openRecallLedger(dbPath);
    try {
      assert.deepEqual(db3.prepare("SELECT run_id FROM skill_routing_events WHERE agent_id = 'solo-off'").all().map(r => r.run_id),
        ["run-b3"], "B's pre-upgrade senderless route survives");
      assert.deepEqual(db3.prepare("SELECT run_id FROM skill_open_events WHERE agent_id = 'solo-off' ORDER BY id").all().map(r => r.run_id),
        ["run-b3", null], "B's run-bound open event and shared run-less open event survive");
    } finally { db3.close(); }
    // Account-scoped purge erases an account-less direct route `(slack, NULL, UA)` tied to the same run as UA's query,
    // without touching a route belonging to another account on any run.
    writeRecallBatch(dbPath, [
      { kind: "query", record: { ...shared, agentId: "acct", eventKey: "q-acct", createdAtMs: now, runId: "run-acct",
        source: "whisperer", provider: "slack", accountId: "default", senderId: "UA", chatType: "direct",
        queryFallback: false, corpora: ["memory"], rankingMode: "retrieval", outcome: "emitted", hits: [] } },
      { kind: "skill_routing", record: { ...shared, agentId: "acct", eventKey: "route-acct-null", createdAtMs: now,
        runId: "run-acct", provider: "slack", senderId: "UA", requestText: "private without account",
        chatType: "direct", mode: "direct", candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
      { kind: "skill_routing", record: { ...shared, agentId: "acct", eventKey: "route-acct-other", createdAtMs: now,
        runId: "run-other-acct", provider: "slack", accountId: "work", senderId: "UA", requestText: "work account",
        chatType: "direct", mode: "direct", candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
    ]);
    assert.deepEqual(purgeRecallPerson(dbPath, { provider: "slack", accountId: "default", senderId: "UA" }),
      { queries: 1, skillEvents: 1, turns: 0, fallbackSearches: 0 }, "account-scoped purge erases same-run account-less route for that sender");
    const db4 = openRecallLedger(dbPath);
    try {
      assert.deepEqual(db4.prepare("SELECT event_key FROM skill_routing_events WHERE agent_id = 'acct'").all().map(r => r.event_key),
        ["route-acct-other"], "other account's route survives");
    } finally { db4.close(); }
    // Candidate-level foreign check: A has `(session-a, shared key)`, B has legacy run-bound route `(session-b, no key)`
    // plus run-less route and open event on `(session-b, shared key)`. Purging A must preserve ALL 3 of B's rows!
    writeRecallBatch(dbPath, [
      { kind: "skill_routing", record: { agentId: "split-sess", sessionId: "session-a", sessionKey: "agent:split-sess:main",
        eventKey: "route-a4", createdAtMs: now, runId: "run-a4", provider: "slack", accountId: "default", senderId: "UA",
        requestText: "private A4", chatType: "direct", mode: "direct", candidateCount: 1, emitted: ["/skills/a/SKILL.md"],
        scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
      { kind: "skill_routing", record: { agentId: "split-sess", sessionId: "session-b",
        eventKey: "route-b4-run", createdAtMs: now, runId: "run-b4", mode: "direct", candidateCount: 1,
        emitted: ["/skills/a/SKILL.md"], scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
      { kind: "skill_routing", record: { agentId: "split-sess", sessionId: "session-b", sessionKey: "agent:split-sess:main",
        eventKey: "route-b4-runless", createdAtMs: now, mode: "direct", candidateCount: 1,
        emitted: ["/skills/a/SKILL.md"], scores: [{ path: "/skills/a/SKILL.md", name: "a", score: 0.9 }], outcome: "emitted" } },
      { kind: "skill_open", record: { agentId: "split-sess", sessionId: "session-b", sessionKey: "agent:split-sess:main",
        createdAtMs: now, skillPath: "/skills/a/SKILL.md", toolName: "read", wasWhispered: true, wasPinned: true } },
    ]);
    assert.deepEqual(purgeRecallPerson(dbPath, { provider: "slack", accountId: "default", senderId: "UA" }),
      { queries: 0, skillEvents: 1, turns: 0, fallbackSearches: 0 }, "purging A erases only A's route, never B's run-less events on another sessionId");
    const db5 = openRecallLedger(dbPath);
    try {
      assert.deepEqual(db5.prepare("SELECT event_key FROM skill_routing_events WHERE agent_id = 'split-sess' ORDER BY event_key").all().map(r => r.event_key),
        ["route-b4-run", "route-b4-runless"], "both B's run-bound and run-less routes survive");
      assert.equal(Number(db5.prepare("SELECT count(*) AS n FROM skill_open_events WHERE agent_id = 'split-sess'").get()?.n),
        1, "B's run-less open event survives");
    } finally { db5.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("memory_search writes summed decision-judge token usage into recall_queries", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-usage-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "liquid/d1.2-ultra", answers: { memory_0: { type: "noul", noul: 0.9 } },
        usage: { input_tokens: body.includes("Alpha") ? 70 : 30, output_tokens: 5 } }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const hits: CorpusMemorySearchResult[] = [
    { path: "qmd://s/2026-11-20.md", startLine: 1, endLine: 2, score: 0.09, snippet: "Alpha memory", corpus: "memory", source: "memory" },
    { path: "qmd://s/2026-11-19.md", startLine: 1, endLine: 2, score: 0.08, snippet: "Beta memory", corpus: "memory", source: "memory" },
  ];
  type ToolFactory = (ctx: OpenClawPluginToolContext) => { execute(id: string, params: unknown): Promise<unknown> };
  let createSearch: ToolFactory | undefined;
  const stop: (() => unknown)[] = [];
  registerUnblockMemory({
    pluginConfig: { recallLedger: { enabled: true },
      decisionModel: { endpoint: `http://127.0.0.1:${address.port}/v1/decisions`, apiKey: "k", timeoutMs: 2000 } },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    registerCli() {}, registerService() {}, registerGatewayMethod() {},
    on(event: string, handler: () => unknown) { if (event === "gateway_stop") stop.push(handler); },
    registerMemoryCapability({ runtime }: { runtime: QmdMemoryRuntime }) {
      t.mock.method(runtime, "getMemorySearchManager", async () => ({ manager: { async searchCandidates() { return hits; } } }));
      t.mock.method(runtime, "memoryDatabasePath", () => dbPath);
    },
    registerTool(factory: ToolFactory, { names }: { names: string[] }) {
      if (names.includes("memory_search")) createSearch = factory;
    },
  } as unknown as OpenClawPluginApi);
  try {
    assert.ok(createSearch);
    await createSearch({ agentId: "bill", config: {} }).execute("usage", { bm25Query: "memory", vectorQuery: "Which memory?" });
  } finally {
    await Promise.all(stop.map(handler => handler()));
  }
  const db = openRecallLedger(dbPath);
  try {
    const row = db.prepare("SELECT source, ranking_mode, input_tokens, output_tokens FROM recall_queries").get();
    assert.deepEqual({ ...row }, { source: "tool", ranking_mode: "decision", input_tokens: 100, output_tokens: 10 });
  } finally { db.close(); }
});

test("skill_routing_events gains additive request_text / chat_type columns and persists the routed request", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-request-text-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const now = Date.now();
  const routing = (eventKey: string, patch: { requestText?: string; chatType?: string } = {}) => ({ kind: "skill_routing" as const,
    record: { eventKey, createdAtMs: now, agentId: "bill", runId: eventKey, mode: "direct" as const, candidateCount: 1,
      emitted: [], scores: [], outcome: "rejected", ...patch } });
  writeRecallBatch(dbPath, [routing("legacy")]);
  // A database from before the columns existed.
  const legacy = new DatabaseSync(dbPath);
  try {
    for (const column of ["request_text", "chat_type"]) legacy.exec(`ALTER TABLE skill_routing_events DROP COLUMN ${column}`);
  } finally { legacy.close(); }
  writeRecallBatch(dbPath, [routing("routed", { requestText: "ship the release", chatType: " Channel " }), routing("blank", { requestText: "  " })]);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT event_key, request_text, chat_type FROM skill_routing_events ORDER BY id").all();
    assert.deepEqual(rows.map(row => [row.event_key, row.request_text, row.chat_type]),
      [["legacy", null, null], ["routed", "ship the release", "channel"], ["blank", null, null]]);
  } finally { db.close(); }
});


/* ───────────── Fallback-search telemetry: recall_turns + fallback_search_events ───────────── */

const turnRecord = (overrides: Partial<RecallTurnRecord> = {}): RecallTurnRecord => ({
  eventKey: "turn:bill:run-1", createdAtMs: Date.now(), agentId: "bill", sessionKey: "agent:bill:main", sessionId: "s-1",
  runId: "run-1", turnSource: "interactive", whispererState: "injected", recipeHash: "brightness:actr_v1",
  injectedPaths: ["qmd://memory/alpha.md"], ...overrides,
});
const fallbackRecord = (overrides: Partial<FallbackSearchEventRecord> = {}): FallbackSearchEventRecord => ({
  eventKey: "tool:run-1:call-1", createdAtMs: Date.now(), agentId: "bill", sessionKey: "agent:bill:main", sessionId: "s-1",
  runId: "run-1", tool: "memory_search", turnSource: "interactive", whispererState: "injected", recipeHash: "brightness:actr_v1",
  queryPreview: "Who owns the Acme launch? [bm25: Acme launch owner]", resultCount: 1,
  whispererPaths: ["qmd://memory/alpha.md"], resultPaths: ["qmd://memory/beta.md"], ...overrides,
});

test("recall_turns and fallback_search_events record idempotently, redact previews, enforce enums and prune with retention", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-fallback-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const now = Date.now(), old = now - 120 * 86_400_000;
  const first = writeRecallBatch(dbPath, [
    { kind: "turn", record: turnRecord() },
    { kind: "turn", record: turnRecord() }, // duplicate event_key: ignored
    { kind: "turn", record: turnRecord({ eventKey: "turn:bill:old", createdAtMs: old, whispererState: "not_run", injectedPaths: [] }) },
    { kind: "fallback_search", record: fallbackRecord() },
    { kind: "fallback_search", record: fallbackRecord() }, // duplicate
    // A raw credential in a direct batch is still redacted at the writer (producers redact before queuing too).
    { kind: "fallback_search", record: fallbackRecord({ eventKey: "tool:run-1:call-2", tool: "memory_get", resultCount: 0,
      queryPreview: "token=sk-live1234567890abcdef please", resultPaths: [], whispererPaths: [], recipeHash: "  " }) },
    { kind: "fallback_search", record: fallbackRecord({ eventKey: "tool:old", createdAtMs: old }) },
  ]);
  assert.equal(first.written, 5);
  for (const [kind, record] of [
    ["turn", turnRecord({ eventKey: "bad-source", turnSource: "robot" as never })],
    ["turn", turnRecord({ eventKey: "bad-state", whispererState: "maybe" as never })],
    ["fallback_search", fallbackRecord({ eventKey: "bad-tool", tool: "memory_list" as never })],
  ] as const) {
    assert.throws(() => writeRecallBatch(dbPath, [{ kind, record } as RecallLedgerEvent]), /CHECK constraint failed/, kind);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const { created_at_ms: createdAtMs, ...turn } = { ...db.prepare("SELECT * FROM recall_turns WHERE event_key = 'turn:bill:run-1'").get() };
    assert.ok(Number(createdAtMs) > 0);
    assert.deepEqual(turn, {
      event_key: "turn:bill:run-1", agent_id: "bill", session_key: "agent:bill:main", session_id: "s-1", run_id: "run-1", turn_source: "interactive",
      whisperer_state: "injected", recipe_hash: "brightness:actr_v1", injected_paths_json: '["qmd://memory/alpha.md"]',
      provider: null, account_id: null, sender_id: null,
    });
    assert.equal(db.prepare("SELECT injected_paths_json FROM recall_turns WHERE event_key = 'turn:bill:old'").get()?.injected_paths_json, null);
    const rows = db.prepare(`SELECT event_key, tool, recipe_hash, query_preview, result_count, whisperer_paths_json, result_paths_json
      FROM fallback_search_events ORDER BY event_key`).all().map(row => ({ ...row }));
    assert.deepEqual(rows.find(row => row.event_key === "tool:run-1:call-1"), {
      event_key: "tool:run-1:call-1", tool: "memory_search", recipe_hash: "brightness:actr_v1",
      query_preview: "Who owns the Acme launch? [bm25: Acme launch owner]", result_count: 1,
      whisperer_paths_json: '["qmd://memory/alpha.md"]', result_paths_json: '["qmd://memory/beta.md"]',
    });
    const redacted = rows.find(row => row.event_key === "tool:run-1:call-2")!;
    assert.equal(redacted.recipe_hash, "default", "a blank recipe reads as default");
    assert.doesNotMatch(String(redacted.query_preview), /sk-live|1234567890abcdef/u);
    assert.match(String(redacted.query_preview), /\[redacted\]/u);
    assert.deepEqual([redacted.whisperer_paths_json, redacted.result_paths_json], [null, null]);
  } finally { db.close(); }

  const pruned = writeRecallBatch(dbPath, [], { retentionDays: 90, nowMs: now, prune: true });
  assert.equal(pruned.pruned, 2, "one expired turn + one expired fallback search");
  const after = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(after.prepare("SELECT event_key FROM recall_turns").all().map(row => row.event_key), ["turn:bill:run-1"]);
    assert.deepEqual(after.prepare("SELECT event_key FROM fallback_search_events ORDER BY event_key").all().map(row => row.event_key),
      ["tool:run-1:call-1", "tool:run-1:call-2"]);
    assert.equal(after.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'").get()?.version, 1);
  } finally { after.close(); }
});

test("RecallLedgerWriter.recordTurn / recordFallbackSearch queue through the background worker", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-fallback-writer-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const writer = new RecallLedgerWriter({ retentionDays: 90 });
  writer.recordTurn(dbPath, turnRecord());
  writer.recordFallbackSearch(dbPath, fallbackRecord());
  await writer.close(0);
  assert.deepEqual(writer.stats(), { enqueued: 2, written: 2, dropped: 0, errors: 0 });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM recall_turns").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM fallback_search_events").get()?.n, 1);
  } finally { db.close(); }
});

test("an existing v1 ledger without the fallback-search tables self-heals them on open and stays at version 1", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-fallback-heal-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  writeRecallBatch(dbPath, [{ kind: "query", record: sampleQuery({ eventKey: "legacy" }) }]);
  const legacy = new DatabaseSync(dbPath);
  try { legacy.exec("DROP TABLE recall_turns; DROP TABLE fallback_search_events"); } finally { legacy.close(); }
  const db = openRecallLedger(dbPath);
  try {
    for (const table of ["recall_turns", "fallback_search_events"]) {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table), table);
    }
    const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)).join("\n");
    assert.match(plan("SELECT count(*) FROM recall_turns WHERE agent_id='bill' AND created_at_ms >= 1"), /idx_recall_turns_agent_time/);
    assert.match(plan("SELECT count(*) FROM fallback_search_events WHERE agent_id='bill' AND created_at_ms >= 1"),
      /idx_fallback_search_agent_time/);
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'").get()?.version, RECALL_LEDGER_SCHEMA_VERSION);
    assert.equal(RECALL_LEDGER_SCHEMA_VERSION, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM recall_queries").get()?.n, 1, "existing rows survive the heal");
  } finally { db.close(); }
});

test("summarizeFallbackSearchMetrics is read-only: empty and legacy ledgers read as zeros without creating tables", async () => {
  const zeros = {
    turnsBySource: { interactive: 0, cron: 0, subagent: 0 },
    turnsBySourceAndState: Object.fromEntries(["interactive", "cron", "subagent"].map(source =>
      [source, { injected: 0, skipped: 0, not_run: 0 }])),
    searches: Object.fromEntries(["interactive", "cron", "subagent"].map(source => [source, {
      memory_search: { injected: 0, skipped: 0, not_run: 0 }, memory_get: { injected: 0, skipped: 0, not_run: 0 },
    }])),
    fallbackPer100TurnsBySource: { interactive: null, cron: null, subagent: null },
    fallbackPer100TurnsBySourceAndState: Object.fromEntries(["interactive", "cron", "subagent"].map(source =>
      [source, { injected: null, skipped: null, not_run: null }])),
    byRecipe: {},
  };
  const empty = new DatabaseSync(":memory:");
  try {
    empty.exec("PRAGMA query_only=ON");
    assert.deepEqual(summarizeFallbackSearchMetrics(empty, { agentId: "bill", sinceMs: 0, untilMs: Date.now() }), zeros);
    assert.deepEqual(empty.prepare("SELECT name FROM sqlite_schema").all(), []);
  } finally { empty.close(); }

  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-fallback-legacy-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  writeRecallBatch(dbPath, [{ kind: "query", record: sampleQuery() }]);
  const setup = new DatabaseSync(dbPath);
  try { setup.exec("DROP TABLE recall_turns; DROP TABLE fallback_search_events"); } finally { setup.close(); }
  const legacy = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(summarizeFallbackSearchMetrics(legacy, { agentId: "bill", sinceMs: 0, untilMs: Date.now() }), zeros);
    assert.equal(legacy.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('recall_turns','fallback_search_events')").get()?.n, 0);
  } finally { legacy.close(); }
});

test("summarizeFallbackSearchMetrics segments turns and fallback searches by source, tool, whisperer state and recipe", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-fallback-summary-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const now = Date.now();
  let n = 0;
  const turns = (count: number, overrides: Partial<RecallTurnRecord>) => Array.from({ length: count }, () =>
    ({ kind: "turn", record: turnRecord({ eventKey: `turn-${n++}`, createdAtMs: now - 1000, ...overrides }) }) as const);
  const searches = (count: number, overrides: Partial<FallbackSearchEventRecord>) => Array.from({ length: count }, () =>
    ({ kind: "fallback_search", record: fallbackRecord({ eventKey: `search-${n++}`, createdAtMs: now - 1000, ...overrides }) }) as const);
  writeRecallBatch(dbPath, [
    // Brightness arm: 4 interactive turns (2 injected), 2 cron turns; 1 interactive search after an injection, 1 cron search.
    ...turns(2, { recipeHash: "brightness:actr_v1", whispererState: "injected" }),
    ...turns(2, { recipeHash: "brightness:actr_v1", whispererState: "skipped" }),
    ...turns(2, { recipeHash: "brightness:actr_v1", turnSource: "cron", whispererState: "not_run" }),
    ...searches(1, { recipeHash: "brightness:actr_v1", whispererState: "injected" }),
    ...searches(1, { recipeHash: "brightness:actr_v1", turnSource: "cron", whispererState: "not_run" }),
    ...searches(3, { recipeHash: "brightness:actr_v1", tool: "memory_get", whispererState: "injected" }),
    // Default arm: 1 interactive turn, 2 searches (one skipped, one not_run); a subagent search with no recorded turn.
    ...turns(1, { recipeHash: "default", whispererState: "skipped" }),
    ...searches(1, { recipeHash: "default", whispererState: "skipped" }),
    ...searches(1, { recipeHash: "default", whispererState: "not_run" }),
    ...searches(1, { recipeHash: "default", turnSource: "subagent", whispererState: "not_run" }),
    // An arbitrary operator label; outside the window; another agent.
    ...turns(1, { recipeHash: "mem-b customer label", whispererState: "not_run" }),
    ...turns(5, { recipeHash: "default", createdAtMs: now - 10 * 86_400_000 }),
    ...searches(5, { recipeHash: "default", agentId: "other" }),
  ]);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const summary = summarizeFallbackSearchMetrics(db, { agentId: "bill", sinceMs: now - 86_400_000, untilMs: now,
      normalizeRecipe: recipe => recipe === "mem-b customer label" ? "hashed" : recipe });
    assert.deepEqual(summary.turnsBySource, { interactive: 6, cron: 2, subagent: 0 });
    assert.deepEqual(summary.searches.interactive.memory_search, { injected: 1, skipped: 1, not_run: 1 });
    assert.deepEqual(summary.searches.interactive.memory_get, { injected: 3, skipped: 0, not_run: 0 });
    assert.deepEqual(summary.searches.cron.memory_search, { injected: 0, skipped: 0, not_run: 1 });
    assert.deepEqual(summary.searches.subagent.memory_search, { injected: 0, skipped: 0, not_run: 1 });
    assert.deepEqual(summary.fallbackPer100TurnsBySource, { interactive: 50, cron: 50, subagent: null },
      "memory_get never counts toward the memory_search rate; a source with no turns is null, not infinite");
    assert.deepEqual(summary.turnsBySourceAndState, {
      interactive: { injected: 2, skipped: 3, not_run: 1 }, cron: { injected: 0, skipped: 0, not_run: 2 },
      subagent: { injected: 0, skipped: 0, not_run: 0 },
    });
    assert.deepEqual(summary.fallbackPer100TurnsBySourceAndState, {
      interactive: { injected: 50, skipped: 100 / 3, not_run: 100 }, cron: { injected: null, skipped: null, not_run: 50 },
      subagent: { injected: null, skipped: null, not_run: null },
    });
    assert.deepEqual(Object.keys(summary.byRecipe).sort(), ["brightness:actr_v1", "default", "hashed"]);
    const actr = summary.byRecipe["brightness:actr_v1"]!;
    assert.deepEqual(actr.turnsBySource, { interactive: 4, cron: 2, subagent: 0 });
    assert.deepEqual(actr.fallbackPer100TurnsBySource, { interactive: 25, cron: 50, subagent: null });
    assert.deepEqual(actr.fallbackPer100TurnsBySourceAndState.interactive, { injected: 50, skipped: 0, not_run: null });
    const fallback = summary.byRecipe.default!;
    assert.deepEqual(fallback.turnsBySource, { interactive: 1, cron: 0, subagent: 0 });
    assert.deepEqual(fallback.fallbackPer100TurnsBySource, { interactive: 200, cron: null, subagent: null });
    assert.deepEqual(summary.byRecipe.hashed!.turnsBySource, { interactive: 1, cron: 0, subagent: 0 });
  } finally { db.close(); }
});

test("v1 fallback tables gain nullable turn links and sender columns without losing old events", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-fallback-sender-heal-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  writeRecallBatch(dbPath, [
    { kind: "turn", record: turnRecord({ eventKey: "pre-attribution" }) },
    { kind: "fallback_search", record: fallbackRecord({ eventKey: "pre-attribution-search" }) },
  ]);
  const setup = new DatabaseSync(dbPath);
  try {
    // The first turn-telemetry build created both tables without sender attribution.
    for (const table of ["recall_turns", "fallback_search_events"]) {
      for (const column of ["provider", "account_id", "sender_id"]) setup.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    setup.exec(`DROP TRIGGER unlink_fallback_turn;
      DROP INDEX idx_fallback_search_turn;
      ALTER TABLE fallback_search_events DROP COLUMN turn_event_key`);
  } finally { setup.close(); }
  writeRecallBatch(dbPath, [
    { kind: "turn", record: turnRecord({ eventKey: "attributed", provider: " Slack ", accountId: "Default", senderId: " U-Mixed " }) },
    { kind: "fallback_search", record: fallbackRecord({ eventKey: "new-search", runId: undefined, turnEventKey: "attributed",
      provider: "SLACK", accountId: "DEFAULT", senderId: "U-Mixed" }) },
  ]);
  openRecallLedger(dbPath).close(); // An already-migrated ledger must open again without repeating ALTER TABLE.
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT event_key, provider, account_id, sender_id FROM recall_turns ORDER BY event_key").all()
      .map(row => ({ ...row })), [
      { event_key: "attributed", provider: "slack", account_id: "default", sender_id: "U-Mixed" },
      { event_key: "pre-attribution", provider: null, account_id: null, sender_id: null },
    ]);
    assert.deepEqual(db.prepare(`SELECT f.event_key, f.provider, f.account_id, f.sender_id, f.run_id, t.event_key AS turn_key
      FROM fallback_search_events f LEFT JOIN recall_turns t ON t.event_key = f.turn_event_key ORDER BY f.event_key`)
      .all().map(Object.values), [
      ["new-search", "slack", "default", "U-Mixed", null, "attributed"],
      ["pre-attribution-search", null, null, null, "run-1", null],
    ]);
    assert.equal(db.prepare("SELECT version FROM memory_schema WHERE component = 'recall_ledger'").get()?.version, 1);
  } finally { db.close(); }
});

test("purging a person erases their identity-attributed query, turn and fallback search for the same run", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-purge-turns-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const person = { provider: "slack", accountId: "default", senderId: "U123" };
  const scope = { agentId: "bill", sessionKey: "agent:bill:main", sessionId: "s-a" };
  writeRecallBatch(dbPath, [
    { kind: "query", record: sampleQuery({ ...scope, ...person, eventKey: "tool:run-a:c1", runId: "run-a", source: "tool" }) },
    { kind: "turn", record: turnRecord({ ...scope, ...person, eventKey: "turn:bill:run-a", runId: "run-a" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...scope, ...person, eventKey: "tool:run-a:c1", runId: "run-a",
      queryPreview: "private marker alpha" }) },
    // Pre-attribution rows of the same run are linked through the person's matched run.
    { kind: "turn", record: turnRecord({ ...scope, eventKey: "turn:bill:run-a:legacy", runId: "run-a" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...scope, eventKey: "get:run-a:c2", runId: "run-a", tool: "memory_get" }) },
    // A run-less pre-attribution search sharing an identity-matched query's event key goes with that query.
    { kind: "query", record: sampleQuery({ ...person, agentId: "bill", sessionKey: "agent:bill:elsewhere", sessionId: "s-x",
      eventKey: "tool:s-x:c3", runId: undefined, source: "tool" }) },
    { kind: "fallback_search", record: fallbackRecord({ agentId: "bill", sessionKey: "agent:bill:elsewhere", sessionId: "s-x",
      runId: undefined, eventKey: "tool:s-x:c3", queryPreview: "private marker beta" }) },
  ]);
  assert.deepEqual(purgeRecallPerson(dbPath, person), { queries: 2, skillEvents: 0, turns: 2, fallbackSearches: 3 });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const table of ["recall_queries", "recall_turns", "fallback_search_events"]) {
      assert.equal(Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n), 0, table);
    }
  } finally { db.close(); }
});

test("purging a person erases a memory_get-only run (no recall query) without touching another sender in a shared session", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-purge-get-only-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const shared = { agentId: "main", sessionKey: "agent:main:main", sessionId: "main-session" };
  const sender = (senderId: string) => ({ provider: "slack", accountId: "default", senderId });
  writeRecallBatch(dbPath, [
    // Sender A: Memory Whisperer skipped, then one manual memory_get; no recall_queries row exists for this run.
    { kind: "turn", record: turnRecord({ ...shared, ...sender("UA"), eventKey: "turn:main:run-a", runId: "run-a", whispererState: "skipped" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...shared, ...sender("UA"), eventKey: "get:run-a:c1", runId: "run-a",
      turnEventKey: "turn:main:run-b",
      tool: "memory_get", queryPreview: "qmd://memory/private-a.md" }) },
    // Sender B in the same shared session and session id.
    { kind: "turn", record: turnRecord({ ...shared, ...sender("UB"), eventKey: "turn:main:run-b", runId: "run-b" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...shared, ...sender("UB"), eventKey: "tool:run-b:c1", runId: "run-b" }) },
    // A contextual link must not adopt B's run, including unattributed events on it.
    { kind: "fallback_search", record: fallbackRecord({ ...shared, eventKey: "get:run-b:c2", runId: "run-b", tool: "memory_get" }) },
    // An unattributed run-less turn in the shared session cannot be proven to be A's.
    { kind: "turn", record: turnRecord({ ...shared, eventKey: "turn:main:runless", runId: undefined }) },
  ]);
  assert.deepEqual(purgeRecallPerson(dbPath, sender("UA")), { queries: 0, skillEvents: 0, turns: 1, fallbackSearches: 1 });
  const rows = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return {
        turns: db.prepare("SELECT event_key, sender_id FROM recall_turns ORDER BY event_key").all().map(row => ({ ...row })),
        searches: db.prepare("SELECT event_key, sender_id, query_preview FROM fallback_search_events ORDER BY event_key")
          .all().map(row => ({ ...row })),
      };
    } finally { db.close(); }
  };
  const afterA = rows();
  assert.deepEqual(afterA.turns, [{ event_key: "turn:main:run-b", sender_id: "UB" }, { event_key: "turn:main:runless", sender_id: null }],
    "B's turn and the shared run-less turn survive");
  assert.deepEqual(afterA.searches.map(row => row.event_key), ["get:run-b:c2", "tool:run-b:c1"], "both fallback calls on B's run survive");
  assert.doesNotMatch(JSON.stringify(afterA), /private-a|UA/u);
  // Once B is erased too, nobody else shares the session, so its run-less legacy turn goes as well.
  assert.deepEqual(purgeRecallPerson(dbPath, sender("UB")), { queries: 0, skillEvents: 0, turns: 2, fallbackSearches: 2 });
  assert.deepEqual(rows(), { turns: [], searches: [] });
});

test("purging a person erases a partially attributed memory_get on their matched run (host omitted messageChannel), never another sender's row", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-purge-partial-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const shared = { agentId: "main", sessionKey: "agent:main:main", sessionId: "main-session" };
  const sender = (senderId: string) => ({ provider: "slack", accountId: "default", senderId });
  writeRecallBatch(dbPath, [
    // Run R: the turn fully identifies sender A ...
    { kind: "turn", record: turnRecord({ ...shared, ...sender("UA"), eventKey: "turn:main:run-r", runId: "run-r" }) },
    // ... but its memory_get was recorded `(NULL, NULL, 'UA')`: the host omitted messageChannel (and the account).
    { kind: "fallback_search", record: fallbackRecord({ ...shared, senderId: "UA", eventKey: "get:run-r:c1", runId: "run-r",
      tool: "memory_get", queryPreview: "qmd://memory/private-a.md" }) },
    // Sender B in the same shared session, on its own run.
    { kind: "fallback_search", record: fallbackRecord({ ...shared, ...sender("UB"), eventKey: "tool:run-b:c1", runId: "run-b" }) },
    // Rows on A's run whose non-null attribution conflicts with A are never A's: another sender, provider or account.
    { kind: "fallback_search", record: fallbackRecord({ ...shared, senderId: "UB", eventKey: "get:run-r:other-sender", runId: "run-r",
      tool: "memory_get" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...shared, provider: "discord", eventKey: "get:run-r:other-provider",
      runId: "run-r", tool: "memory_get" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...shared, accountId: "other", eventKey: "get:run-r:other-account",
      runId: "run-r", tool: "memory_get" }) },
  ]);
  assert.deepEqual(purgeRecallPerson(dbPath, sender("UA")), { queries: 0, skillEvents: 0, turns: 1, fallbackSearches: 1 });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM recall_turns").get()?.n), 0);
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM fallback_search_events WHERE sender_id = 'UA'").get()?.n), 0,
      "no row for A is left");
    assert.deepEqual(db.prepare(`SELECT event_key, provider, account_id, sender_id FROM fallback_search_events
      ORDER BY event_key`).all().map(row => ({ ...row })), [
      { event_key: "get:run-r:other-account", provider: null, account_id: "other", sender_id: null },
      { event_key: "get:run-r:other-provider", provider: "discord", account_id: null, sender_id: null },
      { event_key: "get:run-r:other-sender", provider: null, account_id: null, sender_id: "UB" },
      { event_key: "tool:run-b:c1", provider: "slack", account_id: "default", sender_id: "UB" },
    ], "B's row and every conflicting row survive");
    assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM fallback_search_events").all()), /private-a/u);
  } finally { db.close(); }
});

test("run-less rows with a conflicting provider or account survive a person purge even when sender_id IS NULL, and mark the session shared", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-purge-runless-conflict-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const shared = { agentId: "main", sessionKey: "agent:main:main", sessionId: "main-session" };
  const solo = { agentId: "main", sessionKey: "agent:main:dm-a", sessionId: "dm-a" };
  const personA = { provider: "slack", accountId: "default", senderId: "UA" };
  writeRecallBatch(dbPath, [
    // Astra R3: a matched run for Slack sender A ...
    { kind: "turn", record: turnRecord({ ...shared, ...personA, eventKey: "turn:main:run-a", runId: "run-a" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...shared, ...personA, eventKey: "get:run-a:c1", runId: "run-a",
      tool: "memory_get", queryPreview: "qmd://memory/private-a.md" }) },
    // ... plus run-less rows in the same session whose sender is unknown but whose provider or account conflicts with A.
    { kind: "turn", record: turnRecord({ ...shared, provider: "discord", eventKey: "turn:runless:discord", runId: undefined }) },
    { kind: "turn", record: turnRecord({ ...shared, provider: "slack", accountId: "other-acct", eventKey: "turn:runless:other-acct",
      runId: undefined }) },
    { kind: "fallback_search", record: fallbackRecord({ ...shared, provider: "discord", eventKey: "get:runless:discord",
      runId: undefined, tool: "memory_get" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...shared, provider: "slack", accountId: "other-acct",
      eventKey: "get:runless:other-acct", runId: undefined, tool: "memory_get" }) },
    // Their presence proves the session is shared, so an unprovable legacy run-less row survives too.
    { kind: "turn", record: turnRecord({ ...shared, eventKey: "turn:runless:legacy", runId: undefined }) },
    // A's own unshared session: run-less rows whose non-null attribution is all consistent with A are A's.
    { kind: "turn", record: turnRecord({ ...solo, ...personA, eventKey: "turn:solo:run-s", runId: "run-s" }) },
    { kind: "turn", record: turnRecord({ ...solo, senderId: "UA", eventKey: "turn:solo:partial", runId: undefined }) },
    { kind: "fallback_search", record: fallbackRecord({ ...solo, provider: "slack", accountId: "default", eventKey: "get:solo:partial",
      runId: undefined, tool: "memory_get", queryPreview: "qmd://memory/private-solo.md" }) },
    { kind: "fallback_search", record: fallbackRecord({ ...solo, eventKey: "get:solo:legacy", runId: undefined, tool: "memory_get" }) },
  ]);
  assert.deepEqual(purgeRecallPerson(dbPath, personA), { queries: 0, skillEvents: 0, turns: 3, fallbackSearches: 3 });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = (table: string) => db.prepare(`SELECT event_key, provider, account_id, sender_id, run_id FROM ${table}
      ORDER BY event_key`).all().map(row => ({ ...row }));
    assert.deepEqual(rows("recall_turns"), [
      { event_key: "turn:runless:discord", provider: "discord", account_id: null, sender_id: null, run_id: null },
      { event_key: "turn:runless:legacy", provider: null, account_id: null, sender_id: null, run_id: null },
      { event_key: "turn:runless:other-acct", provider: "slack", account_id: "other-acct", sender_id: null, run_id: null },
    ], "A's turns are erased; both foreign run-less turns (and the unprovable legacy one in the shared session) survive");
    assert.deepEqual(rows("fallback_search_events"), [
      { event_key: "get:runless:discord", provider: "discord", account_id: null, sender_id: null, run_id: null },
      { event_key: "get:runless:other-acct", provider: "slack", account_id: "other-acct", sender_id: null, run_id: null },
    ], "A's fallback searches are erased; both foreign run-less searches survive");
    assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM fallback_search_events").all()), /private-/u);
  } finally { db.close(); }
});

test("a run-less unattributed memory_get survives when another run's recall query in the session is not identity-matched to the person", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "recall-ledger-purge-unmatched-query-"));
  const dbPath = join(directory.path, MEMORY_DATABASE);
  const shared = { agentId: "main", sessionKey: "agent:main:main", sessionId: "main-session" };
  const personA = { provider: "slack", accountId: "acct-a", senderId: "UA" };
  writeRecallBatch(dbPath, [
    // Astra R4: run A identifies `(slack, acct-a, UA)` ...
    { kind: "turn", record: turnRecord({ ...shared, ...personA, eventKey: "turn:main:run-a", runId: "run-a" }) },
    // ... run B in the same session has ONLY a recall query `(slack, NULL, UA)`: consistent with A, but not matched to acct-a.
    { kind: "query", record: sampleQuery({ ...shared, provider: "slack", accountId: undefined, senderId: "UA",
      eventKey: "tool:run-b:c1", runId: "run-b", source: "tool" }) },
    // A run-less unattributed memory_get in the session cannot be proven to be A's.
    { kind: "fallback_search", record: fallbackRecord({ ...shared, eventKey: "get:runless", runId: undefined, tool: "memory_get",
      turnEventKey: "turn:main:run-a", queryPreview: "qmd://memory/runless.md" }) },
  ]);
  assert.deepEqual(purgeRecallPerson(dbPath, personA), { queries: 0, skillEvents: 0, turns: 1, fallbackSearches: 0 });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM recall_turns").get()?.n), 0, "A's turn is erased");
    assert.deepEqual(db.prepare("SELECT event_key, provider, account_id, sender_id, run_id FROM recall_queries").all()
      .map(row => ({ ...row })), [{ event_key: "tool:run-b:c1", provider: "slack", account_id: null, sender_id: "UA", run_id: "run-b" }],
    "run B's query survives");
    assert.deepEqual(db.prepare("SELECT event_key, run_id, turn_event_key FROM fallback_search_events").all().map(row => ({ ...row })),
      [{ event_key: "get:runless", run_id: null, turn_event_key: null }], "the run-less memory_get survives without the erased turn link");
  } finally { db.close(); }
});
