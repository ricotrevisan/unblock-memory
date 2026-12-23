import { randomUUID } from "node:crypto";
import type { QMDStore } from "@unblocklabs/qmd";
import {
  deferredOptimizeDue, hasInactiveDocuments, hasPendingPurgeRows, IMMEDIATE_MAINTENANCE, isRemoval, openRewroteFts,
  purgeQmdStore, readMaintenanceMeta, secureDeleteEnabled, strongestPurgeMode, writeMaintenanceMeta, type PurgeRunOptions,
  type QmdCompaction, type QmdMaintenancePolicy, type QmdPurgeMode,
} from "./qmd-purge-worker.js";

export type MaintenanceStore = Pick<QMDStore, "internal">;
type MaintenanceDb = MaintenanceStore["internal"]["db"];
/** Aggregate durable purge debt: one row per mutation `token`; the strongest mode (see `QmdPurgeMode`) dominates. */
type PurgeDebt = { mode: QmdPurgeMode; tokens: string[] };
/** `compacted`: a purge already compacted (FTS optimize/VACUUM) after this settled mutation; only verification remains. */
type PurgeDebtRow = { token: string; mode: string; state: string; owner: string | null; compacted: number };
/** The pre-per-token singleton row (`unblock_memory_maintenance`), migrated into one token row on first use. */
const LEGACY_PURGE_DEBT_KEY = "qmd_purge_debt";
/**
 * Debt schema generation. Before v2, `removed` debt always promised a full VACUUM and nothing recorded whether its
 * mutation ran under `secure_delete`, so those rows migrate to `vacuum`; v2 `removed` means a secure withdrawal.
 */
const PURGE_DEBT_VERSION = 2;
/**
 * This process's debt owner (`pid:boot`). A `pending` row is an in-flight mutation: only a verified purge that ran after
 * its writer settled (`ready`) or died (an owner from a dead process) may certify it.
 */
const stateKey = Symbol.for("unblock-memory.qmd-purge-debt-state");
const processGlobal = globalThis as typeof globalThis & { [stateKey]?: { owner: string; liveMutations: Set<string> } };
const { owner: PURGE_DEBT_OWNER, liveMutations } = processGlobal[stateKey] ??= {
  owner: `${process.pid}:${randomUUID()}`, liveMutations: new Set(),
};
const maintenanceReady = new WeakSet<object>();

export function ensureMaintenanceTable(db: MaintenanceDb): void {
  if (maintenanceReady.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS unblock_memory_purge_debt (token TEXT PRIMARY KEY, mode TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'ready', owner TEXT, compacted INTEGER NOT NULL DEFAULT 0)`);
  const columns = new Set((db.prepare("PRAGMA table_info(unblock_memory_purge_debt)").all() as { name: string }[])
    .map(column => column.name));
  // Pre-state rows were all recorded by settled (or dead) writers: they migrate as `ready`.
  if (!columns.has("state")) db.exec("ALTER TABLE unblock_memory_purge_debt ADD COLUMN state TEXT NOT NULL DEFAULT 'ready'");
  if (!columns.has("owner")) db.exec("ALTER TABLE unblock_memory_purge_debt ADD COLUMN owner TEXT");
  // Pre-existing rows never recorded a compaction: they owe one more (the next purge compacts them once).
  if (!columns.has("compacted")) db.exec("ALTER TABLE unblock_memory_purge_debt ADD COLUMN compacted INTEGER NOT NULL DEFAULT 0");
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'unblock_memory_maintenance'").get()) {
    const legacy = db.prepare("SELECT value FROM unblock_memory_maintenance WHERE key = ?").get(LEGACY_PURGE_DEBT_KEY) as
      { value?: unknown } | undefined;
    if (legacy !== undefined) {
      const value = String(legacy.value);
      let parsed: { mode?: unknown; token?: unknown } = {};
      try { parsed = JSON.parse(value) as typeof parsed; } catch { /* Unrecognized legacy debt still owes the full VACUUM. */ }
      // Idempotent: a crash between these two statements re-imports the same token next time.
      db.prepare("INSERT OR IGNORE INTO unblock_memory_purge_debt(token, mode) VALUES(?, ?)")
        .run(typeof parsed.token === "string" ? parsed.token : value, parsed.mode === "superseded" ? "superseded" : "vacuum");
      db.prepare("DELETE FROM unblock_memory_maintenance WHERE key = ?").run(LEGACY_PURGE_DEBT_KEY);
    }
  }
  if (!(readMaintenanceMeta(db).purgeDebtVersion! >= PURGE_DEBT_VERSION)) {
    // Idempotent: a crash before the stamp only re-escalates rows that are already `vacuum`.
    db.prepare("UPDATE unblock_memory_purge_debt SET mode = 'vacuum' WHERE mode NOT IN ('superseded', 'vacuum')").run();
    writeMaintenanceMeta(db, { purgeDebtVersion: PURGE_DEBT_VERSION }, Date.now());
  }
  maintenanceReady.add(db);
}

function purgeDebtRows(db: MaintenanceDb): PurgeDebtRow[] {
  ensureMaintenanceTable(db);
  return db.prepare("SELECT token, mode, state, owner, compacted FROM unblock_memory_purge_debt ORDER BY token")
    .all() as PurgeDebtRow[];
}

/** Whether a foreign `pending` row's writer may still be mutating. */
function pendingOwnerAlive(owner: string | null): boolean {
  const pid = Number(owner?.split(":", 1)[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false; // Same PID, but a previous process incarnation.
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Persisted purge debt in the QMD index itself, so it survives crashes, aborts and restarts between mutation and purge. */
export function readPurgeDebt(db: MaintenanceDb): PurgeDebt | undefined {
  return aggregatePurgeDebt(purgeDebtRows(db));
}

function aggregatePurgeDebt(rows: readonly PurgeDebtRow[]): PurgeDebt | undefined {
  if (rows.length === 0) return undefined;
  return { mode: strongestPurgeMode(rows.map(row => row.mode))!, tokens: rows.map(row => row.token) };
}

/**
 * The debt a mutation on `db` owes: without `secure_delete = ON` its freed pages (and FTS segments a merge rewrote) may
 * keep plaintext that only a full VACUUM erases, whatever the mutation was.
 */
export function owedPurgeMode(db: MaintenanceDb, mode: QmdPurgeMode): QmdPurgeMode {
  return secureDeleteEnabled(db) ? mode : "vacuum";
}

/**
 * Records settled purge debt (`ready`) as a fresh token row and returns the token: for a mutation that already
 * committed, or one in the same transaction. Concurrent writers never share a row, so no writer can release another's.
 */
export function recordPurgeDebt(db: MaintenanceDb, mode: QmdPurgeMode): string {
  ensureMaintenanceTable(db);
  const token = randomUUID();
  db.prepare("INSERT INTO unblock_memory_purge_debt(token, mode) VALUES(?, ?)").run(token, mode);
  return token;
}

/** Deletes exactly the given tokens: a writer's own no-op debt, or the snapshot a verified purge certified. */
function releasePurgeDebt(db: MaintenanceDb, tokens: readonly string[]): void {
  if (!tokens.length) return;
  db.prepare("DELETE FROM unblock_memory_purge_debt WHERE token IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(tokens));
}

/**
 * Runs one mutation under its own `pending` debt token, recorded BEFORE the mutation can rewrite or delete indexed
 * plaintext. A concurrent purge never certifies a pending token (it may predate the commit), so a writer that commits
 * after a purge snapshot and then dies still leaves debt. Once the mutation settles the token flips to `ready`; a
 * mutation that changed nothing releases only its own token. A failed mutation may have partially committed: `ready`.
 * A connection without `secure_delete = ON` owes `vacuum` at both points (see {@link owedPurgeMode}).
 */
export async function mutateOwingPurge<T>(db: MaintenanceDb | undefined, mode: QmdPurgeMode, mutate: () => Promise<T>,
  changed: (result: T) => boolean | QmdPurgeMode): Promise<T> {
  if (!db) return mutate();
  ensureMaintenanceTable(db);
  const token = randomUUID();
  db.prepare("INSERT INTO unblock_memory_purge_debt(token, mode, state, owner) VALUES(?, ?, 'pending', ?)")
    .run(token, owedPurgeMode(db, mode), PURGE_DEBT_OWNER);
  liveMutations.add(token);
  let debt: boolean | QmdPurgeMode = true;
  try {
    const result = await mutate();
    debt = changed(result);
    return result;
  } finally {
    // Even if SQLite cannot settle the row, this process can now certify it on retry.
    liveMutations.delete(token);
    if (!debt) releasePurgeDebt(db, [token]);
    else db.prepare("UPDATE unblock_memory_purge_debt SET state = 'ready', mode = ? WHERE token = ?")
      .run(owedPurgeMode(db, debt === true ? mode : debt), token);
  }
}

/**
 * File updates owe full erasure until QMD reports whether any paths were removed. A completed in-place edit can
 * safely downgrade to superseded cleanup; crashes and partial failures keep the stronger obligation.
 */
export function updateOwingPurge<T extends { updated: number; removed: number }>(db: MaintenanceDb | undefined,
  update: () => Promise<T>): Promise<T> {
  return mutateOwingPurge(db, "removed", update,
    result => result.removed > 0 ? "removed" : result.updated > 0 ? "superseded" : false);
}

/**
 * The maintenance policy a purge runs under (see `QmdMaintenancePolicy`); omitted fields take the immediate defaults, so
 * a direct caller always gets immediate compaction. `now` is injectable for clock-dependent tests. `explainedOrphans`
 * are content hashes the caller itself superseded by strict appends (see {@link purgeWithDebt}).
 */
export type QmdMaintenanceOptions = Partial<QmdMaintenancePolicy> & { now?: number; explainedOrphans?: ReadonlySet<string> };

const ORPHAN_CONTENT_SQL = "SELECT c.hash AS hash FROM content c WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.hash = c.hash)";

/** Whether some orphan content row is not among `explained` (residue of a rewrite nobody verified kept every term). */
function hasUnexplainedOrphanContent(db: MaintenanceDb, explained: ReadonlySet<string> = new Set()): boolean {
  try {
    for (const row of db.prepare(ORPHAN_CONTENT_SQL).iterate() as Iterable<{ hash: string }>) {
      if (!explained.has(row.hash)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Certifies a native store right after `createStore()` opened it and `secure_delete` was enabled. A populated index owes
 * one full VACUUM (`vacuum` debt) when that open may have rewritten FTS pages before `secure_delete` was on (QMD's
 * legacy FTS repair or CJK re-normalization: `fingerprintBefore` from `readFtsFingerprint` differs or was unreadable), or
 * when the index predates this build's `secure_delete` provenance (freed pages from older builds or other tools may
 * still hold plaintext). Returns whether it recorded that debt.
 */
export function certifyOpenedStore(db: MaintenanceDb, fingerprintBefore: string | null | undefined): boolean {
  ensureMaintenanceTable(db);
  const meta = readMaintenanceMeta(db);
  const populated = db.prepare("SELECT 1 FROM documents UNION ALL SELECT 1 FROM content LIMIT 1").get() !== undefined;
  const owed = populated && (meta.secureProvenance === undefined || openRewroteFts(fingerprintBefore, db));
  // Debt first: a crash before the provenance stamp only records the same one-time VACUUM again.
  if (owed) recordPurgeDebt(db, "vacuum");
  if (meta.secureProvenance === undefined) writeMaintenanceMeta(db, { secureProvenance: 1 }, Date.now());
  return owed;
}

function maintenancePolicy({ now = Date.now(), ...overrides }: QmdMaintenanceOptions = {}) {
  const policy: QmdMaintenancePolicy = { ...IMMEDIATE_MAINTENANCE };
  for (const key of Object.keys(policy) as (keyof QmdMaintenancePolicy)[]) {
    if (overrides[key] !== undefined) policy[key] = overrides[key];
  }
  return { policy, now };
}

/**
 * Runs a verified purge and clears durable debt only once the worker certified physical erasure (no tombstone or orphan
 * vector left, WAL fully checkpointed and truncated). `pending` marks debt this caller just created (owed as `vacuum` if
 * its connection lacks `secure_delete`). A clean store (no pending work, no persisted debt, no leftover
 * tombstones/orphans) never spawns the worker, unless a deferred `appended` FTS optimize has come due. A tombstone
 * escalates any purge to a withdrawal: `removed` when debt covers it, otherwise (unknown provenance) `vacuum`, whose
 * verification refuses to certify while one remains. Debt no purge has compacted yet (including an in-flight writer's)
 * owes compaction even when this attempt deletes nothing, since an interrupted earlier purge may have deleted rows
 * without compacting; only `vacuum` debt owes the full VACUUM. Only the settled tokens snapshotted before the purge
 * started are cleared, so debt a concurrent mutation records meanwhile, or an in-flight (`pending`) mutation still owes,
 * stays for the next purge. An incomplete purge throws, keeping the debt, so the sync fails closed instead of certifying
 * an index whose WAL may still hold erased plaintext; the purge marks its settled tokens compacted first, so the retry
 * re-verifies and truncates the WAL without rewriting the whole database again.
 *
 * The purge runs the strongest of the snapshotted debt and the caller's `mode` when that `mode` reports a pending
 * mutation or demands a withdrawal; otherwise `mode` is only the floor for leftovers no debt explains, so `appended`
 * debt keeps its coalesced compaction under a caller's generic `superseded` purge, but only while every orphan content
 * row is one the caller lists in `maintenance.explainedOrphans` (content its own strict appends superseded).
 */
export async function purgeWithDebt(store: MaintenanceStore, mode: QmdPurgeMode, changedDocuments = 0,
  pending = changedDocuments > 0, maintenance?: QmdMaintenanceOptions): Promise<number> {
  const { policy, now } = maintenancePolicy(maintenance);
  const { db } = store.internal;
  const rows = purgeDebtRows(db);
  const settled = rows.filter(row => row.state !== "pending" ||
    !(row.owner === PURGE_DEBT_OWNER ? liveMutations.has(row.token) : pendingOwnerAlive(row.owner)));
  const snapshot = aggregatePurgeDebt(rows);
  if (!pending && !snapshot && !hasPendingPurgeRows(db)) {
    // Nothing to erase. A deferred `appended` optimize that came due still runs, but it only compacts (every term it
    // covers is live): a busy or failed worker never fails the caller, and the deferral stays owed for the next purge.
    if (deferredOptimizeDue(readMaintenanceMeta(db), policy, now)) {
      await purgeQmdStore(store, "appended", 0, false, [], policy, now).catch(() => undefined);
    }
    return 0;
  }
  if (pending) mode = owedPurgeMode(db, mode);
  if (hasInactiveDocuments(db)) {
    const covered = (snapshot && isRemoval(snapshot.mode)) || (pending && isRemoval(mode));
    mode = strongestPurgeMode([mode, covered ? "removed" : "vacuum"])!;
  }
  let purgeMode = snapshot ? strongestPurgeMode([snapshot.mode, ...(pending || isRemoval(mode) ? [mode] : [])])! : mode;
  // `appended` debt only explains the orphans its own strict appends left: any other orphan content (a rewrite no one
  // verified, e.g. from another tool or a crashed process) gets at least the caller's floor, never a deferred optimize.
  if (purgeMode === "appended" && hasUnexplainedOrphanContent(db, maintenance?.explainedOrphans)) {
    purgeMode = strongestPurgeMode([purgeMode, mode])!;
  }
  // An in-flight writer's `pending` token may commit after this snapshot: only its writer (or recovery) settles it.
  const tokens = settled.map(row => row.token);
  const owed = rows.filter(row => !row.compacted).map(row => row.mode);
  if (!snapshot || pending || purgeMode !== snapshot.mode) tokens.push(recordPurgeDebt(db, purgeMode));
  if (pending) owed.push(mode);
  const compaction: QmdCompaction = strongestPurgeMode(owed) ?? false;
  // The purge marks `tokens` compacted if it cannot certify: never a live `pending` token, whose writer may commit later.
  const outcome = await purgeQmdStore(store, purgeMode, changedDocuments, compaction, tokens, policy, now);
  if (!outcome.completed) {
    throw new Error(`QMD purge incomplete (${outcome.reason ?? "unknown"}): purge debt retained for retry`);
  }
  releasePurgeDebt(db, tokens);
  return outcome.cleaned;
}

/**
 * Runs a deferred `appended` FTS optimize + WAL truncation now, whatever its interval (e.g. on a clean shutdown), and
 * nothing else. Resolves `true` when nothing was owed or the flush certified; `false` when it ran but could not truncate
 * the WAL. `run` bounds the worker (see `PurgeRunOptions`).
 */
export async function flushDeferredMaintenance(store: MaintenanceStore, maintenance?: QmdMaintenanceOptions,
  run: PurgeRunOptions = {}): Promise<boolean> {
  const { policy, now } = maintenancePolicy(maintenance);
  if (readMaintenanceMeta(store.internal.db).ftsOptimizeOwedSince === undefined) return true;
  // Only the deferred optimize: a shutdown flush never starts a (multi-second) freelist VACUUM.
  const outcome = await purgeQmdStore(store, "appended", 0, false, [],
    { ...policy, supersededOptimizeIntervalMs: 0, vacuumMinFreelistRatio: 0 }, now, run);
  return outcome.completed;
}

type ProjectedSyncStore = Pick<QMDStore, "syncProjectedCollection"> & MaintenanceStore;
type ProjectedSyncArgs = Parameters<QMDStore["syncProjectedCollection"]>;
export type ProjectionFootprint = { inactive: number; documents: number; content: number };

export function projectionFootprint(db: MaintenanceDb): ProjectionFootprint {
  const count = (sql: string) => Number((db.prepare(sql).get() as { n: number | bigint }).n);
  return { inactive: count("SELECT COUNT(*) AS n FROM documents WHERE active = 0"),
    documents: count("SELECT COUNT(*) AS n FROM documents"), content: count("SELECT COUNT(*) AS n FROM content") };
}

/**
 * Settles a projection mutation's conservatively recorded `removed` debt to what it actually did. `removed` for a
 * genuine withdrawal: a reported retraction or, given a full replace's `footprint`, a new tombstone, a hard-deleted
 * document, or a cleanup that may have hard-deleted tombstones a prior sync left (any inactive document before it). An
 * ordinary upsert or in-place rewrite only supersedes content: `appended` when the caller verified every write kept all
 * of its prior FTS terms (strict appends and new documents), otherwise `superseded`. A mutation that changed nothing owes
 * nothing. `mutateOwingPurge` escalates any of these to `vacuum` when the connection lacks `secure_delete`. Incremental
 * upserts and retractions report every change, so they pass no footprint.
 */
export function projectionPurgeMode({ written, withdrawn, appended = false }:
  { written: number; withdrawn: number; appended?: boolean },
  footprint?: { before: ProjectionFootprint; after: ProjectionFootprint }): QmdPurgeMode | false {
  const { before, after } = footprint ?? {};
  if (withdrawn > 0 || (before && after &&
    (before.inactive > 0 || after.inactive > before.inactive || after.documents < before.documents))) {
    return "removed";
  }
  const rewrote = written > 0 || (before && after && (after.documents !== before.documents || after.content !== before.content));
  if (!rewrote) return false;
  return appended && !footprint ? "appended" : "superseded";
}

/**
 * QMD's projected-collection replace owing the `removed` purge BEFORE it can retract or rewrite indexed plaintext, then a
 * verified purge before the caller acknowledges the withdrawal: QMD's own `cleanup` drops the rows but leaves the
 * withdrawn tokens in FTS segment blocks, which only the debt-driven FTS optimize (under `secure_delete`) erases. A crash
 * in between leaves retried `removed` debt. Once the sync returns, its debt settles to what it actually did (see
 * {@link projectionPurgeMode}): an upsert-only sync owes the `superseded` purge (FTS optimize, no VACUUM), a sync on a
 * connection without `secure_delete` owes `vacuum`, and a sync that changed nothing releases its own token (a clean
 * store never spawns the worker). `maintenance` is the caller's policy (immediate by default).
 *
 * "Changed" is not just `upserted + retracted`: `cleanup` also deletes tombstones a prior sync left inactive (and their
 * orphaned content) while reporting neither, so any inactive document before the sync, or any change in the document or
 * content row count across it, keeps the debt and runs the purge. A store without purge capability (`internal.db`) is
 * rejected BEFORE the projection is touched: a withdrawal must never be acknowledged without its verified purge.
 */
export async function syncProjectedOwingPurge(store: ProjectedSyncStore, collection: ProjectedSyncArgs[0],
  documents: ProjectedSyncArgs[1], options?: ProjectedSyncArgs[2], maintenance?: QmdMaintenanceOptions):
  ReturnType<QMDStore["syncProjectedCollection"]> {
  const db = (store as Partial<MaintenanceStore>).internal?.db;
  if (!db || typeof db.prepare !== "function") {
    throw new Error(`Projected collection '${collection}' requires a purge-capable QMD store (internal.db): refusing to sync without a verified purge`);
  }
  const before = projectionFootprint(db);
  let settled: QmdPurgeMode | false = false;
  const result = await mutateOwingPurge(db, "removed", () => store.syncProjectedCollection(collection, documents, options),
    result => (settled = projectionPurgeMode({ written: result.upserted, withdrawn: result.retracted },
      { before, after: projectionFootprint(db) })));
  // The settled token is already durable debt; the purge certifies it (or the leftovers a clean sync still finds).
  await purgeWithDebt(store, settled || "superseded", result.retracted, false, maintenance);
  return result;
}
