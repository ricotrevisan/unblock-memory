import assert from "node:assert/strict";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import { purgeQmdStore } from "../src/qmd-purge-worker.js";
import { tempDir, type AfterContext } from "./helpers/temp-dir.js";

async function markerIn(dbPath: string, marker: string): Promise<boolean> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { if ((await readFile(`${dbPath}${suffix}`)).includes(Buffer.from(marker))) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return false;
}

/** The caller's connection refuses maintenance, so a successful purge proves the worker's own connection ran it. */
function mainThreadForbidden(store: QMDStore): Pick<QMDStore, "internal"> {
  const forbid = () => { throw new Error("purge maintenance ran on the main thread"); };
  return { internal: Object.assign(Object.create(store.internal), {
    vacuumDatabase: forbid, deleteInactiveDocuments: forbid, cleanupOrphanedContent: forbid, cleanupOrphanedVectors: forbid,
  }) };
}

async function deletedFixture(t: AfterContext, marker: string) {
  const root = await tempDir(t, "unblock-memory-purge-worker-");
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
  return { dbPath, store, changed: update.updated + update.removed };
}

test("file-backed purge runs off the main thread and removes deleted plaintext from disk", async (t) => {
  const marker = "offthreadpurgemarkerqq";
  const { dbPath, store, changed } = await deletedFixture(t, marker);
  try {
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    const outcome = await purgeQmdStore(mainThreadForbidden(store), "removed", changed).finally(() => clearInterval(timer));
    assert.ok(outcome.cleaned > 0);
    assert.equal(outcome.completed, true);
    assert.ok(ticks > 0, "the main event loop kept running while the worker purged");
    const count = store.internal.db.prepare("SELECT COUNT(*) AS n FROM content WHERE doc LIKE ?").get(`%${marker}%`) as { n: number };
    assert.equal(count.n, 0);
    assert.equal((await store.getStatus()).totalDocuments, 1, "the caller's connection still reads the compacted index");
    assert.equal(await markerIn(dbPath, marker), false);
    assert.equal((await stat(`${dbPath}-wal`).catch(() => ({ size: 0 }))).size, 0, "WAL truncated");
  } finally {
    await store.close();
  }
});

test("purges of one database serialize and the superseded mode runs off-thread too", async (t) => {
  const { store, changed } = await deletedFixture(t, "serializedpurgemarker");
  try {
    const forbidden = mainThreadForbidden(store);
    const results = await Promise.all([purgeQmdStore(forbidden, "removed", changed), purgeQmdStore(forbidden, "superseded"),
      purgeQmdStore(forbidden, "removed", 0)]);
    assert.ok(results[0]!.cleaned > 0);
    assert.deepEqual(results.slice(1).map(result => result.cleaned), [0, 0], "later purges observe the first one's committed cleanup");
    assert.ok(results.every(result => result.completed), "every mode verifies orphans and truncates the WAL");
  } finally {
    await store.close();
  }
});

test("in-memory stores purge inline on the caller's connection; only the vacuum mode VACUUMs", async () => {
  for (const [mode, expected] of [["removed", 0], ["vacuum", 1]] as const) {
    const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
    try {
      let vacuums = 0;
      const internal = Object.assign(Object.create(store.internal), {
        deleteInactiveDocuments: () => 1, vacuumDatabase: () => { vacuums += 1; },
      });
      assert.deepEqual(await purgeQmdStore({ internal }, mode), { cleaned: 1, completed: true });
      assert.equal(vacuums, expected, mode);
    } finally {
      await store.close();
    }
  }
});

test("maintenance failures inside the worker propagate to the caller", async (t) => {
  const root = await tempDir(t, "unblock-memory-purge-worker-bad-");
  const dbPath = join(root, "not-sqlite.sqlite");
  await writeFile(dbPath, "this is not a sqlite database at all, not even close".repeat(100));
  const fake = { internal: { dbPath } } as unknown as Pick<QMDStore, "internal">;
  await assert.rejects(purgeQmdStore(fake, "removed", 1));
});

/** Inline (`:memory:`) store whose maintenance calls are recorded; row cleanup counts are scripted. */
async function spiedStore(cleaned: { inactive?: number; content?: number } = {}) {
  const store = await createStore({ dbPath: ":memory:", config: { collections: {} } });
  const calls: string[] = [];
  const db = store.internal.db;
  const spyDb = Object.assign(Object.create(db), {
    exec: (sql: string) => { if (/optimize/u.test(sql)) calls.push("optimize"); return db.exec(sql); },
    prepare: (sql: string) => { if (/wal_checkpoint/u.test(sql)) calls.push("checkpoint"); return db.prepare(sql); },
  });
  const internal = Object.assign(Object.create(store.internal), {
    db: spyDb,
    deleteInactiveDocuments: () => cleaned.inactive ?? 0,
    cleanupOrphanedVectors: () => 0,
    cleanupOrphanedContent: () => cleaned.content ?? 0,
    vacuumDatabase: () => { calls.push("vacuum"); },
  });
  return { store, maintenance: { internal } as Pick<QMDStore, "internal">, calls };
}

test("superseded purges compact FTS before certifying when content was cleaned or debt owes compaction", async () => {
  for (const [cleaned, owed, expected] of [
    [1, false, ["optimize", "checkpoint"]],
    [0, "superseded", ["optimize", "checkpoint"]],
    [0, false, ["checkpoint"]],
  ] as const) {
    const { store, maintenance, calls } = await spiedStore({ content: cleaned });
    try {
      assert.deepEqual(await purgeQmdStore(maintenance, "superseded", 0, owed), { cleaned, completed: true });
      assert.deepEqual(calls, expected, `cleaned=${cleaned} owed=${owed}`);
    } finally {
      await store.close();
    }
  }
});

test("a retried withdrawal purge that deletes 0 rows still compacts FTS and checkpoints; only vacuum debt VACUUMs", async () => {
  for (const [owed, expected] of [["removed", ["optimize", "checkpoint"]], ["vacuum", ["optimize", "vacuum", "checkpoint"]]] as const) {
    const { store, maintenance, calls } = await spiedStore();
    try {
      assert.deepEqual(await purgeQmdStore(maintenance, owed, 0, owed), { cleaned: 0, completed: true });
      assert.deepEqual(calls, expected, owed);
    } finally {
      await store.close();
    }
  }
});
