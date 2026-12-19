import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import {
  clusterReference,
  ensureMemoryAnalysisSchema,
  latestAnalysisCollections,
  markMemoryAnalysisStale,
  MEMBER_HYDRATION_SQL,
  readAnalysisSummary,
  readCluster,
  readClusters,
  runAnalysisWorker,
} from "../src/analysis.js";
import { tempDir } from "./helpers/temp-dir.js";

type AnalysisDatabase = QMDStore["internal"]["db"];

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      await readFile(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

function insertChunk(
  db: AnalysisDatabase,
  hash: string,
  text: string,
  active = 1,
  modifiedAt = "now",
): void {
  db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, ?)").run(hash, text, "now");
  db.prepare(`INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
    VALUES ('memory', ?, 'Memory', ?, 'now', ?, ?)`).run(`${hash}.md`, hash, modifiedAt, active);
  db.prepare(`INSERT INTO content_vectors(hash, seq, pos, chunk_len, model, embed_fingerprint, total_chunks, embedded_at)
    VALUES (?, 0, 0, ?, 'model', 'fingerprint', 1, 'now')`).run(hash, text.length);
}

function insertRun(db: AnalysisDatabase, id = "run", completedAt = "2026-08-24T10:00:00Z"): void {
  db.prepare(`INSERT INTO memory_analysis_runs
    (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
    VALUES (?, ?, ?, 'digest', 'model', 'fingerprint', 768, '{}', NULL)`)
    .run(id, completedAt, completedAt);
}

test("creates only the clean analysis schema", async (t) => {
  const root = await tempDir(t, "unblock-memory-schema-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    const rows = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'memory_analysis_%'
      ORDER BY name
    `).all<{ name: string }>();
    assert.deepEqual(rows.map((row) => row.name), [
      "memory_analysis_clusters",
      "memory_analysis_duplicate_occurrences",
      "memory_analysis_memberships",
      "memory_analysis_runs",
    ]);
    const views = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'view' AND name LIKE 'memory_analysis_%'
      ORDER BY name
    `).all<{ name: string }>();
    assert.deepEqual(views.map((row) => row.name), ["memory_analysis_available_memberships"]);
    const runColumns = db.prepare("PRAGMA table_info(memory_analysis_runs)").all<{ name: string }>();
    assert.ok(runColumns.some((column) => column.name === "stale_at"));
    const membershipColumns = db.prepare("PRAGMA table_info(memory_analysis_memberships)").all<{ name: string }>();
    assert.ok(!membershipColumns.some((column) => column.name === "is_noise"));
    const foreignKeys = db.prepare("PRAGMA foreign_key_list(memory_analysis_memberships)")
      .all<{ table: string }>();
    assert.deepEqual([...new Set(foreignKeys.map((key) => key.table))], ["memory_analysis_runs"]);
    const duplicateColumns = db.prepare("PRAGMA table_info(memory_analysis_duplicate_occurrences)")
      .all<{ name: string; pk: number }>();
    assert.deepEqual(duplicateColumns.map((column) => column.name), [
      "run_id",
      "content_fingerprint",
      "canonical_hash",
      "canonical_seq",
      "duplicate_hash",
      "duplicate_seq",
    ]);
    assert.deepEqual(duplicateColumns.filter((column) => column.pk > 0).map((column) => column.name),
      ["run_id", "duplicate_hash", "duplicate_seq"]);
    const duplicateForeignKeys = db.prepare(
      "PRAGMA foreign_key_list(memory_analysis_duplicate_occurrences)",
    ).all<{ table: string }>();
    assert.deepEqual([...new Set(duplicateForeignKeys.map((key) => key.table))], ["memory_analysis_runs"]);
  } finally {
    await store.close();
  }
});

test("reads the latest analysis collection allowlist", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-collections-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    ensureMemoryAnalysisSchema(store.internal.db);
    insertRun(store.internal.db);
    assert.equal(latestAnalysisCollections(store.internal.db), undefined);
    store.internal.db.prepare(
      `UPDATE memory_analysis_runs SET params_json = ? WHERE id = 'run'`,
    ).run(JSON.stringify({ collections: ["sessions", "memory"] }));
    assert.deepEqual(latestAnalysisCollections(store.internal.db), ["sessions", "memory"]);
  } finally {
    await store.close();
  }
});

test("rejects an incomplete latest run for summary, list, and fetch reads", async (t) => {
  const root = await tempDir(t, "unblock-memory-invalid-analysis-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertChunk(db, "hash", "memory");
    insertRun(db);
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 1, 2, 0.9)").run();
    db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run', 'hash', 0, 1, 0.9, 0.1, 0, 0, 1)").run();

    assert.equal(readAnalysisSummary(db), undefined);
    assert.equal(readClusters(db).status, "not_analyzed");
    assert.equal(readCluster(db, clusterReference("run", 1)).status, "not_analyzed");
  } finally {
    await store.close();
  }
});

test("excludes inactive QMD documents from cluster members and availability", async (t) => {
  const root = await tempDir(t, "unblock-memory-inactive-analysis-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    for (const [hash, active] of [
      ["active", 1],
      ["inactive", 0],
      ["active-noise", 1],
      ["inactive-noise", 0],
    ] as const) {
      insertChunk(db, hash, `${hash} context`, active);
    }
    insertRun(db);
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 4, 2, 0.8)").run();
    const insertMembership = db.prepare(`INSERT INTO memory_analysis_memberships
      VALUES ('run', ?, 0, ?, ?, ?, 1.0, 2.0, ?)`);
    insertMembership.run("active", 4, 0.99, 0.01, 1);
    insertMembership.run("inactive", 4, 0.5, 0.5, 2);
    insertMembership.run("active-noise", -1, 0, 0.4, null);
    insertMembership.run("inactive-noise", -1, 0, 0.9, null);

    const listed = readClusters(db);
    assert.equal(listed.clusters[0]?.size, 2);
    assert.equal(listed.clusters[0]?.availableSize, 1);
    assert.equal(listed.clusters[0]?.preview?.hash, "active");
    assert.equal(listed.noise?.size, 2);
    assert.equal(listed.noise?.availableSize, 1);

    const cluster = readCluster(db, listed.clusters[0]!.clusterId);
    assert.deepEqual(cluster.members?.map((member) => member.hash), ["active"]);
    const noise = readCluster(db, listed.noise!.clusterId);
    assert.deepEqual(noise.members?.map((member) => member.hash), ["active-noise"]);
  } finally {
    await store.close();
  }
});

test("lists short cluster references and fetches representative and noise members in order", async (t) => {
  const root = await tempDir(t, "unblock-memory-read-analysis-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    const dates = new Map([
      ["rank-two", "2026-08-02T00:00:00Z"],
      ["rank-one", "2026-08-03T00:00:00Z"],
      ["unranked", "2026-08-01T00:00:00Z"],
      ["noise-low", "2026-08-04T00:00:00Z"],
      ["noise-high", "2026-08-05T00:00:00Z"],
    ]);
    for (const [hash, modifiedAt] of dates) {
      insertChunk(db, hash, `${hash} context `.repeat(300), 1, modifiedAt);
    }
    db.prepare(`INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
      VALUES ('sessions', 'unranked-alias.md', 'Session', 'unranked', 'now', '2026-08-04T00:00:00Z', 1),
             ('sessions', 'unranked-inactive.md', 'Session', 'unranked', 'now', '2026-08-10T00:00:00Z', 0)`).run();
    insertRun(db);
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 4, 3, 0.8)").run();
    const insertMembership = db.prepare(`INSERT INTO memory_analysis_memberships
      VALUES ('run', ?, 0, ?, ?, ?, 1.0, 2.0, ?)`);
    insertMembership.run("rank-two", 4, 0.99, 0.01, 2);
    insertMembership.run("rank-one", 4, 0.5, 0.5, 1);
    insertMembership.run("unranked", 4, 0.9, 0.1, null);
    insertMembership.run("noise-low", -1, 0, 0.4, null);
    insertMembership.run("noise-high", -1, 0, 0.9, null);

    assert.equal(readAnalysisSummary(db)?.members, 5);
    const listed = readClusters(db);
    assert.equal(listed.status, "ok");
    assert.equal(listed.stale, false);
    assert.equal(listed.analyzedAt, "2026-08-24T10:00:00Z");
    assert.match(listed.clusters[0]?.clusterId ?? "", /^[0-9a-f]{10}$/);
    assert.equal(listed.clusters[0]?.preview?.hash, "rank-one");
    assert.equal(listed.clusters[0]?.preview?.probability, 0.5);
    assert.deepEqual(listed.clusters[0]?.preview?.sourcePaths, ["qmd://memory/rank-one.md"]);
    assert.ok(Buffer.byteLength(listed.clusters[0]!.preview!.text) <= 600);
    assert.equal(listed.clusters[0]?.availableSize, 3);
    assert.match(listed.noise?.clusterId ?? "", /^[0-9a-f]{10}$/);

    const cluster = readCluster(db, listed.clusters[0]!.clusterId, 20);
    assert.deepEqual(cluster.members?.map((member) => member.hash), ["rank-one", "rank-two", "unranked"]);
    assert.deepEqual(cluster.members?.map((member) => member.sourceModifiedAt), [
      "2026-08-03T00:00:00Z",
      "2026-08-02T00:00:00Z",
      "2026-08-04T00:00:00Z",
    ]);
    assert.ok(cluster.members?.every((member) => Buffer.byteLength(member.text) <= 2_000));
    assert.ok((cluster.members?.reduce((sum, member) => sum + Buffer.byteLength(member.text), 0) ?? 0) <= 12_000);
    assert.deepEqual(cluster.page, { offset: 0, returned: 3, total: 3, hasMore: false });

    const scoreDescending = readCluster(db, listed.clusters[0]!.clusterId, 1, 1, "score_desc");
    assert.deepEqual(scoreDescending.members?.map((member) => member.hash), ["unranked"]);
    assert.deepEqual(scoreDescending.page, {
      offset: 1,
      returned: 1,
      total: 3,
      hasMore: true,
      nextOffset: 2,
    });
    assert.deepEqual(
      readCluster(db, listed.clusters[0]!.clusterId, 20, 0, "score_asc").members?.map((member) => member.hash),
      ["rank-one", "unranked", "rank-two"],
    );
    assert.deepEqual(
      readCluster(db, listed.clusters[0]!.clusterId, 20, 0, "date_asc").members?.map((member) => member.hash),
      ["rank-two", "rank-one", "unranked"],
    );
    assert.deepEqual(
      readCluster(db, listed.clusters[0]!.clusterId, 20, 0, "date_desc").members?.map((member) => member.hash),
      ["unranked", "rank-one", "rank-two"],
    );

    const noise = readCluster(db, listed.noise!.clusterId, 20);
    assert.deepEqual(noise.members?.map((member) => member.hash), ["noise-high", "noise-low"]);
    assert.deepEqual(
      readCluster(db, listed.noise!.clusterId, 20, 0, "score_asc").members?.map((member) => member.hash),
      ["noise-low", "noise-high"],
    );
  } finally {
    await store.close();
  }
});

test("cluster pages honor the requested size, including unlimited", async (t) => {
  const root = await tempDir(t, "unblock-memory-page-clusters-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertRun(db);
    for (let id = 1; id <= 55; id++) {
      insertChunk(db, `chunk-${id}`, `chunk ${id}`);
      db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', ?, 1, 0.8)").run(id);
      db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run', ?, 0, ?, 0.9, 0.1, 1.0, 2.0, NULL)").run(`chunk-${id}`, id);
    }
    const first = readClusters(db, 50);
    assert.equal(first.clusters.length, 50);
    assert.deepEqual(first.page, { offset: 0, returned: 50, total: 55, hasMore: true, nextOffset: 50 });
    const rest = readClusters(db, 50, first.page!.nextOffset);
    assert.equal(rest.clusters.length, 5);
    assert.deepEqual(rest.page, { offset: 50, returned: 5, total: 55, hasMore: false });
    const seen = new Set([...first.clusters, ...rest.clusters].map(cluster => cluster.clusterId));
    assert.equal(seen.size, 55, "pages neither repeat nor skip a cluster");
    assert.equal(readClusters(db, 55).clusters.length, 55, "positive requests are not capped at 50");
    assert.equal(readClusters(db, 0).clusters.length, 55, "zero returns all clusters");
  } finally {
    await store.close();
  }
});

test("sorts by resolved event time while labeling modified-time fallbacks", async (t) => {
  const root = await tempDir(t, "unblock-memory-event-time-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertChunk(db, "dated", "dated memory", 1, "2026-08-25T12:00:00Z");
    insertChunk(db, "ambiguous", "ambiguous memory", 1, "2026-08-01T12:00:00Z");
    db.prepare("UPDATE documents SET path = 'memory/2026-07-01.md' WHERE hash = 'dated'").run();
    db.prepare("UPDATE documents SET path = 'archive.md' WHERE hash = 'ambiguous'").run();
    insertRun(db);
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 2, 2, 0.8)").run();
    db.prepare(`INSERT INTO memory_analysis_memberships VALUES
      ('run', 'dated', 0, 2, 0.9, 0.1, 0, 0, 1),
      ('run', 'ambiguous', 0, 2, 0.8, 0.2, 0, 0, 2)`).run();

    const clusterId = clusterReference("run", 2);
    const first = readCluster(db, clusterId, 20, 0, "date_asc");
    assert.deepEqual(first.members?.map((member) => member.hash), ["dated", "ambiguous"]);
    assert.deepEqual(first.members?.map((member) => ({
      eventTime: member.eventTime,
      basis: member.eventTimeBasis,
      sourceModifiedAt: member.sourceModifiedAt,
    })), [
      {
        eventTime: "2026-07-01T00:00:00.000Z",
        basis: "path",
        sourceModifiedAt: "2026-08-25T12:00:00Z",
      },
      { eventTime: null, basis: null, sourceModifiedAt: "2026-08-01T12:00:00Z" },
    ]);

    db.prepare(`INSERT INTO memory_temporal_annotations
      (collection, path, qmd_hash, qmd_seq, event_time, basis, document_wide)
      VALUES ('memory', 'archive.md', 'ambiguous', 0, '2026-06-01T00:00:00Z', 'agent_verified', 0)`)
      .run();
    const annotated = readCluster(db, clusterId, 20, 0, "date_asc");
    assert.deepEqual(annotated.members?.map((member) => member.hash), ["ambiguous", "dated"]);
    assert.equal(annotated.members?.[0]?.eventTimeBasis, "agent_verified");
  } finally {
    await store.close();
  }
});

test("sorts timezone-offset dates and candidate aliases by actual instant", async (t) => {
  const root = await tempDir(t, "unblock-memory-offset-time-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertChunk(db, "offset", "offset memory", 1, "2026-08-01T00:30:00+02:00");
    insertChunk(db, "zulu", "zulu memory", 1, "2026-07-31T23:00:00Z");
    db.prepare("UPDATE documents SET path = 'offset.md' WHERE hash = 'offset'").run();
    db.prepare("UPDATE documents SET path = 'zulu.md' WHERE hash = 'zulu'").run();
    db.prepare(`INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
      VALUES ('memory', 'zulu-earlier-alias.md', 'Memory', 'zulu', 'now',
              '2026-08-01T00:30:00+02:00', 1)`).run();
    insertRun(db);
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 3, 2, 0.8)").run();
    db.prepare(`INSERT INTO memory_analysis_memberships VALUES
      ('run', 'offset', 0, 3, 0.9, 0.1, 0, 0, 1),
      ('run', 'zulu', 0, 3, 0.8, 0.2, 0, 0, 2)`).run();

    const detail = readCluster(db, clusterReference("run", 3), 20, 0, "date_asc");
    assert.deepEqual(detail.members?.map((member) => member.hash), ["offset", "zulu"]);
    assert.equal(detail.members?.[1]?.eventTimeSource, "qmd://memory/zulu.md");
  } finally {
    await store.close();
  }
});

test("uses stable score ties and shares excerpt and alias budgets across full pages", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-page-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertRun(db);
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 3, 50, 0.5)").run();
    const insertMembership = db.prepare(`INSERT INTO memory_analysis_memberships
      VALUES ('run', ?, 0, 3, 0.5, 0.5, 1.0, 2.0, NULL)`);
    for (let index = 49; index >= 0; index -= 1) {
      const hash = `hash-${String(index).padStart(2, "0")}`;
      insertChunk(db, hash, `${hash} ${"context ".repeat(500)}`, 1, "2026-08-01T00:00:00Z");
      insertMembership.run(hash);
    }

    const detail = readCluster(db, readClusters(db).clusters[0]!.clusterId, 50, 0, "score_desc");
    assert.equal(detail.members?.length, 50);
    assert.equal(detail.members?.[0]?.hash, "hash-00");
    assert.equal(detail.members?.[49]?.hash, "hash-49");
    assert.ok(detail.members?.every((member) => member.text.length > 0));
    assert.ok(detail.members?.every((member) => member.sourcePaths.length >= 1));
    assert.ok((detail.members?.reduce((sum, member) => sum + Buffer.byteLength(member.text), 0) ?? 0) <= 12_000);
    assert.ok((detail.members?.reduce((sum, member) => sum + member.sourcePaths.length, 0) ?? 0) <= 50);
  } finally {
    await store.close();
  }
});

test("retains stale memberships when QMD content disappears and reports availableSize", async (t) => {
  const root = await tempDir(t, "unblock-memory-stale-read-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertChunk(db, "kept", "kept memory");
    insertChunk(db, "deleted", "deleted memory");
    insertRun(db);
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 1, 2, 0.9)").run();
    db.prepare(`INSERT INTO memory_analysis_memberships VALUES
      ('run', 'kept', 0, 1, 0.9, 0.1, 0, 0, 1),
      ('run', 'deleted', 0, 1, 0.8, 0.2, 0, 0, 2)`).run();

    markMemoryAnalysisStale(db);
    const staleAt = db.prepare("SELECT stale_at FROM memory_analysis_runs WHERE id = 'run'")
      .get<{ stale_at: string }>()?.stale_at;
    assert.ok(staleAt);
    markMemoryAnalysisStale(db);
    assert.equal(db.prepare("SELECT stale_at FROM memory_analysis_runs WHERE id = 'run'")
      .get<{ stale_at: string }>()?.stale_at, staleAt);

    db.prepare("DELETE FROM content_vectors WHERE hash = 'deleted'").run();
    const listed = readClusters(db);
    assert.equal(listed.stale, true);
    assert.equal(listed.staleSince, staleAt);
    assert.match(listed.hint ?? "", /memory_recluster/);
    assert.equal(listed.clusters[0]?.size, 2);
    assert.equal(listed.clusters[0]?.availableSize, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_analysis_memberships")
      .get<{ count: number }>()?.count, 2);

    const detail = readCluster(db, listed.clusters[0]!.clusterId, 20);
    assert.equal(detail.cluster?.availableSize, 1);
    assert.deepEqual(detail.members?.map((member) => member.hash), ["kept"]);
  } finally {
    await store.close();
  }
});

test("cluster references are deterministic within a run and rejected after a new run", async (t) => {
  const root = await tempDir(t, "unblock-memory-cluster-reference-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertChunk(db, "hash", "memory");
    insertRun(db, "run-one", "2026-08-24T10:00:00Z");
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run-one', 7, 1, 0.9)").run();
    db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run-one', 'hash', 0, 7, 0.9, 0.1, 0, 0, 1)").run();
    const oldReference = readClusters(db).clusters[0]!.clusterId;
    assert.equal(oldReference, clusterReference("run-one", 7));

    insertRun(db, "run-two", "2026-08-24T11:00:00Z");
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run-two', 7, 1, 0.9)").run();
    db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run-two', 'hash', 0, 7, 0.9, 0.1, 0, 0, 1)").run();
    const newReference = readClusters(db).clusters[0]!.clusterId;
    assert.notEqual(newReference, oldReference);
    const oldFetch = readCluster(db, oldReference);
    assert.equal(oldFetch.status, "not_found");
    assert.match(oldFetch.hint ?? "", /memory_list_clusters/);
  } finally {
    await store.close();
  }
});

test("spawns the configured executable with fixed database and optional config arguments", async (t) => {
  const root = await tempDir(t, "unblock-memory-worker-");
  const executable = join(root, "worker with spaces");
  const capture = join(root, "args.txt");
  await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' "$@" > '${capture}'\n`);
  await chmod(executable, 0o700);
  const collections = ["memory", "sessions"];
  await runAnalysisWorker({ executable, dbPath: "/tmp/index path.sqlite", collections });
  assert.equal(
    await readFile(capture, "utf8"),
    `--db\n/tmp/index path.sqlite\n--collections-json\n${JSON.stringify(collections)}\n`,
  );

  const options = {
    space: { method: "none" as const, nComponents: 20 },
    hdbscan: { minClusterSize: 12, clusterSelectionMethod: "leaf" as const },
    seed: 7,
  };
  await runAnalysisWorker({ executable, dbPath: "/tmp/index path.sqlite", collections, options });
  assert.equal(
    await readFile(capture, "utf8"),
    `--db\n/tmp/index path.sqlite\n--collections-json\n${JSON.stringify(collections)}\n` +
      `--config-json\n${JSON.stringify(options)}\n`,
  );
});

test("rejects with arbitrary reasons without spawning an already-aborted worker", async (t) => {
  const root = await tempDir(t, "unblock-memory-worker-pre-abort-");
  const executable = join(root, "does-not-exist");
  for (const reason of [
    undefined,
    null,
    "cancelled",
    42,
    false,
    { message: "cancelled" },
  ] as const) {
    const controller = new AbortController();
    if (reason === undefined) controller.abort();
    else controller.abort(reason);
    const expected = controller.signal.reason;
    await assert.rejects(
      runAnalysisWorker({
        executable,
        dbPath: join(root, "index.sqlite"),
        collections: ["memory"],
        signal: controller.signal,
      }),
      (error) => error === expected,
    );
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
});

test("settles once when spawning the worker emits an error and close", async (t) => {
  const root = await tempDir(t, "unblock-memory-worker-error-");
  const controller = new AbortController();
  const pending = runAnalysisWorker({
    executable: join(root, "does-not-exist"),
    dbPath: join(root, "index.sqlite"),
    collections: ["memory"],
    signal: controller.signal,
  });
  await assert.rejects(pending, (error) => (error as NodeJS.ErrnoException).code === "ENOENT");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("aborting reclustering force-kills a worker that ignores SIGTERM", async (t) => {
  const root = await tempDir(t, "unblock-memory-worker-abort-");
  const executable = join(root, "worker");
  const ready = join(root, "ready.txt");
  const stopped = join(root, "stopped.txt");
  await writeFile(executable, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(stopped)}, "stopped");
});
writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1_000);
`);
  await chmod(executable, 0o700);
  const controller = new AbortController();
  const listenerCount = getEventListeners(controller.signal, "abort").length;
  const pending = runAnalysisWorker({
    executable,
    dbPath: join(root, "index.sqlite"),
    collections: ["memory"],
    signal: controller.signal,
  });
  assert.equal(getEventListeners(controller.signal, "abort").length, listenerCount + 1);
  await waitForFile(ready);
  const reason = { message: "cancelled" };
  const abortedAt = Date.now();
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.ok(Date.now() - abortedAt < 2_000);
  assert.equal(await readFile(stopped, "utf8"), "stopped");
  assert.equal(getEventListeners(controller.signal, "abort").length, listenerCount);
});

test("pages member keys before hydrating documents, preserving every sort order", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-prehydrate-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertRun(db);
    const size = 400;
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 7, ?, 0.5)").run(size);
    const insertMembership = db.prepare(`INSERT INTO memory_analysis_memberships
      VALUES ('run', ?, 0, 7, ?, ?, 1.0, 2.0, ?)`);
    for (let index = 0; index < size; index += 1) {
      const hash = `big-${String(index).padStart(4, "0")}`;
      const day = String(1 + (index * 7) % 28).padStart(2, "0");
      insertChunk(db, hash, `${hash} body`, 1, `2026-08-${day}T00:00:00Z`);
      insertMembership.run(hash, (index * 37 % 101) / 101, (index * 13 % 97) / 97, index % 3 ? index : null);
    }
    const clusterId = readClusters(db).clusters[0]!.clusterId;
    // Capture every bound key list: the hydration pass must only ever see one page of keys.
    const prepare = db.prepare.bind(db);
    const hydrated: number[] = [];
    (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("json_each(?)")) return statement;
      return new Proxy(statement, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key !== "all") return typeof value === "function" ? value.bind(target) : value;
        return (...args: unknown[]) => { hydrated.push((JSON.parse(String(args[0])) as unknown[]).length); return value.apply(target, args); };
      } });
    }) as typeof db.prepare;
    for (const sort of ["representative", "score_desc", "score_asc", "date_desc", "date_asc"] as const) {
      const all: string[] = [];
      for (let offset = 0; offset < size; offset += 50) {
        const page = readCluster(db, clusterId, 50, offset, sort);
        assert.equal(page.members?.length, 50);
        all.push(...page.members!.map(member => member.hash));
      }
      assert.equal(new Set(all).size, size, `${sort}: pages are disjoint and complete`);
      // Spot-check the order contract on the paged result.
      const firstPage = readCluster(db, clusterId, 50, 0, sort).members!;
      if (sort === "score_desc") assert.ok(firstPage.every((m, i) => !i || firstPage[i - 1]!.probability >= m.probability));
      if (sort === "date_asc") assert.ok(firstPage.every((m, i) => !i || firstPage[i - 1]!.sourceModifiedAt <= m.sourceModifiedAt));
    }
    assert.ok(hydrated.length > 0 && hydrated.every(count => count === 50), "only one page is ever hydrated");
  } finally {
    await store.close();
  }
});

test("alias display caps are configurable and allSourcePaths stays uncapped", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-aliases-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    insertRun(db);
    insertChunk(db, "shared", "shared memory");
    for (let i = 1; i <= 7; i++) {
      db.prepare(`INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
        VALUES ('memory', ?, 'Memory', 'shared', 'now', 'now', 1)`).run(`copy-${i}.md`);
    }
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 1, 1, 0.9)").run();
    db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run', 'shared', 0, 1, 0.9, 0.1, 0, 0, 1)").run();
    const clusterId = readClusters(db).clusters[0]!.clusterId;
    const capped = readCluster(db, clusterId).members![0]!;
    assert.equal(capped.sourcePaths.length, 5);
    assert.equal(capped.allSourcePaths, undefined);
    const full = readCluster(db, clusterId, 20, 0, "representative", { includeAllSourcePaths: true }).members![0]!;
    assert.equal(full.sourcePaths.length, 5);
    assert.equal(full.allSourcePaths?.length, 8);
    const unlimited = readCluster(db, clusterId, 20, 0, "representative", { maxAliasesPerMember: 0, maxTotalAliases: 0 }).members![0]!;
    assert.equal(unlimited.sourcePaths.length, 8);
    assert.equal(readClusters(db, 20, 0, { maxAliasesPerMember: 0, maxTotalAliases: 0 }).clusters[0]!.preview?.sourcePaths.length, 8);
  } finally {
    await store.close();
  }
});

function seedLargeCluster(db: AnalysisDatabase, size: number, clusterId = 7): void {
  insertRun(db);
  db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', ?, ?, 0.5)").run(clusterId, size);
  const content = db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, 'now')");
  const document = db.prepare(`INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
    VALUES ('memory', ?, 'Memory', ?, 'now', ?, 1)`);
  const vector = db.prepare(`INSERT INTO content_vectors(hash, seq, pos, chunk_len, model, embed_fingerprint, total_chunks, embedded_at)
    VALUES (?, 0, 0, ?, 'model', 'fingerprint', 1, 'now')`);
  const membership = db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run', ?, 0, ?, ?, ?, 1.0, 2.0, ?)");
  db.exec("BEGIN");
  for (let index = 0; index < size; index += 1) {
    const hash = `large-${String(index).padStart(6, "0")}`;
    content.run(hash, `${hash} body`);
    document.run(`${hash}.md`, hash, `2026-08-${String(1 + index % 28).padStart(2, "0")}T00:00:00Z`);
    vector.run(hash, hash.length + 5);
    membership.run(hash, clusterId, (index * 37 % 101) / 101, (index * 13 % 97) / 97, index);
  }
  db.exec("COMMIT");
}

const pageKeys = (from: number, count: number) =>
  JSON.stringify(Array.from({ length: count }, (_, index) => [`large-${String(from + index).padStart(6, "0")}`, 0]));

test("member hydration is key-first: json_each drives primary-key probes of memberships", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-plan-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    seedLargeCluster(db, 200);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${MEMBER_HYDRATION_SQL}`)
      .all<{ detail: string }>(pageKeys(0, 50), "run", 7, "").map(row => row.detail);
    // The membership primary key, as SQLite reports it (never its auto-generated index name spelled out here).
    const primaryKey = db.prepare("SELECT name FROM pragma_index_list('memory_analysis_memberships') WHERE origin='pk'")
      .get<{ name: string }>()?.name;
    assert.ok(primaryKey, "memberships have a primary-key index");
    const keyColumns = db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all<{ name: string }>(primaryKey)
      .map(row => row.name);
    const membershipAccess = plan.filter(detail => /^(SCAN|SEARCH) m\b/u.test(detail));
    assert.ok(membershipAccess.length > 0, plan.join("\n"));
    assert.ok(!membershipAccess.some(detail => detail.startsWith("SCAN")), `no broad membership scan:\n${plan.join("\n")}`);
    for (const detail of membershipAccess) {
      // An indexed point lookup: the primary key, every one of its columns bound by equality.
      assert.ok(detail.includes(` INDEX ${primaryKey} `), plan.join("\n"));
      const bound = /\((.*)\)$/u.exec(detail)?.[1]?.split(" AND ") ?? [];
      assert.deepEqual(bound, keyColumns.map(column => `${column}=?`), plan.join("\n"));
    }
    // Every membership probe is preceded by the json_each scan that drives it.
    let lastKeyScan = -1;
    plan.forEach((detail, index) => {
      if (/^SCAN k VIRTUAL TABLE/u.test(detail)) lastKeyScan = index;
      if (/^SEARCH m\b/u.test(detail)) assert.ok(lastKeyScan >= 0 && lastKeyScan < index, plan.join("\n"));
    });
    assert.ok(!plan.some(detail => detail.includes("idx_memory_analysis_memberships_cluster")), plan.join("\n"));
  } finally {
    await store.close();
  }
});

test("hydrating one 50-row page of a 16k-member cluster stays fast without ANALYZE statistics", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-scale-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    seedLargeCluster(db, 16_000);
    const hydrate = db.prepare(MEMBER_HYDRATION_SQL);
    const keys = pageKeys(8_000, 50);
    assert.equal(hydrate.all(keys, "run", 7, "").length, 50);
    const started = performance.now();
    const runs = 5;
    for (let run = 0; run < runs; run += 1) hydrate.all(keys, "run", 7, "");
    const perPage = (performance.now() - started) / runs;
    // Typically < 1 ms; the cluster-driven plan took ~190 ms here. Generous bound against CI noise.
    assert.ok(perPage < 50, `hydration took ${perPage.toFixed(2)} ms per page`);
    const page = readCluster(db, readClusters(db).clusters[0]!.clusterId, 50, 8_000, "score_desc");
    assert.equal(page.members?.length, 50);
    assert.equal(page.page?.total, 16_000);
  } finally {
    await store.close();
  }
});

test("a cluster page reads count, keys, hydration and aliases from one snapshot", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-snapshot-");
  const dbPath = join(root, "index.sqlite");
  const store = await createStore({ dbPath, config: { collections: {} } });
  const writer = new DatabaseSync(dbPath);
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    seedLargeCluster(db, 60);
    writer.exec("PRAGMA busy_timeout = 5000");
    const clusterId = readClusters(db).clusters[0]!.clusterId;
    const handle = db as unknown as { inTransaction?: boolean; isTransaction?: boolean };
    const prepare = db.prepare.bind(db);
    const transactional: boolean[] = [];
    let raced = false;
    (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      transactional.push(Boolean(handle.inTransaction ?? handle.isTransaction));
      // A concurrent recluster/sync commits between key selection and hydration.
      if (sql === MEMBER_HYDRATION_SQL && !raced) {
        raced = true;
        writer.exec("DELETE FROM memory_analysis_memberships WHERE run_id = 'run'");
      }
      return prepare(sql);
    }) as typeof db.prepare;
    const page = readCluster(db, clusterId, 50, 0, "score_desc");
    (db as { prepare: typeof db.prepare }).prepare = prepare;
    assert.ok(raced, "the concurrent commit ran mid-page");
    assert.ok(transactional.length > 3 && transactional.every(Boolean), "every page query ran inside the read snapshot");
    assert.equal(handle.inTransaction ?? handle.isTransaction, false, "the snapshot is released");
    assert.equal(page.page?.total, 60);
    assert.equal(page.members?.length, 50, "hydration sees the same snapshot as the count and key selection");
    assert.ok(page.members?.every(member => member.sourcePaths.length === 1));
    // The next page observes the committed delete.
    assert.equal(readCluster(db, clusterId, 50, 0, "score_desc").page?.total ?? 0, 0);
  } finally {
    writer.close();
    await store.close();
  }
});

test("cluster page snapshot rolls back on failure and joins an outer transaction", async (t) => {
  const root = await tempDir(t, "unblock-memory-analysis-rollback-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    seedLargeCluster(db, 5);
    const handle = db as unknown as { inTransaction?: boolean; isTransaction?: boolean };
    const clusterId = readClusters(db).clusters[0]!.clusterId;
    const prepare = db.prepare.bind(db);
    (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      if (sql === MEMBER_HYDRATION_SQL) throw new Error("boom");
      return prepare(sql);
    }) as typeof db.prepare;
    assert.throws(() => readCluster(db, clusterId, 50, 0), /boom/u);
    (db as { prepare: typeof db.prepare }).prepare = prepare;
    assert.equal(handle.inTransaction ?? handle.isTransaction, false);
    db.exec("BEGIN");
    try {
      assert.equal(readCluster(db, clusterId, 50, 0).members?.length, 5);
      assert.equal(handle.inTransaction ?? handle.isTransaction, true, "an outer transaction is left open");
    } finally {
      db.exec("COMMIT");
    }
  } finally {
    await store.close();
  }
});

test("duplicate groups look up canonical occurrences through the canonical index", async (t) => {
  const root = await tempDir(t, "unblock-memory-dup-index-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const db = store.internal.db;
    ensureMemoryAnalysisSchema(db);
    ensureMemoryAnalysisSchema(db);
    const pageJson = JSON.stringify(Array.from({ length: 50 }, (_, i) => [`h${i}`, i]));
    const plan = db.prepare(`EXPLAIN QUERY PLAN
      WITH page(hash, seq) AS MATERIALIZED (
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
      ),
      matched_ids AS (
        SELECT d.rowid AS rid FROM page p CROSS JOIN memory_analysis_duplicate_occurrences d
        WHERE d.run_id = ? AND d.canonical_hash = p.hash AND d.canonical_seq = p.seq
        UNION
        SELECT d.rowid AS rid FROM page p CROSS JOIN memory_analysis_duplicate_occurrences d
        WHERE d.run_id = ? AND d.duplicate_hash = p.hash AND d.duplicate_seq = p.seq
      )
      SELECT duplicate_document.collection, duplicate_document.path, duplicates.content_fingerprint, COUNT(*) AS occurrence_count
      FROM matched_ids m
      JOIN memory_analysis_duplicate_occurrences duplicates ON duplicates.rowid = m.rid
      JOIN documents duplicate_document ON duplicate_document.hash = duplicates.duplicate_hash AND duplicate_document.active = 1
      WHERE EXISTS (SELECT 1 FROM documents cd WHERE cd.hash = duplicates.canonical_hash AND cd.active = 1)
      GROUP BY duplicate_document.collection, duplicate_document.path, duplicates.content_fingerprint`)
      .all<{ detail: string }>(pageJson, "run", "run").map((row) => row.detail).join("\n");
    assert.match(plan, /idx_memory_analysis_dup_canonical \(run_id=\? AND canonical_hash=\? AND canonical_seq=\?\)/, plan);
    assert.doesNotMatch(plan, /SCAN documents/, plan);
  } finally {
    await store.close();
  }
});
