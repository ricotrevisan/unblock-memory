import assert from "node:assert/strict";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import {
  cleanupRemovedDocuments, IMMEDIATE_MAINTENANCE, purgeQmdStore, readFtsFingerprint, readMaintenanceMeta, writeMaintenanceMeta,
} from "../src/qmd-purge-worker.js";
import {
  certifyOpenedStore, flushDeferredMaintenance, purgeWithDebt, readPurgeDebt, recordPurgeDebt, updateOwingPurge,
} from "../src/qmd-purge-debt.js";
import { enableIncrementalAutoVacuum, QmdMemoryManager } from "../src/manager.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import { resolveSessionSource, resolveSources } from "../src/sources.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { tempDir, type AfterContext } from "./helpers/temp-dir.js";

// Every connection (this thread's and each purge worker's) gives up on a blocked checkpoint fast instead of after 120 s.
process.env.QMD_SQLITE_BUSY_TIMEOUT = "50";

type Db = QMDStore["internal"]["db"];
const pragma = (db: Db, name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as object)[0]);
const freePages = (db: Db) => pragma(db, "freelist_count");
const imageBytes = (db: Db) => pragma(db, "page_count") * pragma(db, "page_size");
const walBytes = async (dbPath: string) => (await stat(`${dbPath}-wal`).catch(() => ({ size: 0 }))).size;

async function markerIn(dbPath: string, marker: string): Promise<boolean> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { if ((await readFile(`${dbPath}${suffix}`)).includes(Buffer.from(marker))) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return false;
}

/** Free pages outside any purge debt. A full VACUUM always empties the freelist, so surviving pages prove it never ran. */
function leaveFreePages(db: Db): number {
  db.exec("CREATE TABLE scratch_free_pages(blob BLOB); INSERT INTO scratch_free_pages VALUES(zeroblob(256 * 1024)); DROP TABLE scratch_free_pages");
  return freePages(db);
}

/** Pins the WAL from QMD's own SQLite library (a second library copy in one process shares no POSIX locks). */
function holdReader(store: QMDStore): () => void {
  store.internal.db.exec("BEGIN");
  store.internal.db.prepare("SELECT COUNT(*) FROM documents").get();
  return () => store.internal.db.exec("COMMIT");
}

/**
 * A file-backed index of 40 kept notes plus `gone.md` holding `marker`, indexed on a connection running
 * `secure_delete = secure`, then checkpointed so the marker sits in the main file's own pages (not just WAL frames).
 */
async function corpusFixture(t: AfterContext, marker: string, secure: "ON" | "OFF" | "FAST" = "ON") {
  const root = await tempDir(t, "unblock-memory-qmd-maintenance-");
  const dir = join(root, "memory");
  await mkdir(dir);
  for (let i = 0; i < 40; i++) await writeFile(join(dir, `kept-${i}.md`), `Kept note ${i} about topic${i}. `.repeat(200));
  const gone = join(dir, "gone.md");
  await writeFile(gone, `${marker} `.repeat(200));
  const dbPath = join(root, "index.sqlite");
  const config = { collections: { memory: { path: dir, pattern: "*.md" } } };
  const store = await createStore({ dbPath, config });
  const { db } = store.internal;
  db.exec(`PRAGMA secure_delete = ${secure}`);
  await store.update();
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  assert.ok(await markerIn(dbPath, marker), "the marker is indexed in the main database file");
  return { dbPath, config, store, db, gone };
}

test("a secure withdrawal erases every deleted plaintext byte with FTS optimize and WAL truncation, never a full VACUUM", async t => {
  for (const path of ["worker", "inline"] as const) {
    await t.test(path, async t => {
      const marker = `zqxsecurewithdrawal${path}marker`;
      const { dbPath, config, store, db, gone } = await corpusFixture(t, marker);
      const reader = await createStore({ dbPath, config });
      try {
        assert.ok(leaveFreePages(db) > 0);
        await unlink(gone);
        const update = await updateOwingPurge(db, () => store.update());
        assert.equal(update.removed, 1);
        assert.equal(readPurgeDebt(db)?.mode, "removed", "a deletion under secure_delete owes no VACUUM");
        let vacuums = 0;
        const spied = { internal: Object.assign(Object.create(store.internal), { vacuumDatabase: () => { vacuums += 1; } }) };
        // A pinned reader keeps every frame the purge writes in the WAL, where it can be measured.
        const image = imageBytes(db);
        const release = holdReader(reader);
        const before = await walBytes(dbPath);
        try {
          if (path === "worker") {
            await assert.rejects(purgeWithDebt(store, "superseded", 0, false), /wal_checkpoint_busy/u);
          } else {
            assert.equal(cleanupRemovedDocuments(spied, update.removed).reason, "wal_checkpoint_busy");
          }
        } finally { release(); }
        const written = await walBytes(dbPath) - before;
        assert.ok(written < image / 2, `the purge wrote ${written} WAL bytes for a ${image}-byte database (a VACUUM rewrites all of it)`);
        assert.ok(freePages(db) > 0, "the freelist survived: no full VACUUM ran");
        // The reader left: the retry only re-verifies and truncates the WAL.
        if (path === "worker") await purgeWithDebt(store, "superseded", 0, false);
        else assert.equal(cleanupRemovedDocuments(spied).completed, true);
        assert.equal(vacuums, 0, "vacuumDatabase was never called");
        // The worker truncated the WAL; only the caller's later debt release (no plaintext) may have appended frames.
        if (path === "inline") assert.equal(await walBytes(dbPath), 0, "WAL truncated");
        assert.equal(await markerIn(dbPath, marker), false, "no deleted plaintext byte survives in main, -wal or -shm");
      } finally {
        await reader.close();
        await store.close();
      }
      assert.equal(await markerIn(dbPath, marker), false);
    });
  }
});

test("a removed purge on an incremental auto-vacuum index returns incrementalVacuumPages free pages (0 = all), no VACUUM", async t => {
  const root = await tempDir(t, "unblock-memory-incremental-vacuum-");
  const dir = join(root, "memory");
  await mkdir(dir);
  for (let i = 0; i < 20; i++) await writeFile(join(dir, `kept-${i}.md`), `Kept note ${i}. `.repeat(200));
  for (const name of ["first", "second"]) await writeFile(join(dir, `${name}.md`), `zqx${name}incrementalmarker `.repeat(400));
  const dbPath = join(root, "index.sqlite");
  const store = await createStore({ dbPath, config: { collections: { memory: { path: dir, pattern: "*.md" } } } });
  const { db } = store.internal;
  try {
    assert.equal(enableIncrementalAutoVacuum(store), true, "a brand-new index converts");
    db.exec("PRAGMA secure_delete = ON");
    await store.update();
    assert.equal(enableIncrementalAutoVacuum(store), true, "already incremental");
    let vacuums = 0;
    t.mock.method(store.internal, "vacuumDatabase", () => { vacuums += 1; });
    for (const [name, pages] of [["first", 4], ["second", 0]] as const) {
      assert.ok(leaveFreePages(db) > pages);
      const before = pragma(db, "page_count");
      await unlink(join(dir, `${name}.md`));
      await updateOwingPurge(db, () => store.update());
      assert.equal(readPurgeDebt(db)?.mode, "removed");
      // Inline on the caller's connection, so the spy sees any VACUUM.
      assert.equal(cleanupRemovedDocuments(store, 1, false, { ...IMMEDIATE_MAINTENANCE, incrementalVacuumPages: pages }).completed, true);
      // Certifies the debt; its owed compaction returns at most `pages` more.
      await purgeWithDebt(store, "superseded", 0, false, { incrementalVacuumPages: pages });
      assert.equal(readPurgeDebt(db), undefined);
      assert.ok(pragma(db, "page_count") < before, `${name}: the file shrank`);
      if (pages) assert.ok(freePages(db) > 0, `${name}: only ${pages} pages were returned`);
      else assert.equal(freePages(db), 0, `${name}: 0 returns every free page`);
      assert.equal(await markerIn(dbPath, `zqx${name}incrementalmarker`), false);
    }
    assert.equal(vacuums, 0);
  } finally { await store.close(); }
});

test("a mutation on a connection without secure_delete (OFF or FAST) still escalates to a full VACUUM", async t => {
  for (const secure of ["OFF", "FAST"] as const) {
    await t.test(secure, async t => {
      const marker = `zqxinsecure${secure.toLowerCase()}marker`;
      const { dbPath, store, db, gone } = await corpusFixture(t, marker, secure);
      try {
        leaveFreePages(db);
        await unlink(gone);
        await updateOwingPurge(db, () => store.update());
        assert.equal(readPurgeDebt(db)?.mode, "vacuum", "freed pages may keep plaintext: the mutation owes a VACUUM");
        await purgeWithDebt(store, "superseded", 0, false);
        assert.equal(readPurgeDebt(db), undefined);
        assert.equal(freePages(db), 0, "the escalated purge ran a full VACUUM");
        assert.equal(pragma(db, "auto_vacuum"), 2, "the VACUUM converted the index to incremental auto-vacuum");
        assert.equal(await markerIn(dbPath, marker), false, "no deleted plaintext byte survives");
      } finally { await store.close(); }
    });
  }
  // Control: without that VACUUM, pages an insecure connection freed keep the plaintext even after optimize + truncate.
  const marker = "zqxinsecurecontrolmarker";
  const { dbPath, store, db, gone } = await corpusFixture(t, marker, "OFF");
  try {
    await unlink(gone);
    const update = await store.update();
    const outcome = cleanupRemovedDocuments(store, update.removed, "removed");
    assert.equal(outcome.completed, true);
    assert.equal(await markerIn(dbPath, marker), true, "the VACUUM is what erases an insecure mutation's freed pages");
    db.exec("PRAGMA secure_delete = ON");
  } finally { await store.close(); }
});

test("a bloated freelist triggers one full VACUUM per persisted cooldown; ratio 0 disables it", async t => {
  const root = await tempDir(t, "unblock-memory-freelist-vacuum-");
  const dbPath = join(root, "index.sqlite");
  const policy = { vacuumMinFreelistRatio: 0.2, vacuumCooldownMs: 60_000 };
  const t0 = 1_800_000_000_000;
  const purgeAt = async (store: QMDStore, now: number, overrides = {}) => {
    recordPurgeDebt(store.internal.db, "superseded");
    await purgeWithDebt(store, "superseded", 0, false, { ...policy, ...overrides, now });
  };
  let store = await createStore({ dbPath, config: { collections: {} } });
  try {
    store.internal.db.exec("PRAGMA secure_delete = ON");
    assert.ok(leaveFreePages(store.internal.db) > 0);
    await purgeAt(store, t0);
    assert.ok(freePages(store.internal.db) > 0, "the first sighting starts the cooldown instead of VACUUMing at once");
    await purgeAt(store, t0 + 59_999);
    assert.ok(freePages(store.internal.db) > 0, "still cooling down");
    await purgeAt(store, t0 + 60_000);
    assert.equal(freePages(store.internal.db), 0, "VACUUMed once the cooldown elapsed");
    assert.equal(readMaintenanceMeta(store.internal.db).lastVacuumAt, t0 + 60_000);
    assert.ok(leaveFreePages(store.internal.db) > 0);
    // A restart must not reset the cooldown: it is persisted in the index.
    await store.close();
    store = await createStore({ dbPath, config: { collections: {} } });
    store.internal.db.exec("PRAGMA secure_delete = ON");
    await purgeAt(store, t0 + 90_000);
    assert.ok(freePages(store.internal.db) > 0, "the persisted cooldown survives a reopen");
    await purgeAt(store, t0 + 120_000);
    assert.equal(freePages(store.internal.db), 0, "the next cooldown elapsed");
    assert.ok(leaveFreePages(store.internal.db) > 0);
    await purgeAt(store, t0 + 10 ** 9, { vacuumMinFreelistRatio: 0, vacuumCooldownMs: 0 });
    assert.ok(freePages(store.internal.db) > 0, "ratio 0 never VACUUMs for bloat alone");
    await purgeAt(store, t0 + 10 ** 9, { vacuumMinFreelistRatio: 1, vacuumCooldownMs: 0 });
    assert.ok(freePages(store.internal.db) > 0, "a freelist below the ratio is left alone");
    await purgeAt(store, t0 + 10 ** 9, { vacuumCooldownMs: 0 });
    assert.equal(freePages(store.internal.db), 0, "cooldown 0 VACUUMs whenever the ratio is met");
  } finally { await store.close(); }
});

test("appended FTS optimize coalesces per interval, flushes when due or on demand; removed and superseded optimize at once", async t => {
  const root = await tempDir(t, "unblock-memory-coalesce-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const { db } = store.internal;
  db.exec("PRAGMA secure_delete = ON");
  const policy = { supersededOptimizeIntervalMs: 600_000 };
  const t0 = 1_800_000_000_000;
  const purgeAt = async (mode: "appended" | "superseded" | "removed", now: number) => {
    recordPurgeDebt(db, mode);
    await purgeWithDebt(store, "superseded", 0, false, { ...policy, now });
    assert.equal(readPurgeDebt(db), undefined, `the ${mode} purge certified its debt`);
    return readMaintenanceMeta(db);
  };
  try {
    assert.deepEqual(await purgeAt("appended", t0), { lastFtsOptimizeAt: t0, purgeDebtVersion: 2 },
      "the first append optimizes (no prior optimize) and starts the interval");
    assert.equal((await purgeAt("appended", t0 + 1_000)).ftsOptimizeOwedSince, t0 + 1_000, "deferred");
    const deferred = await purgeAt("appended", t0 + 2_000);
    assert.deepEqual([deferred.lastFtsOptimizeAt, deferred.ftsOptimizeOwedSince], [t0, t0 + 1_000], "still one deferral");
    // No new debt, but the interval elapsed: the next purge call runs the one coalesced optimize.
    await purgeWithDebt(store, "superseded", 0, false, { ...policy, now: t0 + 600_000 });
    assert.deepEqual(readMaintenanceMeta(db), { lastFtsOptimizeAt: t0 + 600_000, purgeDebtVersion: 2 });
    // A withdrawal and an in-place rewrite never wait, and their optimize covers the deferred appends too.
    assert.equal((await purgeAt("appended", t0 + 601_000)).ftsOptimizeOwedSince, t0 + 601_000);
    assert.deepEqual(await purgeAt("removed", t0 + 602_000), { lastFtsOptimizeAt: t0 + 602_000, purgeDebtVersion: 2 });
    assert.equal((await purgeAt("appended", t0 + 603_000)).ftsOptimizeOwedSince, t0 + 603_000);
    assert.deepEqual(await purgeAt("superseded", t0 + 604_000), { lastFtsOptimizeAt: t0 + 604_000, purgeDebtVersion: 2 });
    // A clean shutdown flushes a pending deferral whatever the interval.
    assert.equal((await purgeAt("appended", t0 + 605_000)).ftsOptimizeOwedSince, t0 + 605_000);
    assert.equal(await flushDeferredMaintenance(store, { ...policy, now: t0 + 606_000 }), true);
    assert.deepEqual(readMaintenanceMeta(db), { lastFtsOptimizeAt: t0 + 606_000, purgeDebtVersion: 2 });
    // Immediate policy (the default for direct callers): every append optimizes.
    recordPurgeDebt(db, "appended");
    await purgeWithDebt(store, "superseded", 0, false, { now: t0 + 607_000 });
    assert.deepEqual(readMaintenanceMeta(db), { lastFtsOptimizeAt: t0 + 607_000, purgeDebtVersion: 2 });
  } finally { await store.close(); }
});

async function managerFixture(t: import("node:test").TestContext) {
  const root = await tempDir(t, "unblock-memory-maintenance-manager-");
  const databasePath = join(root, "openclaw-agent.sqlite");
  const source = resolveSessionSource(join(root, "sessions"), ["channel"]);
  const agent = createAgentDatabase(databasePath);
  insertSession(agent, { sessionId: "fenced", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Opening zqxopeningturn message" } } });
  agent.close();
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: { [source.collection]: { projected: true } } } });
  t.mock.method(backing, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, workspaceDir: root, sources: [source], storeFactory: async () => backing,
    sessions: { agentId: "main", agentName: "Agent", chatTypes: ["channel"], maxExpandedTokens: 500,
      collection: source.collection, databasePath, statePath: join(root, MEMORY_DATABASE), timezone: "UTC" },
    maintenance: { supersededOptimizeIntervalMs: 600_000 },
  });
  let seq = 1;
  const append = (content: string) => {
    using writer = new DatabaseSync(databasePath);
    seq += 1;
    writer.prepare("UPDATE transcript_rewrite_watermarks SET generation = ? WHERE session_id = 'fenced'").run(`generation-${seq}`);
    writer.prepare("INSERT INTO transcript_events VALUES ('fenced', ?, ?, ?)").run(seq,
      JSON.stringify({ type: "message", message: { role: "assistant", content } }), 4000 + seq);
    writer.prepare("INSERT INTO session_transcript_active_events VALUES ('fenced', ?, ?, ?)").run(seq - 1, seq, seq - 1);
  };
  const redactFirst = (content: string) => {
    using writer = new DatabaseSync(databasePath);
    writer.prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = 'fenced' AND seq = 1")
      .run(JSON.stringify({ type: "message", message: { role: "user", content } }));
    writer.prepare("UPDATE transcript_rewrite_watermarks SET generation = ? WHERE session_id = 'fenced'").run(`redacted-${seq}`);
  };
  return { backing, manager, append, redactFirst };
}

test("the manager coalesces a session's strict appends, optimizes a redaction at once, and flushes on close()", async t => {
  const { backing, manager, append, redactFirst } = await managerFixture(t);
  const { db } = backing.internal;
  const meta = () => readMaintenanceMeta(db);
  try {
    await manager.start();
    assert.equal(pragma(db, "secure_delete"), 1, "the manager enables secure_delete on the store it mutates");
    assert.equal((await manager.syncSessions()).updated, 1);
    assert.equal(readPurgeDebt(db), undefined);
    assert.equal(meta().ftsOptimizeOwedSince, undefined, "the first projection optimized (no prior optimize)");
    append("Second zqxappendedturn reply");
    assert.equal((await manager.syncSessions()).updated, 1);
    assert.equal(readPurgeDebt(db), undefined, "the append's debt certified");
    const owed = meta().ftsOptimizeOwedSince;
    assert.ok(owed !== undefined, "a strict append defers its FTS optimize");
    append("Third zqxappendedturn reply");
    await manager.syncSessions();
    assert.equal(meta().ftsOptimizeOwedSince, owed, "consecutive appends coalesce into one deferral");
    // An in-place redaction drops text: never deferred, and the redacted plaintext is gone at once.
    redactFirst("Opening [redacted] message");
    assert.equal((await manager.syncSessions()).updated, 1);
    assert.equal(meta().ftsOptimizeOwedSince, undefined, "the redaction optimized immediately (covering the appends)");
    assert.equal(await markerIn(backing.dbPath, "zqxopeningturn"), false, "the redacted text is gone from the file and its WAL");
    append("Fourth zqxappendedturn reply");
    await manager.syncSessions();
    assert.ok(meta().ftsOptimizeOwedSince !== undefined);
  } finally {
    await manager.close();
  }
  using reopened = new DatabaseSync(backing.dbPath, { readOnly: true });
  const left = reopened.prepare("SELECT key FROM unblock_memory_qmd_maintenance WHERE key = 'qmd_fts_optimize_owed_since'").get();
  assert.equal(left, undefined, "close() flushed the deferred optimize");
});

test("secure_delete is on by default for native manager stores, purge workers and new indexes (incremental auto-vacuum)", async t => {
  const root = await tempDir(t, "unblock-memory-secure-default-");
  await writeFile(join(root, "MEMORY.md"), "Native memory note\n");
  const dbPath = join(root, "index.sqlite");
  // Observe the native store's own connection: QMD opens it through this same better-sqlite3 module.
  const Database = createRequire(import.meta.resolve("@unblocklabs/qmd"))("better-sqlite3") as
    { prototype: { exec(this: Db & { name: string }, sql: string): unknown } };
  const exec = Database.prototype.exec;
  const opened = new Set<Db & { name: string }>();
  Database.prototype.exec = function (sql) { if (this.name === dbPath) opened.add(this); return exec.call(this, sql); };
  t.after(() => { Database.prototype.exec = exec; });
  const manager = new QmdMemoryManager({ dbPath, workspaceDir: root, embeddings: false,
    sources: resolveSources(root, [{ name: "memory", kind: "files", paths: ["MEMORY.md"] }]) });
  try {
    await manager.start();
    Database.prototype.exec = exec;
    const live = [...opened].filter(db => (db as unknown as { open: boolean }).open);
    assert.ok(live.length > 0, "the native store's connection was observed");
    for (const db of live) assert.equal(pragma(db, "secure_delete"), 1, "the native connection zeroes what it frees");
    assert.equal(pragma(live[0]!, "auto_vacuum"), 2, "a brand-new index runs incremental auto-vacuum");
  } finally { await manager.close(); }

  // The purge worker's own connection: an orphan content row it deletes (no VACUUM for leftover residue) is zeroed.
  const store = await createStore({ dbPath, config: { collections: {} } });
  try {
    assert.equal(pragma(store.internal.db, "secure_delete"), 0, "a plain QMD connection does not zero freed pages");
    store.internal.db.exec(`INSERT INTO content(hash, doc, created_at) VALUES('orphan', '${"zqxworkerorphanmarker ".repeat(50)}', '2026-01-01')`);
    store.internal.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    assert.ok(await markerIn(dbPath, "zqxworkerorphanmarker"));
    const free = leaveFreePages(store.internal.db);
    await purgeWithDebt(store, "superseded", 0, false);
    assert.ok(freePages(store.internal.db) > 0 && free > 0, "no VACUUM ran");
    assert.equal(await markerIn(dbPath, "zqxworkerorphanmarker"), false, "the worker's secure_delete zeroed the deleted row");
  } finally { await store.close(); }
});

test("an opened index owes one VACUUM when it predates secure provenance or its open rewrote FTS", async t => {
  const root = await tempDir(t, "unblock-memory-open-provenance-");
  const dbPath = join(root, "index.sqlite");
  assert.equal(readFtsFingerprint(dbPath), undefined, "no file yet");
  let store = await createStore({ dbPath, config: { collections: {} } });
  try {
    assert.equal(certifyOpenedStore(store.internal.db, undefined), false, "a brand-new index owes nothing");
    assert.equal(readMaintenanceMeta(store.internal.db).secureProvenance, 1);
    store.internal.db.exec(`INSERT INTO content(hash, doc, created_at) VALUES('h', 'populated', '2026-01-01')`);
    const fingerprint = readFtsFingerprint(dbPath);
    assert.equal(typeof fingerprint, "string");
    assert.equal(certifyOpenedStore(store.internal.db, fingerprint), false, "certified and unchanged");
    assert.equal(certifyOpenedStore(store.internal.db, "[null,null]"), true, "an open that rewrote FTS owes a VACUUM");
    assert.equal(readPurgeDebt(store.internal.db)?.mode, "vacuum");
    assert.equal(certifyOpenedStore(store.internal.db, null), true, "an unreadable pre-open state is presumed rewritten");
  } finally { await store.close(); }
  // A populated index never certified by this build (an older build or another tool wrote it) owes one VACUUM.
  using legacy = new DatabaseSync(dbPath);
  legacy.exec("DELETE FROM unblock_memory_purge_debt; DELETE FROM unblock_memory_qmd_maintenance WHERE key = 'qmd_secure_provenance'");
  legacy.close();
  store = await createStore({ dbPath, config: { collections: {} } });
  try {
    assert.equal(certifyOpenedStore(store.internal.db, readFtsFingerprint(dbPath)), true);
    assert.equal(readPurgeDebt(store.internal.db)?.mode, "vacuum");
    assert.equal(certifyOpenedStore(store.internal.db, readFtsFingerprint(dbPath)), false, "only once");
  } finally { await store.close(); }
});

test("a legacy index whose open re-normalizes FTS (missing fts_cjk_normalized_version) leaves no withdrawn plaintext", async t => {
  const root = await tempDir(t, "unblock-memory-legacy-fts-");
  const dir = join(root, "memory");
  await mkdir(dir);
  for (let i = 0; i < 30; i++) await writeFile(join(dir, `kept-${i}.md`), `Kept note ${i} about topic${i}. `.repeat(200));
  const marker = "zqxlegacyftsrebuildmarker";
  await writeFile(join(dir, "gone.md"), `${marker} `.repeat(400));
  const dbPath = join(root, "index.sqlite");
  const open = () => new QmdMemoryManager({ dbPath, workspaceDir: root, embeddings: false,
    sources: resolveSources(root, [{ name: "memory", kind: "files", paths: ["memory/*.md"] }]) });
  let manager = open();
  try { await manager.start(); } finally { await manager.close(); }
  // An index last written before QMD's CJK-normalized FTS: the next createStore() rebuilds FTS on open, with
  // secure_delete still OFF, freeing pages (its shadow table's included) that hold the marker's tokens.
  using legacy = new DatabaseSync(dbPath);
  legacy.exec("DELETE FROM store_config WHERE key = 'fts_cjk_normalized_version'");
  legacy.close();
  manager = open();
  try {
    await manager.start();
    await unlink(join(dir, "gone.md"));
    await manager.sync();
  } finally { await manager.close(); }
  assert.equal(await markerIn(dbPath, marker), false, "no withdrawn plaintext survives the open's un-zeroed FTS rewrite");
});

test("a compacted appended retry still truncates the WAL before it certifies", async t => {
  const root = await tempDir(t, "unblock-memory-appended-retry-");
  const dbPath = join(root, "index.sqlite");
  const store = await createStore({ dbPath, config: { collections: {} } });
  const reader = await createStore({ dbPath, config: { collections: {} } });
  try {
    store.internal.db.exec("PRAGMA secure_delete = ON");
    const release = holdReader(reader);
    try {
      // Immediate policy: the appended optimize really runs, then the pinned WAL blocks its truncation.
      const first = await purgeQmdStore(store, "appended", 0, "appended");
      assert.equal(first.reason, "wal_checkpoint_busy");
    } finally { release(); }
    assert.ok(await walBytes(dbPath) > 0, "the optimize's frames are still in the WAL");
    // The retry of that (now compacted) debt owes nothing but the truncation, and must do it.
    assert.deepEqual(await purgeQmdStore(store, "appended", 0, false), { cleaned: 0, completed: true });
    assert.equal(await walBytes(dbPath), 0, "the retry truncated the WAL before certifying");
  } finally {
    await reader.close();
    await store.close();
  }
});

test("a bounded purge worker gives up on a held write lock within its busy bound, open included", { timeout: 30_000 }, async t => {
  const root = await tempDir(t, "unblock-memory-bounded-worker-");
  const dbPath = join(root, "index.sqlite");
  const store = await createStore({ dbPath, config: { collections: {} } });
  const locker = await createStore({ dbPath, config: { collections: {} } });
  const env = process.env.QMD_SQLITE_BUSY_TIMEOUT;
  try {
    locker.internal.db.exec("BEGIN IMMEDIATE");
    // QMD's own busy timeout would block the worker for a minute; the bound must win.
    process.env.QMD_SQLITE_BUSY_TIMEOUT = "60000";
    const detach = new AbortController();
    detach.abort();
    const started = performance.now();
    await assert.rejects(purgeQmdStore(store, "appended", 0, "appended", [], IMMEDIATE_MAINTENANCE, Date.now(),
      { busyTimeoutMs: 200, signal: detach.signal }), /locked|busy/iu);
    assert.ok(performance.now() - started < 10_000, "the worker honored its 200 ms busy bound");
  } finally {
    process.env.QMD_SQLITE_BUSY_TIMEOUT = env;
    try { locker.internal.db.exec("ROLLBACK"); } catch { /* Already released. */ }
    await locker.close();
    await store.close();
  }
});

test("a due deferred optimize on a clean store never fails the caller; a failed one stays owed", async t => {
  const root = await tempDir(t, "unblock-memory-opportunistic-flush-");
  const badPath = join(root, "not-sqlite.sqlite");
  await writeFile(badPath, "a purge worker opening this file fails".repeat(100));
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const t0 = 1_800_000_000_000;
    writeMaintenanceMeta(store.internal.db, { lastFtsOptimizeAt: t0, ftsOptimizeOwedSince: t0 + 1 }, t0);
    const failing = { internal: Object.assign(Object.create(store.internal), { dbPath: badPath }) } as Pick<QMDStore, "internal">;
    assert.equal(await purgeWithDebt(failing, "superseded", 0, false, { supersededOptimizeIntervalMs: 600_000, now: t0 + 600_000 }), 0);
    assert.equal(readMaintenanceMeta(store.internal.db).ftsOptimizeOwedSince, t0 + 1, "the deferral is still owed");
    await purgeWithDebt(store, "superseded", 0, false, { supersededOptimizeIntervalMs: 600_000, now: t0 + 600_000 });
    assert.equal(readMaintenanceMeta(store.internal.db).ftsOptimizeOwedSince, undefined, "a working purge flushes it");
  } finally { await store.close(); }
});

test("the shutdown flush only optimizes FTS: it never starts a freelist VACUUM", async t => {
  const root = await tempDir(t, "unblock-memory-flush-no-vacuum-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  try {
    const { db } = store.internal;
    db.exec("PRAGMA secure_delete = ON");
    assert.ok(leaveFreePages(db) > 0);
    writeMaintenanceMeta(db, { ftsOptimizeOwedSince: 1 }, 1);
    assert.equal(await flushDeferredMaintenance(store, { vacuumMinFreelistRatio: 0.01, vacuumCooldownMs: 0 }), true);
    assert.ok(freePages(db) > 0, "no VACUUM despite a bloated freelist and no cooldown");
    const meta = readMaintenanceMeta(db);
    assert.deepEqual([meta.ftsOptimizeOwedSince, meta.lastVacuumAt], [undefined, undefined]);
  } finally { await store.close(); }
});

test("appended debt defers compaction only for orphans its own appends explain; any other orphan optimizes at once", async t => {
  const root = await tempDir(t, "unblock-memory-unexplained-orphans-");
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const { db } = store.internal;
  const policy = { supersededOptimizeIntervalMs: 600_000 };
  const t0 = 1_800_000_000_000;
  const orphan = (hash: string) => db.prepare("INSERT INTO content(hash, doc, created_at) VALUES(?, ?, '2026-01-01')")
    .run(hash, `orphaned body ${hash}`);
  try {
    db.exec("PRAGMA secure_delete = ON");
    writeMaintenanceMeta(db, { lastFtsOptimizeAt: t0 }, t0);
    orphan("foreign");
    recordPurgeDebt(db, "appended");
    await purgeWithDebt(store, "superseded", 0, false, { ...policy, now: t0 + 1_000 });
    assert.deepEqual([readMaintenanceMeta(db).lastFtsOptimizeAt, readMaintenanceMeta(db).ftsOptimizeOwedSince], [t0 + 1_000, undefined],
      "an unexplained orphan falls back to the caller's superseded floor: optimized immediately");
    orphan("mine");
    recordPurgeDebt(db, "appended");
    await purgeWithDebt(store, "superseded", 0, false, { ...policy, now: t0 + 2_000, explainedOrphans: new Set(["mine"]) });
    assert.equal(readMaintenanceMeta(db).ftsOptimizeOwedSince, t0 + 2_000, "an explained append orphan defers");
    assert.equal(readPurgeDebt(db), undefined);
    assert.equal(Number((db.prepare("SELECT COUNT(*) n FROM content").get() as { n: number }).n), 0, "both orphans erased at once");
  } finally { await store.close(); }
});
