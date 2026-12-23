import assert from "node:assert/strict";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import { purgeQmdStore } from "../src/qmd-purge-worker.js";
import { purgeWithDebt, QmdMemoryManager, readPurgeDebt, recordPurgeDebt, updateOwingPurge } from "../src/manager.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { EXTRACTED_COLLECTION, syncExtractedIndex } from "../src/extraction-index.js";
import type { ExtractedRecord } from "../src/extraction-store.js";
import { resolveSessionSource, resolveSource } from "../src/sources.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { tempDir, type AfterContext } from "./helpers/temp-dir.js";

// Every connection (this thread's and each purge worker's) gives up on a blocked checkpoint fast instead of after 120 s.
process.env.QMD_SQLITE_BUSY_TIMEOUT = "50";

async function deletedFixture(t: AfterContext, marker: string) {
  const root = await tempDir(t, "unblock-memory-purge-debt-");
  const sourceDir = join(root, "memory");
  await mkdir(sourceDir);
  const file = join(sourceDir, "gone.md");
  await writeFile(file, `${marker}\n`);
  await writeFile(join(sourceDir, "kept.md"), "kept content\n");
  const dbPath = join(root, "index.sqlite");
  const store = await createStore({ dbPath, config: { collections: { memory: { path: sourceDir, pattern: "**/*.md" } } } });
  store.internal.db.exec("PRAGMA secure_delete = ON");
  await store.update();
  await unlink(file);
  const update = await store.update();
  return { root, dbPath, store, changed: update.updated + update.removed };
}

async function markerIn(dbPath: string, marker: string): Promise<boolean> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { if ((await readFile(`${dbPath}${suffix}`)).includes(Buffer.from(marker))) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return false;
}

/**
 * The caller's own QMD connection holding a read snapshot pins WAL frames, so the worker's `wal_checkpoint(TRUNCATE)`
 * reports `busy = 1`. (It must be QMD's SQLite library: a second library copy in one process shares no POSIX locks.)
 */
function holdReader(store: QMDStore): () => void {
  store.internal.db.exec("BEGIN");
  store.internal.db.prepare("SELECT COUNT(*) FROM documents").get();
  return () => store.internal.db.exec("COMMIT");
}

test("a busy WAL checkpoint never certifies a purge, in either mode", async (t) => {
  const { store, changed } = await deletedFixture(t, "walbusypurgemarker");
  const release = holdReader(store);
  try {
    const removed = await purgeQmdStore(store, "removed", changed);
    assert.equal(removed.completed, false);
    assert.equal(removed.reason, "wal_checkpoint_busy");
    const superseded = await purgeQmdStore(store, "superseded");
    assert.deepEqual({ completed: superseded.completed, reason: superseded.reason },
      { completed: false, reason: "wal_checkpoint_busy" });
  } finally {
    release();
  }
  try {
    const retried = await purgeQmdStore(store, "removed");
    assert.equal(retried.completed, true, "once the reader leaves, the retry truncates the WAL");
  } finally {
    await store.close();
  }
});

test("busy WAL keeps durable purge debt; it survives a reopen and clears only after a verified purge", async (t) => {
  const { dbPath, store, changed } = await deletedFixture(t, "walbusydebtmarker");
  recordPurgeDebt(store.internal.db, "removed");
  const release = holdReader(store);
  try {
    // Debt already persisted, so the purge does not write on the reader's connection before spawning the worker.
    await assert.rejects(purgeWithDebt(store, "removed", changed, false), /wal_checkpoint_busy/u);
    assert.equal(readPurgeDebt(store.internal.db)?.mode, "removed", "debt is retained, not certified");
  } finally {
    release();
    await store.close();
  }
  // A brand-new store (the next sync invocation, or a restarted gateway) still sees the debt and retries it.
  const reopened = await createStore({ dbPath, config: { collections: {} } });
  try {
    assert.equal(readPurgeDebt(reopened.internal.db)?.mode, "removed");
    await purgeWithDebt(reopened, "superseded");
    assert.equal(readPurgeDebt(reopened.internal.db), undefined, "verified (no-op) cleanup clears the debt");
  } finally {
    await reopened.close();
  }
});

/** A native (non-factory) manager over one file corpus, already synced, plus peer QMD connections on its index. */
async function nativeFileManager(t: AfterContext, marker: string) {
  const root = await tempDir(t, "unblock-memory-sync-purge-");
  const sourceDir = join(root, "memory");
  await mkdir(sourceDir);
  await writeFile(join(sourceDir, "gone.md"), `${marker}\n`);
  await writeFile(join(sourceDir, "kept.md"), "kept content\n");
  const source = resolveSource(sourceDir, "**/*.md", "memory");
  const dbPath = join(root, "index.sqlite");
  const manager = new QmdMemoryManager({ dbPath, workspaceDir: root, sources: [source], embeddings: false });
  await manager.sync();
  const peers: QMDStore[] = [];
  const peer = async () => {
    const store = await createStore({ dbPath, config: { collections: { [source.collection]: { path: source.root, pattern: source.pattern } } } });
    peers.push(store);
    return store;
  };
  const close = async () => { await manager.close(); for (const store of peers) await store.close(); };
  return { dbPath, sourceDir, manager, peer, close };
}

test("a #sync purge whose WAL a concurrent reader briefly pins retries instead of failing the sync", async (t) => {
  const marker = "syncpurgebusyretrymarker";
  const { dbPath, sourceDir, manager, peer, close } = await nativeFileManager(t, marker);
  try {
    const reader = await peer(), probe = await peer();
    await unlink(join(sourceDir, "gone.md"));
    const release = holdReader(reader);
    // The busy attempt marks its retained debt compacted; the reader leaves only after that first failure.
    const busyAttempt = () => probe.internal.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'unblock_memory_purge_debt'").get() !== undefined
      && probe.internal.db.prepare("SELECT 1 FROM unblock_memory_purge_debt WHERE compacted = 1").get() !== undefined;
    let settled = false, released = false;
    const watcher = (async () => {
      while (!settled && !busyAttempt()) await delay(5);
      release();
      released = !settled;
    })();
    try { await manager.sync(); } finally { settled = true; await watcher; }
    assert.equal(released, true, "the first purge attempt hit the pinned WAL while the sync was still running");
    assert.equal(readPurgeDebt(probe.internal.db), undefined, "the bounded retry certified the purge");
    assert.equal(await markerIn(dbPath, marker), false);
  } finally {
    await close();
  }
});

test("a #sync purge still busy after its bounded retries fails closed and keeps its exact debt", async (t) => {
  const marker = "syncpurgestillbusymarker";
  const { dbPath, sourceDir, manager, peer, close } = await nativeFileManager(t, marker);
  try {
    const reader = await peer(), probe = await peer();
    await unlink(join(sourceDir, "gone.md"));
    const release = holdReader(reader);
    const started = performance.now();
    try {
      await assert.rejects(manager.sync(), /wal_checkpoint_busy/u);
      assert.ok(performance.now() - started >= 150, "both short retries waited before the sync failed");
      assert.equal(readPurgeDebt(probe.internal.db)?.mode, "removed", "the uncertified deletion keeps its debt");
    } finally {
      release();
    }
    await manager.sync();
    assert.equal(readPurgeDebt(probe.internal.db), undefined, "the next sync certifies the retained debt");
    assert.equal(await markerIn(dbPath, marker), false);
  } finally {
    await close();
  }
});

test("a #sync whose store.update() fails still runs the owed purge in finally", async (t) => {
  const { sourceDir, manager, peer, close } = await nativeFileManager(t, "syncfailedupdatemarker");
  try {
    const probe = await peer();
    await unlink(join(sourceDir, "gone.md"));
    await writeFile(join(sourceDir, "added.md"), "added content\n");
    probe.internal.db.exec(`CREATE TRIGGER fail_index_write BEFORE INSERT ON documents
      BEGIN SELECT RAISE(ABORT, 'index write failed'); END`);
    try {
      await assert.rejects(manager.sync(), /index write failed/u);
    } finally {
      probe.internal.db.exec("DROP TRIGGER fail_index_write");
    }
    assert.equal(readPurgeDebt(probe.internal.db), undefined, "the failed update's removed debt was purged and certified");
  } finally {
    await close();
  }
});

test("orphan vector rows with no vectors_vec table are erased, so their debt certifies instead of retrying forever", async (t) => {
  const { store } = await deletedFixture(t, "orphanvectormarker");
  const orphans = () => Number((store.internal.db.prepare("SELECT COUNT(*) n FROM content_vectors").get() as { n: number }).n);
  try {
    // No `vectors_vec` table on this index, so QMD's `cleanupOrphanedVectors` returns 0 while verification still sees the
    // `content_vectors` row: no embedding payload exists anywhere, only the orphan chunk metadata.
    assert.equal(store.internal.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'vectors_vec'").get(), undefined);
    store.internal.db.prepare(`INSERT INTO content_vectors(hash, seq, pos, model, embedded_at)
      VALUES('deadbeef-orphan', 0, 0, 'test', '2026-01-01')`).run();
    recordPurgeDebt(store.internal.db, "superseded");
    await purgeWithDebt(store, "superseded");
    assert.equal(orphans(), 0, "the orphan metadata row was erased");
    assert.equal(readPurgeDebt(store.internal.db), undefined, "the purge certified and released its debt");
  } finally {
    await store.close();
  }
});

const walBytes = async (dbPath: string) => (await stat(`${dbPath}-wal`).catch(() => ({ size: 0 }))).size;

test("a busy-WAL retry only re-verifies: VACUUM runs once per debt, and the reader leaving certifies it", async (t) => {
  const marker = "walretryvacuumoncemarker";
  const { root, dbPath, store, changed } = await deletedFixture(t, marker);
  const { db } = store.internal;
  // A concurrent reader on its own connection (QMD's library, so it shares POSIX locks) pins the WAL; the caller's
  // connection stays free to observe and write its debt.
  const reader = await createStore({ dbPath,
    config: { collections: { memory: { path: join(root, "memory"), pattern: "**/*.md" } } } });
  const release = holdReader(reader);
  try {
    // The pinned reader keeps the WAL from restarting, so every frame a purge writes appends to it.
    await assert.rejects(purgeWithDebt(store, "removed", changed), /wal_checkpoint_busy/u);
    assert.equal(readPurgeDebt(db)?.mode, "removed", "the uncertified withdrawal keeps its debt");
    const imageBytes = Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count) *
      Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
    for (let retry = 0; retry < 2; retry++) {
      const before = await walBytes(dbPath);
      await assert.rejects(purgeWithDebt(store, "superseded"), /wal_checkpoint_busy/u);
      const written = await walBytes(dbPath) - before;
      // A VACUUM rewrites every page of the database into the WAL; re-verification writes a few pages at most.
      assert.ok(written < imageBytes / 2, `retry ${retry} wrote ${written} WAL bytes for a ${imageBytes}-byte database`);
    }
    assert.equal(readPurgeDebt(db)?.mode, "removed", "retries never certify while the WAL is pinned");
  } finally {
    release();
    await reader.close();
  }
  try {
    await purgeWithDebt(store, "superseded");
    assert.equal(readPurgeDebt(db), undefined, "the first retry after the reader leaves certifies the debt");
    assert.equal(await markerIn(dbPath, marker), false, "the deleted plaintext is gone from the database and its WAL");
  } finally {
    await store.close();
  }
});

test("a clean store with no persisted debt never spawns the purge worker", async (t) => {
  const root = await tempDir(t, "unblock-memory-purge-clean-");
  const badPath = join(root, "not-sqlite.sqlite");
  await writeFile(badPath, "a purge worker opening this file would fail loudly".repeat(100));
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    // A worker would open `dbPath` (garbage) and reject; resolving proves the clean probe skipped the spawn.
    const probe = { internal: Object.assign(Object.create(store.internal), { dbPath: badPath }) } as Pick<QMDStore, "internal">;
    assert.equal(await purgeWithDebt(probe, "removed", 0), 0);
    assert.equal(await purgeWithDebt(probe, "superseded", 0, false), 0);
    // Persisted debt (or leftover orphans) does force the worker.
    recordPurgeDebt(store.internal.db, "superseded");
    await assert.rejects(purgeWithDebt(probe, "superseded", 0, false));
    assert.ok(readPurgeDebt(store.internal.db), "a failed purge keeps the debt");
  } finally {
    await store.close();
  }
});

async function sessionFixture(t: import("node:test").TestContext) {
  const root = await tempDir(t, "unblock-memory-purge-fence-");
  const databasePath = join(root, "openclaw-agent.sqlite");
  const source = resolveSessionSource(join(root, "sessions"), ["channel"]);
  const agent = createAgentDatabase(databasePath);
  insertSession(agent, { sessionId: "fenced", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Fenced session content" } } });
  agent.close();
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: { [source.collection]: { projected: true } } } });
  let embeds = 0;
  t.mock.method(backing, "embed", async () => { embeds += 1; return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }; });
  // Debt left by an earlier crashed batch: the pre-embed purge must retry (and clear) it.
  recordPurgeDebt(backing.internal.db, "removed");
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, workspaceDir: root, sources: [source], storeFactory: async () => backing,
    sessions: { agentId: "main", agentName: "Agent", chatTypes: ["channel"], maxExpandedTokens: 500,
      collection: source.collection, databasePath, statePath: join(root, MEMORY_DATABASE), timezone: "UTC" },
  });
  return { backing, manager, embeds: () => embeds, resetEmbeds: () => { embeds = 0; },
    purged: () => readPurgeDebt(backing.internal.db) === undefined };
}

test("a lease lost while the pre-embed purge ran blocks the embed", async (t) => {
  const { manager, embeds, resetEmbeds, purged } = await sessionFixture(t);
  try {
    await manager.start();
    resetEmbeds();
    // The fence passes every pre-purge probe (debt still pending) and fails the first probe after the purge settled.
    const beforeWrite = () => { if (purged()) throw new Error("lease lost"); };
    await assert.rejects(manager.syncSessions(true, undefined, { beforeWrite }), /lease lost/u);
    assert.equal(embeds(), 0, "no embed after the post-purge fence failed");
  } finally {
    await manager.close();
  }
});

test("an abort or close that lands during the pre-embed purge blocks the embed", async (t) => {
  {
    const { manager, embeds, resetEmbeds, purged } = await sessionFixture(t);
    const controller = new AbortController();
    try {
      await manager.start();
      resetEmbeds();
      const beforeWrite = () => { if (purged()) controller.abort(new Error("cancelled mid-purge")); };
      await assert.rejects(manager.syncSessions(true, undefined, { beforeWrite, signal: controller.signal }), /cancelled mid-purge/u);
      assert.equal(embeds(), 0);
    } finally {
      await manager.close();
    }
  }
  {
    const { manager, embeds, resetEmbeds, purged } = await sessionFixture(t);
    let closing: Promise<void> | undefined;
    await manager.start();
    resetEmbeds();
    const beforeWrite = () => { if (purged()) closing ??= manager.close(); };
    await assert.rejects(manager.syncSessions(true, undefined, { beforeWrite }), /closed/u);
    assert.equal(embeds(), 0);
    await closing;
  }
});

test("a session sync verifies and clears persisted purge debt", async (t) => {
  const { manager, embeds, purged } = await sessionFixture(t);
  try {
    await manager.start();
    const result = await manager.syncSessions();
    assert.equal(result.updated, 1);
    assert.ok(embeds() > 0);
    assert.equal(purged(), true);
  } finally {
    await manager.close();
  }
});

const tombstones = (store: QMDStore) =>
  Number((store.internal.db.prepare("SELECT COUNT(*) n FROM documents WHERE active = 0").get() as { n: number }).n);

test("an inactive tombstone escalates any purge to a withdrawal and blocks certification until it is gone", async (t) => {
  const { store } = await deletedFixture(t, "tombstoneescalationmarker");
  try {
    assert.ok(tombstones(store) > 0, "the deleted file left an inactive tombstone");
    // A crash before debt was recorded: no debt, caller only asks for the superseded purge.
    assert.equal(readPurgeDebt(store.internal.db), undefined);
    await purgeWithDebt(store, "superseded", 0, false);
    assert.equal(tombstones(store), 0, "escalated to the removed purge");
    assert.equal(readPurgeDebt(store.internal.db), undefined);
  } finally {
    await store.close();
  }
  // A purge that cannot delete the tombstone never clears the debt.
  const memory = await createStore({ dbPath: ":memory:", config: { collections: {} } });
  try {
    memory.internal.db.exec(`INSERT INTO content(hash, doc, created_at) VALUES('tomb', 'x', '2026-01-01');
      INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
      VALUES('memory', 'gone.md', 'gone', 'tomb', '2026-01-01', '2026-01-01', 0)`);
    const stuck = { internal: Object.assign(Object.create(memory.internal), { deleteInactiveDocuments: () => 0 }) } as
      Pick<QMDStore, "internal">;
    recordPurgeDebt(memory.internal.db, "superseded");
    await assert.rejects(purgeWithDebt(stuck, "superseded"), /inactive_documents_remain/u);
    // No removal debt explains this tombstone (unknown provenance): it owes the full VACUUM.
    assert.equal(readPurgeDebt(memory.internal.db)?.mode, "vacuum", "debt kept and escalated while the tombstone exists");
  } finally {
    await memory.close();
  }
});

test("pre-existing debt whose retry deletes 0 rows still compacts FTS; only vacuum debt VACUUMs", async () => {
  for (const [mode, expected] of [["removed", ["optimize"]], ["vacuum", ["optimize", "vacuum"]]] as const) {
    const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
    try {
      const calls: string[] = [];
      const db = store.internal.db;
      const internal = Object.assign(Object.create(store.internal), {
        db: Object.assign(Object.create(db), {
          exec: (sql: string) => { if (/optimize/u.test(sql)) calls.push("optimize"); return db.exec(sql); },
        }),
        vacuumDatabase: () => { calls.push("vacuum"); },
      });
      recordPurgeDebt(db, mode);
      assert.equal(await purgeWithDebt({ internal }, "superseded"), 0);
      assert.deepEqual(calls, expected, mode);
      assert.equal(readPurgeDebt(db), undefined);
    } finally {
      await store.close();
    }
  }
});

test("session retraction and full reconcile record removed debt before mutating the index", async (t) => {
  const { backing, manager } = await sessionFixture(t);
  try {
    await manager.start();
    await manager.syncSessions();
    assert.equal(readPurgeDebt(backing.internal.db), undefined);
    // Simulated crash mid-mutation: the debt must already be durable when QMD is asked to retract/clean up.
    const seen: (string | undefined)[] = [];
    t.mock.method(backing, "syncProjectedCollection", async () => {
      seen.push(readPurgeDebt(backing.internal.db)?.mode);
      throw new Error("crash during cleanup");
    });
    await assert.rejects(manager.syncSessions(true), /crash during cleanup/u);
    t.mock.method(backing, "retractDocument", async () => {
      seen.push(readPurgeDebt(backing.internal.db)?.mode);
      throw new Error("crash during retract");
    });
    // The session disappears, so the next incremental sync retracts its document.
    const agent = new DatabaseSync(join(dirname(backing.dbPath), "openclaw-agent.sqlite"));
    agent.exec("DELETE FROM session_windows WHERE session_id = 'fenced'");
    agent.close();
    await assert.rejects(manager.syncSessions(), /crash during retract/u);
    assert.deepEqual(seen, ["removed", "removed"]);
  } finally {
    await manager.close();
  }
});

test("the native file update owes removed debt before QMD commits, so a crash right after it still purges the old FTS plaintext", async (t) => {
  const root = await tempDir(t, "unblock-memory-update-debt-");
  const sourceDir = join(root, "memory");
  await mkdir(sourceDir);
  const note = join(sourceDir, "note.md");
  await writeFile(note, "zqxstaleplaintext first line\n");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: { memory: { path: sourceDir, pattern: "**/*.md" } } } });
  store.internal.db.exec("PRAGMA secure_delete = ON");
  const { db } = store.internal;
  const residue = () => Number((db.prepare("SELECT COUNT(*) n FROM documents_fts_data WHERE instr(block, CAST('zqxstaleplaintext' AS BLOB)) > 0")
    .get() as { n: number }).n);
  try {
    // A no-op update (nothing superseded) releases its own debt: a clean store never spawns the worker.
    await updateOwingPurge(db, () => store.update());
    assert.equal(readPurgeDebt(db), undefined);
    await writeFile(note, "fresh rewritten body\n");
    let owedDuringUpdate: string | undefined;
    // Simulated crash right after QMD committed the rewrite, before anything after `update()` ran.
    await assert.rejects(updateOwingPurge(db, async () => {
      owedDuringUpdate = readPurgeDebt(db)?.mode;
      await store.update();
      throw new Error("crash after update commit");
    }), /crash after update commit/u);
    assert.equal(owedDuringUpdate, "removed", "debt is durable before QMD touches the index");
    assert.equal(readPurgeDebt(db)?.mode, "removed", "the crash leaves the debt, not just residue");
    assert.ok(residue() > 0, "the superseded plaintext is still in FTS blocks after the crash");
    // The next sync: its update is a no-op that must keep the prior debt, and the cleanup retries the purge.
    await updateOwingPurge(db, () => store.update());
    assert.equal(readPurgeDebt(db)?.mode, "removed");
    await purgeWithDebt(store, "removed", 0);
    assert.equal(readPurgeDebt(db), undefined);
    assert.equal(residue(), 0, "the retried purge erased the superseded FTS plaintext");
  } finally {
    await store.close();
  }
});

test("per-mutation debt: Writer A's no-op releases only its own token, never Writer B's concurrent rewrite debt", async (t) => {
  const root = await tempDir(t, "unblock-memory-debt-writers-");
  const sourceDir = join(root, "memory");
  await mkdir(sourceDir);
  const note = join(sourceDir, "note.md");
  await writeFile(note, "zqxwriterbstale first body\n");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: { memory: { path: sourceDir, pattern: "**/*.md" } } } });
  const { db } = store.internal;
  // Production connections run `secure_delete` (without it every mutation owes `vacuum`, see the secure_delete tests).
  db.exec("PRAGMA secure_delete = ON");
  try {
    await store.update();
    await writeFile(note, "writer b rewritten body\n");
    let writerB: { updated: number; removed: number } | undefined;
    // Writer A records its debt, then Writer B records, rewrites and keeps its own; A's mutation turns out a no-op.
    await updateOwingPurge(db, async () => {
      writerB = await updateOwingPurge(db, () => store.update());
      return { updated: 0, removed: 0 };
    });
    assert.equal(writerB!.updated, 1, "Writer B superseded indexed plaintext");
    const debt = readPurgeDebt(db);
    assert.equal(debt?.mode, "superseded", "Writer B's edit debt survives Writer A's no-op release");
    assert.equal(debt?.tokens.length, 1);
    await purgeWithDebt(store, "removed", 0);
    assert.equal(readPurgeDebt(db), undefined);
  } finally {
    await store.close();
  }
});

test("in-place edits and secure deletions skip VACUUM; a deletion whose settlement failed is purged once by the still-live PID", async t => {
  const root = await tempDir(t, "unblock-memory-file-purge-mode-");
  const note = join(root, "note.md");
  await writeFile(note, "zqxeditold original plaintext\n");
  const store = await createStore({ dbPath: ":memory:", config: { collections: { memory: { path: root, pattern: "*.md" } } } });
  try {
    const { db } = store.internal;
    db.exec("PRAGMA secure_delete = ON");
    const vacuum = t.mock.method(store.internal, "vacuumDatabase");
    const tombstonePurges = t.mock.method(store.internal, "deleteInactiveDocuments");
    await store.update();
    await writeFile(note, "zqxdeleted replacement plaintext\n");
    await updateOwingPurge(db, () => store.update());
    await purgeWithDebt(store, "superseded");
    const residue = (word: string) => db.prepare("SELECT 1 FROM documents_fts_data WHERE instr(block, CAST(? AS BLOB)) > 0").get(word);
    assert.equal(residue("zqxeditold"), undefined);
    assert.equal(vacuum.mock.callCount(), 0);

    db.exec(`CREATE TRIGGER fail_settlement BEFORE UPDATE ON unblock_memory_purge_debt
      BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
    await unlink(note);
    await assert.rejects(updateOwingPurge(db, () => store.update()), /settlement unavailable/);
    assert.deepEqual(debtStates(db), ["pending"]);
    db.exec("DROP TRIGGER fail_settlement");
    await purgeWithDebt(store, "superseded");
    await purgeWithDebt(store, "superseded");
    assert.equal(tombstonePurges.mock.callCount(), 1, "the recovered deletion is purged exactly once");
    assert.equal(vacuum.mock.callCount(), 0, "a secure deletion needs no VACUUM");
    assert.equal(residue("zqxdeleted"), undefined);
    assert.equal(readPurgeDebt(db), undefined);
  } finally { await store.close(); }
});

test("a verified purge clears only the debt it snapshotted, never a token a concurrent writer records mid-purge", async () => {
  const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
  try {
    const db = store.internal.db;
    let concurrent: string | undefined;
    const internal = Object.assign(Object.create(store.internal), {
      db: Object.assign(Object.create(db), {
        exec: (sql: string) => {
          // Writer B records its own debt while Writer A's purge is compacting.
          if (/optimize/u.test(sql)) concurrent ??= recordPurgeDebt(db, "superseded");
          return db.exec(sql);
        },
      }),
      vacuumDatabase: () => undefined,
    });
    recordPurgeDebt(db, "removed");
    await purgeWithDebt({ internal }, "superseded");
    assert.ok(concurrent);
    assert.deepEqual(readPurgeDebt(db), { mode: "superseded", tokens: [concurrent] });
  } finally {
    await store.close();
  }
});

test("a legacy singleton debt row migrates into one per-token row", async () => {
  const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
  try {
    const db = store.internal.db;
    db.exec(`CREATE TABLE unblock_memory_maintenance (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO unblock_memory_maintenance VALUES('qmd_purge_debt', '{"mode":"superseded","token":"legacy-token"}', 1)`);
    assert.deepEqual(readPurgeDebt(db), { mode: "superseded", tokens: ["legacy-token"] });
    assert.equal((db.prepare("SELECT COUNT(*) n FROM unblock_memory_maintenance").get() as { n: number }).n, 0);
  } finally {
    await store.close();
  }
});

test("a projected upsert owes superseded debt before it commits, so a crash after it survives a later no-op file update", async (t) => {
  const { backing, manager } = await sessionFixture(t);
  try {
    await manager.start();
    await manager.syncSessions();
    assert.equal(readPurgeDebt(backing.internal.db), undefined);
    // Rewrite the session so the next incremental sync upserts (supersedes) its projected document.
    const agent = new DatabaseSync(join(dirname(backing.dbPath), "openclaw-agent.sqlite"));
    agent.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'generation-2' WHERE session_id = 'fenced'").run();
    agent.prepare("INSERT INTO transcript_events VALUES ('fenced', 2, ?, 4000)").run(JSON.stringify({
      type: "message", message: { role: "assistant", content: "Rewritten projection" } }));
    agent.prepare("INSERT INTO session_transcript_active_events VALUES ('fenced', 1, 2, 1)").run();
    agent.close();
    const upsert = backing.upsertDocument.bind(backing);
    const durable: (string | undefined)[] = [];
    t.mock.method(backing, "upsertDocument", async (...args: Parameters<typeof upsert>) => {
      durable.push(readPurgeDebt(backing.internal.db)?.mode);
      const result = await upsert(...args);
      assert.equal(result.changed, true);
      // The process dies right here: this is the debt left on disk. The next run's file update is a no-op, which must
      // not erase the FTS cleanup evidence.
      durable.push(readPurgeDebt(backing.internal.db)?.mode);
      await updateOwingPurge(backing.internal.db, async () => ({ updated: 0, removed: 0 }));
      durable.push(readPurgeDebt(backing.internal.db)?.mode);
      throw new Error("crash after upsert commit");
    });
    await assert.rejects(manager.syncSessions(), /crash after upsert commit/u);
    assert.deepEqual(durable, ["superseded", "superseded", "superseded"],
      "debt is durable before the upsert commits and survives a later no-op file update");
  } finally {
    await manager.close();
  }
});

/** An owner from a process that no longer exists: what a crashed writer's `pending` row looks like after a restart. */
const DEAD_OWNER = "2147483646:crashed-boot";
const debtStates = (db: QMDStore["internal"]["db"]) =>
  (db.prepare("SELECT state FROM unblock_memory_purge_debt ORDER BY state").all() as { state: string }[]).map(row => row.state);

test("Purge B never certifies Writer A's pending debt: A rewriting after B's snapshot and dying still leaves debt that recovery purges", async (t) => {
  const root = await tempDir(t, "unblock-memory-debt-inflight-");
  const sourceDir = join(root, "memory");
  await mkdir(sourceDir);
  const note = join(sourceDir, "note.md");
  await writeFile(note, "zqxinflightplaintext original body\n");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: { memory: { path: sourceDir, pattern: "**/*.md" } } } });
  store.internal.db.exec("PRAGMA secure_delete = ON");
  const { db } = store.internal;
  const residue = () => Number((db.prepare("SELECT COUNT(*) n FROM documents_fts_data WHERE instr(block, CAST('zqxinflightplaintext' AS BLOB)) > 0")
    .get() as { n: number }).n);
  try {
    await store.update();
    await writeFile(note, "fresh rewritten body\n");
    let crashed!: () => void;
    const died = new Promise<void>(resolve => { crashed = resolve; });
    // Writer A records its pending debt, Purge B snapshots and verifies, then A commits its rewrite and the process dies
    // before A's `finally` (or its own purge) ever runs: the mutation never settles.
    void updateOwingPurge(db, async () => {
      assert.deepEqual(debtStates(db), ["pending"]);
      await purgeWithDebt(store, "superseded", 0, false);
      assert.deepEqual(debtStates(db), ["pending"], "Purge B kept A's in-flight token");
      await store.update();
      crashed();
      return new Promise<never>(() => { /* dead */ });
    });
    await died;
    assert.equal(readPurgeDebt(db)?.mode, "removed", "A's debt still exists after its commit");
    assert.ok(residue() > 0, "the superseded plaintext is still in FTS blocks");
    // Recovery: the next process sees a pending row whose owner is gone, and certifies it once the purge verifies.
    db.prepare("UPDATE unblock_memory_purge_debt SET owner = ?").run(DEAD_OWNER);
    await purgeWithDebt(store, "superseded", 0, false);
    assert.equal(readPurgeDebt(db), undefined);
    assert.equal(residue(), 0, "recovery erased the stale FTS blocks");
  } finally {
    await store.close();
  }
});

test("legacy debt rows without state/owner migrate as ready and clear after a verified purge", async () => {
  const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
  try {
    const db = store.internal.db;
    db.exec(`CREATE TABLE unblock_memory_purge_debt (token TEXT PRIMARY KEY, mode TEXT NOT NULL);
      INSERT INTO unblock_memory_purge_debt VALUES('old-token', 'superseded')`);
    assert.deepEqual(readPurgeDebt(db), { mode: "superseded", tokens: ["old-token"] });
    assert.deepEqual(debtStates(db), ["ready"]);
    await purgeWithDebt(store, "superseded");
    assert.equal(readPurgeDebt(db), undefined);
  } finally {
    await store.close();
  }
});

test("one pending token protects a whole projection batch, including from purges between writes", async (t) => {
  const { backing, manager } = await sessionFixture(t);
  try {
    await manager.start();
    using agent = new DatabaseSync(join(dirname(backing.dbPath), "openclaw-agent.sqlite"));
    insertSession(agent, { sessionId: "second", chatType: "channel",
      message: { type: "message", message: { role: "user", content: "Another session to rewrite" } } });
    await manager.syncSessions();
    assert.equal(readPurgeDebt(backing.internal.db), undefined);
    for (const id of ["fenced", "second"]) {
      agent.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'generation-2' WHERE session_id = ?").run(id);
      agent.prepare("INSERT INTO transcript_events VALUES (?, 2, ?, 4000)").run(id, JSON.stringify({
        type: "message", message: { role: "assistant", content: `Rewritten projection for ${id}` } }));
      agent.prepare("INSERT INTO session_transcript_active_events VALUES (?, 1, 2, 1)").run(id);
    }
    const upsert = backing.upsertDocument.bind(backing);
    const tokens = new Set<string>();
    let writes = 0;
    t.mock.method(backing, "upsertDocument", async (...args: Parameters<typeof upsert>) => {
      // A concurrent purge (another manager or process on this index) lands while this write is in flight.
      await purgeWithDebt(backing, "superseded", 0, false);
      assert.deepEqual(debtStates(backing.internal.db), ["pending"]);
      tokens.add(readPurgeDebt(backing.internal.db)!.tokens[0]!);
      const result = await upsert(...args);
      assert.equal(result.changed, true);
      if (++writes === 2) throw new Error("crash after upsert commit");
      return result;
    });
    await assert.rejects(manager.syncSessions(), /crash after upsert commit/u);
    assert.equal(tokens.size, 1, "both writes owe the same fenced batch token");
  } finally {
    await manager.close();
  }
});

test("syncExtractedIndex(store, []) owes and runs the removed purge: a withdrawn extraction leaves no FTS block residue", async (t) => {
  const root = await tempDir(t, "unblock-memory-extracted-withdraw-");
  const qmd = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: { [EXTRACTED_COLLECTION]: { projected: true } } } });
  const { db } = qmd.internal;
  // The real projected collection, without downloading an embedding model.
  const store = { internal: qmd.internal, syncProjectedCollection: ((name, docs, options) =>
    qmd.syncProjectedCollection(name, docs, { ...options, embed: false })) as QMDStore["syncProjectedCollection"] };
  const residue = () => Number((db.prepare("SELECT COUNT(*) n FROM documents_fts_data WHERE instr(block, CAST('zqxwithdrawnplaintext' AS BLOB)) > 0")
    .get() as { n: number }).n);
  try {
    const record = { id: "fact-1", revision: 1, observedAt: 1_800_000_000_000, text: "zqxwithdrawnplaintext decided the launch" } as ExtractedRecord;
    await syncExtractedIndex(store, [record]);
    assert.ok(residue() > 0, "the extracted plaintext is indexed");
    assert.equal(readPurgeDebt(db), undefined, "a verified purge certified the publish");
    const withdrawn = await syncExtractedIndex(store, []);
    assert.equal(withdrawn.retracted, 1);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM documents").get() as { n: number }).n), 0);
    assert.equal(readPurgeDebt(db), undefined, "the withdrawal's debt cleared only after a verified purge");
    assert.equal(residue(), 0, "no withdrawn plaintext survives in FTS blocks");
  } finally {
    await qmd.close();
  }
});

/** A real projected extraction store (no embedding model) plus an FTS-block residue probe for `token`. */
async function extractedFixture(t: AfterContext, token: string) {
  const root = await tempDir(t, "unblock-memory-extracted-cleanup-");
  const qmd = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: { [EXTRACTED_COLLECTION]: { projected: true } } } });
  const { db } = qmd.internal;
  const sync = ((name, docs, options) => qmd.syncProjectedCollection(name, docs, { ...options, embed: false })) as QMDStore["syncProjectedCollection"];
  const residue = () => Number((db.prepare("SELECT COUNT(*) n FROM documents_fts_data WHERE instr(block, CAST(? AS BLOB)) > 0")
    .get(token) as { n: number }).n);
  const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  const record = { id: "fact-1", revision: 1, observedAt: 1_800_000_000_000, text: `${token} decided the launch` } as ExtractedRecord;
  return { qmd, db, sync, residue, count, record };
}

test("committed cleanup with foreign pending debt erases FTS residue without releasing live tokens", async t => {
  for (const ownerKind of ["live foreign PID", "this PID from a previous boot"]) {
    await t.test(ownerKind, async t => {
      const { qmd, db, sync, residue, count, record } = await extractedFixture(t, "zqxbootdebtxyz");
      try {
        const kept = { path: "kept/1", content: "Keep this unrelated extraction." };
        await sync(EXTRACTED_COLLECTION, [kept, { path: "withdrawn/1", content: record.text }]);
        const token = recordPurgeDebt(db, "removed");
        const pid = ownerKind === "live foreign PID" ? process.ppid : process.pid;
        db.prepare("UPDATE unblock_memory_purge_debt SET state='pending', owner=? WHERE token=?").run(`${pid}:previous-owner`, token);
        await sync(EXTRACTED_COLLECTION, [kept], { cleanup: true });
        assert.equal(count("SELECT count(*) n FROM documents"), 1);
        assert.ok(residue() > 0, "cleanup committed, but FTS still contains the withdrawn fact");
        await purgeWithDebt(qmd, "superseded");
        assert.equal(residue(), 0, "pending removed debt forces full physical erasure");
        assert.deepEqual(readPurgeDebt(db)?.tokens, ownerKind === "live foreign PID" ? [token] : undefined);
      } finally { await qmd.close(); }
    });
  }
});

test("a cleanup-only projection withdrawal (already-inactive extraction, zero debt) keeps its debt and purges FTS residue", async (t) => {
  const { qmd, db, sync, residue, count, record } = await extractedFixture(t, "zqxcleanuponlytoken");
  try {
    await syncExtractedIndex({ internal: qmd.internal, syncProjectedCollection: sync }, [record]);
    // The extraction is withdrawn without cleanup (an older build, or a crash before purge debt existed): an inactive
    // tombstone remains and nothing owes the purge.
    const deactivated = await sync(EXTRACTED_COLLECTION, [], { cleanup: false });
    assert.equal(deactivated.retracted, 1);
    for (const row of db.prepare("SELECT token FROM unblock_memory_purge_debt").all() as { token: string }[]) {
      db.prepare("DELETE FROM unblock_memory_purge_debt WHERE token = ?").run(row.token);
    }
    assert.equal(readPurgeDebt(db), undefined, "zero debt");
    assert.equal(count("SELECT COUNT(*) n FROM documents WHERE active = 0"), 1, "an already-inactive extraction");
    assert.ok(residue() > 0, "the withdrawn token is still in FTS blocks");
    const result = await syncExtractedIndex({ internal: qmd.internal, syncProjectedCollection: sync }, []);
    // QMD's cleanup deleted the tombstone while reporting no upsert or retraction.
    assert.deepEqual([result.upserted, result.retracted], [0, 0]);
    assert.equal(count("SELECT COUNT(*) n FROM documents"), 0);
    assert.equal(readPurgeDebt(db), undefined, "the cleanup's debt cleared only after a verified purge");
    assert.equal(residue(), 0, "zero FTS blocks still contain the withdrawn token");
  } finally {
    await qmd.close();
  }
});

/**
 * Leaves free pages behind (a scratch table filled, then dropped, outside any purge debt). A VACUUM rebuilds the file
 * and always empties the freelist, so free pages surviving a purge prove it did not rewrite the database.
 */
function leaveFreePages(db: QMDStore["internal"]["db"]): number {
  db.exec("CREATE TABLE scratch_free_pages(blob BLOB); INSERT INTO scratch_free_pages VALUES(zeroblob(256 * 1024)); DROP TABLE scratch_free_pages");
  return freePages(db);
}
const freePages = (db: QMDStore["internal"]["db"]) =>
  Number((db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);

test("an upsert-only projected sync settles to the superseded purge; a secure withdrawal skips VACUUM; secure_delete OFF VACUUMs", async (t) => {
  const marker = "zqxsupersededupsert";
  const { qmd, db, sync, residue, record } = await extractedFixture(t, marker);
  const store = { internal: qmd.internal, syncProjectedCollection: sync };
  // Production stores run `secure_delete` on the mutating connection; only then may a rewrite skip the VACUUM.
  db.exec("PRAGMA secure_delete = ON");
  try {
    await syncExtractedIndex(store, [record]);
    assert.ok(residue() > 0, "the first body is indexed");
    // An in-place rewrite of the same extraction (same path): ordinary superseding content, nothing withdrawn.
    const free = leaveFreePages(db);
    assert.ok(free > 0);
    const rewritten = await syncExtractedIndex(store, [{ ...record, text: "the launch was rescheduled" }]);
    assert.deepEqual([rewritten.upserted, rewritten.retracted], [1, 0]);
    assert.equal(readPurgeDebt(db), undefined, "the superseded purge certified the rewrite");
    assert.equal(residue(), 0, "the superseded body's FTS tokens are still erased");
    assert.ok(freePages(db) > 0, "the upsert did not VACUUM the database");
    assert.equal(await markerIn(qmd.internal.dbPath, marker), false, "the superseded body is gone from the file and its WAL");
    // A real withdrawal keeps the full `removed` erasure, which under `secure_delete` needs no VACUUM.
    leaveFreePages(db);
    const withdrawn = await syncExtractedIndex(store, []);
    assert.equal(withdrawn.retracted, 1);
    assert.equal(readPurgeDebt(db), undefined);
    assert.ok(freePages(db) > 0, "the secure withdrawal did not VACUUM the database");
    assert.equal(residue(), 0);
    assert.equal(await markerIn(qmd.internal.dbPath, "reschedul"), false, "the withdrawn body is gone from the file and its WAL");
    // Without `secure_delete`, freed FTS pages could keep the old plaintext in the freelist: a rewrite keeps the VACUUM.
    db.exec("PRAGMA secure_delete = OFF");
    await syncExtractedIndex(store, [record]);
    leaveFreePages(db);
    await syncExtractedIndex(store, [{ ...record, text: "the launch was rescheduled" }]);
    assert.equal(readPurgeDebt(db), undefined);
    assert.equal(freePages(db), 0, "a rewrite without secure_delete VACUUMed the database");
  } finally {
    await qmd.close();
  }
});

test("a session reconcile that changes nothing owes no purge; rewrites and secure withdrawals owe no VACUUM", async (t) => {
  const { backing, manager } = await sessionFixture(t);
  const { db } = backing.internal;
  // The manager enables `secure_delete` on every store it mutates (factory ones too); this only makes it explicit.
  db.exec("PRAGMA secure_delete = ON");
  try {
    await manager.start();
    await manager.syncSessions();
    assert.equal(readPurgeDebt(db), undefined);
    assert.ok(await markerIn(backing.dbPath, "Fenced session content"), "the original transcript is indexed");
    // A full reconcile replaces the whole projection under `removed` debt, but withdraws nothing here.
    leaveFreePages(db);
    await manager.syncSessions(true);
    assert.equal(readPurgeDebt(db), undefined);
    assert.ok(freePages(db) > 0, "a 0-change reconcile did not VACUUM the database");
    // Rewrite the session, replacing its only message: the reconcile upserts its document in place.
    using agent = new DatabaseSync(join(dirname(backing.dbPath), "openclaw-agent.sqlite"));
    agent.prepare("UPDATE transcript_rewrite_watermarks SET generation = 'generation-2' WHERE session_id = 'fenced'").run();
    agent.prepare("INSERT INTO transcript_events VALUES ('fenced', 2, ?, 4000)").run(JSON.stringify({
      type: "message", message: { role: "assistant", content: "Rewritten projection" } }));
    agent.prepare("UPDATE session_transcript_active_events SET event_seq = 2 WHERE session_id = 'fenced'").run();
    const rewritten = await manager.syncSessions(true);
    assert.equal(rewritten.updated, 1);
    assert.equal(readPurgeDebt(db), undefined, "the superseded purge certified the rewrite");
    assert.ok(freePages(db) > 0, "an upsert-only reconcile did not VACUUM the database");
    assert.equal(await markerIn(backing.dbPath, "Fenced session content"), false,
      "the rewritten-away transcript is gone from the file and its WAL");
    // The session disappears: its retraction is a genuine withdrawal.
    agent.exec("DELETE FROM session_windows WHERE session_id = 'fenced'");
    const removed = await manager.syncSessions(true);
    assert.equal(removed.removed, 1);
    assert.equal(readPurgeDebt(db), undefined);
    assert.ok(freePages(db) > 0, "the secure withdrawal did not VACUUM the database");
    assert.equal(await markerIn(backing.dbPath, "Rewritten projection"), false,
      "the withdrawn transcript is gone from the file and its WAL");
  } finally {
    await manager.close();
  }
});

test("a projected-sync adapter without purge capability is rejected before it can mutate the projection", async (t) => {
  const { qmd, db, sync, residue, count, record } = await extractedFixture(t, "zqxnopurgeadaptertoken");
  try {
    await syncExtractedIndex({ internal: qmd.internal, syncProjectedCollection: sync }, [record]);
    let calls = 0;
    const adapter = { syncProjectedCollection: ((...args) => { calls++; return sync(...args); }) as QMDStore["syncProjectedCollection"] };
    await assert.rejects(syncExtractedIndex(adapter as unknown as Parameters<typeof syncExtractedIndex>[0], []), /purge-capable/u);
    assert.equal(calls, 0, "the projection was never called");
    assert.equal(count("SELECT COUNT(*) n FROM documents WHERE active = 1"), 1, "the projection is unchanged");
    assert.equal(readPurgeDebt(db), undefined);
    assert.ok(residue() > 0, "still indexed (nothing was withdrawn without a purge)");
  } finally {
    await qmd.close();
  }
});
