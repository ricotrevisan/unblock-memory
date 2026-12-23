import assert from "node:assert/strict";
import { setTimeout as waitTimeout } from "node:timers/promises";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import test from "node:test";
import { createStore, type QMDStore } from "@unblocklabs/qmd";
import chokidar, { type FSWatcher } from "chokidar";
import {
  buildReadResult,
  cleanupRemovedDocuments,
  enableSecureDelete,
  expandSessionSearchHit,
  ignoredWatchPath,
  QmdMemoryManager,
  type ManagerStore,
} from "../src/manager.js";
import { clusterReference, ensureMemoryAnalysisSchema } from "../src/analysis.js";
import { DEFAULTS } from "../src/defaults.js";
import { resolveConfig } from "../src/config.js";
import { EXTRACTED_COLLECTION } from "../src/extraction-index.js";
import { ExtractionStore } from "../src/extraction-store.js";
import { resolveFleetCommonsConfig, summarizeFleetCommons } from "../src/fleet-commons.js";
import { resolveConfiguredSkillPath, resolveSessionSource, resolveSource, resolveSources } from "../src/sources.js";
import { createAgentDatabase, insertSession } from "./helpers/session-database.js";
import { reviewFixture } from "./helpers/review-store.js";
import { listFiles, sqliteSessionState } from "./helpers/session-index.js";
import { tempDir } from "./helpers/temp-dir.js";
import { projectSessionDocument } from "../src/session-projector.js";
import { MEMORY_DATABASE } from "../src/memory-database.js";
import type { SessionManifest } from "../src/session-sync-state.js";

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(25);
  }
}

async function assertMarkerAbsent(dbPath: string, marker: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      const bytes = await readFile(`${dbPath}${suffix}`);
      assert.equal(bytes.includes(Buffer.from(marker)), false, `${marker} remains in index.sqlite${suffix}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

type ManagerStoreOverrides = Partial<ManagerStore> & Partial<Pick<QMDStore, "internal">>;

/** No-op projected-collection API for fake stores (sessions/extracted are QMD projected collections). */
const projectedStoreDefaults = {
  async upsertDocument() { return { changed: false, hash: "", docid: "", generation: 0 }; },
  async retractDocument() { return { deactivated: false, generation: 0 }; },
  async syncProjectedCollection() { return { upserted: 0, unchanged: 0, retracted: 0, embedded: 0, generation: 0 }; },
  async getCollectionGeneration() { return 0; },
} satisfies Pick<ManagerStore, "upsertDocument" | "retractDocument" | "syncProjectedCollection" | "getCollectionGeneration">;

/** Session manifests live in `unblock-memory.sqlite` (no `sessions-manifest.json`). */
function writeSessionManifest(statePath: string, manifest: unknown): void {
  const sqlite = sqliteSessionState(statePath);
  try { sqlite.state.writeManifest(manifest as SessionManifest); } finally { sqlite.close(); }
}

function readSessionManifest(statePath: string): SessionManifest {
  const sqlite = sqliteSessionState(statePath);
  try { return sqlite.state.readManifest(); } finally { sqlite.close(); }
}

function createManagerStore(
  overrides: ManagerStoreOverrides = {},
): ManagerStore & Partial<Pick<QMDStore, "internal">> {
  return {
    async update() {
      return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async embed() {
      return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
    },
    async getStatus() {
      return { totalDocuments: 0, needsEmbedding: 0, hasVectorIndex: true, collections: [] };
    },
    async listCollections() { return []; },
    async vsearch() { return []; },
    async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
    async close() {},
    ...projectedStoreDefaults,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("closes an unassigned QMD store when early schema setup fails and blocks reopen if close fails", async t => {
  const root = await tempDir(t, "unblock-memory-store-init-");
  const dbPath = join(root, "index.sqlite");
  const seed = await createStore({ dbPath, config: { collections: {} } });
  seed.internal.db.exec("CREATE TABLE memory_analysis_memberships (broken TEXT)");
  const prototype = Object.getPrototypeOf(seed.internal.db);
  const close = seed.internal.db.close;
  await seed.close();
  const closed: QMDStore["internal"]["db"][] = [];
  let failClose = false;
  t.mock.method(prototype, "close", function (this: QMDStore["internal"]["db"]) {
    // Only store connections count: the pre-open FTS fingerprint read uses (and closes) a read-only handle.
    if ((this as unknown as { readonly: boolean }).readonly) return close.call(this);
    closed.push(this);
    if (failClose) throw new Error("cleanup failed too");
    close.call(this);
  });
  const manager = new QmdMemoryManager({ dbPath, workspaceDir: root, sources: [] });
  let closedManager = false;
  t.after(async () => {
    failClose = false;
    if (!closedManager) await manager.close().catch(() => undefined);
    const leaked = closed.at(-1);
    if (leaked) try { close.call(leaked); } catch {}
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(manager.sync(), /no such column: run_id/);
    assert.equal(closed.length, attempt);
  }
  assert.equal(new Set(closed).size, 2, "retry must create a new store when prior close succeeded");

  failClose = true;
  await assert.rejects(manager.sync(), /no such column: run_id/);
  await assert.rejects(manager.sync(), /cleanup failed too/, "unreleased store must block reopening");
  assert.equal(new Set(closed).size, 3, "blocked retry must not open a colliding handle");
  closedManager = true;
  await assert.rejects(manager.close(), (err: unknown) => err instanceof AggregateError && err.errors.some(e => /cleanup failed too/.test(String(e))), "retirement must reject until release succeeds");
});

function reviewResponse(kind: "claim" | "cluster") {
  return Response.json({ answers: kind === "claim"
    ? { relation: { type: "choice", choice: "supports", confidence: 0.99,
        probabilities: { supports: 0.99, contradicts: 0.005, insufficient_evidence: 0.005 } } }
    : { member_0: { type: "choice", choice: "wrapper", confidence: 0.99,
        probabilities: { wrapper: 0.97, encoding: 0.01, boilerplate: 0.01, none_or_uncertain: 0.01 } } },
  });
}

for (const kind of ["claim", "cluster"] as const) {
  test(`${kind} inference does not block searches; final verification waits for mutations`, { timeout: 5000 }, async t => {
    const f = await reviewFixture(t); t.after(f.close);
    const note = await f.insert("Ava approved staging.");
    const mutationStarted = deferred<void>(), finishMutation = deferred<void>();
    const manager = new QmdMemoryManager({ dbPath: join(f.source.root, "manager.sqlite"), workspaceDir: f.source.root,
      sources: [f.source], storeFactory: async () => createManagerStore({ internal: f.store.internal,
        async update() {
          mutationStarted.resolve(); await finishMutation.promise;
          f.db.prepare("UPDATE documents SET active = 0").run();
          return { collections: 1, indexed: 0, updated: 0, unchanged: 0, removed: 1, skipped: 0, needsEmbedding: 0 };
        },
      }),
    });
    t.after(async () => { finishMutation.resolve(); await manager.close(); });
    await manager.diagnostics();
    const clusterId = f.cluster([note.hash]);
    const fetched = deferred<void>(), response = deferred<Response>();
    t.after(() => response.resolve(Response.json({})));
    t.mock.method(globalThis, "fetch", async () => { fetched.resolve(); return response.promise; });
    const options = { corpora: ["memory"], apiKey: "fake-secret", timeoutMs: 2000, signal: new AbortController().signal };
    const pending = kind === "claim"
      ? manager.reviewClaim({ ...options, claim: note.text, citations: [{ path: note.uri, from: 1, lines: 1 }] })
      : manager.reviewCluster({ ...options, clusterId });
    await fetched.promise;
    // These must complete while the provider response is still deliberately held.
    assert.deepEqual(await manager.search("staging"), []);
    await manager.diagnostics();
    const mutation = manager.sync();
    await mutationStarted.promise;
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    response.resolve(reviewResponse(kind));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, "freshness check must wait for the in-progress mutation");
    finishMutation.resolve(); await mutation;
    assert.equal((await pending).status, "unavailable");
  });

  test(`${kind} review cancels while queued and closes without waiting for the provider`, { timeout: 5000 }, async t => {
    const f = await reviewFixture(t); t.after(f.close);
    const note = await f.insert("Ava approved staging.");
    const mutationStarted = deferred<void>(), finishMutation = deferred<void>();
    const manager = new QmdMemoryManager({ dbPath: join(f.source.root, "manager.sqlite"), workspaceDir: f.source.root,
      sources: [f.source], storeFactory: async () => createManagerStore({ internal: f.store.internal,
        async update() { mutationStarted.resolve(); await finishMutation.promise;
          return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 }; },
      }),
    });
    t.after(async () => { finishMutation.resolve(); await manager.close(); });
    await manager.diagnostics();
    const clusterId = f.cluster([note.hash]);
    const run = (signal: AbortSignal) => {
      const options = { corpora: ["memory"], apiKey: "fake-secret", timeoutMs: 2000, signal };
      return kind === "claim"
        ? manager.reviewClaim({ ...options, claim: note.text, citations: [{ path: note.uri, from: 1, lines: 1 }] })
        : manager.reviewCluster({ ...options, clusterId });
    };
    const fetched = deferred<void>(), response = deferred<Response>();
    t.after(() => response.resolve(Response.json({})));
    let providerSignal: AbortSignal | null | undefined;
    const fetch = t.mock.method(globalThis, "fetch", async (...[_url, init]: Parameters<typeof globalThis.fetch>) => {
      providerSignal = init?.signal;
      fetched.resolve(); return response.promise;
    });
    const mutation = manager.sync(); await mutationStarted.promise;
    const controller = new AbortController();
    const rejected = assert.rejects(run(controller.signal), { name: "AbortError" });
    controller.abort(); await rejected;
    assert.equal(fetch.mock.callCount(), 0);
    finishMutation.resolve(); await mutation;
    const closingReview = assert.rejects(run(new AbortController().signal), { name: "AbortError" });
    await fetched.promise;
    await manager.close();
    await closingReview;
    assert.equal(providerSignal?.aborted, true);
    await assert.rejects(run(new AbortController().signal), { name: "AbortError" });
    // A late provider response must not reopen/access the manager's database.
    const prepare = t.mock.method(f.db, "prepare");
    response.resolve(reviewResponse(kind));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test("bounds default memory reads and provides continuation", () => {
  const content = Array.from({ length: 150 }, (_, index) => `line ${index + 1}`).join("\n");
  const result = buildReadResult({ content, path: "qmd://memory/daily.md" });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.lines, 120);
  assert.equal(result.nextFrom, 121);
  assert.equal(result.truncated, true);
  assert.match(result.text, /Use from=121/);
});

test("indexed memory reads reconstruct a long emoji line and reject invalid or stale cursors", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "unblock-memory-read-"));
  const maxChars = DEFAULTS.memoryWhisperer.memoryGetMaxChars;
  const line = `x${"😀".repeat(maxChars + 16)}!`;
  const writeSource = (text: string) => writeFile(join(root.path, "long.md"), text);
  await writeSource(line);
  await writeFile(join(root.path, "copy.md"), line);
  const source = resolveSource(root.path, "*.md", "memory");
  const backing = await createStore({ dbPath: join(root.path, "index.sqlite"), config: {
    collections: { [source.collection]: { path: source.root, pattern: source.pattern } },
  } });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, workspaceDir: root.path, sources: [source], storeFactory: async () => backing,
  });
  const relPath = `qmd://${source.collection}/long.md`;
  try {
    await backing.update();
    const first = await manager.readFile({ relPath });
    assert.equal(first.status, "ok");
    assert.ok(first.nextCursor && first.truncated);
    assert.equal(first.nextFrom, undefined);
    const cursor = first.nextCursor;

    let read = first;
    let text = "";
    for (let page = 0; page < 3; page++) {
      const fragment = read.text.slice(0, read.contentChars ?? read.text.length);
      assert.ok(fragment.length <= maxChars);
      assert.doesNotMatch(fragment, /[\uD800-\uDFFF]/u);
      text += fragment;
      if (!read.nextCursor) break;
      assert.equal(read.nextCursor.offset, text.length);
      const next = await manager.readFile({ relPath, cursor: read.nextCursor });
      assert.equal(next.status, "ok");
      read = next;
    }
    assert.equal(text, line);
    assert.equal(read.truncated, undefined);

    for (const invalid of [{ ...cursor, line: 2 }, { ...cursor, offset: cursor.offset + 1 }, { ...cursor, offset: line.length + 1 }]) {
      assert.equal((await manager.readFile({ relPath, cursor: invalid })).status, "stale_cursor");
    }
    assert.equal((await manager.readFile({ relPath: `qmd://${source.collection}/copy.md`, cursor })).status, "stale_cursor");
    await writeSource(`changed ${line}`);
    await backing.update();
    const stale = await manager.readFile({ relPath, cursor });
    assert.equal(stale.status, "stale_cursor");
    assert.match(stale.error, /restart/i);
  } finally {
    await manager.close();
  }
});

test("expands a session leaf to the largest complete context within the token limit", async () => {
  const body = [
    "# Transcript\n\n",
    "## User — Rico — 2026-08-25 14:32:09 UTC\n\nPlease review memory.\n\n",
    "## Assistant — Bill — 2026-08-25 14:33:02 UTC\n\nI checked it. The index is healthy.\n\n",
    "## User — Bek — 2026-08-25 14:35:02 UTC\n\nThanks.\n",
  ].join("");
  const bestChunk = "The index is healthy.\n\n";
  const chunkPos = body.indexOf(bestChunk);
  const hit = { body, bestChunk, chunkPos, chunkLen: bestChunk.length };
  const countWords = async (text: string) => text.trim().split(/\s+/u).length;

  const turn = await expandSessionSearchHit(hit, 30, countWords);
  assert.match(turn.text, /^## User — Rico/u);
  assert.doesNotMatch(turn.text, /## User — Bek/u);

  const message = await expandSessionSearchHit(hit, 15, countWords);
  assert.match(message.text, /^## Assistant — Bill/u);
  assert.doesNotMatch(message.text, /Please review/u);

  assert.deepEqual(await expandSessionSearchHit(hit, 3, countWords), {
    text: bestChunk,
    position: chunkPos,
  });
});

test("initializes semantic chunking before collection-scoped embeds", async t => {
  const workspace = await tempDir(t, "unblock-memory-semantic-init-");
  const dbPath = join(workspace, "index.sqlite");
  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: workspace,
    sources: [resolveSource(workspace, "MEMORY.md")],
  });
  await manager.search("cold search");
  const snapshot = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.notEqual(snapshot.prepare("SELECT value FROM store_config WHERE key='embedding_chunk_strategy'").get()?.value, "semantic",
      "cold search must not migrate the index");
  } finally { snapshot.close(); }
  await manager.start();
  const phases = (await manager.diagnostics()).lastSyncPhases;
  assert.ok(phases && phases.updateMs >= 0 && phases.purgeMs >= 0 && phases.embedMs > 0);
  await manager.close();

  const store = await createStore({ dbPath, config: { collections: {} } });
  try {
    const configured = store.internal.db.prepare(
      "SELECT value FROM store_config WHERE key = 'embedding_chunk_strategy'",
    ).get() as { value?: unknown } | undefined;
    assert.equal(configured?.value, "semantic");
  } finally {
    await store.close();
  }
});

test("fails sync when QMD reports embedding errors", async t => {
  const workspace = await tempDir(t, "unblock-memory-embed-errors-");
  const source = resolveSource(workspace, "MEMORY.md");
  const manager = new QmdMemoryManager({
    dbPath: join(workspace, "index.sqlite"),
    workspaceDir: workspace,
    sources: [source],
    storeFactory: async () => createManagerStore({
      async embed() {
        return { docsProcessed: 1, chunksEmbedded: 0, errors: 1, durationMs: 0 };
      },
    }),
  });
  await assert.rejects(manager.start(), /QMD failed to embed 1 chunk/);
  await manager.close();
});

test("watches modified and new Markdown, retries failed refreshes, and stops on close", async t => {
  const workspace = await tempDir(t, "unblock-memory-watch-");
  const memoryDir = join(workspace, "memory");
  const existing = join(memoryDir, "today.md");
  await mkdir(memoryDir);
  await writeFile(existing, "initial\n");
  await mkdir(join(workspace, "knowledge"));
  await writeFile(join(workspace, "knowledge", "untouched.md"), "untouched\n");
  const memorySource = resolveSource(workspace, "memory/**/*.md");
  const knowledgeSource = resolveSource(workspace, "knowledge/**/*.md");
  const updatedCollections: string[][] = [];

  // The manager's real chokidar watcher; `onDelivered` runs once the manager's own listener has handled each event.
  const watch = chokidar.watch;
  let managerWatcher: FSWatcher | undefined;
  let onDelivered = (_path: string) => {};
  t.mock.method(chokidar, "watch", (...args: Parameters<typeof watch>) => {
    managerWatcher = watch(...args).on("all", (_event, path) => queueMicrotask(() => onDelivered(path)));
    return managerWatcher;
  });
  /**
   * Resolves once the manager's debounced refresh for the latest event (after one for `path`) has been requested: each
   * delivery re-arms the manager's debounce timer, and this timer, armed right after it with the same delay, fires after it.
   */
  const refreshRequestedAfter = (path: string) => new Promise<void>(resolve => {
    let seen = false, timer: NodeJS.Timeout | undefined;
    onDelivered = delivered => {
      seen ||= delivered === path;
      if (!seen) return;
      clearTimeout(timer);
      timer = setTimeout(resolve, DEFAULTS.sqlite.watchDebounceMs);
    };
  });

  let activeSyncs = 0;
  let maxActiveSyncs = 0;
  let syncRuns = 0;
  let failNext = false;
  let holdNext = false;
  const firstEntered = deferred<void>();
  const releaseFirst = deferred<void>();
  const store = {
    async update(options?: Parameters<ManagerStore["update"]>[0]) {
      updatedCollections.push(options?.collections ?? []);
      const activeCollections = options?.collections?.length ?? 1;
      activeSyncs += activeCollections;
      maxActiveSyncs = Math.max(maxActiveSyncs, activeSyncs);
      syncRuns += 1;
      if (failNext) {
        failNext = false;
        activeSyncs -= activeCollections;
        throw new Error("transient update failure");
      }
      if (holdNext) {
        holdNext = false;
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async embed() {
      activeSyncs -= 1;
      return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
    },
    async getStatus() {
      return { totalDocuments: 1, needsEmbedding: 0, hasVectorIndex: true, collections: [] };
    },
    async listCollections() { return []; },
    async vsearch() { return []; },
    async get(query: string) { return { error: "not_found" as const, query, similarFiles: [] }; },
    async close() {},
    ...projectedStoreDefaults,
  } satisfies ManagerStore;

  const manager = new QmdMemoryManager({
    dbPath: join(workspace, "index.sqlite"),
    workspaceDir: workspace,
    sources: [memorySource, knowledgeSource],
    storeFactory: async () => store,
  });
  t.after(() => manager.close());

  await manager.start();
  syncRuns = 0;
  maxActiveSyncs = 0;
  updatedCollections.length = 0;

  // The modified file's refresh enters the store and is held there, in flight.
  holdNext = true;
  await writeFile(existing, "modified\n");
  await firstEntered.promise;
  assert.equal(syncRuns, 1);
  // A new file arrives while that refresh is active; its (failing) refresh is requested and queued behind it.
  failNext = true;
  const added = join(memoryDir, "new.md");
  const requested = refreshRequestedAfter(added);
  await writeFile(added, "new\n");
  await requested;
  assert.equal(syncRuns, 1, "the new file's refresh waits for the active one");
  assert.equal(activeSyncs, 1);
  releaseFirst.resolve();
  await waitFor(() => !failNext, "failed watch refresh");
  assert.equal(manager.status().dirty, true);
  await waitFor(() => !manager.status().dirty, "automatic watch retry");
  assert.deepEqual(updatedCollections, [[memorySource.collection], [memorySource.collection], [memorySource.collection]]);
  assert.equal(maxActiveSyncs, 1);

  await manager.close();
  assert.ok(managerWatcher?.closed, "close() closed the manager's watcher");
  assert.equal(managerWatcher.listenerCount("all"), 0, "no listener remains to deliver a later event");
  // An independent watcher proves the post-close write is a real file event; no refresh follows within a debounce of it.
  const sentinel = watch(existing, { ignoreInitial: true, persistent: false });
  t.after(() => sentinel.close());
  await once(sentinel, "ready");
  const changed = once(sentinel, "change");
  await writeFile(existing, "after close\n");
  await changed;
  await delay(DEFAULTS.sqlite.watchDebounceMs);
  assert.equal(syncRuns, 3);
});

test("reports dirty and vector unavailable when a watch event arrives during status refresh", async t => {
  const workspace = await tempDir(t, "unblock-memory-watch-status-");
  const path = join(workspace, "MEMORY.md");
  await writeFile(path, "initial\n");
  const watch = chokidar.watch;
  let changeObserved = false;
  t.mock.method(chokidar, "watch", (...args: Parameters<typeof watch>) => watch(...args).on("change", () => {
    changeObserved = true;
  }));
  const refreshStarted = deferred<void>();
  const finishRefresh = deferred<void>();
  let pauseRefresh = false;
  const manager = new QmdMemoryManager({
    dbPath: join(workspace, "index.sqlite"),
    workspaceDir: workspace,
    sources: [resolveSource(workspace, "MEMORY.md")],
    storeFactory: async () => createManagerStore({
      async listCollections() {
        if (pauseRefresh) {
          pauseRefresh = false;
          refreshStarted.resolve();
          await finishRefresh.promise;
        }
        return [];
      },
    }),
  });
  t.after(async () => { finishRefresh.resolve(); await manager.close(); });

  await manager.start();
  pauseRefresh = true;
  const sync = manager.sync();
  await refreshStarted.promise;
  await writeFile(path, "changed during refresh\n");
  await waitFor(() => changeObserved, "watch event during refresh");
  finishRefresh.resolve();
  await sync;

  assert.equal(manager.status().dirty, true);
  assert.equal(manager.status().vector?.available, false);
  await waitFor(() => !manager.status().dirty, "queued watch refresh");
  assert.equal(manager.status().vector?.available, true);
});

test("purges documents and plaintext from collections removed from configuration", async t => {
  const root = await tempDir(t, "unblock-memory-stale-");
  const sourceDir = join(root, "old");
  const dbPath = join(root, "index.sqlite");
  await mkdir(sourceDir);
  const marker = "configremovalplaintextmarkerx";
  await writeFile(join(sourceDir, "secret.md"), `${marker}\n`);

  const original = await createStore({
    dbPath,
    config: { collections: { old: { path: sourceDir, pattern: "**/*.md" } } },
  });
  await original.update();
  await original.close();

  const manager = new QmdMemoryManager({ dbPath, workspaceDir: root, sources: [] });
  try {
    await manager.diagnostics();
    await assertMarkerAbsent(dbPath, marker);
  } finally {
    await manager.close();
  }

  const reopened = await createStore({ dbPath, config: { collections: {} } });
  try {
    assert.equal((await reopened.getStatus()).totalDocuments, 0);
    const contentCount = reopened.internal.db
      .prepare("SELECT COUNT(*) AS count FROM content")
      .get() as { count: number };
    assert.equal(contentCount.count, 0);
    assert.deepEqual(await reopened.get("qmd://old/secret.md"), {
      error: "not_found",
      query: "qmd://old/secret.md",
      similarFiles: [],
    });
    await assertMarkerAbsent(dbPath, marker);
  } finally {
    await reopened.close();
  }
  await assertMarkerAbsent(dbPath, marker);
});

test("purges plaintext after an indexed Markdown file is deleted", async t => {
  const root = await tempDir(t, "unblock-memory-deleted-");
  const sourceDir = join(root, "memory");
  const memoryFile = join(sourceDir, "deleted.md");
  await mkdir(sourceDir);
  const marker = "filedeletionplaintextmarkery";
  await writeFile(memoryFile, `${marker}\n`);

  const dbPath = join(root, "index.sqlite");
  const store = await createStore({
    dbPath,
    config: { collections: { memory: { path: sourceDir, pattern: "**/*.md" } } },
  });
  try {
    enableSecureDelete(store);
    await store.update();
    await unlink(memoryFile);
    const update = await store.update();
    cleanupRemovedDocuments(store, update.updated + update.removed);

    assert.equal((await store.getStatus()).totalDocuments, 0);
    const retainedMarker = store.internal.db
      .prepare("SELECT COUNT(*) AS count FROM content WHERE doc LIKE ?")
      .get(`%${marker}%`) as { count: number };
    assert.equal(retainedMarker.count, 0);
    await assertMarkerAbsent(dbPath, marker);
  } finally {
    await store.close();
  }
  await assertMarkerAbsent(dbPath, marker);
});

test("purges replaced plaintext after an indexed Markdown file is edited", async t => {
  const root = await tempDir(t, "unblock-memory-edited-");
  const sourceDir = join(root, "memory");
  const memoryFile = join(sourceDir, "edited.md");
  const marker = "oldeditplaintextmarkerz";
  const dbPath = join(root, "index.sqlite");
  await mkdir(sourceDir);
  await writeFile(memoryFile, `${marker}\n`);

  const store = await createStore({
    dbPath,
    config: { collections: { memory: { path: sourceDir, pattern: "**/*.md" } } },
  });
  try {
    enableSecureDelete(store);
    await store.update();
    await writeFile(memoryFile, "replacement content with a different length\n");
    const update = await store.update();
    cleanupRemovedDocuments(store, update.updated + update.removed);

    assert.equal((await store.getStatus()).totalDocuments, 1);
    const retainedMarker = store.internal.db
      .prepare("SELECT COUNT(*) AS count FROM content WHERE doc LIKE ?")
      .get(`%${marker}%`) as { count: number };
    assert.equal(retainedMarker.count, 0);
    await assertMarkerAbsent(dbPath, marker);
  } finally {
    await store.close();
  }
  await assertMarkerAbsent(dbPath, marker);
});

test("scopes vector search to named corpora and labels results", async t => {
  const workspace = await tempDir(t, "unblock-memory-search-corpora-");
  await mkdir(join(workspace, "projects"));
  await writeFile(join(workspace, "MEMORY.md"), "memory body\n");
  await writeFile(join(workspace, "projects", "note.md"), "projects body\n");
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const projects = resolveSource(workspace, "projects/**/*.md", "projects");
  const hits = [memory, projects].map((source) => ({
    file: `qmd://${source.collection}/${source.corpus === "memory" ? "MEMORY.md" : "note.md"}`,
    displayPath: `${source.collection}/${source.corpus === "memory" ? "MEMORY.md" : "note.md"}`,
    title: source.corpus,
    body: `${source.corpus} body`,
    score: 0.8,
    context: null,
    docid: `${source.corpus}-hash`,
    bestChunk: `${source.corpus} body`,
    chunkPos: 0,
    chunkLen: source.corpus.length + 5,
  }));
  const searchedCollections: string[][] = [];
  const searchedWithoutExpansion: boolean[] = [];
  const store = createManagerStore({
    async vsearch(_query, options) {
      const collections = typeof options?.collection === "string"
        ? [options.collection]
        : [...(options?.collection ?? [])];
      searchedCollections.push(collections);
      searchedWithoutExpansion.push(options?.expand === false);
      return hits.filter((hit) => collections.some((collection) => hit.file.startsWith(`qmd://${collection}/`)));
    },
    async get(query, options) {
      return {
        filepath: query,
        displayPath: "note.md",
        title: "note",
        context: null,
        hash: "projects-hash",
        docid: "projects-hash",
        collectionName: projects.collection,
        modifiedAt: "",
        bodyLength: 13,
        ...(options?.includeBody ? { body: "projects body\n" } : {}),
      };
    },
  });
  const manager = new QmdMemoryManager({
    dbPath: join(workspace, "index.sqlite"),
    workspaceDir: workspace,
    sources: [memory, projects],
    storeFactory: async () => store,
  });
  try {
    await manager.start();
    assert.deepEqual((await manager.search("notes")).map((hit) => hit.corpus), ["memory", "projects"]);
    assert.deepEqual((await manager.search("notes", { corpora: ["all"] })).map((hit) => hit.corpus), ["memory", "projects"]);
    const [projectHit] = await manager.search("notes", { corpora: ["projects"] });
    assert.equal(projectHit?.corpus, "projects");
    assert.equal((await manager.readFile({ relPath: projectHit!.path })).text, "projects body");
    assert.deepEqual(
      (await manager.search("notes", { corpora: ["memory", "projects", "memory"] })).map((hit) => hit.corpus),
      ["memory", "projects"],
    );
    assert.deepEqual(searchedCollections, [
      [memory.collection, projects.collection],
      [memory.collection, projects.collection],
      [projects.collection],
      [memory.collection, projects.collection],
    ]);
    assert.deepEqual(searchedWithoutExpansion, [true, true, true, true]);
    await assert.rejects(manager.search("notes", { corpora: ["unknown"] }), /unknown corpus: unknown/);
    await assert.rejects(manager.search("notes", { corpora: ["all", "memory"] }), /must be used alone/);
    await assert.rejects(manager.search("notes", { corpora: [] }), /must not be empty/);
    assert.deepEqual(manager.status().custom?.corpora, [
      { name: "memory", kind: "files", paths: ["MEMORY.md"] },
      { name: "projects", kind: "files", paths: ["projects/**/*.md"] },
    ]);
  } finally {
    await manager.close();
  }
});

test("v2 Whisperer routes each query only to its lane across the approved corpus scope", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "unblock-memory-whisperer-lanes-"));
  const workspace = directory.path;
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const projects = resolveSource(workspace, "projects/**/*.md", "projects");
  const store = await createStore({ dbPath: ":memory:", config: { collections: Object.fromEntries(
    [memory, projects].map(source => [source.collection, { path: source.root, pattern: source.pattern }]),
  ) } });
  for (const [index, source] of [memory, projects].entries()) {
    store.internal.insertContent(`lex${index}`, `Exactneedle lexical evidence ${index}`, "2026-01-01");
    store.internal.insertDocument(source.collection, "lex.md", "Evidence", `lex${index}`, "2026-01-01", "2026-01-01");
  }
  const sharedBody = "Exactneedle lexical evidence 0";
  const sharedPath = `qmd://${memory.collection}/lex.md`;
  store.internal.db.prepare(`INSERT INTO content_vectors (hash, seq, pos, chunk_len, model, embedded_at)
    VALUES ('lex0', 7, 0, ?, 'test', '2026-01-01')`).run(sharedBody.length);
  store.internal.db.exec("CREATE TABLE vectors_vec (hash_seq TEXT PRIMARY KEY, embedding BLOB)");
  const vector = t.mock.method(store.internal, "searchVec", async (query: string, _model: string, limit: number, collection: string[]) => {
    assert.equal(query, "semantic intent only");
    assert.equal(limit, 10);
    assert.deepEqual(collection, [memory.collection, projects.collection]);
    return [
      { filepath: sharedPath, body: sharedBody, chunkPos: 0, chunkLen: sharedBody.length, score: 0.9,
        ref: { collection: memory.collection, path: "lex.md", docHash: "lex0", chunkPos: 0, chunkLen: sharedBody.length,
          seq: 0, embedFingerprint: "vector-fingerprint" } },
      { filepath: `qmd://${memory.collection}/vec.md`, body: "semantic evidence", chunkPos: 0, chunkLen: 17, score: 0.8 },
    ];
  });
  const manager = new QmdMemoryManager({ dbPath: join(workspace, "unused.sqlite"), workspaceDir: workspace,
    sources: [memory, projects], storeFactory: async () => store, trackRecallLocators: true });
  try {
    const results = await manager.searchCandidates({ lex: "Exactneedle", vec: "semantic intent only" },
      { corpora: ["memory", "projects"], maxSnippetChars: 1200 });
    assert.equal(vector.mock.callCount(), 1);
    assert.deepEqual(new Set(results.map(result => result.snippet)),
      new Set(["Exactneedle lexical evidence 0", "Exactneedle lexical evidence 1", "semantic evidence"]));
    const shared = results.filter(result => result.path === sharedPath);
    assert.equal(shared.length, 1, "matching occurrences fuse into a single hit");
    assert.equal(shared[0]?.locator?.docHash, "lex0");
    assert.equal(shared[0]?.locator?.qmdSeq, 0, "preserve the vector ref, including sequence zero");
    assert.equal(results.find(result => result.corpus === "projects")?.locator?.qmdSeq, undefined);
  } finally { await manager.close(); }
});

test("searchCandidateTopics runs all topics in one queued job and settles a failed topic alone", async t => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "unblock-memory-topic-job-"));
  const workspace = directory.path;
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const store = await createStore({ dbPath: ":memory:", config: { collections: {
    [memory.collection]: { path: memory.root, pattern: memory.pattern } } } });
  for (const [index, word] of ["Alphaneedle", "Betaneedle"].entries()) {
    store.internal.insertContent(`h${index}`, `${word} evidence ${index}`, "2026-01-01");
    store.internal.insertDocument(memory.collection, `${word}.md`, "Evidence", `h${index}`, "2026-01-01", "2026-01-01");
  }
  store.internal.db.exec("CREATE TABLE vectors_vec (hash_seq TEXT PRIMARY KEY, embedding BLOB)");
  const order: string[] = [];
  t.mock.method(store.internal, "searchVec", async (query: string) => {
    order.push(query);
    if (query === "boom") throw new Error("vector lane failed");
    return [];
  });
  let factoryCalls = 0;
  const manager = new QmdMemoryManager({ dbPath: join(workspace, "unused.sqlite"), workspaceDir: workspace,
    sources: [memory], storeFactory: async () => { factoryCalls++; return store; } });
  try {
    const timings: Record<string, number> = {};
    const pending = manager.searchCandidateTopics([
      { lex: "Alphaneedle", vec: "alpha" }, { lex: "Gammaneedle", vec: "boom" }, { lex: "Betaneedle", vec: "beta" },
    ], { corpora: ["memory"], maxSnippetChars: 1200, timings });
    // Queued after the topic job: it must not interleave between its topics.
    const later = manager.searchCandidates({ lex: "Betaneedle", vec: "later" }, { corpora: ["memory"], maxSnippetChars: 1200 });
    const [alpha, failed, beta] = await pending;
    await later;
    assert.deepEqual(order, ["alpha", "boom", "beta", "later"]);
    assert.equal(alpha?.status === "fulfilled" && alpha.value.map(hit => hit.snippet).join(), "Alphaneedle evidence 0");
    assert.equal(failed?.status === "rejected" && (failed.reason as Error).message, "vector lane failed");
    assert.equal(beta?.status === "fulfilled" && beta.value.map(hit => hit.snippet).join(), "Betaneedle evidence 1");
    assert.equal(factoryCalls, 1);
    for (const field of ["queueWaitMs", "metadataMs", "storeSetupMs", "bm25Ms", "vectorMs"]) {
      assert.equal(typeof timings[field], "number", `${field} recorded`);
    }
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(manager.searchCandidateTopics([{ lex: "a", vec: "a" }], { corpora: ["memory"], signal: controller.signal }));
  } finally { await manager.close(); }
});

test("a queued search attributes its wait to sync, but an idle queue has no holder", async t => {
  const f = await reviewFixture(t); t.after(f.close);
  const started = deferred<void>(), release = deferred<void>();
  const manager = new QmdMemoryManager({ dbPath: ":memory:", workspaceDir: f.source.root, sources: [f.source],
    storeFactory: async () => createManagerStore({ internal: f.store.internal,
      async update() { started.resolve(); await release.promise;
        return { collections: 1, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 }; },
    }) });
  t.after(() => manager.close());
  const mutation = manager.sync();
  await started.promise;
  const queued: { queueWaitMs?: number; queueHolder?: string } = {};
  const search = manager.searchCandidateTopics([], { timings: queued });
  await delay(15);
  release.resolve(); await mutation; await search;
  assert.ok(queued.queueWaitMs! >= 5);
  assert.equal(queued.queueHolder, "sync");
  const idle = {};
  await manager.searchCandidateTopics([], { timings: idle });
  assert.ok(!Object.hasOwn(idle, "queueHolder"));
});

test("foreground search finishes while a file sync is embedding", async t => {
  const f = await reviewFixture(t); t.after(f.close);
  const { uri } = await f.insert("Needle in indexed memory");
  const started = deferred<void>(), release = deferred<void>();
  t.mock.method(f.store, "embed", async () => {
    started.resolve(); await release.promise;
    return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
  });
  const manager = new QmdMemoryManager({ dbPath: f.store.dbPath, workspaceDir: f.source.root,
    sources: [f.source], storeFactory: async () => f.store });
  const sync = manager.sync();
  try {
    await started.promise;
    const hits = await Promise.race([
      manager.searchCandidates({ lex: "Needle", vec: "needle" }, {}),
      delay(1_000).then(() => { throw new Error("search waited for background embedding"); }),
    ]);
    assert.equal(hits[0]?.path, uri);
  } finally { release.resolve(); await sync; await manager.close(); }
});

for (const corpus of ["extracted", "fleet"] as const) {
  test(`foreground search finishes during ${corpus} embedding; failed embedding is not acknowledged`, async t => {
    const f = await reviewFixture(t); t.after(f.close);
    const { uri } = await f.insert("Needle in indexed memory");
    const feedPath = join(f.source.root, "feed.json");
    if (corpus === "extracted") {
      const facts = new ExtractionStore(f.curationPath);
      try {
        const session = { sessionId: "s", sessionKey: "agent:main:s", chatType: "channel" as const, startedAt: 1 };
        const owner = facts.claim(false, 0)!;
        facts.checkpoint(session, owner);
        facts.commit({ session, owner, expected: null, cursor: "c", context: [], version: "test",
          accepted: [{ observedAt: 1, judgment: {}, proposal: { text: "Retry with backoff.", replaces: null, evidence: [] } }] });
      } finally { facts.close(); }
      await f.store.addCollection(EXTRACTED_COLLECTION, { projected: true });
    } else {
      await writeFile(feedPath, JSON.stringify([{ id: "retry", revision: 1, title: "Retry", body: "Retry with backoff.",
        category: "procedure", severity: "info", tags: [], updatedAt: 1 }]));
    }
    const manager = new QmdMemoryManager({ dbPath: f.store.dbPath, curationPath: f.curationPath, workspaceDir: f.source.root,
      sources: [f.source], storeFactory: async () => f.store,
      extraction: { ...resolveConfig(undefined).extraction, enabled: true, publish: true, chatTypes: ["channel"] },
      fleetCommons: resolveFleetCommonsConfig({ enabled: true, feedPath }) });
    t.after(() => manager.close());
    f.db.prepare("INSERT OR REPLACE INTO store_config(key,value) VALUES('embedding_chunk_strategy','semantic')").run();
    const started = deferred<void>(), release = deferred<void>();
    t.mock.method(f.store.internal.llm!, "withEmbeddingPool", async () => {
      started.resolve(); await release.promise; throw new Error("embedding failed");
    });
    const sync = corpus === "extracted" ? manager.syncExtracted() : manager.syncFleetCommons();
    const lock = corpus === "fleet" ? new DatabaseSync(f.curationPath + ".fleet-projection-lock") : undefined;
    t.after(() => lock?.close());
    try {
      await Promise.race([started.promise, sync.then(() => assert.fail("embedding never started"))]);
      if (lock) assert.throws(() => lock.exec("BEGIN IMMEDIATE"), /locked/);
      const hits = await manager.searchCandidates({ lex: "Needle", vec: "needle" },
        { corpora: ["memory"], signal: AbortSignal.timeout(2_000) });
      assert.equal(hits[0]?.path, uri);
    } finally { release.resolve(); await assert.rejects(sync, /embedding failed/); }
    lock?.exec("BEGIN IMMEDIATE; ROLLBACK");
    assert.equal(corpus === "extracted" ? f.db.prepare("SELECT revision FROM unblock_memory_extracted_publication").get()
      : summarizeFleetCommons(f.curationPath).feedDigest, undefined);
  });
}

test("aborted candidate and vector waiters reject before the write finishes and never search", async t => {
  const f = await reviewFixture(t); t.after(f.close);
  const started = deferred<void>(), release = deferred<void>();
  const update = f.store.update.bind(f.store);
  t.mock.method(f.store, "update", async () => { started.resolve(); await release.promise; return update(); });
  t.mock.method(f.store, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
  const discover = t.mock.method(f.store, "discoverCandidates");
  const vector = t.mock.method(f.store, "vsearch", async () => []);
  const manager = new QmdMemoryManager({ dbPath: f.store.dbPath, workspaceDir: f.source.root,
    sources: [f.source], storeFactory: async () => f.store });
  const sync = manager.sync();
  try {
    await started.promise;
    const controller = new AbortController(), reason = new Error("caller deadline");
    const opts = { signal: controller.signal };
    const rejected = Promise.all([manager.searchCandidates({ lex: "cancelled", vec: "cancelled" }, opts),
      manager.search("cancelled", opts)].map(pending => assert.rejects(pending, error => error === reason)));
    const next = manager.searchCandidates({ lex: "live", vec: "live" }, {});
    await Promise.resolve(); // Let vector search reach the already-held queue.
    controller.abort(reason);
    assert.equal(await Promise.race([rejected.then(() => true), new Promise(resolve => setImmediate(resolve))]), true);
    assert.equal(discover.mock.callCount(), 0, "later work still waits for the write");
    release.resolve();
    await next;
    assert.deepEqual(discover.mock.calls.map(call => call.arguments[0].query), ["live", "live"]);
    assert.equal(vector.mock.callCount(), 0);
  } finally { release.resolve(); await sync; await manager.close(); }
});

test("lists YAML skill metadata in source order and refreshes it without opening QMD", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "unblock-memory-catalog-"));
  const workspace = directory.path;
  const descriptions = [
    [">\n  Fold these\n  lines.", "Fold these lines.\n"],
    [">-\n  Fold and\n  strip.", "Fold and strip."],
    ["|+\n  Keep\n  both breaks.\n", "Keep\nboth breaks.\n\n"],
    ["|\n  Literal\n  lines.", "Literal\nlines.\n"],
    ["|-\n  Strip\n  the break.", "Strip\nthe break."],
    ["Continue this\n  plain scalar.", "Continue this plain scalar."],
    ['"Double: quoted."', "Double: quoted."],
    ["'Single: quoted.'", "Single: quoted."],
    ["Plain text.", "Plain text."],
  ];
  const expected = await Promise.all(descriptions.map(async ([scalar, description], i) => {
    const name = `skill-${i}`;
    const folder = join(workspace, "skills", name);
    const path = join(folder, "SKILL.md");
    await mkdir(folder, { recursive: true });
    await writeFile(path, `---\nname: ${name}\ndescription: ${scalar}\n---\nOnly the frontmatter belongs in the catalog.\n`);
    return { name, description, path };
  }));
  await mkdir(join(workspace, "duplicates"));
  await writeFile(join(workspace, "duplicates", "SKILL.md"), "---\nname: SKILL-0\ndescription: Wrong source.\n---\n");
  const manager = new QmdMemoryManager({
    workspaceDir: workspace,
    dbPath: join(workspace, "index.sqlite"),
    sources: resolveSources(workspace, [{
      name: "skills", kind: "skills", paths: ["skills/**/SKILL.md", "duplicates/SKILL.md"],
    }]),
    storeFactory: async () => { throw new Error("Catalog listing must not open QMD"); },
  });
  try {
    const listed = await manager.listSkills();
    assert.deepEqual(listed.map(({ name, description, path }) => ({ name, description, path })), expected);
    // Cached entries carry the validated realpath and one shared catalog revision.
    assert.deepEqual(listed.map(entry => entry.canonicalPath), await Promise.all(expected.map(entry => realpath(entry.path))));
    assert.equal(new Set(listed.map(entry => entry.catalogRevision)).size, 1);
    await writeFile(expected[0]!.path, "---\nname: skill-0\ndescription: Updated.\n---\n");
    await waitFor(async () => (await manager.listSkills())[0]?.description === "Updated.", "catalog refresh");
  } finally {
    await manager.close();
  }
});

test("keeps skills out of QMD while direct skill search watches frontmatter and retries transient null embeddings", async t => {
  const workspace = await tempDir(t, "unblock-memory-search-skills-");
  const dbPath = join(workspace, "index.sqlite");
  await mkdir(join(workspace, "skills", "deploy"), { recursive: true });
  await mkdir(join(workspace, "global-skills"));
  await mkdir(join(workspace, "global-target", "deploy"), { recursive: true });
  await mkdir(join(workspace, "global-target", "inspect"), { recursive: true });
  await symlink(join(workspace, "global-target"), join(workspace, "global-skills", "bundle"), "dir");
  await writeFile(join(workspace, "MEMORY.md"), "memory body\n");
  const localSkill = "---\nname: deploy-helper\ndescription: >-\n  Deploy releases\n  safely.\n---\nLOCAL PROCEDURE MUST NOT BE EMBEDDED.\n";
  const globalSkill = "---\nname: deploy-helper\ndescription: Deploy releases globally.\n---\nGLOBAL PROCEDURE MUST NOT BE EMBEDDED.\n";
  const globalInspector = "---\nname: global-inspector\ndescription: Inspect global releases.\n---\nINSPECT PROCEDURE MUST NOT BE EMBEDDED.\n";
  await writeFile(join(workspace, "skills", "deploy", "SKILL.md"), localSkill);
  await writeFile(join(workspace, "global-target", "deploy", "SKILL.md"), globalSkill);
  await writeFile(join(workspace, "global-target", "inspect", "SKILL.md"), globalInspector);
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const [skills, globalSkills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md", "global-skills/**/SKILL.md"],
  }]);
  const backing = await createStore({ dbPath, config: { collections: {} } });
  const embedded: string[] = [];
  let embeddingsReady = false;
  let catalogAttempts = 0;
  const qmdUpdates: Array<readonly string[]> = [];
  const qmdEmbeds: Array<string | undefined> = [];
  backing.internal.llm = {
    embedModelName: "embeddinggemma-300M",
    async embed(text: string) {
      if (embeddingsReady) embedded.push(text);
      return { embedding: [1, 0], model: "test" };
    },
    async embedBatch(texts: string[]) {
      catalogAttempts++;
      if (!embeddingsReady) return texts.map(() => null);
      embedded.push(...texts);
      return texts.map(() => ({ embedding: [1, 0], model: "test" }));
    },
  } as QMDStore["internal"]["llm"];
  const store = createManagerStore({
    internal: backing.internal,
    async update(options) {
      qmdUpdates.push(options?.collections ?? []);
      return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async embed(options) {
      qmdEmbeds.push(options?.collection);
      return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
    },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: workspace,
    sources: [memory, skills!, globalSkills!],
    storeFactory: async () => store,
  });
  try {
    await manager.start();
    assert.deepEqual(await manager.search("deploy"), []);
    assert.deepEqual(await manager.search("deploy", { corpora: ["all"] }), []);
    await assert.rejects(manager.search("deploy", { corpora: ["skills"] }), /unknown corpus: skills/);
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    await assert.rejects(manager.searchSkills("deploy", 0.6, 10), /embedding unavailable/u);
    await assert.rejects(manager.searchSkills("deploy", 0.6, 10), /embedding unavailable/u);
    assert.equal(catalogAttempts, 1, "a failed skill does not retry on every turn");
    t.mock.timers.setTime(now + 61_000);
    embeddingsReady = true;
    const found = await manager.searchSkills("deploy", 0.6, 10);
    assert.deepEqual(found.map(({ canonicalPath: _canonical, catalogRevision: _revision, ...rest }) => rest), [
      {
        name: "deploy-helper",
        description: "Deploy releases safely.",
        path: join(workspace, "skills", "deploy", "SKILL.md"),
        score: 1,
      },
      {
        name: "global-inspector",
        description: "Inspect global releases.",
        path: join(workspace, "global-skills", "bundle", "inspect", "SKILL.md"),
        score: 1,
      },
    ]);
    // Candidates carry the catalog's validated realpath (through the symlinked bundle) for per-turn reuse.
    assert.deepEqual(found.map(entry => entry.canonicalPath), [
      await realpath(join(workspace, "skills", "deploy", "SKILL.md")),
      await realpath(join(workspace, "global-skills", "bundle", "inspect", "SKILL.md")),
    ]);
    assert.equal((await manager.readFile({
      relPath: `qmd://${skills!.collection}/deploy/SKILL.md`,
    })).status, "not_found");
    assert.deepEqual(embedded, [
      "title: deploy-helper | text: Deploy releases safely.",
      "title: global-inspector | text: Inspect global releases.",
      "task: search result | query: deploy",
    ]);
    assert.equal(embedded.some((text) => text.includes("PROCEDURE")), false);
    assert.deepEqual(qmdUpdates, [[memory.collection]]);
    assert.deepEqual(qmdEmbeds, [memory.collection]);

    await writeFile(join(workspace, "skills", "deploy", "SKILL.md"),
      "---\nname: release-helper\ndescription: Ship releases safely.\n---\nUPDATED PROCEDURE MUST NOT BE EMBEDDED.\n");
    await waitFor(async () => (await manager.searchSkills("release", 0.6, 10))
      .some((candidate) => candidate.name === "release-helper"), "skill frontmatter refresh");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(qmdUpdates.length, 1);

    await writeFile(join(workspace, "MEMORY.md"), "updated memory body\n");
    await waitFor(() => qmdUpdates.length === 2, "regular memory refresh");
    assert.equal(embedded.some((text) => text.includes("PROCEDURE")), false);
    assert.equal(qmdUpdates.every((collections) =>
      !collections.includes(skills!.collection) && !collections.includes(globalSkills!.collection)), true);
    assert.equal(qmdEmbeds.every((collection) =>
      collection !== skills!.collection && collection !== globalSkills!.collection), true);
  } finally {
    await manager.close();
  }
});

test("syncs a skill edit when the changed path also matches regular memory", async t => {
  const workspace = await tempDir(t, "unblock-memory-overlapping-sources-");
  const skillPath = join(workspace, "skills", "deploy", "SKILL.md");
  await mkdir(join(skillPath, ".."), { recursive: true });
  await writeFile(skillPath, "---\nname: deploy\n---\n");
  const memory = resolveSource(workspace, "skills/**/*.md");
  const [skills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  }]);
  let qmdUpdates = 0;
  const manager = new QmdMemoryManager({
    dbPath: join(workspace, "index.sqlite"),
    workspaceDir: workspace,
    sources: [memory, skills!],
    storeFactory: async () => createManagerStore({
      async update() {
        qmdUpdates += 1;
        return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
      },
    }),
  });
  try {
    await manager.start();
    assert.equal(qmdUpdates, 1);
    await writeFile(skillPath, "---\nname: deploy-updated\n---\n");
    await waitFor(() => qmdUpdates === 2, "overlapping skill and memory refresh");
  } finally {
    await manager.close();
  }
});

test("a skill search that expires behind index work never starts embedding", async t => {
  const workspace = await tempDir(t, "unblock-skill-admission-");
  await mkdir(join(workspace, "skills", "deploy"), { recursive: true });
  await writeFile(join(workspace, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy.\n---\n");
  const sources = resolveSources(workspace, [{ name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }]);
  const started = deferred<void>(), release = deferred<void>();
  const backing = await createStore({ dbPath: ":memory:" });
  const store = createManagerStore({
    internal: backing.internal,
    async update() {
      started.resolve();
      await release.promise;
      return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async close() { await backing.close(); },
  });
  const embed = t.mock.method(backing.internal.llm!, "embed", async () => null);
  const embedBatch = t.mock.method(backing.internal.llm!, "embedBatch", async () => []);
  const manager = new QmdMemoryManager({ dbPath: join(workspace, "index.sqlite"), workspaceDir: workspace,
    sources, storeFactory: async () => store });
  const sync = manager.sync();
  try {
    await started.promise;
    const controller = new AbortController();
    const pending = manager.searchSkills("deploy", 0, 10, controller.signal);
    await Promise.resolve();
    controller.abort(new Error("skill deadline"));
    await assert.rejects(pending, /skill deadline/);
    release.resolve();
    await sync;
    assert.deepEqual([embed.mock.callCount(), embedBatch.mock.callCount()], [0, 0]);
  } finally { release.resolve(); await manager.close(); }
});

test("a failed stale skill-index build cannot clear the replacement snapshot", async t => {
  const workspace = await tempDir(t, "unblock-memory-skill-index-snapshot-");
  const skillPath = join(workspace, "skills", "deploy", "SKILL.md");
  await mkdir(join(skillPath, ".."), { recursive: true });
  await writeFile(skillPath, "---\nname: old-skill\ndescription: deploy\n---\n");
  const memory = resolveSource(workspace, "skills/**/*.md");
  const [skills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  }]);
  let releaseFirstBuild: (() => void) | undefined;
  let buildCount = 0;
  let qmdUpdates = 0;
  const firstBuild = new Promise<void>((resolve) => { releaseFirstBuild = resolve; });
  const backing = await createStore({ dbPath: join(workspace, "index.sqlite"), config: { collections: {} } });
  backing.internal.llm = {
    embedModelName: "embeddinggemma-300M",
    async embed(_text: string) {
      return { embedding: [1], model: "test" };
    },
    async embedBatch(texts: string[]) {
      buildCount += 1;
      if (buildCount === 1) {
        await firstBuild;
        throw new Error("stale index failed");
      }
      return texts.map(() => ({ embedding: [1], model: "test" }));
    },
  } as QMDStore["internal"]["llm"];
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: workspace,
    sources: [memory, skills!],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async update() {
        qmdUpdates += 1;
        return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
      },
      async close() { await backing.close(); },
    }),
  });
  try {
    await manager.start();
    const stale = manager.searchSkills("deploy", 0, 10);
    await waitFor(() => buildCount === 1, "first skill-index build");
    await writeFile(skillPath, "---\nname: new-skill\ndescription: deploy\n---\n");
    await waitFor(() => qmdUpdates === 2, "overlapping skill and memory refresh");
    assert.equal((await manager.searchSkills("deploy", 0, 10))[0]?.name, "new-skill");
    assert.equal(buildCount, 2);

    releaseFirstBuild?.();
    await assert.rejects(stale, /stale index failed/);
    assert.equal((await manager.searchSkills("deploy", 0, 10))[0]?.name, "new-skill");
    assert.equal(buildCount, 2);
  } finally {
    releaseFirstBuild?.();
    await manager.close();
  }
});

test("closing after a cancelled skill search drains its orphaned catalog batch before disposing the model", async t => {
  const workspace = await tempDir(t, "unblock-skill-batch-drain-");
  const skillDir = join(workspace, "skills", "deploy");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: deploy\ndescription: Deploy.\n---\n");
  const index = await createStore({ dbPath: ":memory:" });
  const query = deferred<void>(), catalog = deferred<void>();
  const releaseQuery = deferred<null>(), releaseCatalog = deferred<void>();
  t.mock.method(index.internal.llm!, "embed", () => { query.resolve(); return releaseQuery.promise; });
  t.mock.method(index.internal.llm!, "embedBatch", async () => {
    catalog.resolve();
    await releaseCatalog.promise;
    throw new Error("embedding worker returned a late error");
  });
  const close = t.mock.method(index, "close");
  const manager = new QmdMemoryManager({ dbPath: join(workspace, "index.sqlite"), workspaceDir: workspace,
    sources: resolveSources(workspace, [{ name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }]),
    storeFactory: async () => index });
  const cancel = new AbortController();
  try {
    const search = manager.searchSkills("deploy", 0, 10, cancel.signal);
    await Promise.all([query.promise, catalog.promise]);
    cancel.abort(new Error("turn cancelled"));
    releaseQuery.resolve(null);
    await assert.rejects(search, /turn cancelled/);
    const closing = manager.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(close.mock.callCount(), 0, "the store is still in use by the catalog");
    releaseCatalog.resolve();
    await closing;
    assert.equal(close.mock.callCount(), 1);
  } finally {
    releaseQuery.resolve(null);
    releaseCatalog.resolve();
    await manager.close();
  }
});

test("skill search keeps good vectors while a failing skill backs off and retries on its own", async t => {
  const workspace = await tempDir(t, "unblock-skill-index-partial-");
  for (const name of ["good", "retry"]) {
    await mkdir(join(workspace, "skills", name), { recursive: true });
    await writeFile(join(workspace, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Deploy.\n---\n`);
  }
  const index = await createStore({ dbPath: ":memory:" });
  const vector = { embedding: [1, 0], model: "test" };
  let healthy = false;
  const attempts: string[][] = [];
  t.mock.method(index.internal.llm!, "embed", async () => vector);
  t.mock.method(index.internal.llm!, "embedBatch", async (texts: string[]) => {
    attempts.push(texts);
    return texts.map(text => healthy || !text.includes("retry") ? vector : null);
  });
  const manager = new QmdMemoryManager({ dbPath: join(workspace, "index.sqlite"), workspaceDir: workspace,
    sources: resolveSources(workspace, [{ name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }]), storeFactory: async () => index });
  t.after(() => manager.close());
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const names = async () => (await manager.searchSkills("deploy", 0.6, 0)).map(skill => skill.name).sort();
  assert.deepEqual(await names(), ["good"]);
  assert.deepEqual(await names(), ["good"]);
  assert.equal(attempts.length, 1);
  healthy = true;
  t.mock.timers.setTime(now + 61_000);
  assert.deepEqual(await names(), ["good", "retry"]);
  assert.equal(attempts[1]?.length, 1, "the successful vector was not re-embedded");
  assert.match(attempts[1]![0]!, /retry/u);
});

test("a persistent index open retires the temporary skill model before admitting more skill embeddings", async t => {
  const workspace = await tempDir(t, "unblock-skill-model-handoff-");
  const skillDir = join(workspace, "skills", "deploy");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: deploy\ndescription: Deploy.\n---\n");
  const sample = await createStore({ dbPath: ":memory:" });
  type Llm = NonNullable<QMDStore["internal"]["llm"]>;
  const prototype: Llm = Object.getPrototypeOf(sample.internal.llm!);
  await sample.close();
  const started = deferred<void>(), release = deferred<void>();
  const events: { phase: "query" | "dispose"; llm: Llm }[] = [];
  const dispose = prototype.dispose;
  t.mock.method(prototype, "embedBatch", async function (this: Llm, texts: string[]) {
    started.resolve();
    await release.promise;
    return texts.map(() => ({ embedding: [1], model: "test" }));
  });
  t.mock.method(prototype, "embed", async function (this: Llm) {
    events.push({ phase: "query", llm: this });
    return { embedding: [1], model: "test" };
  });
  t.mock.method(prototype, "dispose", function (this: Llm) {
    events.push({ phase: "dispose", llm: this });
    return dispose.call(this);
  });
  const manager = new QmdMemoryManager({ dbPath: join(workspace, "index.sqlite"), workspaceDir: workspace,
    sources: resolveSources(workspace, [{ name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] }]) });
  try {
    const coldSkill = manager.searchSkills("deploy", 0, 0);
    await started.promise;
    const opening = manager.probeEmbeddingAvailability();
    const nextSkill = manager.searchSkills("deploy again", 0, 0);
    release.resolve();
    const [first, , next] = await Promise.all([coldSkill, opening, nextSkill]);
    assert.deepEqual([first[0]?.name, next[0]?.name], ["deploy", "deploy"]);
    assert.deepEqual(events.map(event => event.phase), ["query", "dispose", "query"]);
    assert.equal(events[0]!.llm, events[1]!.llm);
    assert.notEqual(events[0]!.llm, events[2]!.llm);
  } finally { release.resolve(); await manager.close(); }
});

test("prunes obsolete QMD skill collections instead of configuring them", async t => {
  const workspace = await tempDir(t, "unblock-memory-prune-derived-skills-");
  const dbPath = join(workspace, "index.sqlite");
  const skillDir = join(workspace, "skills", "deploy");
  await mkdir(skillDir, { recursive: true });
  const marker = "obsoleteqmdskillembeddingmarkerx";
  await writeFile(join(skillDir, "SKILL.md"),
    `---\nname: deploy-helper\ndescription: Deploy safely.\n---\n${marker}\n`);

  const [skills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  }]);
  const oldStore = await createStore({
    dbPath,
    config: { collections: {
      [skills!.collection]: { path: skills!.root, pattern: skills!.pattern },
    } },
  });
  await oldStore.update({ collections: [skills!.collection] });
  await oldStore.close();

  const manager = new QmdMemoryManager({
    dbPath,
    workspaceDir: workspace,
    sources: [skills!],
  });
  await manager.start();
  await manager.close();

  const reopened = await createStore({ dbPath, config: { collections: {} } });
  try {
    assert.deepEqual((await reopened.getStatus()).collections, []);
    assert.deepEqual(reopened.internal.db.prepare(
      "SELECT COUNT(*) AS count FROM documents WHERE collection = ?",
    ).get(skills!.collection), { count: 0 });
  } finally {
    await reopened.close();
  }
  await assertMarkerAbsent(dbPath, marker);
});

test("passes only non-skill collections to memory analysis", async t => {
  const workspace = await tempDir(t, "unblock-memory-analysis-skills-");
  const backing = await createStore({ dbPath: join(workspace, "index.sqlite"), config: { collections: {} } });
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const [skills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  }]);
  let analyzed: readonly string[] = [];
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: workspace,
    sources: [memory, skills!],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async close() { await backing.close(); },
    }),
    analysisExecutable: "/worker",
    analysisRunner: async ({ collections }) => {
      analyzed = collections;
      backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
        (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
        VALUES ('fresh', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    },
  });
  try {
    await manager.start();
    await manager.recluster();
    assert.deepEqual(analyzed, [memory.collection]);
  } finally {
    await manager.close();
  }
});

test("marks analysis stale when a configured collection becomes skills-only", async t => {
  const workspace = await tempDir(t, "unblock-memory-analysis-reclassified-skill-");
  const backing = await createStore({ dbPath: join(workspace, "index.sqlite"), config: { collections: {} } });
  ensureMemoryAnalysisSchema(backing.internal.db);
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const [skills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  }]);
  backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
    (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
    VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, ?, NULL)`)
    .run(JSON.stringify({ collections: [memory.collection, skills!.collection].toSorted() }));
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: workspace,
    sources: [memory, skills!],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async close() { await backing.close(); },
    }),
  });
  try {
    await manager.start();
    assert.equal((await manager.listClusters()).stale, true);
  } finally {
    await manager.close();
  }
});

test("skill-only indexing changes do not invalidate memory analysis", async t => {
  const workspace = await tempDir(t, "unblock-memory-analysis-skill-refresh-");
  const backing = await createStore({ dbPath: join(workspace, "index.sqlite"), config: { collections: {} } });
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const [skills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  }]);
  let changedCollection: string | undefined;
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: workspace,
    sources: [memory, skills!],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async update(options) {
        const changed = options?.collections?.includes(changedCollection ?? "") ?? false;
        return {
          collections: 1,
          indexed: changed ? 1 : 0,
          updated: 0,
          unchanged: changed ? 0 : 1,
          removed: 0,
          skipped: 0,
          needsEmbedding: 0,
        };
      },
      async close() { await backing.close(); },
    }),
  });
  try {
    await manager.start();
    backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    changedCollection = skills!.collection;
    await manager.sync();
    assert.equal((await manager.listClusters()).stale, false);
    changedCollection = memory.collection;
    await manager.sync();
    assert.equal((await manager.listClusters()).stale, true);
  } finally {
    await manager.close();
  }
});

test("session search retains matched evidence within hint budgets without changing ordinary search", async t => {
  const root = await tempDir(t, "unblock-memory-search-sessions-");
  const sessionsDir = join(root, "sessions");
  const documentPath = "slack/channel/workspace/C123/2026-08-25T14-00-00Z--session-1.md";
  const source = resolveSessionSource(sessionsDir, ["channel", "group"]);
  const statePath = join(root, MEMORY_DATABASE);
  const fact = "Deployment requires approval from the project owner.";
  let bestChunk = fact;
  let body = "# Transcript\n\n## User — User — 2026-09-17 10:00:00 UTC\n\n" +
    "Background discussion. ".repeat(80) +
    "\n\n## Assistant — Agent — 2026-09-17 10:01:00 UTC\n\n" + fact;
  const manifest: SessionManifest = {
    version: 1,
    sessions: {
      "session-1": {
        sessionId: "session-1",
        provider: "slack",
        chatType: "channel",
        accountId: "workspace",
        conversationId: "C123",
        startedAt: 1,
        sourceGeneration: "generation",
        maxSeq: 1,
        activeEventCount: 1,
        sizeBytes: 13,
        projectionHash: createHash("sha256").update(body).digest("hex"),
        documentPath,
        projectorVersion: 1,
      },
    },
  };
  writeSessionManifest(statePath, manifest);
  const backing = await createStore({ dbPath: join(root, "index.sqlite"),
    config: { collections: { [source.collection]: { projected: true } } } });
  await backing.upsertDocument(source.collection, documentPath, body);
  assert.ok(backing.internal.llm);
  let refreshOtherSession = true;
  t.mock.method(backing.internal.llm, "countTokens", async (text: string) => {
    if (refreshOtherSession) {
      refreshOtherSession = false;
      writeSessionManifest(statePath, { ...manifest, sessions: { ...manifest.sessions, "session-2": {
        ...manifest.sessions["session-1"]!, sessionId: "session-2", conversationId: "C456",
        documentPath: "slack/channel/workspace/C456/2026-08-25T14-00-00Z--session-2.md",
      } } });
    }
    return text.split(/\s+/u).length;
  });
  const store = createManagerStore({
    internal: backing.internal,
    async close() { await backing.close(); },
    async vsearch() {
      return [{
        file: `qmd://${source.collection}/${documentPath}`,
        displayPath: `${source.collection}/${documentPath}`,
        title: "Session",
        body,
        score: 0.8,
        context: null,
        docid: "hash",
        bestChunk,
        chunkPos: body.indexOf(bestChunk),
        chunkLen: bestChunk.length,
      }];
    },
  });
  const manager = new QmdMemoryManager({
    dbPath: join(root, "index.sqlite"),
    workspaceDir: root,
    sources: [source],
    storeFactory: async () => store,
    sessions: {
      agentId: "main",
      agentName: "Agent",
      chatTypes: ["channel", "group"],
      maxExpandedTokens: 500,
      collection: source.collection,
      databasePath: join(root, "openclaw-agent.sqlite"),
      statePath,
      timezone: "UTC",
    },
  });
  try {
    await manager.start();
    const [hit] = await manager.search("session", { corpora: ["sessions"] });
    assert.deepEqual(hit?.session, {
      sessionId: "session-1",
      provider: "slack",
      chatType: "channel",
      accountId: "workspace",
      conversationId: "C123",
      startedAt: 1,
    }, "refreshing an unrelated transcript while rendering must not drop this hit");
    assert.ok(hit.snippet.length > 1200);
    assert.ok(hit.snippet.startsWith("## User"));
    assert.equal(hit.messageTimestamp, "2026-09-17 10:01:00 UTC");
    assert.ok(hit.snippet.includes(fact));
    assert.equal(hit.sessionMessages?.length, 2);
    assert.deepEqual(hit.sessionMessages?.[1], {
      type: "assistant", name: "Agent", timestamp: "2026-09-17 10:01:00 UTC", body: fact,
    });
    const [bounded] = await manager.search("approval", { corpora: ["sessions"], maxSnippetChars: 1200 });
    assert.ok(bounded.snippet.startsWith("## Assistant"));
    assert.ok(bounded.snippet.includes(fact));
    assert.ok(bounded.snippet.length <= 1200);
    assert.equal(bounded.startLine, 7);
    assert.equal(bounded.endLine, 9);
    assert.ok(bounded.citation?.endsWith("#L7-L9"));
    assert.equal(bounded.messageTimestamp, hit.messageTimestamp);
    const [leaf] = await manager.search("approval", { maxSnippetChars: fact.length });
    assert.equal(leaf.snippet, fact);
    assert.equal(leaf.startLine, 9);
    assert.equal(leaf.endLine, 9);
    assert.ok(leaf.citation?.endsWith("#L9-L9"));
    assert.equal(leaf.messageTimestamp, hit.messageTimestamp);
    assert.deepEqual(leaf.sessionMessages, hit.sessionMessages?.slice(1));
    bestChunk = body;
    assert.deepEqual(await manager.search("approval", { maxSnippetChars: 1200 }), []);
    const [unattributed] = await manager.search("approval");
    assert.equal(unattributed.snippet, body);
    assert.equal(unattributed.messageTimestamp, undefined);

    // Real projected offsets override heading-shaped text inside a message body.
    const literal = `Quoted example:\n\n## User — Fake — 2020-01-01 00:00:00 UTC\n\n${fact}`;
    const projection = projectSessionDocument({ sessionId: "session-1", chatType: "channel", startedAt: 1,
      agentName: "main", timezone: "UTC", events: [{ createdAt: Date.parse("2026-09-22T12:00:00Z"),
        eventJson: JSON.stringify({ type: "message", message: { role: "assistant", content: literal } }),
      }] })!;
    body = projection.content;
    bestChunk = fact;
    manifest.sessions["session-1"]!.messages = projection.messages;
    manifest.sessions["session-1"]!.projectionHash = createHash("sha256").update(body).digest("hex");
    await backing.upsertDocument(source.collection, documentPath, body);
    writeSessionManifest(statePath, manifest);
    const [structured] = await manager.search("approval");
    assert.deepEqual(structured.sessionMessages, [{ type: "assistant", name: "Agent",
      timestamp: "2026-09-22 12:00:00 UTC", body: literal }]);
    assert.equal(structured.messageTimestamp, "2026-09-22 12:00:00 UTC");

    // A manifest/index race may not use the other snapshot's body at all.
    body = `# Transcript\n\n## User — Bek — 2026-08-01 10:00:00 UTC\n\n${fact}\n`;
    assert.deepEqual(await manager.search("approval"), []);
    // Slack users can paste a Loggie-like speaker marker. Never synthesize speaker attribution for that provider.
    const monologue = `> ${"earlier ".repeat(500)}${fact}\n`;
    body = `# Transcript\n\n## User — Bek — 2026-08-01 10:00:00 UTC\n\n**Speaker: "Valid-looking label"**\n${monologue}`;
    delete manifest.sessions["session-1"]!.messages;
    manifest.sessions["session-1"]!.projectionHash = createHash("sha256").update(body).digest("hex");
    await backing.upsertDocument(source.collection, documentPath, body);
    writeSessionManifest(statePath, manifest);
    const [slackQuoted] = await manager.search("approval", { maxSnippetChars: fact.length + 50 });
    assert.equal(slackQuoted.snippet, fact);
    assert.deepEqual([slackQuoted.startLine, slackQuoted.endLine], [6, 6]);
    assert.deepEqual(manager.status().custom?.corpora, [{
      name: "sessions",
      kind: "sessions",
      chatTypes: ["channel", "group"],
    }]);
  } finally {
    await manager.close();
  }
});

test("filters session paths without restricting file corpora", async t => {
  const root = await tempDir(t, "unblock-memory-filter-sessions-");
  const sessionsDir = join(root, "sessions");
  const memory = resolveSource(root, "MEMORY.md", "memory");
  const sessions = resolveSessionSource(sessionsDir, ["channel", "group"]);
  const firstPath = "slack/channel/workspace/C123/first.md";
  const secondPath = "discord/group/team/G456/second.md";
  const startedAt = Date.parse("2026-08-25T12:00:00Z");
  const statePath = join(root, MEMORY_DATABASE);
  const manifest = {
    version: 1,
    sessions: {
      first: {
        sessionId: "first",
        provider: "Slack",
        chatType: "channel",
        accountId: "workspace",
        conversationId: "C123",
        startedAt,
        documentPath: firstPath,
        projectionHash: createHash("sha256").update("first session").digest("hex"),
      },
      second: {
        sessionId: "second",
        provider: "discord",
        chatType: "group",
        accountId: "team",
        conversationId: "G456",
        startedAt: Date.parse("2026-08-20T12:00:00Z"),
        documentPath: secondPath,
        projectionHash: createHash("sha256").update("second session").digest("hex"),
      },
    },
  };
  writeSessionManifest(statePath, manifest);
  const hits = [
    { file: `qmd://${memory.collection}/MEMORY.md`, body: "file memory" },
    { file: `qmd://${sessions.collection}/${firstPath}`, body: "first session" },
    { file: `qmd://${sessions.collection}/${secondPath}`, body: "second session" },
  ];
  const receivedFilters: unknown[] = [];
  const store = createManagerStore({
    async vsearch(_query, options) {
      receivedFilters.push(options?.allowedPaths);
      const collections = typeof options?.collection === "string"
        ? [options.collection]
        : [...(options?.collection ?? [])];
      return hits.flatMap((hit) => {
        const match = /^qmd:\/\/([^/]+)\/(.*)$/u.exec(hit.file);
        if (!match || !collections.includes(match[1]!)) return [];
        const restricted = options?.allowedPaths?.[match[1]!];
        if (restricted && !restricted.includes(match[2]!)) return [];
        return [{
          ...hit,
          displayPath: hit.file.slice("qmd://".length),
          title: "Memory",
          score: 0.8,
          context: null,
          docid: hit.file,
          bestChunk: hit.body,
          chunkPos: 0,
          chunkLen: hit.body.length,
        }];
      });
    },
  });
  const manager = new QmdMemoryManager({
    dbPath: join(root, "index.sqlite"),
    workspaceDir: root,
    sources: [memory, sessions],
    storeFactory: async () => store,
    sessions: {
      agentId: "main",
      agentName: "Agent",
      chatTypes: ["channel", "group"],
      maxExpandedTokens: 500,
      collection: sessions.collection,
      databasePath: join(root, "openclaw-agent.sqlite"),
      statePath,
      timezone: "UTC",
    },
  });
  try {
    await manager.start();
    const results = await manager.search("decision", {
      sessionFilter: {
        startedFrom: "2026-08-25T12:00:00Z",
        startedTo: "2026-08-25T12:00:00Z",
        provider: " slack ",
        chatType: "channel",
        accountId: " workspace ",
        conversationId: " C123 ",
      },
    });
    assert.deepEqual(results.map((result) => result.corpus), ["memory", "sessions"]);
    assert.deepEqual(receivedFilters[0], { [sessions.collection]: [firstPath] });

    assert.deepEqual(await manager.search("decision", {
      corpora: ["sessions"],
      sessionFilter: { provider: "teams" },
    }), []);
    assert.deepEqual(receivedFilters[1], { [sessions.collection]: [] });

    await manager.search("again", { corpora: ["sessions"], sessionFilter: { provider: "teams" } });
    assert.equal(receivedFilters.pop(), receivedFilters[1], "reuse the compiled scope while the revision is unchanged");

    manifest.sessions.first.provider = "teams";
    writeSessionManifest(statePath, manifest);
    await manager.search("decision", {
      corpora: ["sessions"],
      sessionFilter: { provider: "teams" },
    });
    assert.deepEqual(receivedFilters[2], { [sessions.collection]: [firstPath] });

    for (const conversationId of ["C123", "C124"]) {
      await manager.search("decision", { corpora: ["sessions"], sessionFilter: { accountId: "workspace", conversationId } });
      assert.deepEqual(receivedFilters.at(-1), { [sessions.collection]: conversationId === "C123" ? [firstPath] : [] },
        "changing only the audience must not reuse another conversation's paths");
    }
    await assert.rejects(manager.search("decision", {
      sessionFilter: {
        startedFrom: "2026-08-26T00:00:00Z",
        startedTo: "2026-08-25T00:00:00Z",
      },
    }), /must not be after startedTo/);
  } finally {
    await manager.close();
  }
});

test("keeps analysis fresh for a no-op manual session sync", async t => {
  const root = await tempDir(t, "unblock-memory-session-noop-");
  const databasePath = join(root, "openclaw-agent.sqlite");
  const sessionsDir = join(root, "sessions");
  const source = resolveSessionSource(sessionsDir, ["channel", "group"]);
  createAgentDatabase(databasePath).close();
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  let updates = 0;
  let embeddings = 0;
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [source],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async update() {
        updates++;
        return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
      },
      async embed() {
        embeddings++;
        return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
      },
      async close() { await backing.close(); },
    }),
    sessions: {
      agentId: "main",
      agentName: "Agent",
      chatTypes: ["channel", "group"],
      maxExpandedTokens: 500,
      collection: source.collection,
      databasePath,
      statePath: join(root, MEMORY_DATABASE),
      timezone: "UTC",
    },
  });
  try {
    await manager.start();
    backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    await manager.syncSessions();
    assert.equal((await manager.listClusters()).stale, false);
    updates = 0;
    embeddings = 0;
    assert.equal((await manager.syncSessions()).skipReason, "no_indexable_changes");
    assert.equal(updates, 0);
    assert.equal(embeddings, 0);
  } finally {
    await manager.close();
  }
});

test("the analysis worker waits for in-flight QMD writes before it starts", async t => {
  const root = await tempDir(t, "unblock-memory-serialize-analysis-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const events: string[] = [];
  let active = 0;
  let maxActive = 0;
  const enter = (event: string) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`${event}:start`);
  };
  const leave = (event: string) => {
    events.push(`${event}:end`);
    active -= 1;
  };
  const store = createManagerStore({
    internal: backing.internal,
    async update() {
      enter("sync");
      await delay(50);
      return { collections: 0, indexed: 1, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async embed() {
      await delay(50);
      leave("sync");
      return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 50 };
    },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [],
    storeFactory: async () => store,
    analysisExecutable: "/worker",
    analysisRunner: async () => {
      enter("analysis");
      await delay(25);
      backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
        (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
        VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
      leave("analysis");
    },
  });
  try {
    const sync = manager.sync();
    const analysis = manager.recluster();
    await Promise.all([sync, analysis]);
    assert.equal(maxActive, 1);
    assert.deepEqual(events, ["sync:start", "sync:end", "analysis:start", "analysis:end"]);
  } finally {
    await manager.close();
  }
});

test("closing the manager aborts an active recluster before closing its QMD store", { timeout: 3_000 }, async t => {
  const root = await tempDir(t, "unblock-memory-recluster-close-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const started = deferred<void>();
  let storeClosed = false;
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, workspaceDir: root, sources: [], analysisExecutable: "/worker",
    storeFactory: async () => createManagerStore({ internal: backing.internal, async close() { await backing.close(); storeClosed = true; } }),
    analysisRunner: async ({ signal }) => {
      started.resolve();
      await waitTimeout(1_000, undefined, { signal });
    },
  });
  t.after(() => manager.close());
  const rejected = assert.rejects(manager.recluster(), { name: "AbortError" });
  await started.promise;
  await manager.close();
  await rejected;
  assert.ok(storeClosed);
});

test("a running recluster worker never blocks foreground search; reclusters serialize with each other", async t => {
  const root = await tempDir(t, "unblock-memory-recluster-nonblocking-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const source = resolveSource(root, "MEMORY.md");
  let updates = 0;
  const store = createManagerStore({
    internal: backing.internal,
    async update() {
      updates += 1;
      return { collections: 0, indexed: 1, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async vsearch() { return [{
      file: `qmd://${source.collection}/MEMORY.md`, displayPath: `${source.collection}/MEMORY.md`,
      title: "Memory", context: null, docid: "hash", body: "foreground recall", score: 0.8,
      bestChunk: "foreground recall", chunkPos: 0, chunkLen: 17,
    }]; },
    async close() { await backing.close(); },
  });
  const gates: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [source],
    storeFactory: async () => store,
    analysisExecutable: "/worker",
    analysisRunner: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>(resolve => gates.push(resolve));
      runs += 1;
      backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
        (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
        VALUES (?, ?, ?, 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run(`run-${runs}`, `now-${runs}`, `done-${runs}`);
      active -= 1;
    },
  });
  const parked = async () => { while (gates.length === 0) await delay(1); };
  try {
    const first = manager.recluster();
    const cancel = new AbortController();
    const cancelled = assert.rejects(manager.recluster(undefined, cancel.signal), /queued caller left/u);
    const second = manager.recluster();
    await parked();
    cancel.abort(new Error("queued caller left"));
    assert.equal(await Promise.race([cancelled.then(() => "detached"), new Promise(resolve => setImmediate(resolve))]), "detached");
    // The worker is parked mid-run: foreground recall must still answer promptly.
    const started = performance.now();
    const results = await Promise.race([
      manager.search("memory"),
      delay(1_000).then(() => { throw new Error("memory_search waited behind the recluster worker"); }),
    ]);
    assert.equal(results[0]?.snippet, "foreground recall");
    assert.ok(performance.now() - started < 1_000);
    assert.equal(gates.length, 1, "the second recluster waits for the first worker");
    gates.shift()!();
    const summary = await first;
    assert.equal(summary.runId, "run-1");
    assert.equal(summary.stale, false);
    await parked();
    // An index change while the worker runs must leave the new run marked stale, never presented as current.
    await manager.sync();
    assert.ok(updates > 0);
    gates.shift()!();
    const overlapped = await second;
    assert.equal(overlapped.runId, "run-2");
    assert.equal(overlapped.stale, true);
    assert.equal(maxActive, 1, "reclusters never run concurrently");
  } finally {
    while (gates.length) gates.shift()!();
    await manager.close();
  }
});

test("analysis failure does not disable ordinary memory search", async t => {
  const root = await tempDir(t, "unblock-memory-analysis-failure-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const source = resolveSource(root, "MEMORY.md");
  const store = createManagerStore({
    internal: backing.internal,
    async vsearch() { return [{
      file: `qmd://${source.collection}/MEMORY.md`, displayPath: `${source.collection}/MEMORY.md`,
      title: "Memory", context: null, docid: "hash", body: "still works", score: 0.8,
      bestChunk: "still works", chunkPos: 0, chunkLen: 11,
    }]; },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [source],
    storeFactory: async () => store,
    analysisExecutable: "/missing-worker",
    analysisRunner: async () => { throw new Error("worker missing"); },
  });
  try {
    await assert.rejects(manager.recluster(), /worker missing/);
    assert.equal((await manager.search("memory"))[0]?.snippet, "still works");
  } finally {
    await manager.close();
  }
});

test("queues ambiguous chronology once and applies a durable agent annotation", async t => {
  const root = await tempDir(t, "unblock-memory-maintenance-");
  const sourcePath = join(root, "archive.md");
  await writeFile(sourcePath, "ambiguous memory");
  const source = resolveSource(root, sourcePath);
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    curationPath: join(root, "curation.sqlite"),
    workspaceDir: root,
    sources: [source],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async close() { await backing.close(); },
    }),
  });
  try {
    await manager.start();
    const db = backing.internal.db;
    db.prepare("INSERT INTO content(hash, doc, created_at) VALUES ('hash', 'ambiguous memory', 'now')").run();
    db.prepare(`INSERT INTO documents(collection, path, title, hash, created_at, modified_at, active)
      VALUES (?, 'archive.md', 'Archive', 'hash', 'now', '2026-08-20T00:00:00Z', 1)`).run(source.collection);
    db.prepare(`INSERT INTO content_vectors
      (hash, seq, pos, chunk_len, model, embed_fingerprint, total_chunks, embedded_at)
      VALUES ('hash', 0, 0, 16, 'model', 'fingerprint', 1, 'now')`).run();
    db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 1, 1, 0.9)").run();
    db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run', 'hash', 0, 1, 0.9, 0.1, 0, 0, 1)").run();

    const clusterId = clusterReference("run", 1);
    const first = await manager.fetchCluster({ clusterId, sort: "date_asc" });
    assert.equal(first.members?.[0]?.eventTime, null);
    await manager.fetchCluster({ clusterId, sort: "date_desc" });
    const tasks = await manager.listMaintenanceTasks();
    assert.equal(tasks.length, 1);

    manager.updateMaintenanceTask({
      id: tasks[0]!.id,
      status: "resolved",
      annotation: {
        scope: "chunk",
        eventTime: "2026-07-15T00:00:00.000Z",
        basis: "agent_verified",
        evidence: "Confirmed in the adjacent deployment record.",
      },
    });
    const resolved = await manager.fetchCluster({ clusterId, sort: "representative" });
    assert.equal(resolved.members?.[0]?.eventTime, "2026-07-15T00:00:00.000Z");
    assert.equal(resolved.members?.[0]?.eventTimeBasis, "agent_verified");
    assert.deepEqual(await manager.listMaintenanceTasks(), []);
  } finally {
    await manager.close();
  }
});

test("file-backed cluster reads use a drained worker and match inline policy, curation and chronology", async t => {
  const f = await reviewFixture(t); t.after(f.close);
  const sessions = resolveSessionSource(join(f.source.root, "sessions"), ["channel"]);
  const config = { dbPath: f.store.dbPath, workspaceDir: f.source.root, sources: [f.source, sessions],
    sessions: { agentId: "main", agentName: "Agent", chatTypes: ["channel"] as const, maxExpandedTokens: 500,
      collection: sessions.collection, databasePath: join(f.source.root, "agent.sqlite"),
      statePath: join(f.source.root, MEMORY_DATABASE), timezone: "UTC" } };
  f.db.prepare("INSERT OR REPLACE INTO store_config(key,value) VALUES('embedding_chunk_strategy','semantic')").run();
  const manager = new QmdMemoryManager({ ...config, curationPath: f.curationPath });
  const inline = new QmdMemoryManager({ ...config, curationPath: join(f.source.root, "inline.sqlite"),
    storeFactory: async () => createManagerStore({ internal: f.store.internal }) });
  t.after(() => manager.close()); t.after(() => inline.close());
  await manager.probeEmbeddingAvailability(); await inline.probeEmbeddingAvailability();
  const prefix = "📎\n".repeat(899);
  const note = await f.insert(prefix + "staging decision"), duplicate = await f.insert(prefix + "another document");
  f.db.prepare("UPDATE content_vectors SET pos=?, chunk_len=16 WHERE hash IN (?,?)").run(prefix.length, note.hash, duplicate.hash);
  const secret = await f.insert("private conversation", sessions.collection);
  const documentPath = "slack/channel/private.md";
  f.db.prepare("UPDATE documents SET path=? WHERE hash=?").run(documentPath, secret.hash);
  const setSecretScope = (chatType: "channel" | "direct") => writeSessionManifest(config.sessions.statePath, {
    version: 1, sessions: { secret: { sessionId: "secret", documentPath, startedAt: 1, chatType } },
  });
  setSecretScope("direct"); // Manifest authority overrides the channel-shaped path.
  const clusterId = f.cluster([note.hash, secret.hash]);
  f.db.prepare("INSERT INTO memory_analysis_duplicate_occurrences VALUES ('run','repeat',?,0,?,0)").run(note.hash, duplicate.hash);
  const params = { clusterId, sort: "date_asc" as const };
  const expected = await inline.fetchCluster(params);
  const live = new Set<Worker>();
  let spawned = 0;
  const onWorker = (worker: Worker) => { spawned++; live.add(worker); worker.once("exit", () => live.delete(worker)); };
  process.on("worker", onWorker); t.after(() => { process.off("worker", onWorker); });
  const detail = await manager.fetchCluster(params);
  assert.deepEqual(detail, expected);
  assert.deepEqual(detail.members?.map(m => m.hash), [note.hash]);
  assert.ok(spawned > 0, "file-backed reads must leave the gateway thread");
  const tasks = await manager.listMaintenanceTasks();
  assert.deepEqual(tasks.map(task => [task.type, task.path]).sort(), [
    ["ambiguous_event_time", note.path], ["exact_duplicate", duplicate.path],
  ]);
  for (const task of tasks) assert.partialDeepStrictEqual(JSON.parse(task.detail!), { from: 900, to: 900 });
  manager.updateMaintenanceTask({ id: tasks.find(task => task.type === "ambiguous_event_time")!.id, status: "resolved",
    annotation: { scope: "chunk", eventTime: "2026-07-15T00:00:00.000Z", basis: "agent_verified", evidence: "deployment log" } });
  assert.equal((await manager.fetchCluster(params)).members?.[0]?.eventTime, "2026-07-15T00:00:00.000Z");
  assert.equal(f.curation.annotations()[0]?.qmdHash, note.hash);
  setSecretScope("channel");
  process.once("worker", () => setSecretScope("direct"));
  assert.deepEqual((await manager.fetchCluster(params)).members?.map(member => member.hash), [note.hash],
    "a revocation during a worker read must win before delivery");
  await assert.rejects(manager.fetchCluster({ ...params, topK: NaN }), /datatype mismatch/i);
  assert.equal(live.size, 0, "a failed query also releases its reader");
  const spawnedWhileReading = once(process, "worker");
  const interrupted = assert.rejects(manager.fetchCluster(params), /closed/i);
  await spawnedWhileReading;
  await manager.close(); await interrupted;
  assert.equal(live.size, 0, "close waits for actual worker exit");
});

test("withClusterReader reuses one worker for its scope while overlapping outside fetchCluster calls succeed concurrently", async t => {
  const f = await reviewFixture(t); t.after(f.close);
  f.db.prepare("INSERT OR REPLACE INTO store_config(key,value) VALUES('embedding_chunk_strategy','semantic')").run();
  const manager = new QmdMemoryManager({
    dbPath: f.store.dbPath,
    curationPath: f.curationPath,
    workspaceDir: f.source.root,
    sources: [f.source],
  });
  t.after(() => manager.close());
  await manager.probeEmbeddingAvailability();
  const note = await f.insert("cluster concurrency check");
  const clusterId = f.cluster([note.hash]);
  const params = { clusterId, sort: "date_asc" as const };
  let spawned = 0;
  const onWorker = () => { spawned++; };
  process.on("worker", onWorker);
  t.after(() => { process.off("worker", onWorker); });

  // Inside one withClusterReader lease, sequential and overlapping calls share a single leased worker (serialized via FIFO queue).
  await manager.withClusterReader(async () => {
    const first = await manager.fetchCluster(params);
    assert.deepEqual(first.members?.map(m => m.hash), [note.hash]);
    const [a, b] = await Promise.all([manager.fetchCluster(params), manager.fetchCluster(params)]);
    assert.deepEqual(a.members?.map(m => m.hash), [note.hash]);
    assert.deepEqual(b.members?.map(m => m.hash), [note.hash]);
  });
  assert.equal(spawned, 1, "all calls within one withClusterReader scope must reuse one worker");

  // Overlapping outside fetchCluster (outside the AsyncLocalStorage lease) must NOT collide with the active lease.
  const defer = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
  const leaseEntered = defer();
  const releaseLease = defer();
  const leasedRun = manager.withClusterReader(async () => {
    const first = await manager.fetchCluster(params);
    leaseEntered.resolve();
    const duringOverlap = await manager.fetchCluster(params);
    await releaseLease.promise;
    return { first, duringOverlap };
  });
  await leaseEntered.promise;
  const outsideDetail = await manager.fetchCluster(params);
  releaseLease.resolve();
  const { first, duringOverlap } = await leasedRun;
  assert.deepEqual(outsideDetail.members?.map(m => m.hash), [note.hash]);
  assert.deepEqual(first.members?.map(m => m.hash), [note.hash]);
  assert.deepEqual(duringOverlap.members?.map(m => m.hash), [note.hash]);
});

test("queues duplicate proposals only for the fetched page and excludes sessions", async t => {
  const root = await tempDir(t, "unblock-memory-duplicate-proposals-");
  const source = resolveSource(root, root);
  const sessionSource = resolveSessionSource(join(root, "sessions"), ["channel"]);
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    curationPath: join(root, "curation.sqlite"),
    workspaceDir: root,
    sources: [source, sessionSource],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async close() { await backing.close(); },
    }),
  });
  try {
    await manager.start();
    const db = backing.internal.db;
    const insertContent = db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, 'now')");
    const insertDocument = db.prepare(`INSERT INTO documents
      (collection, path, title, hash, created_at, modified_at, active)
      VALUES (?, ?, 'Memory', ?, 'now', '2026-08-20T00:00:00Z', 1)`);
    const insertVector = db.prepare(`INSERT INTO content_vectors
      (hash, seq, pos, chunk_len, model, embed_fingerprint, total_chunks, embedded_at)
      VALUES (?, 0, 0, ?, 'model', 'fingerprint', 1, 'now')`);
    for (const [hash, collection, path] of [
      ["canonical", source.collection, "canonical.md"],
      ["duplicate", source.collection, "duplicate.md"],
      ["also-duplicate", source.collection, "also-duplicate.md"],
      ["unrelated", source.collection, "unrelated.md"],
      ["unrelated-duplicate", source.collection, "unrelated-duplicate.md"],
    ] as const) {
      insertContent.run(hash, `${hash} content`);
      insertDocument.run(collection, path, hash);
      insertVector.run(hash, `${hash} content`.length);
    }
    db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 1, 1, 0.9)").run();
    db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run', 'canonical', 0, 1, 0.9, 0.1, 0, 0, 1)").run();
    const insertDuplicate = db.prepare(`INSERT INTO memory_analysis_duplicate_occurrences
      (run_id, content_fingerprint, canonical_hash, canonical_seq, duplicate_hash, duplicate_seq)
      VALUES ('run', ?, ?, 0, ?, ?)`);
    for (let seq = 0; seq < 12; seq += 1) {
      insertDuplicate.run("same", "canonical", "duplicate", seq);
      const sessionHash = `session-duplicate-${seq}`;
      insertContent.run(sessionHash, "session duplicate");
      insertDocument.run(sessionSource.collection, `slack/channel/${seq}.md`, sessionHash);
      insertDuplicate.run("session", "canonical", sessionHash, 0);
    }
    insertDuplicate.run("also", "canonical", "also-duplicate", 0);
    insertDuplicate.run("other", "unrelated", "unrelated-duplicate", 0);

    await manager.fetchCluster({ clusterId: clusterReference("run", 1), sort: "representative" });
    const tasks = await manager.listMaintenanceTasks({ limit: 10 });
    assert.deepEqual(tasks.map((task) => task.path).sort(), ["also-duplicate.md", "duplicate.md"]);
    assert.ok(tasks.every((task) => task.type === "exact_duplicate"));
    assert.equal(JSON.parse(tasks.find(task => task.path === "duplicate.md")!.detail!).occurrences, 12);
  } finally {
    await manager.close();
  }
});

test("analysis is unavailable until an explicit worker is configured", async t => {
  const root = await tempDir(t, "unblock-memory-analysis-disabled-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [],
    storeFactory: async () => createManagerStore({
      internal: backing.internal,
      async close() { await backing.close(); },
    }),
  });
  try {
    await assert.rejects(manager.recluster(), /configure analysis\.executable/);
  } finally {
    await manager.close();
  }
});

test("refuses reclustering while QMD reports chunks needing embedding", async t => {
  const root = await tempDir(t, "unblock-memory-analysis-needs-embedding-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  let workerCalled = false;
  const store = createManagerStore({
    internal: backing.internal,
    async update() { return { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 2 }; },
    async getStatus() { return { totalDocuments: 2, needsEmbedding: 2, hasVectorIndex: true, collections: [] }; },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [],
    storeFactory: async () => store,
    analysisExecutable: "/worker",
    analysisRunner: async () => { workerCalled = true; },
  });
  try {
    await assert.rejects(
      manager.recluster(),
      /2 chunks need embedding.*Run memory sync.*retry memory_recluster/,
    );
    assert.equal(workerCalled, false);
  } finally {
    await manager.close();
  }
});

test("listClusters forwards offset so callers can page past the first cluster page", async t => {
  const root = await tempDir(t, "unblock-memory-cluster-pages-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const store = createManagerStore({
    internal: backing.internal,
    async update() {
      return { collections: 0, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 };
    },
    async embed() { return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }; },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({ dbPath: backing.dbPath, workspaceDir: root, sources: [], storeFactory: async () => store });
  try {
    await manager.start();
    backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    const cluster = backing.internal.db.prepare(
      "INSERT INTO memory_analysis_clusters (run_id, cluster_id, size, mean_probability) VALUES ('run', ?, ?, 0.9)");
    const member = backing.internal.db.prepare(`INSERT INTO memory_analysis_memberships
      (run_id, hash, seq, cluster_id, probability, outlier_score, x, y) VALUES ('run', ?, 0, ?, 0.9, 0, 0, 0)`);
    for (const [clusterId, size] of [[0, 3], [1, 2]] as const) {
      cluster.run(clusterId, size);
      for (let i = 0; i < size; i++) member.run(`hash-${clusterId}-${i}`, clusterId);
    }

    const first = await manager.listClusters(1);
    assert.equal(first.status, "ok");
    assert.deepEqual(first.clusters.map(entry => entry.size), [3]);
    assert.equal(first.page?.hasMore, true);
    assert.equal(first.page?.nextOffset, 1);
    const second = await manager.listClusters(1, 1);
    assert.equal(second.page?.offset, 1);
    assert.deepEqual(second.clusters.map(entry => entry.size), [2]);
    assert.equal(second.page?.hasMore, false);
  } finally {
    await manager.close();
  }
});

test("keeps analysis fresh for a no-op sync and marks it stale before embedding changed inputs", async t => {
  const root = await tempDir(t, "unblock-memory-analysis-invalidation-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  let inputsChanged = false;
  const store = createManagerStore({
    internal: backing.internal,
    async update() {
      return {
        collections: 0,
        indexed: inputsChanged ? 1 : 0,
        updated: 0,
        unchanged: inputsChanged ? 0 : 1,
        removed: 0,
        skipped: 0,
        needsEmbedding: 0,
      };
    },
    async embed() {
      if (inputsChanged) throw new Error("embedding failed");
      return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
    },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [],
    storeFactory: async () => store,
  });
  try {
    await manager.start();
    backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();

    await manager.sync();
    assert.equal((await manager.listClusters()).status, "ok");
    assert.equal((await manager.listClusters()).stale, false);

    inputsChanged = true;
    await assert.rejects(manager.sync(), /embedding failed/);
    const stale = await manager.listClusters();
    assert.equal(stale.status, "ok");
    assert.equal(stale.stale, true);
    assert.match(stale.hint ?? "", /memory_recluster/);
  } finally {
    await manager.close();
  }
});

test("partial collection updates invalidate analysis and purge replaced plaintext before failing", async t => {
  const root = await tempDir(t, "unblock-memory-partial-update-");
  const sources = [resolveSource(root, "first.md", "memory"), resolveSource(root, "second.md", "knowledge")];
  const marker = "partialupdateoldplaintextmarkerz";
  await writeFile(join(root, "first.md"), marker);
  await writeFile(join(root, "second.md"), "unchanged second collection");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: Object.fromEntries(
    sources.map(source => [source.collection, { path: source.root, pattern: source.pattern }]),
  ) } });
  await backing.update();
  backing.internal.db.prepare("INSERT OR REPLACE INTO store_config(key,value) VALUES('embedding_chunk_strategy','semantic')").run();
  const manager = new QmdMemoryManager({ dbPath: backing.dbPath, workspaceDir: root, sources });
  try {
    await manager.diagnostics();
    backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    await writeFile(join(root, "first.md"), "replacement with a different length");
    await writeFile(join(root, "second.md"), "second replacement");
    backing.internal.db.exec(`CREATE TRIGGER fail_second_collection BEFORE UPDATE ON documents
      WHEN OLD.path='second.md' BEGIN SELECT RAISE(ABORT,'second collection failed'); END`);
    await assert.rejects(manager.sync(), /second collection failed/);
    assert.equal((await manager.listClusters()).stale, true);
    await assertMarkerAbsent(backing.dbPath, marker);
  } finally { await manager.close(); await backing.close(); }
});

test("marks retained analysis stale for add, edit, delete, embedding, and forced sync", async t => {
  const root = await tempDir(t, "unblock-memory-analysis-stale-cases-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  let update = { collections: 0, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 };
  let chunksEmbedded = 0;
  const store = createManagerStore({
    internal: backing.internal,
    async update() { return update; },
    async embed() { return { docsProcessed: 0, chunksEmbedded, errors: 0, durationMs: 0 }; },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [],
    storeFactory: async () => store,
  });
  try {
    await manager.start();
    backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    const resetFresh = () => backing.internal.db.prepare(
      "UPDATE memory_analysis_runs SET stale_at = NULL WHERE id = 'run'",
    ).run();
    const assertStale = async () => assert.equal((await manager.listClusters()).stale, true);

    for (const changed of [
      { indexed: 1 },
      { updated: 1 },
      { removed: 1 },
      { needsEmbedding: 1 },
    ]) {
      resetFresh();
      update = { collections: 0, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0, ...changed };
      chunksEmbedded = 0;
      await manager.sync();
      await assertStale();
    }

    resetFresh();
    update = { collections: 0, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 };
    chunksEmbedded = 1;
    await manager.sync();
    await assertStale();

    resetFresh();
    chunksEmbedded = 0;
    await manager.sync({ force: true });
    await assertStale();
  } finally {
    await manager.close();
  }
});

test("coalesces concurrent store opens, fences in-flight reads/skills against close, and rejects closed operations", async t => {
  const workspace = await tempDir(t, "unblock-memory-manager-fencing-");
  const skillDir = join(workspace, "skills", "deploy");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(workspace, "MEMORY.md"), "memory body\n");
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: deploy\ndescription: Deploy safely.\n---\n");
  const memory = resolveSource(workspace, "MEMORY.md", "memory");
  const [skills] = resolveSources(workspace, [{
    name: "skills",
    kind: "skills",
    paths: ["skills/**/SKILL.md"],
  }]);

  let storeOpens = 0;
  let storeClosed = false;
  const openGate = deferred<void>();
  const readEntered = deferred<void>();
  const readGate = deferred<void>();
  const skillEntered = deferred<void>();
  const skillGate = deferred<void>();
  const events: string[] = [];

  const backing = await createStore({ dbPath: join(workspace, "index.sqlite"), config: { collections: {} } });
  backing.internal.llm = {
    embedModelName: "embeddinggemma-300M",
    async embed(_text: string) {
      events.push("skill:start");
      skillEntered.resolve();
      await skillGate.promise;
      events.push("skill:end");
      return { embedding: [1, 0], model: "test" };
    },
    async embedBatch(texts: string[]) {
      return texts.map(() => ({ embedding: [1, 0], model: "test" }));
    },
  } as QMDStore["internal"]["llm"];

  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    curationPath: join(workspace, "curation.sqlite"),
    workspaceDir: workspace,
    sources: [memory, skills!],
    storeFactory: async () => {
      storeOpens += 1;
      await openGate.promise;
      return createManagerStore({
        internal: backing.internal,
        async get(query) {
          events.push("read:start");
          readEntered.resolve();
          await readGate.promise;
          events.push("read:end");
          return {
            filepath: query,
            displayPath: "MEMORY.md",
            title: "Memory",
            context: null,
            hash: "hash",
            docid: "hash",
            collectionName: memory.collection,
            modifiedAt: "",
            bodyLength: 12,
            body: "memory body\n",
          };
        },
        async close() {
          events.push("store:close");
          storeClosed = true;
          await backing.close();
        },
      });
    },
  });

  // 1. Concurrent cold callers share one store open.
  const concurrent = Promise.all([
    manager.diagnostics(),
    manager.search("memory"),
    manager.probeEmbeddingAvailability(),
  ]);
  await delay(15);
  assert.equal(storeOpens, 1);
  openGate.resolve();
  await concurrent;
  assert.equal(storeOpens, 1);

  // 2. Concurrent close() waits for in-flight readFile and searchSkills before closing store,
  //    while rejecting newly admitted operations immediately.
  const pendingRead = manager.readFile({ relPath: `qmd://${memory.collection}/MEMORY.md` });
  const pendingSkills = manager.searchSkills("deploy", 0.5, 5);
  await Promise.all([readEntered.promise, skillEntered.promise]);

  const closing = manager.close();
  await delay(20);
  assert.equal(storeClosed, false, "store.close() must wait for in-flight readFile and searchSkills");

  await assert.rejects(manager.sync(), /closed/i);
  await assert.rejects(manager.search("memory"), /closed/i);
  await assert.rejects(manager.readFile({ relPath: `qmd://${memory.collection}/MEMORY.md` }), /closed/i);
  await assert.rejects(manager.searchSkills("deploy", 0.5, 5), /closed/i);
  await assert.rejects(manager.diagnostics(), /closed/i);
  await assert.rejects(manager.listMaintenanceTasks(), /closed/i);
  assert.throws(() => manager.updateMaintenanceTask({ id: "missing", status: "resolved" }), /closed/i);

  readGate.resolve();
  skillGate.resolve();
  const [readResult, skillResults] = await Promise.all([pendingRead, pendingSkills]);
  assert.equal(readResult.status, "ok");
  assert.equal(skillResults.length, 1);
  await closing;
  assert.equal(storeClosed, true);
  assert.equal(events.at(-1), "store:close");

  // 3. Closing while storeFactory is still opening closes the newly opened store and rejects caller.
  const openWhileClosingGate = deferred<void>();
  let lateStoreClosed = false;
  const lateManager = new QmdMemoryManager({
    dbPath: join(workspace, "late.sqlite"),
    workspaceDir: workspace,
    sources: [memory],
    storeFactory: async () => {
      await openWhileClosingGate.promise;
      return createManagerStore({
        async close() { lateStoreClosed = true; },
      });
    },
  });
  const pendingOpen = lateManager.diagnostics();
  await delay(10);
  const lateClose = lateManager.close();
  openWhileClosingGate.resolve();
  await assert.rejects(pendingOpen, /closed/i);
  await lateClose;
  assert.equal(lateStoreClosed, true);
});

test("syncSessions writes projected sessions straight into QMD: memory_get reads them with zero files on disk", async (t) => {
  const root = await tempDir(t, "unblock-memory-session-projected-");
  const databasePath = join(root, "openclaw-agent.sqlite");
  const sessionsDir = join(root, "sessions");
  const statePath = join(root, MEMORY_DATABASE);
  const source = resolveSessionSource(sessionsDir, ["channel", "group"]);
  const agent = createAgentDatabase(databasePath);
  insertSession(agent, { sessionId: "projected", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Projected straight into QMD" } } });
  agent.close();
  const backing = await createStore({
    dbPath: join(root, "index.sqlite"),
    config: { collections: { [source.collection]: { projected: true } } },
  });
  backing.internal.db.exec("CREATE TABLE vectors_vec (hash_seq TEXT PRIMARY KEY, embedding BLOB)");
  t.mock.method(backing.internal, "searchVec", async () => []);
  t.mock.method(backing, "update", async () => ({
    collections: 1, indexed: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, needsEmbedding: 0,
  }));
  const embedded: Parameters<ManagerStore["embed"]>[0][] = [];
  t.mock.method(backing, "embed", async (options: Parameters<ManagerStore["embed"]>[0]) => {
    embedded.push(options);
    return { docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 };
  });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [source],
    storeFactory: async () => backing,
    sessions: {
      agentId: "main",
      agentName: "Agent",
      chatTypes: ["channel", "group"],
      maxExpandedTokens: 500,
      collection: source.collection,
      databasePath,
      statePath,
      timezone: "UTC",
    },
  });
  try {
    await manager.start();
    const result = await manager.syncSessions();
    assert.equal(result.updated, 1);
    assert.ok(embedded.some(options => options?.collection === source.collection &&
      options.chunkStrategy === "semantic" && options.signal instanceof AbortSignal));
    const manifest = readSessionManifest(statePath);
    const documentPath = manifest.sessions.projected!.documentPath;
    assert.equal(manifest.generation, await backing.getCollectionGeneration(source.collection));
    const read = await manager.readFile({ relPath: `qmd://${source.collection}/${documentPath}` });
    assert.equal(read.status, "ok");
    assert.match(read.text, /Projected straight into QMD/);
    assert.equal(listFiles(root).some(file => file.endsWith(".md")), false, "no Markdown transport on disk");
    assert.deepEqual(listFiles(root).filter(file => /sessions|manifest|session-sync|\.json$/u.test(file)), []);
    // The cached manifest revision matches, so the next search does not reload metadata.
    const timings: { metadataReloads?: number } = {};
    await manager.searchCandidates({ lex: "anything", vec: "anything" }, {
      corpora: ["sessions"],
      timings,
    });
    assert.equal(timings.metadataReloads, 0);

    // A vanished session is retracted from QMD (and memory_get no longer finds it).
    const removed = new DatabaseSync(databasePath);
    removed.prepare("DELETE FROM session_windows WHERE session_id = 'projected'").run();
    removed.close();
    assert.equal((await manager.syncSessions()).removed, 1);
    assert.equal((await manager.readFile({ relPath: `qmd://${source.collection}/${documentPath}` })).status, "not_found");
  } finally {
    await manager.close();
  }
});

test("scoped memory_get and vector search drop bodies fetched before a projection rewrite", async t => {
  const root = await tempDir(t, "unblock-memory-session-read-fence-");
  const databasePath = join(root, "openclaw-agent.sqlite");
  const statePath = join(root, MEMORY_DATABASE);
  const source = resolveSessionSource(join(root, "sessions"), ["channel"]);
  const agent = createAgentDatabase(databasePath);
  const event = (content: string) => ({ type: "message", message: { role: "user", content } });
  insertSession(agent, { sessionId: "rewrite", chatType: "channel", message: event("superseded private text") });
  agent.close();
  const backing = await createStore({ dbPath: join(root, "index.sqlite"),
    config: { collections: { [source.collection]: { projected: true } } } });
  t.mock.method(backing, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, workspaceDir: root, sources: [source], storeFactory: async () => backing,
    sessions: { agentId: "main", agentName: "Agent", chatTypes: ["channel"], maxExpandedTokens: 0,
      collection: source.collection, databasePath, statePath, timezone: "UTC", scope: () => session => session.sessionId === "rewrite" },
  });
  const release = deferred<void>();
  t.after(async () => { release.resolve(); await manager.close(); });
  await manager.start();
  await manager.syncSessions();
  const relPath = `qmd://${source.collection}/${readSessionManifest(statePath).sessions.rewrite!.documentPath}`;
  const fetchedRead = deferred<void>(), fetchedVector = deferred<void>();
  const get = backing.get.bind(backing);
  let hold = false;
  t.mock.method(backing, "get", async (...args: Parameters<typeof backing.get>) => {
    const doc = await get(...args);
    if (args[0] === relPath && hold) { fetchedRead.resolve(); await release.promise; }
    return doc;
  });
  t.mock.method(backing, "vsearch", async () => {
    const doc = await get(relPath, { includeBody: true });
    if ("error" in doc || !doc.body) throw new Error("expected indexed transcript");
    const body = doc.body;
    if (hold) { fetchedVector.resolve(); await release.promise; }
    return [{ file: relPath, displayPath: doc.displayPath, title: doc.title, body, score: 1,
      context: null, docid: doc.docid, bestChunk: body, chunkPos: 0, chunkLen: body.length }];
  });
  assert.match((await manager.readFile({ relPath })).text, /superseded private text/);
  assert.match((await manager.search("private"))[0]?.snippet ?? "", /superseded private text/);

  hold = true;
  const read = manager.readFile({ relPath });
  const search = manager.search("private");
  await Promise.all([fetchedRead.promise, fetchedVector.promise]);
  const writer = new DatabaseSync(databasePath);
  writer.prepare("UPDATE transcript_events SET event_json=? WHERE session_id='rewrite'")
    .run(JSON.stringify(event("current sanitized text")));
  writer.prepare("UPDATE transcript_rewrite_watermarks SET generation='redacted' WHERE session_id='rewrite'").run();
  writer.close();
  assert.equal((await manager.syncSessions()).updated, 1);
  hold = false;
  release.resolve();

  const [readResult, searchResult] = await Promise.all([read, search]);
  assert.deepEqual(readResult, { status: "not_found", path: relPath, text: "" });
  assert.deepEqual(searchResult, []);
  assert.match((await manager.readFile({ relPath })).text, /current sanitized text/);
  assert.match((await manager.search("sanitized"))[0]?.snippet ?? "", /current sanitized text/);
});

test("an incremental session rewrite purges the superseded projection's plaintext from QMD content", async (t) => {
  const root = await tempDir(t, "unblock-memory-session-superseded-");
  const databasePath = join(root, "openclaw-agent.sqlite");
  const source = resolveSessionSource(join(root, "sessions"), ["channel"]);
  const marker = "supersededsessionsecretz";
  const agent = createAgentDatabase(databasePath);
  insertSession(agent, { sessionId: "rewritten", chatType: "channel",
    message: { type: "message", message: { role: "user", content: `Before redaction ${marker}` } } });
  agent.close();
  const backing = await createStore({
    dbPath: join(root, "index.sqlite"),
    config: { collections: { [source.collection]: { projected: true } } },
  });
  t.mock.method(backing, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, workspaceDir: root, sources: [source], storeFactory: async () => backing,
    sessions: { agentId: "main", agentName: "Agent", chatTypes: ["channel"], maxExpandedTokens: 500,
      collection: source.collection, databasePath, statePath: join(root, MEMORY_DATABASE), timezone: "UTC" },
  });
  const contentWith = (needle: string) => (backing.internal.db
    .prepare("SELECT COUNT(*) AS count FROM content WHERE doc LIKE ?").get(`%${needle}%`) as { count: number }).count;
  try {
    await manager.start();
    assert.equal((await manager.syncSessions()).updated, 1);
    assert.equal(contentWith(marker), 1);
    // OpenClaw redacts the transcript in place: same session, same path, new projection hash (an upsert, not a retract).
    const redact = new DatabaseSync(databasePath);
    redact.prepare("UPDATE transcript_events SET event_json=? WHERE session_id='rewritten'")
      .run(JSON.stringify({ type: "message", message: { role: "user", content: "Before redaction [redacted]" } }));
    redact.prepare("UPDATE transcript_rewrite_watermarks SET generation='redacted' WHERE session_id='rewritten'").run();
    redact.close();
    const rewritten = await manager.syncSessions();
    assert.equal(rewritten.updated, 1);
    assert.equal(rewritten.removed, 0);
    assert.equal(contentWith(marker), 0, "the superseded plaintext is purged from QMD's content table");
    assert.equal(contentWith("[redacted]"), 1);
  } finally {
    await manager.close();
  }
});

test("failed reclustering preserves stale results and successful reclustering replaces them fresh", async t => {
  const root = await tempDir(t, "unblock-memory-recluster-lifecycle-");
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  let fail = true;
  let capturedOptions: unknown;
  const store = createManagerStore({
    internal: backing.internal,
    async update() { return { collections: 0, indexed: 0, updated: 0, unchanged: 1, removed: 0, skipped: 0, needsEmbedding: 0 }; },
    async close() { await backing.close(); },
  });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath,
    workspaceDir: root,
    sources: [],
    storeFactory: async () => store,
    analysisExecutable: "/worker",
    analysisRunner: async ({ options }) => {
      capturedOptions = options;
      if (fail) throw new Error("worker failed");
      backing.internal.db.transaction(() => {
        backing.internal.db.prepare("DELETE FROM memory_analysis_runs").run();
        backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
          (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
          VALUES ('fresh', 'later', 'later', 'new-digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
      }).immediate();
    },
  });
  try {
    await manager.start();
    backing.internal.db.prepare(`INSERT INTO memory_analysis_runs
      (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('stale', 'now', 'now', 'digest', 'model', 'fingerprint', 768, '{}', 'stale-time')`).run();

    await assert.rejects(manager.recluster(), /worker failed/);
    const retained = await manager.listClusters();
    assert.equal(retained.runId, "stale");
    assert.equal(retained.stale, true);

    fail = false;
    const options = { hdbscan: { minClusterSize: 12 }, seed: 7 };
    const summary = await manager.recluster(options);
    assert.deepEqual(capturedOptions, options);
    assert.equal(summary.runId, "fresh");
    assert.equal(summary.stale, false);
    assert.equal((await manager.listClusters()).runId, "fresh");
  } finally {
    await manager.close();
  }
});

test("skill catalog ignores hidden dot-directories like .archive unless explicitly configured", async t => {
  const root = await tempDir(t, "unblock-memory-skill-dotdirs-");
  const archived = join(root, "skills", ".archive", "triage", "20261025-patch", "SKILL.md");
  const live = join(root, "skills", "triage", "SKILL.md");
  const explicitHidden = join(root, "skills", ".custom", "special", "SKILL.md");
  for (const file of [archived, live, explicitHidden]) {
    await mkdir(dirname(file), { recursive: true });
  }
  await writeFile(archived, "---\nname: triage\ndescription: stale archived patch\n---\n");
  await writeFile(live, "---\nname: triage\ndescription: live triage workflow\n---\n");
  await writeFile(explicitHidden, "---\nname: special\ndescription: explicit dot dir skill\n---\n");

  const defaultSources = resolveSources(root, [
    { name: "skills", kind: "skills", paths: ["skills/**/SKILL.md"] },
  ]);
  const manager = new QmdMemoryManager({
    dbPath: join(root, "index.sqlite"),
    workspaceDir: root,
    sources: defaultSources,
    keepModelsWarm: false,
  });
  try {
    const listed = await manager.listSkills();
    assert.deepEqual(listed.map(({ name, description, path }) => ({ name, description, path })), [
      { name: "triage", description: "live triage workflow", path: live },
    ]);
    assert.equal(resolveConfiguredSkillPath(root, archived, defaultSources), undefined);
    assert.equal(resolveConfiguredSkillPath(root, live, defaultSources), await realpath(live));

    const explicitSources = resolveSources(root, [
      { name: "skills", kind: "skills", paths: ["skills/.custom/**/SKILL.md"] },
    ]);
    assert.equal(resolveConfiguredSkillPath(root, explicitHidden, explicitSources), await realpath(explicitHidden));
  } finally {
    await manager.close();
  }
});

test("reports per-collection QMD generations for named corpora and advances only the changed one", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "unblock-memory-generations-"));
  await mkdir(join(root.path, "projects"));
  await writeFile(join(root.path, "MEMORY.md"), "memory body\n");
  await writeFile(join(root.path, "projects", "note.md"), "projects body\n");
  const memory = resolveSource(root.path, "MEMORY.md", "memory");
  const projects = resolveSource(root.path, "projects/**/*.md", "projects");
  const backing = await createStore({ dbPath: join(root.path, "index.sqlite"), config: { collections: {
    [memory.collection]: { path: memory.root, pattern: memory.pattern },
    [projects.collection]: { path: projects.root, pattern: projects.pattern },
  } } });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, workspaceDir: root.path, sources: [memory, projects], storeFactory: async () => backing,
  });
  try {
    await backing.update();
    const before = await manager.getCollectionGenerations(["memory", "projects"]);
    assert.deepEqual(Object.keys(before).sort(), [memory.collection, projects.collection].sort());
    assert.ok(Object.values(before).every(generation => Number.isSafeInteger(generation) && generation > 0));
    assert.deepEqual(await manager.getCollectionGenerations(["projects"]), { [projects.collection]: before[projects.collection] });
    assert.deepEqual(await manager.getCollectionGenerations(), before, "omitted corpora cover every indexed collection");

    await writeFile(join(root.path, "projects", "note.md"), "projects body, revised\n");
    await backing.update();
    const after = await manager.getCollectionGenerations(["memory", "projects"]);
    assert.equal(after[memory.collection], before[memory.collection], "an unchanged collection keeps its generation");
    assert.ok(after[projects.collection]! > before[projects.collection]!, "an indexed edit advances its collection");
    await assert.rejects(manager.getCollectionGenerations(["nope"]), /unknown corpus/u);
  } finally {
    await manager.close();
  }
});

test("the recursive watcher prunes dependency and dot-directories below its roots only", () => {
  const roots = [join("/ws", ".openclaw", "skills"), join("/ws", "MEMORY.md")];
  const below = (...parts: string[]) => join(roots[0]!, ...parts);
  assert.equal(ignoredWatchPath(roots, roots[0]!, true), false, "a root under a dot-directory is still watched");
  assert.equal(ignoredWatchPath(roots, below("deploy", "SKILL.md"), false), false);
  for (const name of ["node_modules", ".git", ".venv"]) {
    assert.equal(ignoredWatchPath(roots, below(name), undefined), true, `${name} pruned before stats`);
    assert.equal(ignoredWatchPath(roots, below("pkg", name, "x", "SKILL.md"), false), true);
  }
  assert.equal(ignoredWatchPath(roots, below(".cache"), true), true);
  assert.equal(ignoredWatchPath(roots, below(".notes.md"), false), false, "dot-files are not directories");
  assert.equal(ignoredWatchPath(roots, roots[1]!, false), false);
  assert.equal(ignoredWatchPath(roots, join("/elsewhere", "node_modules"), true), false);
});

test("the current sessions.chatTypes policy hides already-indexed sessions from search and memory_get before resync", async (t) => {
  const root = await tempDir(t, "unblock-memory-session-chat-policy-");
  const databasePath = join(root, "openclaw-agent.sqlite");
  const statePath = join(root, MEMORY_DATABASE);
  const agent = createAgentDatabase(databasePath);
  insertSession(agent, { sessionId: "dm", chatType: "direct",
    message: { type: "message", message: { role: "user", content: "Policyneedle private direct message" } } });
  insertSession(agent, { sessionId: "room", chatType: "channel",
    message: { type: "message", message: { role: "user", content: "Policyneedle shared channel message" } } });
  agent.close();
  const open = async (chatTypes: ("channel" | "direct")[]) => {
    const source = resolveSessionSource(join(root, "sessions"), chatTypes);
    const backing = await createStore({ dbPath: join(root, "index.sqlite"),
      config: { collections: { [source.collection]: { projected: true } } } });
    backing.internal.db.exec("CREATE TABLE IF NOT EXISTS vectors_vec (hash_seq TEXT PRIMARY KEY, embedding BLOB)");
    t.mock.method(backing.internal, "searchVec", async () => []);
    t.mock.method(backing, "embed", async () => ({ docsProcessed: 0, chunksEmbedded: 0, errors: 0, durationMs: 0 }));
    return { source, manager: new QmdMemoryManager({ dbPath: backing.dbPath, workspaceDir: root, sources: [source],
      storeFactory: async () => backing,
      sessions: { agentId: "main", agentName: "Agent", chatTypes, maxExpandedTokens: 500,
        collection: source.collection, databasePath, statePath, timezone: "UTC" } }) };
  };
  const search = (manager: QmdMemoryManager) => manager.searchCandidates({ lex: "Policyneedle", vec: "Policyneedle" },
    { corpora: ["sessions"], maxSnippetChars: 1200 }).then(hits => hits.map(hit => hit.session?.chatType).sort());
  const before = await open(["channel", "direct"]);
  let paths: string[] = [];
  let generationsBefore: Record<string, number> = {};
  try {
    await before.manager.start();
    assert.equal((await before.manager.syncSessions()).updated, 2);
    paths = Object.values(readSessionManifest(statePath).sessions).map(session => `qmd://${before.source.collection}/${session.documentPath}`);
    assert.deepEqual(await search(before.manager), ["channel", "direct"]);
    generationsBefore = await before.manager.getCollectionGenerations(["sessions"]);
  } finally { await before.manager.close(); }

  // `direct` removed from config; no resync has retracted its document yet.
  const after = await open(["channel"]);
  try {
    await after.manager.start();
    assert.deepEqual(await search(after.manager), ["channel"]);
    const reads = await Promise.all(paths.map(relPath => after.manager.readFile({ relPath })));
    assert.deepEqual(reads.map(read => read.status).sort(), ["not_found", "ok"]);
    assert.match(reads.find(read => read.status === "ok")!.text, /shared channel/);
    // Cached answers (Deep Thought, Whisperer, Overnight) verify against this snapshot: the policy key change invalidates them.
    const generationsAfter = await after.manager.getCollectionGenerations(["sessions"]);
    const collection = after.source.collection;
    assert.equal(generationsAfter[collection], generationsBefore[collection], "no reindex happened");
    assert.equal(generationsBefore[`${collection}#chatTypes=channel,direct`], 0);
    assert.deepEqual(Object.keys(generationsAfter).sort(), [collection, `${collection}#chatTypes=channel`]);
  } finally { await after.manager.close(); }
});

test("the watcher classifies a path by its deepest root, so a nested dot-directory corpus is never pruned", () => {
  const workspace = join("/ws"), approved = join("/ws", "notes", ".approved");
  for (const roots of [[workspace, approved], [approved, workspace]]) {
    assert.equal(ignoredWatchPath(roots, approved, true), false, "the nested corpus root itself is watched");
    assert.equal(ignoredWatchPath(roots, join(approved, "deal", "memo.md"), false), false, "files below it are watched");
    assert.equal(ignoredWatchPath(roots, join(workspace, "notes", ".cache"), true), true, "other dot-dirs stay pruned");
    assert.equal(ignoredWatchPath(roots, join(approved, "node_modules"), undefined), true);
  }
});

test("cluster fetches and reviews enforce the current sessions.chatTypes policy on already-analyzed members", async t => {
  const root = await tempDir(t, "unblock-memory-cluster-chat-policy-");
  const source = resolveSource(root, root);
  const sessionSource = resolveSessionSource(join(root, "sessions"), ["channel"]);
  const databasePath = join(root, "openclaw-agent.sqlite");
  createAgentDatabase(databasePath).close();
  const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
  const manager = new QmdMemoryManager({
    dbPath: backing.dbPath, curationPath: join(root, "curation.sqlite"), workspaceDir: root, sources: [source, sessionSource],
    storeFactory: async () => createManagerStore({ internal: backing.internal, async close() { await backing.close(); } }),
    sessions: { agentId: "main", agentName: "Agent", chatTypes: ["channel"], maxExpandedTokens: 500,
      collection: sessionSource.collection, databasePath, statePath: join(root, MEMORY_DATABASE), timezone: "UTC" },
  });
  try {
    await manager.start();
    const db = backing.internal.db;
    const insertContent = db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, 'now')");
    const insertDocument = db.prepare(`INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active)
      VALUES (?, ?, 'Memory', ?, 'now', '2026-08-20T00:00:00Z', 1)`);
    const insertVector = db.prepare(`INSERT INTO content_vectors (hash, seq, pos, chunk_len, model, embed_fingerprint, total_chunks, embedded_at)
      VALUES (?, 0, 0, ?, 'model', 'fingerprint', 1, 'now')`);
    for (const [hash, holders] of [
      ["dm-only", [[sessionSource.collection, "slack/direct/dm.md"]]],
      ["dm-two", [[sessionSource.collection, "slack/direct/dm-two.md"]]],
      ["room", [[sessionSource.collection, "slack/channel/room.md"]]],
      ["shared", [[source.collection, "shared.md"], [sessionSource.collection, "slack/direct/shared.md"]]],
    ] as const) {
      insertContent.run(hash, `${hash} content`);
      for (const [collection, path] of holders) insertDocument.run(collection, path, hash);
      insertVector.run(hash, `${hash} content`.length);
    }
    db.prepare(`INSERT INTO memory_analysis_runs (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
      VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
    db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 1, 3, 0.9), ('run', 2, 1, 0.9)").run();
    db.prepare(`INSERT INTO memory_analysis_memberships VALUES ('run', 'dm-only', 0, 1, 0.9, 0.1, 0, 0, 1),
      ('run', 'room', 0, 1, 0.8, 0.1, 0, 0, 2), ('run', 'shared', 0, 1, 0.7, 0.1, 0, 0, 3), ('run', 'dm-two', 0, 2, 0.9, 0.1, 0, 0, 1)`).run();

    const detail = await manager.fetchCluster({ clusterId: clusterReference("run", 1), topK: 10 });
    assert.deepEqual(detail.members?.map(member => member.hash), ["room", "shared"], "a DM-only member is revoked");
    assert.equal(detail.page?.returned, 2);
    const shared = detail.members!.find(member => member.hash === "shared")!;
    assert.ok(shared.sourcePaths.length > 0 && shared.sourcePaths.every(path => !path.includes("/direct/")), "DM aliases are stripped");
    assert.doesNotMatch(JSON.stringify(detail), /dm-only|\/direct\//u);

    const review = await manager.reviewCluster({ clusterId: clusterReference("run", 2), corpora: ["sessions"], apiKey: "unused",
      endpoint: "http://127.0.0.1:9/never", timeoutMs: 1000, signal: AbortSignal.timeout(5000) });
    assert.deepEqual(review, { status: "unavailable", reason: "No complete bounded members in approved corpora" },
      "a review never samples a revoked DM member");
  } finally {
    await manager.close();
  }
});

test("maxDuplicateGroups bounds exact-duplicate review tasks per page; 0 is unlimited", async t => {
  const count = async (maxDuplicateGroups: number | undefined) => {
    const root = await tempDir(t, "unblock-memory-duplicate-groups-");
    const source = resolveSource(root, root);
    const backing = await createStore({ dbPath: join(root, "index.sqlite"), config: { collections: {} } });
    const curationPath = join(root, "curation.sqlite");
    const manager = new QmdMemoryManager({
      dbPath: backing.dbPath, curationPath, workspaceDir: root, sources: [source],
      ...(maxDuplicateGroups !== undefined ? { maxDuplicateGroups } : {}),
      storeFactory: async () => createManagerStore({ internal: backing.internal, async close() { await backing.close(); } }),
    });
    try {
      await manager.start();
      const db = backing.internal.db;
      const insertContent = db.prepare("INSERT INTO content(hash, doc, created_at) VALUES (?, ?, 'now')");
      const insertDocument = db.prepare(`INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active)
        VALUES (?, ?, 'Memory', ?, 'now', '2026-08-20T00:00:00Z', 1)`);
      db.prepare(`INSERT INTO memory_analysis_runs
        (id, created_at, completed_at, input_digest, model, embedding_fingerprint, dimensions, params_json, stale_at)
        VALUES ('run', 'now', 'done', 'digest', 'model', 'fingerprint', 768, '{}', NULL)`).run();
      db.prepare("INSERT INTO memory_analysis_clusters VALUES ('run', 1, 1, 0.9)").run();
      db.prepare("INSERT INTO memory_analysis_memberships VALUES ('run', 'canonical', 0, 1, 0.9, 0.1, 0, 0, 1)").run();
      db.prepare(`INSERT INTO content_vectors (hash, seq, pos, chunk_len, model, embed_fingerprint, total_chunks, embedded_at)
        VALUES ('canonical', 0, 0, 17, 'model', 'fingerprint', 1, 'now')`).run();
      insertContent.run("canonical", "canonical content");
      insertDocument.run(source.collection, "canonical.md", "canonical");
      const insertDuplicate = db.prepare(`INSERT INTO memory_analysis_duplicate_occurrences
        (run_id, content_fingerprint, canonical_hash, canonical_seq, duplicate_hash, duplicate_seq) VALUES ('run', ?, 'canonical', 0, ?, 0)`);
      for (let index = 0; index < 14; index += 1) {
        insertContent.run(`duplicate-${index}`, `duplicate ${index}`);
        insertDocument.run(source.collection, `duplicate-${String(index).padStart(2, "0")}.md`, `duplicate-${index}`);
        insertDuplicate.run(`fingerprint-${index}`, `duplicate-${index}`);
      }
      await manager.fetchCluster({ clusterId: clusterReference("run", 1), sort: "representative" });
    } finally {
      await manager.close();
    }
    const curation = new DatabaseSync(curationPath, { readOnly: true });
    try {
      return Number(curation.prepare("SELECT COUNT(*) AS n FROM maintenance_tasks WHERE type = 'exact_duplicate'").get()!.n);
    } finally { curation.close(); }
  };
  assert.equal(await count(undefined), 10);
  assert.equal(await count(3), 3);
  assert.equal(await count(0), 14);
});

test("overlapping the vec query embedding with BM25 fuses exactly like sequential lanes and never leaks a rejection", async t => {
  const root = await tempDir(t, "unblock-lane-overlap-");
  const source = resolveSource(root, "*.md", "memory");
  const dbPath = join(root, "index.sqlite");
  const seed = await createStore({ dbPath, config: { collections: { [source.collection]: { path: root, pattern: "*.md" } } } });
  const { internal } = seed;
  const model = internal.llm!.embedModelName;
  internal.ensureVecTable(2);
  // Lex and vec rank these differently, so fusion exercises cross-lane merges, single-lane hits and rank-tie order.
  for (const [name, text, vector] of [
    ["first", "Heading\nfirst passage about lanterns", [1, 0]],
    ["second", "Heading\nsecond passage lanterns lanterns lanterns", [0, 1]],
    ["third", "Heading\nthird passage", [0.8, 0.6]],
    ["fourth", "Heading\nfourth note about lanterns", [0.6, 0.8]],
  ] as const) {
    internal.insertContent(name, text, "2026-12-01");
    internal.insertDocument(source.collection, name + ".md", name, name, "2026-12-01", "2026-12-01");
    internal.insertEmbedding(name, 0, 8, new Float32Array(vector), model, "2026-12-01", 1, undefined, text.length - 8);
  }
  let hold: (() => Promise<void>) | undefined;
  const embedStarts: boolean[] = [];
  let embedTimings: import("../src/retrieval-timing.js").RetrievalTimings | undefined;
  let fail = false;
  const llm = internal.llm!;
  t.mock.method(Object.getPrototypeOf(llm) as typeof llm, "embed", async () => {
    embedStarts.push(embedTimings?.bm25Ms === undefined);
    await hold?.();
    if (fail) throw new Error("embedding model crashed");
    return { embedding: [1, 0], model };
  });
  // Without a file-backed vector path the factory store runs the lanes strictly one after the other in-process.
  const sequential = new QmdMemoryManager({ dbPath, workspaceDir: root, sources: [source], storeFactory: async () => seed });
  const overlapped = new QmdMemoryManager({ dbPath, workspaceDir: root, sources: [source] });
  t.after(async () => { await overlapped.close(); await sequential.close(); });
  const queries = { lex: "lanterns passage", vec: "semantic lantern" };
  const view = (hits: Awaited<ReturnType<QmdMemoryManager["searchCandidates"]>>) =>
    hits.map(hit => [hit.path, hit.score, hit.snippet, hit.startLine]);
  const expected = view(await sequential.searchCandidates(queries, {}));
  assert.ok(expected.length >= 4, JSON.stringify(expected));

  const timings: import("../src/retrieval-timing.js").RetrievalTimings = {};
  embedTimings = timings;
  // Hold the embedding until BM25 has finished: the two lanes demonstrably overlap.
  hold = () => waitFor(() => timings.bm25Ms !== undefined, "BM25 to finish while the embedding is in flight");
  embedStarts.length = 0;
  assert.deepEqual(view(await overlapped.searchCandidates(queries, { timings })), expected);
  assert.deepEqual(embedStarts, [true], "the embedding started before BM25 finished");
  assert.ok(timings.vectorMs! >= timings.embeddingMs!, JSON.stringify(timings));
  assert.ok(timings.vectorOtherMs! >= 0 && timings.vectorScanAttempts === 1, JSON.stringify(timings));

  // A lex failure with an embedding that later rejects surfaces the lex error, never an unhandled rejection.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => { process.off("unhandledRejection", onUnhandled); });
  hold = async () => { await delay(20); };
  fail = true;
  await assert.rejects(overlapped.searchCandidates({ ...queries, lex: "x".repeat(12_001) }, {}), /bm25Query exceeds/);
  await delay(50);
  assert.deepEqual(unhandled, []);
  fail = false;
  hold = undefined;
  assert.deepEqual(view(await overlapped.searchCandidates(queries, {})), expected, "the queue recovers for the next search");
});
