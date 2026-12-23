import { existsSync } from "node:fs";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type { QMDStore } from "@unblocklabs/qmd";
import { DEFAULTS } from "./defaults.js";
import { openQmdReadOnly } from "./qmd-sqlite.js";
import { resolveWorkerSpec, spawnWorker } from "./worker-threads.js";
import { withVectorReadFence } from "./vector-read-worker.js";

/**
 * Secure QMD purge maintenance (inactive/orphan cleanup, FTS optimize, incremental or full VACUUM, verified WAL truncate).
 * A full VACUUM of a 100+ MiB index stalls the event loop for seconds, and even FTS optimize rewrites every FTS segment,
 * so file-backed stores run it here on a worker thread with its own connection; `:memory:` stores (tests) run it inline
 * on the caller's connection.
 */

type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
/**
 * What a settled mutation left behind, weakest first; the strongest outstanding obligation decides the purge:
 * - `appended`: superseded content whose every FTS term survives in the new body (a strict append, or a brand-new
 *   document). Orphan rows are still erased at once; FTS optimize + WAL truncation only compact, so they may coalesce.
 * - `superseded`: an in-place rewrite that may have dropped text (an edit or redaction). Immediate FTS optimize + WAL
 *   truncation, no VACUUM: `secure_delete` already zeroed the freed pages.
 * - `removed`: a withdrawal (deleted file, retraction, policy exclusion) under `secure_delete = ON`. Hard-delete tombstones
 *   and orphans, immediate FTS optimize, `incremental_vacuum`, WAL truncation. No full VACUUM.
 * - `vacuum`: a mutation on a connection WITHOUT `secure_delete = ON` (or debt of unknown provenance): freed pages may
 *   still hold plaintext, which only a full VACUUM erases.
 */
export type QmdPurgeMode = "appended" | "superseded" | "removed" | "vacuum";
const MODE_RANK: Readonly<Record<QmdPurgeMode, number>> = { appended: 0, superseded: 1, removed: 2, vacuum: 3 };
const isPurgeMode = (mode: string): mode is QmdPurgeMode => Object.hasOwn(MODE_RANK, mode);

/** The strongest obligation among `modes`. An unrecognized mode is still debt: only the full VACUUM certifies it. */
export function strongestPurgeMode(modes: readonly string[]): QmdPurgeMode | undefined {
  let strongest: QmdPurgeMode | undefined;
  for (const mode of modes) {
    const known: QmdPurgeMode = isPurgeMode(mode) ? mode : "vacuum";
    if (!strongest || MODE_RANK[known] > MODE_RANK[strongest]) strongest = known;
  }
  return strongest;
}

/** Withdrawals (`removed`, `vacuum`) hard-delete tombstones; weaker modes only erase orphan content and vectors. */
export const isRemoval = (mode: QmdPurgeMode) => MODE_RANK[mode] >= MODE_RANK.removed;

/**
 * Maintenance policy for the write-heavy compaction steps (none of them affect what a purge erases):
 * - `supersededOptimizeIntervalMs`: coalesce FTS optimize + WAL truncation for `appended` debt to at most one per
 *   interval (`0` = immediately on every write).
 * - `vacuumMinFreelistRatio` / `vacuumCooldownMs`: a full VACUUM reclaims a freelist at least this share of the file
 *   (`0` = never for bloat alone), at most once per cooldown (`0` = no cooldown), persisted in the index itself.
 * - `incrementalVacuumPages`: free pages a `removed` purge returns to the OS on an `auto_vacuum = INCREMENTAL` index
 *   (`0` = all of them).
 */
export type QmdMaintenancePolicy = {
  supersededOptimizeIntervalMs: number;
  vacuumMinFreelistRatio: number;
  vacuumCooldownMs: number;
  incrementalVacuumPages: number;
};
/**
 * Direct purges (tests, tools, adapters without a configured policy) compact immediately and never VACUUM for bloat
 * alone; `QmdMemoryManager` wires the configured production policy instead.
 */
export const IMMEDIATE_MAINTENANCE: Readonly<QmdMaintenancePolicy> = Object.freeze({
  supersededOptimizeIntervalMs: 0, vacuumMinFreelistRatio: 0, vacuumCooldownMs: 0, incrementalVacuumPages: 0,
});

/**
 * `completed` certifies physical erasure: every orphan row is gone AND (unless only `appended` compaction was deferred)
 * the WAL was fully checkpointed and truncated, so no superseded plaintext survives in `-wal` frames. Anything less keeps
 * the caller's purge debt for a retry.
 */
export type QmdPurgeOutcome = {
  cleaned: number;
  completed: boolean;
  reason?: "wal_checkpoint_busy" | "orphan_vectors_remain" | "inactive_documents_remain";
};
/**
 * Compaction still owed by debt no earlier purge compacted (its strongest mode). A purge compacts when it erases rows
 * itself or when debt owes it; `false` means every outstanding token was already compacted, so a retry (e.g. after a
 * busy WAL checkpoint) only re-verifies and truncates the WAL instead of rewriting the database.
 */
export type QmdCompaction = QmdPurgeMode | false;
/** `tokens`: the settled purge debt this purge may certify, marked compacted when it cannot (see `markDebtCompacted`). */
type PurgeTask = { kind: typeof TASK_KIND; dbPath: string; mode: QmdPurgeMode; changedDocuments: number; owed: QmdCompaction;
  tokens: string[]; policy: QmdMaintenancePolicy; now: number; busyTimeoutMs?: number };
/**
 * - `busyTimeoutMs`: bounds the worker connection's SQLite busy wait (its open included: a held write lock, a reader
 *   pinning the WAL) instead of QMD's default, so a bounded caller (shutdown) never leaves a worker blocked for minutes.
 * - `signal`: once aborted, the worker no longer keeps the process alive (`unref`); it still finishes or dies with the
 *   process, and an interrupted purge rolls back, leaving its obligation owed.
 */
export type PurgeRunOptions = { busyTimeoutMs?: number; signal?: AbortSignal };
type PurgeReply = { outcome: QmdPurgeOutcome } | { error: string };

const TASK_KIND = "unblock-memory:qmd-purge";

const ORPHAN_VECTORS_SQL = `SELECT 1 FROM content_vectors cv
  WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = cv.hash AND d.active = 1) LIMIT 1`;

function exists(db: MaintenanceDb, sql: string): boolean {
  try { return db.prepare(sql).get() !== undefined; }
  catch (error) {
    if (/no such table/iu.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

/** Inactive (retracted) document tombstones: removed-document residue that only the `removed` purge erases. */
export function hasInactiveDocuments(db: MaintenanceDb): boolean {
  return exists(db, "SELECT 1 FROM documents WHERE active = 0 LIMIT 1");
}

/** Cheap existence probe for leftover purge work (inactive tombstones, unreferenced content, orphan vectors). */
export function hasPendingPurgeRows(db: MaintenanceDb): boolean {
  return hasInactiveDocuments(db) ||
    exists(db, "SELECT 1 FROM content c WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = c.hash) LIMIT 1") ||
    exists(db, ORPHAN_VECTORS_SQL);
}

const pragmaNumber = (db: MaintenanceDb, pragma: string) =>
  Number(Object.values((db.prepare(`PRAGMA ${pragma}`).get() ?? {}) as Record<string, unknown>)[0] ?? 0);

/** Whether `db` zeroes freed pages (`secure_delete` = 1). `FAST` (2) and `OFF` leave freelist pages, plaintext included. */
export function secureDeleteEnabled(db: MaintenanceDb): boolean {
  return pragmaNumber(db, "secure_delete") === 1;
}

/**
 * Durable maintenance clocks in the index itself (`unblock_memory_qmd_maintenance`), so restarts neither reset the
 * VACUUM cooldown nor lose a deferred FTS optimize.
 */
const MAINTENANCE_TABLE = "unblock_memory_qmd_maintenance";
const MAINTENANCE_META = {
  lastVacuumAt: "qmd_last_vacuum_at",
  lastFtsOptimizeAt: "qmd_last_fts_optimize_at",
  /** Present while `appended` debt's FTS optimize is deferred: set at the first deferral, cleared by any optimize. */
  ftsOptimizeOwedSince: "qmd_fts_optimize_owed_since",
  /** `unblock_memory_purge_debt` generation (owned by `qmd-purge-debt.ts`). */
  purgeDebtVersion: "qmd_purge_debt_version",
  /** Set once an unblock-memory build that zeroes freed pages has certified the index (see `qmd-purge-debt.ts`). */
  secureProvenance: "qmd_secure_provenance",
} as const;
type MaintenanceMeta = Partial<Record<keyof typeof MAINTENANCE_META, number>>;

function ensureMaintenanceMetaTable(db: MaintenanceDb): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${MAINTENANCE_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
}

export function readMaintenanceMeta(db: MaintenanceDb): MaintenanceMeta {
  if (!exists(db, `SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '${MAINTENANCE_TABLE}'`)) return {};
  const rows = db.prepare(`SELECT key, value FROM ${MAINTENANCE_TABLE} WHERE key IN (${
    Object.values(MAINTENANCE_META).map(() => "?").join(", ")})`).all(...Object.values(MAINTENANCE_META)) as
    { key: string; value: unknown }[];
  const meta: MaintenanceMeta = {};
  for (const [field, key] of Object.entries(MAINTENANCE_META) as [keyof MaintenanceMeta, string][]) {
    const value = Number(rows.find(row => row.key === key)?.value);
    if (Number.isFinite(value)) meta[field] = value;
  }
  return meta;
}

/** `undefined` deletes the key; a no-op when nothing changes. */
export function writeMaintenanceMeta(db: MaintenanceDb, changes: { [K in keyof MaintenanceMeta]?: number | undefined }, now: number) {
  const entries = Object.entries(changes) as [keyof MaintenanceMeta, number | undefined][];
  if (!entries.length) return;
  ensureMaintenanceMetaTable(db);
  const upsert = db.prepare(`INSERT INTO ${MAINTENANCE_TABLE}(key, value, updated_at) VALUES(?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const remove = db.prepare(`DELETE FROM ${MAINTENANCE_TABLE} WHERE key = ?`);
  // A savepoint, not BEGIN: atomic on its own, and nests inside a caller's transaction.
  db.exec("SAVEPOINT qmd_maintenance_meta");
  try {
    for (const [field, value] of entries) {
      if (value === undefined) remove.run(MAINTENANCE_META[field]);
      else upsert.run(MAINTENANCE_META[field], String(value), now);
    }
    db.exec("RELEASE qmd_maintenance_meta");
  } catch (error) {
    try { db.exec("ROLLBACK TO qmd_maintenance_meta; RELEASE qmd_maintenance_meta"); } catch { /* The original error wins. */ }
    throw error;
  }
}

/** `now - since >= interval`, treating a clock that went backwards as elapsed rather than as an indefinite stall. */
const elapsed = (since: number | undefined, interval: number, now: number) =>
  interval === 0 || since === undefined || now < since || now - since >= interval;

/** Whether a deferred `appended` FTS optimize is owed and its coalescing interval has elapsed. */
export function deferredOptimizeDue(meta: MaintenanceMeta, policy: QmdMaintenancePolicy, now: number): boolean {
  return meta.ftsOptimizeOwedSince !== undefined && elapsed(meta.lastFtsOptimizeAt, policy.supersededOptimizeIntervalMs, now);
}

type ReadableDb = { prepare(sql: string): { get(...params: unknown[]): unknown } };

/** QMD's FTS table definition plus its CJK-normalization stamp: `createStore()` rewrites FTS on open when either is stale. */
function ftsFingerprintOf(db: ReadableDb): string {
  const read = (sql: string) => {
    try { return (db.prepare(sql).get() as Record<string, unknown> | undefined) ?? null; } catch { return null; }
  };
  return JSON.stringify([read("SELECT sql FROM sqlite_schema WHERE name = 'documents_fts'"),
    read("SELECT value FROM store_config WHERE key = 'fts_cjk_normalized_version'")]);
}

/**
 * The FTS fingerprint of an index BEFORE `createStore()` opens it (a legacy FTS repair or CJK rebuild runs inside that
 * open, before any caller can enable `secure_delete`). Read through QMD's own SQLite library: closing a second library
 * copy's descriptor would drop this process's POSIX locks on the file. `undefined`: no file yet (nothing to leak);
 * `null`: unreadable, so the open must be presumed to have rewritten FTS.
 */
export function readFtsFingerprint(dbPath: string | undefined): string | null | undefined {
  if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:") || !existsSync(dbPath)) return undefined;
  try {
    // Use the 5s main timeout (matching better-sqlite3's default) so a brief lock does not trigger a fallback VACUUM.
    const db = openQmdReadOnly(dbPath, DEFAULTS.sqlite.mainBusyTimeoutMs);
    try { return ftsFingerprintOf(db); } finally { db.close(); }
  } catch {
    return null;
  }
}

/**
 * Whether opening the index (whose pre-open fingerprint is `before`) may have rewritten FTS pages before `secure_delete`
 * was on: the fingerprint changed, or could not be read. Freed pages from such a rewrite can keep plaintext.
 */
export function openRewroteFts(before: string | null | undefined, db: MaintenanceDb): boolean {
  return before !== undefined && (before === null || before !== ftsFingerprintOf(db));
}

/**
 * `PRAGMA wal_checkpoint(TRUNCATE)` reports `busy` when a reader or writer blocked it and `checkpointed < log` when
 * frames are still un-checkpointed. A non-WAL database reports `log = -1`, which needs no truncation.
 */
function truncateWal(db: MaintenanceDb): boolean {
  const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
    { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
  const busy = Number(row?.busy ?? 0), log = Number(row?.log ?? -1), checkpointed = Number(row?.checkpointed ?? -1);
  return busy === 0 && (log < 0 || checkpointed >= log);
}

const VECTOR_TABLE_SQL = "SELECT 1 FROM sqlite_schema WHERE name = 'vectors_vec'";

/**
 * QMD's `cleanupOrphanedVectors` returns 0 whenever `vectors_vec` is unusable, while verification probes the
 * `content_vectors` rows directly. With no `vectors_vec` table at all, no embedding payload exists: orphan rows are bare
 * chunk metadata, so erase them here instead of failing verification forever. With a `vectors_vec` table this connection
 * cannot open (sqlite-vec not loadable), the embedding payload is unreachable: the rows stay and the purge fails closed
 * until sqlite-vec is available again, its debt marked compacted so those retries never rewrite the database.
 */
function cleanupVectors(internal: MaintenanceStore["internal"]): number {
  const cleaned = internal.cleanupOrphanedVectors();
  if (cleaned > 0 || !exists(internal.db, ORPHAN_VECTORS_SQL) || exists(internal.db, VECTOR_TABLE_SQL)) return cleaned;
  return Number(internal.db.prepare(`DELETE FROM content_vectors
    WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = content_vectors.hash AND d.active = 1)`).run().changes);
}

/** `truncate: false` only when the purge's whole obligation is deferred `appended` compaction (no plaintext to erase). */
function verify(db: MaintenanceDb, cleaned: number, truncate = true): QmdPurgeOutcome {
  if (hasInactiveDocuments(db)) return { cleaned, completed: false, reason: "inactive_documents_remain" };
  // Probe the backing rows directly: cleanup may be unavailable on a connection without sqlite-vec.
  if (exists(db, ORPHAN_VECTORS_SQL)) return { cleaned, completed: false, reason: "orphan_vectors_remain" };
  if (truncate && !truncateWal(db)) return { cleaned, completed: false, reason: "wal_checkpoint_busy" };
  return { cleaned, completed: true };
}

/** Merges FTS5 segments so deleted tokens (with `secure_delete`, zeroed pages) no longer survive in old segments. */
function optimizeFts(db: MaintenanceDb): void {
  db.exec("INSERT INTO documents_fts(documents_fts) VALUES('optimize')");
}

/** Whether the freelist is at least `vacuumMinFreelistRatio` of the file and the persisted VACUUM cooldown elapsed. */
function freelistVacuumDue(db: MaintenanceDb, policy: QmdMaintenancePolicy, meta: MaintenanceMeta, now: number):
  { due: boolean; startCooldown?: boolean } {
  if (!(policy.vacuumMinFreelistRatio > 0)) return { due: false };
  const pages = pragmaNumber(db, "page_count");
  if (pages <= 0 || pragmaNumber(db, "freelist_count") / pages < policy.vacuumMinFreelistRatio) return { due: false };
  // An index never VACUUMed under this policy starts its cooldown now: an upgrade never VACUUMs a whole fleet at once.
  if (policy.vacuumCooldownMs > 0 && meta.lastVacuumAt === undefined) return { due: false, startCooldown: true };
  return { due: elapsed(meta.lastVacuumAt, policy.vacuumCooldownMs, now) };
}

/** A full VACUUM, which also converts a legacy index to `auto_vacuum = INCREMENTAL` (the rebuild applies it for free). */
function fullVacuum(internal: MaintenanceStore["internal"]): void {
  if (pragmaNumber(internal.db, "auto_vacuum") !== 2) internal.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  internal.vacuumDatabase();
}

/** Returns up to `pages` free pages (`0` = all) to the OS; a no-op unless the index runs `auto_vacuum = INCREMENTAL`. */
function incrementalVacuum(db: MaintenanceDb, pages: number): void {
  if (pragmaNumber(db, "auto_vacuum") !== 2 || pragmaNumber(db, "freelist_count") === 0) return;
  db.exec(pages > 0 ? `PRAGMA incremental_vacuum(${Math.trunc(pages)})` : "PRAGMA incremental_vacuum");
}

/**
 * Runs one purge on `store`'s connection under `secure_delete = ON`. Erasure is never deferred: withdrawals
 * (`removed`/`vacuum`) hard-delete tombstones, and every mode erases orphan content and vectors. Compaction runs at most
 * once per debt, when this purge erased rows itself or uncompacted debt owes it:
 * - `superseded`/`removed`/`vacuum`: FTS optimize now (merging away every deleted token), then for `removed` an
 *   `incremental_vacuum`, for `vacuum` a full VACUUM; then WAL truncation.
 * - `appended`: FTS optimize + WAL truncation coalesce to one per `supersededOptimizeIntervalMs`, tracked durably
 *   (`qmd_fts_optimize_owed_since`) so a later purge, or `close()`, runs the deferred one.
 * Independently, a freelist bloated past `vacuumMinFreelistRatio` gets one full VACUUM per `vacuumCooldownMs`.
 * Always verifies that no tombstone or orphan vector remains and, unless only `appended` compaction was deferred,
 * truncates the WAL before certifying.
 */
function maintain(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments: number, owed: QmdCompaction,
  policy: QmdMaintenancePolicy, now: number, rewroteFts = false): QmdPurgeOutcome {
  const { internal } = store;
  const { db } = internal;
  db.exec("PRAGMA secure_delete = ON");
  const removed = isRemoval(mode) ? changedDocuments + internal.deleteInactiveDocuments() : 0;
  const cleaned = removed + cleanupVectors(internal) + internal.cleanupOrphanedContent();
  // An open that rewrote FTS before `secure_delete` (see `openRewroteFts`) left un-zeroed pages: only a VACUUM erases them.
  const compaction = strongestPurgeMode([...(owed ? [owed] : []), ...(cleaned > 0 ? [mode] : []),
    ...(rewroteFts ? ["vacuum"] : [])]);
  const meta = readMaintenanceMeta(db);
  const appendedOwed = compaction === "appended" || meta.ftsOptimizeOwedSince !== undefined;
  const optimize = (compaction !== undefined && compaction !== "appended") ||
    (appendedOwed && elapsed(meta.lastFtsOptimizeAt, policy.supersededOptimizeIntervalMs, now));
  if (optimize) optimizeFts(db);
  const bloat = compaction === "vacuum" ? { due: false } : freelistVacuumDue(db, policy, meta, now);
  const vacuum = compaction === "vacuum" || bloat.due;
  if (vacuum) fullVacuum(internal);
  else if (compaction === "removed") incrementalVacuum(db, policy.incrementalVacuumPages);
  const changes: Parameters<typeof writeMaintenanceMeta>[1] = {};
  if (optimize) {
    changes.lastFtsOptimizeAt = now;
    if (meta.ftsOptimizeOwedSince !== undefined) changes.ftsOptimizeOwedSince = undefined;
  } else if (compaction === "appended" && meta.ftsOptimizeOwedSince === undefined) {
    changes.ftsOptimizeOwedSince = now;
  }
  if (vacuum || bloat.startCooldown) changes.lastVacuumAt = now;
  writeMaintenanceMeta(db, changes, now);
  // Only an `appended`-only purge deferring its own compaction in THIS call may leave the WAL as is (every term it
  // superseded is live). `owed === false` with nothing cleaned is a retry of debt an earlier pass already compacted
  // (perhaps with a real optimize before a busy checkpoint): it exists to truncate the WAL, so it always does.
  const deferred = mode === "appended" && compaction === "appended" && !optimize && !vacuum;
  return verify(db, cleaned, !deferred);
}

/**
 * Hard-delete inactive documents and every orphan, then compact as {@link maintain} describes. `changedDocuments` counts
 * documents the caller already withdrew; `owed` is the compaction outstanding debt still owes.
 */
export function cleanupRemovedDocuments(store: MaintenanceStore, changedDocuments = 0, owed: QmdCompaction = false,
  policy: QmdMaintenancePolicy = IMMEDIATE_MAINTENANCE, now = Date.now()): QmdPurgeOutcome {
  return maintain(store, owed === "vacuum" ? "vacuum" : "removed", changedDocuments, owed, policy, now);
}

/**
 * Records, on the connection that just compacted, that these debt rows (`unblock_memory_purge_debt`, owned by
 * `qmd-purge-debt.ts`) owe no further compaction: a retry only re-verifies and truncates the WAL. Only a purge that could
 * not certify marks them (a certified one releases them), and never after the WAL truncation it certified.
 */
function markDebtCompacted(db: MaintenanceDb, tokens: readonly string[]): void {
  if (!tokens.length) return;
  db.prepare("UPDATE unblock_memory_purge_debt SET compacted = 1 WHERE token IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(tokens));
}

function runMaintenance(store: MaintenanceStore,
  task: Pick<PurgeTask, "mode" | "changedDocuments" | "owed" | "tokens" | "policy" | "now">, rewroteFts = false): QmdPurgeOutcome {
  const outcome = maintain(store, task.mode, task.changedDocuments, task.owed, task.policy, task.now, rewroteFts);
  if (!outcome.completed) {
    // Best effort: a busy write lock must not mask the real failure; unmarked debt just compacts again on retry.
    try { markDebtCompacted(store.internal.db, task.tokens); } catch { /* The purge's own reason wins. */ }
  }
  return outcome;
}

/** Published code runs the compiled `.js` sibling; under tsx only the `.ts` source exists (see `resolveWorkerSpec`). */
const workerEntry = () => resolveWorkerSpec(new URL("./qmd-purge-worker.ts", import.meta.url));

function spawnPurge(task: PurgeTask, signal?: AbortSignal): Promise<{ reply?: PurgeReply; failure?: Error }> {
  return new Promise(resolve => {
    let reply: PurgeReply | undefined;
    let failure: Error | undefined;
    // QMD reads its busy timeout when it opens the connection: a bound must reach the worker's open, not just its purge.
    const worker = spawnWorker(workerEntry(), { workerData: task, ...(task.busyTimeoutMs !== undefined
      ? { env: { ...process.env, QMD_SQLITE_BUSY_TIMEOUT: String(Math.trunc(task.busyTimeoutMs)) } } : {}) });
    const detach = () => worker.unref();
    if (signal?.aborted) detach();
    else signal?.addEventListener("abort", detach, { once: true });
    worker.once("exit", () => signal?.removeEventListener("abort", detach));
    worker.once("message", (message: PurgeReply) => { reply = message; });
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => resolve(reply ? { reply } : {
      failure: failure ?? new Error(`QMD purge worker exited with code ${code} before replying`),
    }));
  });
}

/**
 * Run purge maintenance for a store, off the main thread whenever the store is file-backed. Purges of one database are
 * serialized; the promise settles only after the worker committed (or failed), so callers can certify afterwards.
 * Production (compiled `.js`) always uses the worker and propagates its failures. Only a tsx source checkout whose
 * worker cannot even start (an exotic harness without the loader) falls back to the caller's connection.
 */
export function purgeQmdStore(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments = 0,
  owed: QmdCompaction = false, tokens: readonly string[] = [],
  policy: QmdMaintenancePolicy = IMMEDIATE_MAINTENANCE, now = Date.now(), run: PurgeRunOptions = {}): Promise<QmdPurgeOutcome> {
  const task = { mode, changedDocuments, owed, tokens: [...tokens], policy: { ...policy }, now,
    ...(run.busyTimeoutMs !== undefined ? { busyTimeoutMs: run.busyTimeoutMs } : {}) };
  const dbPath = store.internal.dbPath;
  if (typeof dbPath !== "string" || !dbPath || dbPath === ":memory:" || dbPath.startsWith("file::memory:") ||
    !existsSync(dbPath)) {
    return Promise.resolve().then(() => runMaintenance(store, task));
  }
  return withVectorReadFence(dbPath, async () => {
    const { reply, failure } = await spawnPurge({ kind: TASK_KIND, dbPath, ...task }, run.signal);
    if (reply && "outcome" in reply) return reply.outcome;
    if (reply) throw new Error(reply.error);
    if (!workerEntry().compiled) return runMaintenance(store, task);
    throw failure!;
  });
}

if (!isMainThread && parentPort && (workerData as Partial<PurgeTask> | undefined)?.kind === TASK_KIND) {
  const port = parentPort;
  const task = workerData as PurgeTask;
  void (async () => {
    let store: QMDStore | undefined;
    try {
      const { createStore } = await import("@unblocklabs/qmd");
      const before = readFtsFingerprint(task.dbPath);
      store = await createStore({ dbPath: task.dbPath });
      // Every connection unblock-memory opens zeroes what it frees, before it touches a single row.
      store.internal.db.exec("PRAGMA secure_delete = ON");
      port.postMessage({ outcome: runMaintenance(store, task, openRewroteFts(before, store.internal.db)) } satisfies PurgeReply);
    } catch (error) {
      port.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies PurgeReply);
    } finally {
      await store?.close().catch(() => undefined);
    }
  })();
}
